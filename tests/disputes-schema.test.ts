import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../scripts/migrate.js';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('disputes schema', () => {
  const schema = 'aidtrace_disputes_test_' + randomBytes(6).toString('hex');
  const organization = Keypair.random().publicKey();
  const opener = Keypair.random().publicKey();
  const reviewer = Keypair.random().publicKey();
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
      [id, organization, Keypair.random().publicKey()],
    );
    return id;
  }

  async function insertDispute(
    recordId: string,
    overrides: Record<string, unknown> = {},
  ): Promise<string> {
    const values = {
      id: nextId('dsp'),
      aid_record_id: recordId,
      claim_type: 'payment',
      opened_by: opener,
      reason: 'The amount does not match what the beneficiary reports.',
      ...overrides,
    };
    const columns = Object.keys(values);
    await owner.query(
      `INSERT INTO disputes (${columns.join(', ')})
       VALUES (${columns.map((_, index) => '$' + (index + 1)).join(', ')})`,
      Object.values(values),
    );
    return values.id as string;
  }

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
    for (const wallet of [organization, opener, reviewer]) {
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
      "SELECT 1 FROM schema_migrations WHERE version = '027_disputes'",
    );
    expect(result.rowCount).toBe(1);
  });

  describe('references', () => {
    it('stores a dispute that points at an existing record and opening actor', async () => {
      const recordId = await insertRecord();
      const id = await insertDispute(recordId);
      const { rows } = await owner.query('SELECT * FROM disputes WHERE id = $1', [id]);
      expect(rows[0]).toMatchObject({
        aid_record_id: recordId,
        opened_by: opener,
        claim_type: 'payment',
        state: 'open',
        state_changed_by: null,
        state_changed_at: null,
      });
      expect(rows[0].created_at).toBeInstanceOf(Date);
    });

    it('rejects a record that does not exist', async () => {
      await expect(insertDispute('rec-missing')).rejects.toMatchObject({ code: '23503' });
    });

    it('rejects an opening actor that does not exist', async () => {
      const recordId = await insertRecord();
      await expect(
        insertDispute(recordId, { opened_by: Keypair.random().publicKey() }),
      ).rejects.toMatchObject({ code: '23503' });
    });

    it('requires a record and an opening actor', async () => {
      const recordId = await insertRecord();
      await expect(insertDispute(recordId, { aid_record_id: null })).rejects.toMatchObject({
        code: '23502',
      });
      await expect(insertDispute(recordId, { opened_by: null })).rejects.toMatchObject({
        code: '23502',
      });
    });

    it('allows several disputes on the same record', async () => {
      const recordId = await insertRecord();
      await insertDispute(recordId);
      await insertDispute(recordId, { claim_type: 'delivery' });
      const { rows } = await owner.query(
        'SELECT count(*)::int AS total FROM disputes WHERE aid_record_id = $1',
        [recordId],
      );
      expect(rows[0].total).toBe(2);
    });
  });

  describe('reason and state', () => {
    it('keeps the reason as written', async () => {
      const recordId = await insertRecord();
      const reason = 'The receipt names a different recipient.';
      const id = await insertDispute(recordId, { reason });
      const { rows } = await owner.query('SELECT reason FROM disputes WHERE id = $1', [id]);
      expect(rows[0].reason).toBe(reason);
    });

    it.each([
      ['an empty reason', ''],
      ['a blank reason', '   '],
      ['a reason over 2000 characters', 'x'.repeat(2001)],
    ])('rejects %s', async (_name, reason) => {
      const recordId = await insertRecord();
      await expect(insertDispute(recordId, { reason })).rejects.toMatchObject({ code: '23514' });
    });

    it('accepts a reason of exactly 2000 characters', async () => {
      const recordId = await insertRecord();
      await expect(insertDispute(recordId, { reason: 'x'.repeat(2000) })).resolves.toBeTruthy();
    });

    it.each(['payment', 'delivery', 'evidence'])('accepts the %s claim type', async (claim) => {
      const recordId = await insertRecord();
      await expect(insertDispute(recordId, { claim_type: claim })).resolves.toBeTruthy();
    });

    it('rejects an unknown claim type', async () => {
      const recordId = await insertRecord();
      await expect(insertDispute(recordId, { claim_type: 'fraud' })).rejects.toMatchObject({
        code: '23514',
      });
    });

    it('rejects an unknown state', async () => {
      const recordId = await insertRecord();
      await expect(
        insertDispute(recordId, {
          state: 'fraudulent',
          state_changed_by: reviewer,
          state_changed_at: new Date(),
        }),
      ).rejects.toMatchObject({ code: '23514', constraint: 'disputes_state_check' });
    });

    it('rejects an open dispute that already has a state change, and the reverse', async () => {
      const recordId = await insertRecord();
      await expect(
        insertDispute(recordId, { state: 'open', state_changed_by: reviewer }),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(insertDispute(recordId, { state: 'resolved' })).rejects.toMatchObject({
        code: '23514',
      });
    });

    it('moves through every state and keeps who changed it', async () => {
      const recordId = await insertRecord();
      const id = await insertDispute(recordId);
      for (const state of ['under-review', 'resolved', 'dismissed']) {
        await owner.query(
          `UPDATE disputes
           SET state = $2, state_note = 'Checked the receipt.', state_changed_by = $3,
               state_changed_at = NOW(), updated_at = NOW()
           WHERE id = $1`,
          [id, state, reviewer],
        );
        const { rows } = await owner.query(
          'SELECT state, state_changed_by FROM disputes WHERE id = $1',
          [id],
        );
        expect(rows[0]).toEqual({ state, state_changed_by: reviewer });
      }
    });
  });

  describe('the original claim is protected', () => {
    it('leaves the linked record untouched when a dispute is opened and decided', async () => {
      const recordId = await insertRecord();
      const before = await owner.query('SELECT * FROM aid_records WHERE id = $1', [recordId]);
      const id = await insertDispute(recordId);
      await owner.query(
        `UPDATE disputes SET state = 'resolved', state_changed_by = $2, state_changed_at = NOW()
         WHERE id = $1`,
        [id, reviewer],
      );
      const after = await owner.query('SELECT * FROM aid_records WHERE id = $1', [recordId]);
      expect(after.rows).toEqual(before.rows);
    });

    it('does not let a record with a dispute be deleted or renumbered', async () => {
      const recordId = await insertRecord();
      await insertDispute(recordId);
      await expect(
        owner.query('DELETE FROM aid_records WHERE id = $1', [recordId]),
      ).rejects.toMatchObject({ code: '23503' });
      await expect(
        owner.query('UPDATE aid_records SET id = $2 WHERE id = $1', [recordId, nextId('rec')]),
      ).rejects.toMatchObject({ code: '23503' });
      const { rowCount } = await owner.query('SELECT 1 FROM aid_records WHERE id = $1', [recordId]);
      expect(rowCount).toBe(1);
    });

    it('does not let an opening actor with a dispute be deleted', async () => {
      const recordId = await insertRecord();
      const actor = Keypair.random().publicKey();
      await owner.query('INSERT INTO users (wallet_address) VALUES ($1)', [actor]);
      await insertDispute(recordId, { opened_by: actor });
      await expect(
        owner.query('DELETE FROM users WHERE wallet_address = $1', [actor]),
      ).rejects.toMatchObject({ code: '23503' });
    });

    it('does not let a dispute be deleted, even by the owner', async () => {
      const recordId = await insertRecord();
      const id = await insertDispute(recordId);
      await expect(owner.query('DELETE FROM disputes WHERE id = $1', [id])).rejects.toMatchObject({
        code: '23001',
        message: 'Disputes cannot be deleted.',
      });
      const { rowCount } = await owner.query('SELECT 1 FROM disputes WHERE id = $1', [id]);
      expect(rowCount).toBe(1);
    });

    it.each([
      ['reason', "reason = 'Changed my mind.'"],
      ['claim type', "claim_type = 'evidence'"],
      ['opening actor', `opened_by = '${reviewer}'`],
      ['creation time', "created_at = NOW() + INTERVAL '1 day'"],
    ])('does not let the original %s be rewritten', async (_name, assignment) => {
      const recordId = await insertRecord();
      const id = await insertDispute(recordId);
      await expect(
        owner.query(`UPDATE disputes SET ${assignment} WHERE id = $1`, [id]),
      ).rejects.toMatchObject({
        code: '23001',
        message: 'The original dispute cannot be changed.',
      });
    });

    it('does not let a dispute be moved to another record', async () => {
      const first = await insertRecord();
      const second = await insertRecord();
      const id = await insertDispute(first);
      await expect(
        owner.query('UPDATE disputes SET aid_record_id = $2 WHERE id = $1', [id, second]),
      ).rejects.toMatchObject({ code: '23001' });
    });
  });

  describe('application role', () => {
    it('can open a dispute and read it back', async () => {
      const recordId = await insertRecord();
      const id = nextId('dsp');
      await runtime.query(
        `INSERT INTO disputes (id, aid_record_id, claim_type, opened_by, reason)
         VALUES ($1, $2, 'payment', $3, 'The amount looks wrong.')`,
        [id, recordId, opener],
      );
      const { rows } = await runtime.query('SELECT state FROM disputes WHERE id = $1', [id]);
      expect(rows[0].state).toBe('open');
    });

    it('can change the state', async () => {
      const recordId = await insertRecord();
      const id = await insertDispute(recordId);
      await runtime.query(
        `UPDATE disputes
         SET state = 'under-review', state_changed_by = $2, state_changed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [id, reviewer],
      );
      const { rows } = await runtime.query('SELECT state FROM disputes WHERE id = $1', [id]);
      expect(rows[0].state).toBe('under-review');
    });

    it('cannot delete a dispute or rewrite the original fields', async () => {
      const recordId = await insertRecord();
      const id = await insertDispute(recordId);
      await expect(runtime.query('DELETE FROM disputes WHERE id = $1', [id])).rejects.toMatchObject(
        {
          code: '42501',
        },
      );
      await expect(
        runtime.query("UPDATE disputes SET reason = 'Changed my mind.' WHERE id = $1", [id]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        runtime.query('UPDATE disputes SET aid_record_id = $2 WHERE id = $1', [id, recordId]),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });
});
