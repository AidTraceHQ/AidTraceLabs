import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../scripts/migrate.js';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('AidTrace PostgreSQL domain integrity', () => {
  const schema = 'aidtrace_domain_integrity_' + randomBytes(6).toString('hex');
  const connectionString = process.env.TEST_DATABASE_URL_UNPOOLED;
  let database: Pool | undefined;
  let maintenance: Pool | undefined;

  beforeAll(async () => {
    if (!connectionString) {
      throw new Error('TEST_DATABASE_URL_UNPOOLED is required for database integrity tests.');
    }
    maintenance = new Pool({ connectionString });
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    database = new Pool({
      connectionString,
      options: `-c search_path=${schema}`,
      max: 3,
    });
    await runMigrations(database);
  });

  afterAll(async () => {
    await database?.end();
    if (maintenance) {
      await maintenance.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await maintenance.end();
    }
  });

  function db(): Pool {
    if (!database) throw new Error('Integrity test database is not initialized.');
    return database;
  }

  async function createOrganization() {
    const organization = 'org-' + randomUUID();
    const creator = 'wallet-' + randomUUID();
    await db().query('INSERT INTO users (wallet_address) VALUES ($1), ($2)', [
      organization,
      creator,
    ]);
    await db().query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, $2, $3)`,
      [organization, 'Test organization', 'org-' + randomUUID()],
    );
    return { organization, creator };
  }

  async function insertRecord(
    id: string,
    organization: string,
    creator: string,
    amountStroops: string,
    txHash: string | null = null,
  ) {
    return db().query(
      `INSERT INTO aid_records
         (id, organization_wallet, recipient_name, recipient_wallet, purpose, amount_stroops,
          asset_code, network, tx_hash, disbursement_date, status, created_by)
       VALUES ($1, $2, 'Test beneficiary', 'beneficiary-test', 'Integrity test', $3,
               'XLM', 'testnet', $4, '2026-01-01', 'pending', $5)`,
      [id, organization, amountStroops, txHash, creator],
    );
  }

  it('rejects records and verification results with missing tenant references', async () => {
    const { creator } = await createOrganization();
    await expect(
      insertRecord('missing-org-' + randomUUID(), 'missing-org-' + randomUUID(), creator, '1'),
    ).rejects.toMatchObject({ code: '23503' });

    await expect(
      db().query(
        `INSERT INTO verification_results (id, aid_record_id, status)
         VALUES ($1, $2, 'pending')`,
        ['missing-record-' + randomUUID(), 'missing-record-' + randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('stores exact integer stroops and rejects non-positive amounts', async () => {
    const { organization, creator } = await createOrganization();
    const expectedStroops = '9007199254740993';
    const recordId = 'exact-amount-' + randomUUID();
    await insertRecord(recordId, organization, creator, expectedStroops);

    const amount = await db().query<{ amount_stroops: string }>(
      'SELECT amount_stroops::text FROM aid_records WHERE id = $1',
      [recordId],
    );
    expect(amount.rows[0]?.amount_stroops).toBe(expectedStroops);

    await expect(
      insertRecord('zero-amount-' + randomUUID(), organization, creator, '0'),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('allows only one concurrent record to claim a network transaction hash', async () => {
    const { organization, creator } = await createOrganization();
    const hash = randomBytes(32).toString('hex');
    const inserts = await Promise.allSettled([
      insertRecord('hash-a-' + randomUUID(), organization, creator, '1', hash),
      insertRecord('hash-b-' + randomUUID(), organization, creator, '1', hash),
    ]);

    expect(inserts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = inserts.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: '23505' });
  });

  it('requires void correction fields to be written together', async () => {
    const { organization, creator } = await createOrganization();
    await expect(
      db().query(
        `INSERT INTO aid_records
           (id, organization_wallet, recipient_name, recipient_wallet, purpose, amount_stroops,
            asset_code, network, disbursement_date, status, created_by, void_reason)
         VALUES ($1, $2, 'Test beneficiary', 'beneficiary-test', 'Integrity test', 1,
                 'XLM', 'testnet', '2026-01-01', 'voided', $3, 'Correction without actor or time')`,
        ['partial-void-' + randomUUID(), organization, creator],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
