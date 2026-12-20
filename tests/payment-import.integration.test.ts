import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';
import { MAX_PAYMENT_IMPORT_BYTES, MAX_PAYMENT_IMPORT_ROWS } from '../server/payment-import.js';

// End-to-end CSV import checks against the dedicated test database (TEST_DATABASE_URL, which
// tests/setup.ts refuses to point at production). Every test signs in a fresh random
// organization wallet, so it only ever reads and writes rows it created itself.

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const origin = 'http://localhost:5173';

type WalletSession = { address: string; cookie: string; csrfToken: string };

/**
 * Loads a CSV fixture with every transaction hash swapped for a fresh random one (the same
 * hash always maps to the same replacement, keeping its letter case). aid_records has a
 * global UNIQUE (network, tx_hash), so fixed hashes would collide across runs and with other
 * test files sharing the database.
 */
function loadFixture(name: string): string {
  const replacements = new Map<string, string>();
  return readFileSync(new URL('./' + name, import.meta.url), 'utf8').replace(
    /\b[0-9a-fA-F]{64}\b/g,
    (hash) => {
      const key = hash.toLowerCase();
      if (!replacements.has(key)) replacements.set(key, randomBytes(32).toString('hex'));
      const replacement = replacements.get(key)!;
      return hash === hash.toUpperCase() ? replacement.toUpperCase() : replacement;
    },
  );
}

function csvLines(csv: string): string[] {
  return csv.trimEnd().split('\n');
}

/** Drops the named columns from the header and every row of a fixture without quoted commas. */
function withoutColumns(csv: string, columns: string[]): string {
  const [header, ...rows] = csvLines(csv);
  const names = header!.split(',');
  const keep = names.map((name) => !columns.includes(name));
  const filter = (line: string) =>
    line
      .split(',')
      .filter((_, index) => keep[index])
      .join(',');
  return [filter(header!), ...rows.map(filter)].join('\n');
}

integration('payment CSV import against PostgreSQL', () => {
  const wallets = new Set<string>();

  async function login(): Promise<WalletSession> {
    const wallet = Keypair.random();
    const address = wallet.publicKey();
    wallets.add(address);
    await pool.query('INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT DO NOTHING', [
      address,
    ]);
    await pool.query(
      `INSERT INTO wallet_roles (wallet_address, role, updated_by)
       VALUES ($1, 'organization', $1)
       ON CONFLICT (wallet_address) DO UPDATE SET role = 'organization'`,
      [address],
    );

    const challenge = await request(app)
      .post('/api/auth/challenge')
      .set('Origin', origin)
      .send({ address, network: 'testnet' });
    expect(challenge.status).toBe(200);
    const digest = createHash('sha256')
      .update('Stellar Signed Message:\n')
      .update(challenge.body.message as string)
      .digest();
    const verified = await request(app)
      .post('/api/auth/verify')
      .set('Origin', origin)
      .send({
        challengeId: challenge.body.challengeId,
        address,
        network: 'testnet',
        signature: Buffer.from(wallet.sign(digest)).toString('base64'),
      });
    expect(verified.status).toBe(200);
    const token = /aidtrace_session=([^;]+)/.exec(String(verified.headers['set-cookie']))![1];
    return {
      address,
      cookie: 'aidtrace_session=' + token,
      csrfToken: verified.body.session.csrfToken as string,
    };
  }

  function preview(session: WalletSession, csv: string) {
    return request(app)
      .post('/api/payment-imports/preview')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, csv });
  }

  function commit(session: WalletSession, body: Record<string, unknown>) {
    return request(app)
      .post('/api/payment-imports/commit')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, ...body });
  }

  async function storedRecords(organization: string) {
    const { rows } = await pool.query<{
      id: string;
      status: string;
      amount_stroops: string;
      asset_code: string;
      asset_issuer: string | null;
      network: string;
      tx_hash: string | null;
      recipient_consent: boolean;
      created_by: string;
    }>(
      `SELECT id, status, amount_stroops::text AS amount_stroops, asset_code, asset_issuer,
              network, tx_hash, recipient_consent, created_by
       FROM aid_records
       WHERE organization_wallet = $1
       ORDER BY disbursement_date, id`,
      [organization],
    );
    return rows;
  }

  async function storedImports(organization: string) {
    const { rows } = await pool.query<{ id: string; idempotency_key: string; row_count: number }>(
      `SELECT id, idempotency_key, row_count FROM payment_imports
       WHERE organization_wallet = $1`,
      [organization],
    );
    return rows;
  }

  async function auditActions(actor: string) {
    const { rows } = await pool.query<{ action: string }>(
      `SELECT action FROM audit_events
       WHERE actor_wallet = $1 AND action IN ('record_created', 'payment_import_committed')`,
      [actor],
    );
    return rows.map((row) => row.action).sort();
  }

  async function expectNothingWritten(organization: string) {
    expect(await storedRecords(organization)).toEqual([]);
    expect(await storedImports(organization)).toEqual([]);
    expect(await auditActions(organization)).toEqual([]);
  }

  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('Payment import must not call Horizon or execute payments.');
      }),
    );
  });

  afterEach(() => {
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    const addresses = [...wallets];
    const maintenance = new Pool({ connectionString: process.env.DATABASE_URL_UNPOOLED });
    try {
      if (addresses.length) {
        await maintenance.query(
          `DELETE FROM audit_events
           WHERE actor_wallet = ANY($1::text[]) OR subject_wallet = ANY($1::text[])`,
          [addresses],
        );
        await maintenance.query(
          `DELETE FROM verification_results
           WHERE aid_record_id IN (
             SELECT id FROM aid_records WHERE organization_wallet = ANY($1::text[]))`,
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM payment_imports WHERE organization_wallet = ANY($1::text[])',
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM aid_records WHERE organization_wallet = ANY($1::text[])',
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM organizations WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
        await maintenance.query('DELETE FROM wallet_roles WHERE wallet_address = ANY($1::text[])', [
          addresses,
        ]);
        await maintenance.query('DELETE FROM sessions WHERE wallet_address = ANY($1::text[])', [
          addresses,
        ]);
        await maintenance.query('DELETE FROM challenges WHERE wallet_address = ANY($1::text[])', [
          addresses,
        ]);
        await maintenance.query('DELETE FROM users WHERE wallet_address = ANY($1::text[])', [
          addresses,
        ]);
      }
    } finally {
      await maintenance.end();
      await pool.end();
    }
  });

  it('commits the valid fixture once, as unverified records, after a write-free preview', async () => {
    const session = await login();
    const csv = loadFixture('payment-import-valid.csv');

    const previewed = await preview(session, csv);
    expect(previewed.status).toBe(200);
    expect(previewed.body).toMatchObject({
      valid: true,
      rowCount: 4,
      validRowCount: 4,
      invalidRowCount: 0,
      errors: [],
    });
    await expectNothingWritten(session.address);

    const committed = await commit(session, { csv, retryKey: 'valid-fixture' });
    expect(committed.status).toBe(201);
    expect(committed.body.import).toMatchObject({
      organizationWallet: session.address,
      idempotencyKey: 'valid-fixture',
      rowCount: 4,
    });

    const records = await storedRecords(session.address);
    expect(records.map((record) => record.id).sort()).toEqual(
      [...(committed.body.import.recordIds as string[])].sort(),
    );
    // Imported rows stay unverified even with a transaction hash; a manually created record
    // with a hash would start as 'pending' and be queued for Horizon verification.
    expect(records.map((record) => record.status)).toEqual([
      'unverified',
      'unverified',
      'unverified',
      'unverified',
    ]);
    expect(
      records.map(({ amount_stroops, asset_code, tx_hash, recipient_consent }) => ({
        amount_stroops,
        asset_code,
        hasHash: tx_hash !== null,
        recipient_consent,
      })),
    ).toEqual([
      { amount_stroops: '250000000', asset_code: 'XLM', hasHash: true, recipient_consent: true },
      { amount_stroops: '125000000', asset_code: 'XLM', hasHash: true, recipient_consent: false },
      { amount_stroops: '400000000', asset_code: 'USDC', hasHash: true, recipient_consent: true },
      { amount_stroops: '1', asset_code: 'XLM', hasHash: false, recipient_consent: false },
    ]);
    expect(records[2]!.asset_issuer).toBe(
      'GAZNNBA237RBOXFGDWBVAQLOF4DEASWQCWF2IVE57TW6SQCX6RNLL4EG',
    );
    expect(records.every((record) => record.created_by === session.address)).toBe(true);

    const verification = await pool.query(
      'SELECT 1 FROM verification_results WHERE aid_record_id = ANY($1::text[])',
      [records.map((record) => record.id)],
    );
    expect(verification.rowCount).toBe(0);
    expect(await storedImports(session.address)).toEqual([
      expect.objectContaining({ idempotency_key: 'valid-fixture', row_count: 4 }),
    ]);
    expect(await auditActions(session.address)).toEqual([
      'payment_import_committed',
      'record_created',
      'record_created',
      'record_created',
      'record_created',
    ]);
  });

  it('replays a retry instead of duplicating rows, including two concurrent submits', async () => {
    const session = await login();
    const csv = loadFixture('payment-import-valid.csv');

    const [first, second] = await Promise.all([
      commit(session, { csv, retryKey: 'concurrent-retry' }),
      commit(session, { csv, retryKey: 'concurrent-retry' }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    const created = first.status === 201 ? first : second;
    const replayed = first.status === 201 ? second : first;
    expect(replayed.body.idempotentReplay).toBe(true);
    expect(replayed.body.import).toEqual(created.body.import);

    const retried = await commit(session, { csv, retryKey: 'concurrent-retry' });
    expect(retried.status).toBe(200);
    expect(retried.body.idempotentReplay).toBe(true);
    expect(retried.body.import.id).toBe(created.body.import.id);

    expect(await storedRecords(session.address)).toHaveLength(4);
    expect(await storedImports(session.address)).toHaveLength(1);
    expect(await auditActions(session.address)).toHaveLength(5);
  });

  it('refuses a reused retry key with a different payload, or a new key for the same rows', async () => {
    const session = await login();
    const csv = loadFixture('payment-import-valid.csv');
    expect((await commit(session, { csv, retryKey: 'first-key' })).status).toBe(201);

    // A different but otherwise valid file (fresh hash) under the same retry key.
    const [header, firstRow] = csvLines(csv);
    const changedRow = firstRow!.replace(/\b[0-9a-f]{64}\b/, randomBytes(32).toString('hex'));
    const changed = await commit(session, {
      csv: [header, changedRow].join('\n'),
      retryKey: 'first-key',
    });
    expect(changed.status).toBe(409);

    const newKey = await commit(session, { csv, retryKey: 'second-key' });
    expect(newKey.status).toBe(400);
    expect(newKey.body.errors).toEqual(
      expect.arrayContaining([expect.stringContaining('already exist')]),
    );

    expect(await storedRecords(session.address)).toHaveLength(4);
    expect(await storedImports(session.address)).toEqual([
      expect.objectContaining({ idempotency_key: 'first-key' }),
    ]);
  });

  it('reports every invalid fixture row and imports nothing, not even the valid row', async () => {
    const session = await login();
    const csv = loadFixture('payment-import-invalid.csv');

    const previewed = await preview(session, csv);
    expect(previewed.status).toBe(200);
    expect(previewed.body).toMatchObject({
      valid: false,
      rowCount: 10,
      validRowCount: 1,
      invalidRowCount: 9,
    });
    const rows = previewed.body.rows as Array<{
      rowNumber: number;
      valid: boolean;
      errors: string[];
    }>;
    expect(rows.find((row) => row.valid)?.rowNumber).toBe(2);
    const errorsByRow = new Map(rows.map((row) => [row.rowNumber, row.errors.join(' ')]));
    // Negative, non-numeric, zero and over-precise amounts; bad address and network.
    for (const rowNumber of [3, 4, 5, 6, 8, 9]) {
      expect(errorsByRow.get(rowNumber)).toContain('Invalid record');
    }
    expect(errorsByRow.get(7)).toContain('Duplicate network/reference row in CSV');
    expect(errorsByRow.get(7)).toContain('row 2');
    expect(errorsByRow.get(10)).toContain('recipientConsent must be true or false');
    expect(errorsByRow.get(11)).toContain('Row has 5 columns; expected 11.');

    const fromCsv = await commit(session, { csv, retryKey: 'invalid-csv' });
    expect(fromCsv.status).toBe(400);
    expect(fromCsv.body.errors).toHaveLength(previewed.body.errors.length);

    const fromPreview = await commit(session, {
      preview: previewed.body,
      retryKey: 'invalid-preview',
    });
    expect(fromPreview.status).toBe(400);

    await expectNothingWritten(session.address);
  });

  it('rejects files with missing required columns', async () => {
    const session = await login();
    const valid = loadFixture('payment-import-valid.csv');
    // The valid fixture's second row quotes commas, so trim to rows without quotes first.
    const plain = csvLines(valid)
      .filter((line) => !line.includes('"'))
      .join('\n');

    const noAmount = withoutColumns(plain, ['amount']);
    const previewed = await preview(session, noAmount);
    expect(previewed.status).toBe(400);
    expect(previewed.body.error).toBe('Missing required CSV column(s): amount.');

    const noAddressOrDate = withoutColumns(plain, ['recipientAddress', 'date']);
    const committed = await commit(session, { csv: noAddressOrDate, retryKey: 'missing-cols' });
    expect(committed.status).toBe(400);
    expect(committed.body.error).toBe('Missing required CSV column(s): recipientAddress, date.');

    // Optional columns may be left out entirely.
    const optionalOnly = await preview(
      session,
      withoutColumns(plain, ['note', 'recipientConsent']),
    );
    expect(optionalOnly.status).toBe(200);
    expect(optionalOnly.body.valid).toBe(true);

    await expectNothingWritten(session.address);
  });

  it('rejects oversized files and too many rows, and accepts the row limit itself', async () => {
    const session = await login();
    const [header, , , , smallest] = csvLines(loadFixture('payment-import-valid.csv'));

    const oversized = header + '\n' + 'x'.repeat(MAX_PAYMENT_IMPORT_BYTES);
    expect(Buffer.byteLength(oversized)).toBeGreaterThan(MAX_PAYMENT_IMPORT_BYTES);
    expect((await preview(session, oversized)).status).toBe(413);
    expect((await commit(session, { csv: oversized, retryKey: 'oversized' })).status).toBe(413);

    // The fixture row has no transaction hash, so repeating it is not a duplicate.
    const rows = (count: number) => [header, ...Array.from({ length: count }, () => smallest)];
    const atLimit = rows(MAX_PAYMENT_IMPORT_ROWS).join('\n');
    expect(Buffer.byteLength(atLimit)).toBeLessThanOrEqual(MAX_PAYMENT_IMPORT_BYTES);
    const limitPreview = await preview(session, atLimit);
    expect(limitPreview.status).toBe(200);
    expect(limitPreview.body).toMatchObject({ valid: true, rowCount: MAX_PAYMENT_IMPORT_ROWS });

    const overLimit = rows(MAX_PAYMENT_IMPORT_ROWS + 1).join('\n');
    const tooMany = await commit(session, { csv: overLimit, retryKey: 'too-many' });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error).toBe(
      'CSV contains more than ' + MAX_PAYMENT_IMPORT_ROWS + ' data rows.',
    );

    await expectNothingWritten(session.address);
  });

  it('blocks a new file that repeats an already imported transaction hash', async () => {
    const session = await login();
    const csv = loadFixture('payment-import-valid.csv');
    expect((await commit(session, { csv, retryKey: 'original' })).status).toBe(201);

    const [header, firstRow] = csvLines(csv);
    const fresh = firstRow!.replace(/\b[0-9a-f]{64}\b/, randomBytes(32).toString('hex'));
    const mixed = [header, fresh, firstRow].join('\n');

    const previewed = await preview(session, mixed);
    expect(previewed.body.valid).toBe(false);
    expect(previewed.body.errors).toEqual([
      expect.objectContaining({ rowNumber: 3, message: expect.stringContaining('already exists') }),
    ]);

    const committed = await commit(session, { csv: mixed, retryKey: 'mixed' });
    expect(committed.status).toBe(400);
    expect(await storedRecords(session.address)).toHaveLength(4);
    expect(await storedImports(session.address)).toHaveLength(1);
  });

  it('rolls back the whole import when the database rejects a later row', async () => {
    // Organization A already holds a transaction hash. Organization B's duplicate check is
    // scoped to its own records, so its preview passes; the global UNIQUE (network, tx_hash)
    // constraint then fails on B's second insert, after the first row was already written
    // inside the transaction.
    const organizationA = await login();
    const organizationB = await login();
    const csv = loadFixture('payment-import-valid.csv');
    expect((await commit(organizationA, { csv, retryKey: 'org-a' })).status).toBe(201);

    const [header, firstRow] = csvLines(csv);
    const fresh = firstRow!.replace(/\b[0-9a-f]{64}\b/, randomBytes(32).toString('hex'));
    const collides = [header, fresh, firstRow].join('\n');

    const previewed = await preview(organizationB, collides);
    expect(previewed.status).toBe(200);
    expect(previewed.body.valid).toBe(true);

    const committed = await commit(organizationB, { csv: collides, retryKey: 'org-b' });
    expect(committed.status).toBe(409);
    expect(committed.body.error).toBe(
      'A record already exists for this network and transaction hash.',
    );

    await expectNothingWritten(organizationB.address);
    const freshHash = /\b[0-9a-f]{64}\b/.exec(fresh)![0];
    const leaked = await pool.query('SELECT 1 FROM aid_records WHERE tx_hash = $1', [freshHash]);
    expect(leaked.rowCount).toBe(0);
    expect(await storedRecords(organizationA.address)).toHaveLength(4);
  });
});
