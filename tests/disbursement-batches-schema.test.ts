import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const integrationDatabaseUrl = process.env.TEST_DATABASE_URL_UNPOOLED;
const schema = 'aidtrace_disbursement_batches_' + randomBytes(6).toString('hex');

integration('disbursement batch schema constraints', () => {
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

    const initialSchema = await readFile(
      new URL('../migrations/001_initial_schema.sql', import.meta.url),
      'utf8',
    );
    const batchMigration = await readFile(
      new URL('../migrations/018_disbursement_batches.sql', import.meta.url),
      'utf8',
    );
    await pool.query(initialSchema);
    await pool.query(batchMigration);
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

  async function createProgramme(organizationWallet: string): Promise<string> {
    const id = 'programme-' + randomBytes(12).toString('hex');
    await database().query(
      'INSERT INTO programmes (id, organization_wallet, name) VALUES ($1, $2, $3)',
      [id, organizationWallet, 'Programme ' + id],
    );
    return id;
  }

  async function createBatch(
    organizationWallet: string,
    programmeId: string,
    network = 'testnet',
  ): Promise<string> {
    const id = 'batch-' + randomBytes(12).toString('hex');
    await database().query(
      `INSERT INTO disbursement_batches
         (id, organization_wallet, programme_id, reference, batch_date, network)
       VALUES ($1, $2, $3, $4, CURRENT_DATE, $5)`,
      [id, organizationWallet, programmeId, 'ref-' + id, network],
    );
    return id;
  }

  async function createRecord(
    organizationWallet: string,
    options: {
      amountStroops?: string;
      assetCode?: string;
      assetIssuer?: string | null;
      network?: string;
      txHash?: string | null;
    } = {},
  ): Promise<string> {
    const id = 'record-' + randomBytes(12).toString('hex');
    await database().query(
      `INSERT INTO aid_records
         (id, organization_wallet, recipient_name, recipient_wallet, purpose, amount_stroops,
          asset_code, asset_issuer, network, tx_hash, disbursement_date, status, created_by)
       VALUES ($1, $2, 'Test recipient', $3, 'Test assistance', $4, $5, $6, $7, $8,
               CURRENT_DATE, 'pending', $2)`,
      [
        id,
        organizationWallet,
        'recipient-' + randomBytes(12).toString('hex'),
        options.amountStroops ?? '1000',
        options.assetCode ?? 'USDC',
        options.assetIssuer === undefined ? 'issuer-test' : options.assetIssuer,
        options.network ?? 'testnet',
        options.txHash ?? null,
      ],
    );
    return id;
  }

  async function linkRecord(batchId: string, recordId: string, organizationWallet: string) {
    await database().query(
      `INSERT INTO disbursement_batch_records
         (batch_id, aid_record_id, organization_wallet, network)
       VALUES ($1, $2, $3, 'testnet')`,
      [batchId, recordId, organizationWallet],
    );
  }

  it('requires a valid programme, reference, date, and batch state', async () => {
    const db = database();
    const organization = await createOrganization();
    const programme = await createProgramme(organization);
    const batchId = 'batch-' + randomBytes(12).toString('hex');

    await expect(
      db.query(
        `INSERT INTO disbursement_batches
           (id, organization_wallet, programme_id, reference, batch_date, network, state)
         VALUES ($1, $2, $3, ' ', CURRENT_DATE, 'testnet', 'draft')`,
        [batchId, organization, programme],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      db.query(
        `INSERT INTO disbursement_batches
           (id, organization_wallet, programme_id, reference, batch_date, network, state)
         VALUES ($1, $2, $3, NULL, CURRENT_DATE, 'testnet', 'draft')`,
        [batchId, organization, programme],
      ),
    ).rejects.toMatchObject({ code: '23502' });

    await expect(
      db.query(
        `INSERT INTO disbursement_batches
           (id, organization_wallet, programme_id, reference, batch_date, network, state)
         VALUES ($1, $2, $3, 'ref-valid', NULL, 'testnet', 'draft')`,
        [batchId, organization, programme],
      ),
    ).rejects.toMatchObject({ code: '23502' });

    await expect(
      db.query(
        `INSERT INTO disbursement_batches
           (id, organization_wallet, programme_id, reference, batch_date, network, state)
         VALUES ($1, $2, $3, 'ref-valid', CURRENT_DATE, 'testnet', NULL)`,
        [batchId, organization, programme],
      ),
    ).rejects.toMatchObject({ code: '23502' });

    await expect(
      db.query(
        `INSERT INTO disbursement_batches
           (id, organization_wallet, programme_id, reference, batch_date, network, state)
         VALUES ($1, $2, $3, 'ref-valid', CURRENT_DATE, 'testnet', 'released')`,
        [batchId, organization, programme],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      db.query(
        `INSERT INTO disbursement_batches
           (id, organization_wallet, programme_id, reference, batch_date, network)
         VALUES ($1, $2, $3, 'ref-valid', CURRENT_DATE, 'testnet')`,
        [batchId, organization, 'missing-programme'],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('prevents batches and linked records from crossing organizations', async () => {
    const organizationA = await createOrganization();
    const organizationB = await createOrganization();
    const programmeA = await createProgramme(organizationA);

    await expect(
      database().query(
        `INSERT INTO disbursement_batches
           (id, organization_wallet, programme_id, reference, batch_date, network)
         VALUES ($1, $2, $3, 'cross-tenant', CURRENT_DATE, 'testnet')`,
        ['batch-' + randomBytes(12).toString('hex'), organizationB, programmeA],
      ),
    ).rejects.toMatchObject({ code: '23503' });

    const batchA = await createBatch(organizationA, programmeA);
    const recordB = await createRecord(organizationB);
    await expect(linkRecord(batchA, recordB, organizationA)).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('requires records linked to a batch to use its selected network', async () => {
    const organization = await createOrganization();
    const programme = await createProgramme(organization);
    const batch = await createBatch(organization, programme, 'testnet');
    const mainnetRecord = await createRecord(organization, { network: 'mainnet' });

    await expect(linkRecord(batch, mainnetRecord, organization)).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('derives batch totals from linked records without verifying hash-bearing records', async () => {
    const organization = await createOrganization();
    const programme = await createProgramme(organization);
    const batch = await createBatch(organization, programme);
    const firstRecord = await createRecord(organization, { amountStroops: '1000' });
    const secondRecord = await createRecord(organization, { amountStroops: '2500' });
    const hashBearingRecord = await createRecord(organization, {
      txHash: 'a'.repeat(64),
      amountStroops: '7000',
      assetCode: 'XLM',
      assetIssuer: null,
    });

    await linkRecord(batch, firstRecord, organization);
    await linkRecord(batch, secondRecord, organization);
    await linkRecord(batch, hashBearingRecord, organization);

    const totals = await database().query<{
      asset_code: string;
      total_amount_stroops: string;
      record_count: string;
    }>(
      `SELECT asset_code, total_amount_stroops::text, record_count::text
       FROM disbursement_batch_totals
       WHERE batch_id = $1
       ORDER BY asset_code`,
      [batch],
    );
    expect(totals.rows).toEqual([
      { asset_code: 'USDC', total_amount_stroops: '3500', record_count: '2' },
      { asset_code: 'XLM', total_amount_stroops: '7000', record_count: '1' },
    ]);

    const hashOnlyStatus = await database().query<{ status: string; verification_count: string }>(
      `SELECT linked_record.status,
              (SELECT COUNT(*)::text FROM verification_results result
               WHERE result.aid_record_id = linked_record.id) AS verification_count
       FROM aid_records linked_record
       WHERE linked_record.id = $1`,
      [hashBearingRecord],
    );
    expect(hashOnlyStatus.rows[0]).toEqual({ status: 'pending', verification_count: '0' });
  });
});
