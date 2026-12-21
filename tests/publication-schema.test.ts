import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../scripts/migrate.js';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('programme publication schema', () => {
  const schema = 'aidtrace_publication_test_' + randomBytes(6).toString('hex');
  const organization = Keypair.random().publicKey();
  const actor = Keypair.random().publicKey();
  let programmeCounter = 0;
  let owner: Pool;
  let runtime: Pool;
  let maintenance: Pool;

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: process.env.TEST_DATABASE_URL_UNPOOLED });
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    await maintenance.query(`GRANT USAGE ON SCHEMA ${schema} TO aidtrace_runtime`);
    owner = new Pool({
      connectionString: process.env.TEST_DATABASE_URL_UNPOOLED,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    runtime = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    await runMigrations(owner);
    await owner.query('INSERT INTO users (wallet_address) VALUES ($1), ($2)', [
      organization,
      actor,
    ]);
    await owner.query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, 'Relief Org', 'relief org')`,
      [organization],
    );
  });

  async function createProgramme(): Promise<string> {
    programmeCounter += 1;
    const id = `programme-private-${programmeCounter}`;
    await owner.query(
      'INSERT INTO programmes (id, organization_wallet, name) VALUES ($1, $2, $3)',
      [id, organization, 'Private programme'],
    );
    return id;
  }

  afterAll(async () => {
    await runtime?.end();
    await owner?.end();
    await maintenance?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance?.end();
  });

  it('records the migration and keeps programmes private until an explicit publish event', async () => {
    const programmeId = await createProgramme();
    const migration = await owner.query(
      "SELECT 1 FROM schema_migrations WHERE version = '031_programme_publications'",
    );
    const events = await runtime.query(
      `SELECT version, state, selected_version, changed_by, changed_at
       FROM programme_publication_events WHERE programme_id = $1`,
      [programmeId],
    );

    expect(migration.rowCount).toBe(1);
    expect(events.rows).toEqual([]);
  });

  it('records the actor, selected version, and append-only withdrawal history', async () => {
    const programmeId = await createProgramme();
    await runtime.query(
      `INSERT INTO programme_publication_events
         (programme_id, version, state, selected_version, changed_by)
       VALUES ($1, 1, 'published', 4, $2), ($1, 2, 'withdrawn', 4, $2)`,
      [programmeId, actor],
    );

    const { rows } = await runtime.query(
      `SELECT version, state, selected_version, changed_by, changed_at
       FROM programme_publication_events
       WHERE programme_id = $1 ORDER BY version`,
      [programmeId],
    );
    expect(rows).toMatchObject([
      { version: 1, state: 'published', selected_version: 4, changed_by: actor },
      { version: 2, state: 'withdrawn', selected_version: 4, changed_by: actor },
    ]);
    expect(rows[0].changed_at).toBeInstanceOf(Date);
    expect(rows[1].changed_at).toBeInstanceOf(Date);
  });

  it('rejects invalid publication transitions and withdrawal of unpublished programmes', async () => {
    const unpublishedProgrammeId = await createProgramme();
    await expect(
      runtime.query(
        `INSERT INTO programme_publication_events
           (programme_id, version, state, selected_version, changed_by)
         VALUES ($1, 1, 'withdrawn', 1, $2)`,
        [unpublishedProgrammeId, actor],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const publishedProgrammeId = await createProgramme();
    await runtime.query(
      `INSERT INTO programme_publication_events
         (programme_id, version, state, selected_version, changed_by)
       VALUES ($1, 1, 'published', 1, $2)`,
      [publishedProgrammeId, actor],
    );
    await expect(
      runtime.query(
        `INSERT INTO programme_publication_events
           (programme_id, version, state, selected_version, changed_by)
           VALUES ($1, 3, 'withdrawn', 1, $2)`,
        [publishedProgrammeId, actor],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      runtime.query(
        `INSERT INTO programme_publication_events
           (programme_id, version, state, selected_version, changed_by)
           VALUES ($1, 2, 'withdrawn', 2, $2)`,
        [publishedProgrammeId, actor],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('stores no beneficiary or evidence fields and denies rewriting publication history', async () => {
    const programmeId = await createProgramme();
    const columns = await owner.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'programme_publication_events'`,
      [schema],
    );
    const names = columns.rows.map(({ column_name }) => column_name);

    expect(names.sort()).toEqual(
      ['programme_id', 'version', 'state', 'selected_version', 'changed_by', 'changed_at'].sort(),
    );
    await runtime.query(
      `INSERT INTO programme_publication_events
         (programme_id, version, state, selected_version, changed_by)
       VALUES ($1, 1, 'published', 1, $2)`,
      [programmeId, actor],
    );
    await expect(
      runtime.query(
        `UPDATE programme_publication_events SET state = 'withdrawn'
         WHERE programme_id = $1`,
        [programmeId],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      runtime.query('DELETE FROM programme_publication_events WHERE programme_id = $1', [
        programmeId,
      ]),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
