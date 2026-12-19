import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';

const origin = 'http://localhost:5173';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('Payment batch and allocation links', () => {
  const wallets = new Set<string>();
  const recordIds = new Set<string>();
  const batchIds = new Set<string>();
  const allocationIds = new Set<string>();
  let admin: Keypair;
  let adminSession: { cookie: string; csrfToken: string };
  let organizationA: Keypair;
  let organizationB: Keypair;

  afterEach(() => vi.unstubAllGlobals());

  async function login(wallet: Keypair) {
    const address = wallet.publicKey();
    wallets.add(address);
    const challenge = await request(app)
      .post('/api/auth/challenge')
      .set('Origin', origin)
      .send({ address, network: 'testnet' });
    expect(challenge.status).toBe(200);

    const { createHash } = await import('node:crypto');
    const digest = createHash('sha256')
      .update('Stellar Signed Message:\n')
      .update(challenge.body.message)
      .digest();
    const signature = Buffer.from(wallet.sign(digest)).toString('base64');
    const verified = await request(app).post('/api/auth/verify').set('Origin', origin).send({
      challengeId: challenge.body.challengeId,
      address,
      network: 'testnet',
      signature,
    });
    expect(verified.status).toBe(200);
    const cookieHeader = verified.headers['set-cookie'];
    const cookieLine = Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader;
    const cookie = cookieLine?.split(';')[0];
    if (!cookie) throw new Error('Authentication response did not set a session cookie.');
    return {
      address,
      cookie,
      csrfToken: verified.body.session.csrfToken,
    };
  }

  async function assignRole(
    session: { cookie: string; csrfToken: string },
    wallet: Keypair,
    role: 'organization' | 'beneficiary' | 'donor' | 'admin',
  ) {
    wallets.add(wallet.publicKey());
    const result = await request(app)
      .post('/api/admin/roles')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, address: wallet.publicKey(), role });
    expect(result.status).toBe(200);
  }

  function stubMatchingPayment(organization: Keypair, recipient: Keypair) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/operations')) {
          return new Response(
            JSON.stringify({
              _embedded: {
                records: [
                  {
                    type: 'payment',
                    from: organization.publicKey(),
                    to: recipient.publicKey(),
                    amount: '1.25',
                    asset_type: 'native',
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            successful: true,
            source_account: organization.publicKey(),
            ledger: 7,
            created_at: '2026-01-15T00:00:00Z',
          }),
          { status: 200 },
        );
      }),
    );
  }

  async function createRecord(
    session: { cookie: string; csrfToken: string },
    recipient: Keypair,
    purpose: string,
    options: { txHash?: string; batchId?: string; allocationId?: string } = {},
  ) {
    const response = await request(app)
      .post('/api/records')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        recipient: 'Confidential beneficiary',
        recipientAddress: recipient.publicKey(),
        purpose,
        amount: '1.25',
        asset: 'XLM',
        assetIssuer: '',
        network: 'testnet',
        txHash: options.txHash || '',
        date: '2026-01-15',
        note: 'Private contact note',
        recipientConsent: false,
        batch_id: options.batchId || null,
        allocation_id: options.allocationId || null,
      });
    if (response.body.record?.id) recordIds.add(response.body.record.id);
    return response;
  }

  async function createBatch(id: string, organization: Keypair) {
    batchIds.add(id);
    await pool.query(
      `INSERT INTO payment_batches (id, organization_wallet, display_name, network)
       VALUES ($1, $2, $3, 'testnet')`,
      [id, organization.publicKey(), 'Batch ' + id.slice(-6)],
    );
  }

  async function createAllocation(id: string, batchId: string, organization: Keypair) {
    allocationIds.add(id);
    await pool.query(
      `INSERT INTO allocations (id, batch_id, organization_wallet, amount_stroops, asset_code, network)
       VALUES ($1, $2, $3, 10000000, 'XLM', 'testnet')`,
      [id, batchId, organization.publicKey()],
    );
  }

  beforeAll(async () => {
    await migrate();
    admin = Keypair.random();
    wallets.add(admin.publicKey());
    await pool.query('INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT DO NOTHING', [
      admin.publicKey(),
    ]);
    await pool.query(
      `INSERT INTO wallet_roles (wallet_address, role, updated_by)
       VALUES ($1, 'admin', $1)
       ON CONFLICT (wallet_address) DO UPDATE SET role = 'admin', updated_by = EXCLUDED.updated_by`,
      [admin.publicKey()],
    );
    adminSession = await login(admin);

    organizationA = Keypair.random();
    organizationB = Keypair.random();
    await assignRole(adminSession, organizationA, 'organization');
    await assignRole(adminSession, organizationB, 'organization');
  });

  afterAll(async () => {
    const addresses = [...wallets];
    const ids = [...recordIds];
    const batches = [...batchIds];
    const allocations = [...allocationIds];
    const maintenancePool = new (await import('pg')).Pool({
      connectionString: process.env.DATABASE_URL_UNPOOLED,
    });
    try {
      if (ids.length) {
        await maintenancePool.query(
          'DELETE FROM verification_results WHERE aid_record_id = ANY($1::text[])',
          [ids],
        );
        await maintenancePool.query('DELETE FROM aid_records WHERE id = ANY($1::text[])', [ids]);
      }
      if (allocations.length) {
        await maintenancePool.query('DELETE FROM allocations WHERE id = ANY($1::text[])', [
          allocations,
        ]);
      }
      if (batches.length) {
        await maintenancePool.query('DELETE FROM payment_batches WHERE id = ANY($1::text[])', [
          batches,
        ]);
      }
      if (addresses.length) {
        await maintenancePool.query(
          'DELETE FROM wallet_roles WHERE wallet_address = ANY($1::text[]) OR updated_by = ANY($1::text[])',
          [addresses],
        );
        await maintenancePool.query('DELETE FROM sessions WHERE wallet_address = ANY($1::text[])', [
          addresses,
        ]);
        await maintenancePool.query(
          'DELETE FROM challenges WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
        await maintenancePool.query('DELETE FROM users WHERE wallet_address = ANY($1::text[])', [
          addresses,
        ]);
      }
    } finally {
      await maintenancePool.end();
      await pool.end();
    }
  });

  it('keeps legacy records valid with nullable links', async () => {
    const recipient = Keypair.random();
    wallets.add(recipient.publicKey());
    const sessionA = await login(organizationA);

    stubMatchingPayment(organizationA, recipient);
    const legacy = await createRecord(sessionA, recipient, 'Legacy record without links');
    expect(legacy.status).toBe(201);
    expect(legacy.body.record.batch_id).toBeNull();
    expect(legacy.body.record.allocation_id).toBeNull();

    const row = await pool.query<{ batch_id: string | null; allocation_id: string | null }>(
      `SELECT batch_id, allocation_id FROM aid_records WHERE id = $1`,
      [legacy.body.record.id],
    );
    expect(row.rows[0].batch_id).toBeNull();
    expect(row.rows[0].allocation_id).toBeNull();
  }, 120_000);

  it('rejects cross-tenant allocation links', async () => {
    const recipient = Keypair.random();
    wallets.add(recipient.publicKey());
    const sessionA = await login(organizationA);

    await createBatch('batch-a', organizationA);
    await createBatch('batch-b', organizationB);
    await createAllocation('alloc-a', 'batch-a', organizationA);
    await createAllocation('alloc-b', 'batch-b', organizationB);

    stubMatchingPayment(organizationA, recipient);
    const recordA = await createRecord(sessionA, recipient, 'Record A');
    expect(recordA.status).toBe(201);
    const recordId = recordA.body.record.id;

    // Linking record A (org A) to alloc-b (org B) must be rejected by the trigger.
    await expect(
      pool.query(`UPDATE aid_records SET allocation_id = $1 WHERE id = $2`, ['alloc-b', recordId]),
    ).rejects.toMatchObject({ code: '23514' });

    const stillUnlinked = await pool.query<{ allocation_id: string | null }>(
      `SELECT allocation_id FROM aid_records WHERE id = $1`,
      [recordId],
    );
    expect(stillUnlinked.rows[0].allocation_id).toBeNull();
  }, 120_000);

  it('accepts same-organization allocation links', async () => {
    const recipient = Keypair.random();
    wallets.add(recipient.publicKey());
    const sessionA = await login(organizationA);

    stubMatchingPayment(organizationA, recipient);
    const recordA = await createRecord(sessionA, recipient, 'Record A linked');
    expect(recordA.status).toBe(201);
    const recordId = recordA.body.record.id;

    const updated = await pool.query(`UPDATE aid_records SET allocation_id = $1 WHERE id = $2`, [
      'alloc-a',
      recordId,
    ]);
    expect(updated.rowCount).toBe(1);

    const row = await pool.query<{ allocation_id: string | null }>(
      `SELECT allocation_id FROM aid_records WHERE id = $1`,
      [recordId],
    );
    expect(row.rows[0].allocation_id).toBe('alloc-a');
  }, 120_000);

  it('rejects cross-tenant batch links', async () => {
    const recipient = Keypair.random();
    wallets.add(recipient.publicKey());
    const sessionA = await login(organizationA);

    stubMatchingPayment(organizationA, recipient);
    const recordA = await createRecord(sessionA, recipient, 'Record A batch link');
    expect(recordA.status).toBe(201);
    const recordId = recordA.body.record.id;

    // Linking record A (org A) to batch-b (org B) must be rejected by the trigger.
    await expect(
      pool.query(`UPDATE aid_records SET batch_id = $1 WHERE id = $2`, ['batch-b', recordId]),
    ).rejects.toMatchObject({ code: '23514' });

    const stillUnlinked = await pool.query<{ batch_id: string | null }>(
      `SELECT batch_id FROM aid_records WHERE id = $1`,
      [recordId],
    );
    expect(stillUnlinked.rows[0].batch_id).toBeNull();
  }, 120_000);

  it('preserves existing verification history and projection', async () => {
    const recipient = Keypair.random();
    wallets.add(recipient.publicKey());
    const sessionA = await login(organizationA);

    stubMatchingPayment(organizationA, recipient);
    const txHash = '3'.repeat(64);
    const record = await createRecord(sessionA, recipient, 'Verification preserved', {
      txHash,
    });
    expect(record.status).toBe(201);
    expect(record.body.record.status).toBe('verified');
    expect(record.body.record.verification.sourceAccount).toBe(organizationA.publicKey());

    const link = await pool.query(`UPDATE aid_records SET allocation_id = $1 WHERE id = $2`, [
      'alloc-a',
      record.body.record.id,
    ]);
    expect(link.rowCount).toBe(1);

    // Re-verifying the linked record still produces the same projection shape.
    const rechecked = await request(app)
      .post('/api/records/' + record.body.record.id + '/verify')
      .set('Origin', origin)
      .set('Cookie', sessionA.cookie)
      .send({ csrfToken: sessionA.csrfToken });
    expect(rechecked.status).toBe(200);
    expect(rechecked.body.record.status).toBe('verified');
    expect(rechecked.body.record.verification.sourceAccount).toBe(organizationA.publicKey());

    const history = await pool.query<{ status: string }>(
      `SELECT status FROM verification_results WHERE aid_record_id = $1 ORDER BY checked_at DESC`,
      [record.body.record.id],
    );
    expect(history.rows.length).toBeGreaterThanOrEqual(1);
    expect(history.rows.some((row) => row.status === 'verified')).toBe(true);
  }, 120_000);
});
