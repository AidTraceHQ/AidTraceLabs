import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const integrationDatabaseUrl = process.env.TEST_DATABASE_URL_UNPOOLED;
const schema = 'aidtrace_programmes_' + randomBytes(6).toString('hex');

integration('programmes schema constraints', () => {
  let pool: Pool | undefined;
  let maintenance: Pool | undefined;

  beforeAll(async () => {
    if (!integrationDatabaseUrl) {
      throw new Error('TEST_DATABASE_URL_UNPOOLED is required for database integration tests.');
    }

    maintenance = new Pool({ connectionString: integrationDatabaseUrl });
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({
      connectionString: integrationDatabaseUrl,
      options: `-c search_path=${schema}`,
      max: 1,
    });

    for (const migration of [
      '001_initial_schema.sql',
      '018_disbursement_batches.sql',
      '030_programme_commitments.sql',
    ]) {
      const sql = await readFile(new URL('../migrations/' + migration, import.meta.url), 'utf8');
      await pool.query(sql);
    }
  });

  afterAll(async () => {
    try {
      await pool?.end();
    } finally {
      if (maintenance) {
        try {
          await maintenance.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        } finally {
          await maintenance.end();
        }
      }
    }
  });

  function database(): Pool {
    if (!pool) throw new Error('The PostgreSQL test pool was not initialized.');
    return pool;
  }

  async function createOrganization(): Promise<string> {
    const db = database();
    const wallet = 'org-' + randomBytes(12).toString('hex');
    const suffix = randomBytes(8).toString('hex');
    await db.query('INSERT INTO users (wallet_address) VALUES ($1)', [wallet]);
    await db.query(
      'INSERT INTO organizations (wallet_address, display_name, normalized_name) VALUES ($1, $2, $3)',
      [wallet, 'Test organization ' + suffix, 'test-organization-' + suffix],
    );
    return wallet;
  }

  async function createCommitment(organizationWallet: string, state: string): Promise<string> {
    const id = 'commitment-' + randomBytes(12).toString('hex');
    await database().query(
      'INSERT INTO funding_commitments (id, implementer_wallet, state) VALUES ($1, $2, $3)',
      [id, organizationWallet, state],
    );
    return id;
  }

  async function insertProgramme(
    id: string,
    organizationWallet: string,
    values: {
      name?: string;
      objective?: string | null;
      status?: string;
      startDate?: string | null;
      endDate?: string | null;
      commitmentId?: string | null;
    } = {},
  ): Promise<void> {
    await database().query(
      `INSERT INTO programmes (
         id, organization_wallet, name, objective, status, start_date, end_date, commitment_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        organizationWallet,
        values.name ?? 'Programme ' + id,
        values.objective ?? null,
        values.status ?? 'draft',
        values.startDate ?? null,
        values.endDate ?? null,
        values.commitmentId ?? null,
      ],
    );
  }

  it('keeps legacy-style programme inserts compatible and defaults to draft', async () => {
    const organization = await createOrganization();
    const id = 'programme-' + randomBytes(12).toString('hex');
    const result = await database().query(
      'INSERT INTO programmes (id, organization_wallet, name) VALUES ($1, $2, $3) RETURNING status',
      [id, organization, 'Legacy programme'],
    );
    expect(result.rows[0].status).toBe('draft');
  });

  it('inserts an active programme with an approved same-organization commitment', async () => {
    const organization = await createOrganization();
    const commitment = await createCommitment(organization, 'approved');
    const id = 'programme-' + randomBytes(12).toString('hex');
    await insertProgramme(id, organization, {
      objective: 'Provide emergency food support',
      status: 'active',
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      commitmentId: commitment,
    });
    const result = await database().query('SELECT status FROM programmes WHERE id = $1', [id]);
    expect(result.rows[0].status).toBe('active');
  });

  it('rejects a commitment belonging to another organization', async () => {
    const organization = await createOrganization();
    const otherOrganization = await createOrganization();
    const commitment = await createCommitment(otherOrganization, 'approved');
    await expect(
      insertProgramme('programme-cross-tenant', organization, {
        objective: 'Provide emergency food support',
        status: 'active',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        commitmentId: commitment,
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects a commitment that is not approved, allocated, or disbursed', async () => {
    const organization = await createOrganization();
    const commitment = await createCommitment(organization, 'committed');
    await expect(
      insertProgramme('programme-unapproved', organization, {
        objective: 'Provide emergency food support',
        status: 'active',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        commitmentId: commitment,
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it("rejects updating a programme to another organization's commitment", async () => {
    const organization = await createOrganization();
    const otherOrganization = await createOrganization();
    const commitment = await createCommitment(otherOrganization, 'approved');
    const id = 'programme-cross-tenant-update-' + randomBytes(12).toString('hex');
    await insertProgramme(id, organization);

    await expect(
      database().query('UPDATE programmes SET commitment_id = $2 WHERE id = $1', [id, commitment]),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects updating a programme to a committed commitment', async () => {
    const organization = await createOrganization();
    const commitment = await createCommitment(organization, 'committed');
    const id = 'programme-unapproved-update-' + randomBytes(12).toString('hex');
    await insertProgramme(id, organization);

    await expect(
      database().query('UPDATE programmes SET commitment_id = $2 WHERE id = $1', [id, commitment]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('requires objective, dates, and commitment for non-draft programmes', async () => {
    const organization = await createOrganization();
    await expect(
      insertProgramme('programme-incomplete-active', organization, { status: 'active' }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects reversed dates, a blank objective, and an invalid status', async () => {
    const organization = await createOrganization();
    await expect(
      insertProgramme('programme-reversed-dates', organization, {
        startDate: '2026-12-31',
        endDate: '2026-01-01',
      }),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      insertProgramme('programme-blank-objective', organization, { objective: '  ' }),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      insertProgramme('programme-invalid-status', organization, { status: 'paused' }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('records old programme values on update and keeps the current row readable', async () => {
    const organization = await createOrganization();
    const id = 'programme-history-' + randomBytes(12).toString('hex');
    await insertProgramme(id, organization, {
      name: 'Original name',
      objective: 'Original objective',
      startDate: '2026-01-01',
      endDate: '2026-12-31',
    });

    await database().query('UPDATE programmes SET name = $2, objective = $3 WHERE id = $1', [
      id,
      'Updated name',
      'Updated objective',
    ]);

    const history = await database().query(
      `SELECT programme_id, previous_name, previous_objective, previous_status,
              previous_start_date::text AS previous_start_date,
              previous_end_date::text AS previous_end_date, previous_commitment_id
       FROM programme_history WHERE programme_id = $1`,
      [id],
    );
    expect(history.rowCount).toBe(1);
    expect(history.rows[0]).toEqual({
      programme_id: id,
      previous_name: 'Original name',
      previous_objective: 'Original objective',
      previous_status: 'draft',
      previous_start_date: '2026-01-01',
      previous_end_date: '2026-12-31',
      previous_commitment_id: null,
    });

    const current = await database().query('SELECT name, objective FROM programmes WHERE id = $1', [
      id,
    ]);
    expect(current.rows[0]).toEqual({
      name: 'Updated name',
      objective: 'Updated objective',
    });
  });

  it('records the old draft status when activating a programme with an approved commitment', async () => {
    const organization = await createOrganization();
    const commitment = await createCommitment(organization, 'approved');
    const id = 'programme-activate-history-' + randomBytes(12).toString('hex');
    await insertProgramme(id, organization);

    await database().query(
      `UPDATE programmes
       SET objective = $2, status = 'active', start_date = $3, end_date = $4, commitment_id = $5
       WHERE id = $1`,
      [id, 'Provide emergency food support', '2026-01-01', '2026-12-31', commitment],
    );

    const history = await database().query(
      'SELECT previous_status FROM programme_history WHERE programme_id = $1',
      [id],
    );
    expect(history.rowCount).toBe(1);
    expect(history.rows[0].previous_status).toBe('draft');
  });

  it('rejects updates and deletes from programme_history', async () => {
    const organization = await createOrganization();
    const id = 'programme-immutable-history-' + randomBytes(12).toString('hex');
    await insertProgramme(id, organization);
    await database().query("UPDATE programmes SET name = 'Changed name' WHERE id = $1", [id]);
    const history = await database().query(
      'SELECT id FROM programme_history WHERE programme_id = $1',
      [id],
    );
    const historyId = history.rows[0].id;

    await expect(
      database().query('UPDATE programme_history SET previous_name = $2 WHERE id = $1', [
        historyId,
        'Tampered name',
      ]),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      database().query('DELETE FROM programme_history WHERE id = $1', [historyId]),
    ).rejects.toMatchObject({ code: '23001' });
  });
});
