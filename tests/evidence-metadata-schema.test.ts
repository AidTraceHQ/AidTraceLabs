import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../scripts/migrate.js';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('evidence metadata schema', () => {
  const schema = 'aidtrace_evidence_metadata_test_' + randomBytes(6).toString('hex');
  const organization = Keypair.random().publicKey();
  const submitter = Keypair.random().publicKey();
  const recipient = Keypair.random().publicKey();
  let owner: Pool;
  let runtime: Pool;
  let maintenance: Pool;
  let counter = 0;

  function nextId(prefix: string): string {
    counter += 1;
    return `${prefix}-${schema.slice(-6)}-${counter}`;
  }

  async function insertRecord(): Promise<string> {
    const id = nextId('rec');
    await owner.query(
      `INSERT INTO aid_records (
         id, organization_wallet, recipient_name, recipient_wallet, purpose, amount_stroops,
         asset_code, network, disbursement_date, status, created_by
       ) VALUES ($1, $2, 'Beneficiary', $3, 'Food parcels', 12500000, 'XLM', 'testnet',
                 '2026-01-15', 'unverified', $2)`,
      [id, organization, recipient],
    );
    return id;
  }

  async function insertEvidence(
    aidRecordId: string,
    overrides: Record<string, unknown> = {},
  ): Promise<string> {
    const values = {
      id: nextId('evd'),
      aid_record_id: aidRecordId,
      private_object_key: `private/evidence/${nextId('object')}`,
      sha256: 'a'.repeat(64),
      submitted_by: submitter,
      ...overrides,
    };
    const columns = Object.keys(values);
    await owner.query(
      `INSERT INTO evidence_metadata (${columns.join(', ')})
       VALUES (${columns.map((_, index) => '$' + (index + 1)).join(', ')})`,
      Object.values(values),
    );
    return values.id as string;
  }

  beforeAll(async () => {
    if (!process.env.TEST_DATABASE_URL_UNPOOLED) {
      throw new Error('TEST_DATABASE_URL_UNPOOLED is required for database integration tests.');
    }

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
    for (const wallet of [organization, submitter]) {
      await owner.query('INSERT INTO users (wallet_address) VALUES ($1)', [wallet]);
    }
    await owner.query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, 'Relief Org', 'relief org')`,
      [organization],
    );
  });

  afterAll(async () => {
    await runtime?.end();
    await owner?.end();
    await maintenance?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance?.end();
  });

  it('records the migration', async () => {
    const result = await owner.query(
      "SELECT 1 FROM schema_migrations WHERE version = '022_evidence_metadata'",
    );
    expect(result.rowCount).toBe(1);
  });

  it('stores the private key, digest, submitter, timestamp, and related record', async () => {
    const aidRecordId = await insertRecord();
    const id = await insertEvidence(aidRecordId);
    const { rows } = await owner.query('SELECT * FROM evidence_metadata WHERE id = $1', [id]);

    expect(rows[0]).toMatchObject({
      aid_record_id: aidRecordId,
      private_object_key: expect.stringMatching(/^private\/evidence\//),
      sha256: 'a'.repeat(64),
      submitted_by: submitter,
    });
    expect(rows[0].created_at).toBeInstanceOf(Date);
  });

  it.each([
    ['a short digest', 'a'.repeat(63)],
    ['a long digest', 'a'.repeat(65)],
    ['a non-hex digest', 'g' + 'a'.repeat(63)],
    ['an uppercase digest', 'A' + 'a'.repeat(63)],
  ])('rejects %s', async (_description, sha256) => {
    const aidRecordId = await insertRecord();
    await expect(insertEvidence(aidRecordId, { sha256 })).rejects.toMatchObject({ code: '23514' });
  });

  it.each([
    ['an empty key', ''],
    ['a blank key', '   '],
    ['a public URL', 'https://files.example/evidence'],
    ['an uppercase public URL', 'HTTP://files.example/evidence'],
  ])('rejects %s', async (_description, privateObjectKey) => {
    const aidRecordId = await insertRecord();
    await expect(
      insertEvidence(aidRecordId, { private_object_key: privateObjectKey }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('requires an existing related record and submitter', async () => {
    await expect(insertEvidence('missing-record')).rejects.toMatchObject({ code: '23503' });

    const aidRecordId = await insertRecord();
    await expect(
      insertEvidence(aidRecordId, { submitted_by: Keypair.random().publicKey() }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('has no public URL field and grants runtime access without update or delete', async () => {
    const columns = await owner.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'evidence_metadata'`,
      [schema],
    );
    expect(columns.rows.map(({ column_name }) => column_name).sort()).toEqual([
      'aid_record_id',
      'created_at',
      'id',
      'private_object_key',
      'sha256',
      'submitted_by',
    ]);

    const publicPrivileges = await owner.query<{ is_private: boolean }>(
      `SELECT NOT EXISTS (
         SELECT 1
         FROM pg_class AS c
         JOIN pg_namespace AS n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL aclexplode(
           COALESCE(c.relacl, acldefault('r', c.relowner))
         ) AS acl
         WHERE n.nspname = $1
           AND c.relname = 'evidence_metadata'
           AND acl.grantee = 0
       ) AS is_private`,
      [schema],
    );
    expect(publicPrivileges.rows[0].is_private).toBe(true);

    const privileges = await runtime.query<{
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
    }>(
      `SELECT has_table_privilege(current_user, 'evidence_metadata', 'SELECT') AS can_select,
              has_table_privilege(current_user, 'evidence_metadata', 'INSERT') AS can_insert,
              has_table_privilege(current_user, 'evidence_metadata', 'UPDATE') AS can_update,
              has_table_privilege(current_user, 'evidence_metadata', 'DELETE') AS can_delete`,
    );
    expect(privileges.rows[0]).toEqual({
      can_select: true,
      can_insert: true,
      can_update: false,
      can_delete: false,
    });
  });
});
