/**
 * Tests for the repeated-mismatch risk signal (issue #351).
 *
 * Covers:
 *   Success      – flag raised at threshold, live count accurate, idempotent evaluate
 *   Boundary     – two mismatches do not trigger, threshold is exactly 3,
 *                  records outside the 30-day window are excluded
 *   Authorization – 401 anon, 403 donor, 403 beneficiary, 403 cross-org,
 *                   403 missing CSRF / Origin
 *   Isolation    – mismatches for org A never appear in org B's signal
 */

import { createHash, randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';
import { MISMATCH_THRESHOLD, WINDOW_DAYS } from '../server/risk-repeated-mismatches.js';

const origin = 'http://localhost:5173';

// ---------------------------------------------------------------------------
// Unit contract – no database required
// ---------------------------------------------------------------------------

describe('Risk repeated mismatches – exported constants', () => {
  it('exposes MISMATCH_THRESHOLD = 3 and WINDOW_DAYS = 30', () => {
    expect(MISMATCH_THRESHOLD).toBe(3);
    expect(WINDOW_DAYS).toBe(30);
  });
});

describe('Risk repeated mismatches – structural contract (no database)', () => {
  it('returns 401 for an unauthenticated GET', async () => {
    const org = Keypair.random();
    const response = await request(app).get(
      `/api/orgs/${org.publicKey()}/risk/repeated-mismatches`,
    );
    expect(response.status).toBe(401);
    expect(response.body.error).toMatch(/session expired/i);
  });

  it('returns 401 for an unauthenticated POST evaluate', async () => {
    const org = Keypair.random();
    const response = await request(app)
      .post(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches/evaluate`)
      .set('Origin', origin)
      .send({});
    expect(response.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Integration tests – require TEST_DATABASE_URL
// ---------------------------------------------------------------------------

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('Risk repeated mismatches – database-backed integration', () => {
  const wallets = new Set<string>();
  const recordIds = new Set<string>();
  const flagIds = new Set<string>();

  async function login(wallet: Keypair) {
    const address = wallet.publicKey();
    wallets.add(address);

    const challenge = await request(app)
      .post('/api/auth/challenge')
      .set('Origin', origin)
      .send({ address, network: 'testnet' });
    expect(challenge.status).toBe(200);

    const digest = createHash('sha256')
      .update('Stellar Signed Message:\n')
      .update(challenge.body.message)
      .digest();
    const signature = Buffer.from(wallet.sign(digest)).toString('base64');

    const verified = await request(app)
      .post('/api/auth/verify')
      .set('Origin', origin)
      .send({ challengeId: challenge.body.challengeId, address, network: 'testnet', signature });
    expect(verified.status).toBe(200);

    const cookieLine = Array.isArray(verified.headers['set-cookie'])
      ? verified.headers['set-cookie'][0]
      : verified.headers['set-cookie'];
    const cookie = cookieLine?.split(';')[0];
    if (!cookie) throw new Error('No session cookie in auth response.');
    return { address, cookie, csrfToken: verified.body.session.csrfToken as string };
  }

  async function assignRole(
    adminSession: { cookie: string; csrfToken: string },
    wallet: Keypair,
    role: 'organization' | 'beneficiary' | 'donor' | 'admin',
  ) {
    wallets.add(wallet.publicKey());
    const result = await request(app)
      .post('/api/admin/roles')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, address: wallet.publicKey(), role });
    expect(result.status).toBe(200);
  }

  /**
   * Directly inserts an aid record + a verification_result row with status
   * 'mismatch' so tests are not coupled to the Horizon mock path.
   * Returns the aid_record id.
   */
  async function seedMismatch(
    orgWallet: string,
    checkedAt: Date = new Date(),
  ): Promise<string> {
    const id = randomBytes(16).toString('hex');
    const recipientWallet = Keypair.random().publicKey();

    // Ensure users row for the org exists (created by assignRole → ensureOrganization)
    // and for the recipient.
    await pool.query(
      'INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT DO NOTHING',
      [recipientWallet],
    );

    await pool.query(
      `INSERT INTO aid_records
         (id, organization_wallet, recipient_name, recipient_wallet, purpose,
          amount_stroops, asset_code, network, tx_hash, disbursement_date,
          note, status, created_by)
       VALUES ($1, $2, 'Test Recipient', $3, $4,
               10000000, 'XLM', 'testnet', $5, CURRENT_DATE,
               '', 'mismatch', $2)`,
      [
        id,
        orgWallet,
        recipientWallet,
        'Risk test record ' + id.slice(0, 8),
        randomBytes(32).toString('hex'),
      ],
    );

    const vrId = randomBytes(16).toString('hex');
    await pool.query(
      `INSERT INTO verification_results
         (id, aid_record_id, status, differences_json, checked_at)
       VALUES ($1, $2, 'mismatch', '["Destination differs from the recorded beneficiary."]'::jsonb, $3)`,
      [vrId, id, checkedAt],
    );

    recordIds.add(id);
    return id;
  }

  let admin: Keypair;
  let adminSession: Awaited<ReturnType<typeof login>>;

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
       ON CONFLICT (wallet_address)
       DO UPDATE SET role = 'admin', updated_by = EXCLUDED.updated_by`,
      [admin.publicKey()],
    );
    adminSession = await login(admin);
  });

  afterAll(async () => {
    const addresses = [...wallets];
    const ids = [...recordIds];
    const fids = [...flagIds];
    const maintenance = new Pool({ connectionString: process.env.DATABASE_URL_UNPOOLED });
    try {
      if (fids.length) {
        await maintenance.query(
          'DELETE FROM programme_mismatch_flags WHERE id = ANY($1::text[])',
          [fids],
        );
      }
      if (ids.length) {
        await maintenance.query(
          'DELETE FROM verification_results WHERE aid_record_id = ANY($1::text[])',
          [ids],
        );
        await maintenance.query('DELETE FROM aid_records WHERE id = ANY($1::text[])', [ids]);
      }
      if (addresses.length) {
        await maintenance.query(
          `DELETE FROM audit_events
           WHERE actor_wallet = ANY($1::text[]) OR subject_wallet = ANY($1::text[])`,
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM organizations WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
        await maintenance.query(
          `DELETE FROM wallet_roles
           WHERE wallet_address = ANY($1::text[]) OR updated_by = ANY($1::text[])`,
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM sessions WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM challenges WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM users WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
      }
    } finally {
      await maintenance.end();
      await pool.end();
    }
  });

  // -------------------------------------------------------------------------
  // GET – live signal without any persisted flags
  // -------------------------------------------------------------------------

  it('returns live.triggered=false and flag=null when fewer than 3 mismatches exist', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    // Seed exactly 2 mismatches (below threshold)
    await seedMismatch(org.publicKey());
    await seedMismatch(org.publicKey());

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches`)
      .set('Cookie', session.cookie);

    expect(response.status).toBe(200);
    expect(response.body.flag).toBeNull();
    expect(response.body.live.triggered).toBe(false);
    expect(response.body.live.mismatchCount).toBe(2);
    expect(response.body.live.records).toHaveLength(2);
  }, 30_000);

  it('returns live.triggered=true when exactly 3 mismatches exist', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    await seedMismatch(org.publicKey());
    await seedMismatch(org.publicKey());
    await seedMismatch(org.publicKey());

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches`)
      .set('Cookie', session.cookie);

    expect(response.status).toBe(200);
    expect(response.body.live.triggered).toBe(true);
    expect(response.body.live.mismatchCount).toBe(3);
    // Beneficiary identity must be absent from every record in the response
    for (const rec of response.body.live.records) {
      expect(rec).not.toHaveProperty('recipientWallet');
      expect(rec).not.toHaveProperty('recipient_wallet');
      expect(rec).toHaveProperty('recordId');
      expect(rec).toHaveProperty('purpose');
      expect(rec).toHaveProperty('differences');
    }
  }, 30_000);

  // -------------------------------------------------------------------------
  // POST evaluate – flag creation
  // -------------------------------------------------------------------------

  it('persists a flag when threshold is met and returns it', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    const r1 = await seedMismatch(org.publicKey());
    const r2 = await seedMismatch(org.publicKey());
    const r3 = await seedMismatch(org.publicKey());

    const evalResponse = await request(app)
      .post(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches/evaluate`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken });

    expect(evalResponse.status).toBe(200);
    const { flag, live } = evalResponse.body;

    expect(flag).not.toBeNull();
    expect(flag.organizationWallet).toBe(org.publicKey());
    expect(flag.mismatchCount).toBeGreaterThanOrEqual(MISMATCH_THRESHOLD);
    expect(flag.resolvedAt).toBeNull();
    expect(typeof flag.id).toBe('string');
    expect(typeof flag.flaggedAt).toBe('string');
    expect(live.triggered).toBe(true);

    // The contributing record ids must be a subset of what we seeded
    const seededIds = new Set([r1, r2, r3]);
    for (const rec of flag.records) {
      expect(seededIds.has(rec.recordId)).toBe(true);
    }

    flagIds.add(flag.id as string);

    // Verify the flag is now returned by the GET endpoint
    const getResponse = await request(app)
      .get(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches`)
      .set('Cookie', session.cookie);
    expect(getResponse.status).toBe(200);
    expect(getResponse.body.flag?.id).toBe(flag.id);
  }, 30_000);

  it('evaluate is idempotent: second call returns the existing flag without creating a duplicate', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    await seedMismatch(org.publicKey());
    await seedMismatch(org.publicKey());
    await seedMismatch(org.publicKey());

    const first = await request(app)
      .post(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches/evaluate`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken });
    expect(first.status).toBe(200);
    const firstFlagId = first.body.flag?.id as string;
    flagIds.add(firstFlagId);

    const second = await request(app)
      .post(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches/evaluate`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken });
    expect(second.status).toBe(200);
    expect(second.body.flag?.id).toBe(firstFlagId);

    // Only one flag row in the database for this org
    const count = await pool.query<{ n: string }>(
      'SELECT COUNT(*)::text AS n FROM programme_mismatch_flags WHERE organization_wallet = $1',
      [org.publicKey()],
    );
    expect(Number(count.rows[0]?.n)).toBe(1);
  }, 30_000);

  it('evaluate returns flag=null and triggered=false when below threshold', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    // Only 2 mismatches — below threshold
    await seedMismatch(org.publicKey());
    await seedMismatch(org.publicKey());

    const response = await request(app)
      .post(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches/evaluate`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken });

    expect(response.status).toBe(200);
    expect(response.body.flag).toBeNull();
    expect(response.body.live.triggered).toBe(false);
  }, 30_000);

  // -------------------------------------------------------------------------
  // Boundary: repeated checks on same record do not inflate count
  // -------------------------------------------------------------------------

  it('repeated verification checks on the same record count as one mismatch', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    // Seed only 2 distinct records but add multiple mismatch results to the first
    const r1 = await seedMismatch(org.publicKey());
    // Add two more mismatch results to the same record (as if re-verified twice)
    const extraVrId1 = randomBytes(16).toString('hex');
    const extraVrId2 = randomBytes(16).toString('hex');
    await pool.query(
      `INSERT INTO verification_results (id, aid_record_id, status, differences_json, checked_at)
       VALUES ($1, $2, 'mismatch', '["Destination differs."]'::jsonb, NOW() - INTERVAL '1 hour')`,
      [extraVrId1, r1],
    );
    await pool.query(
      `INSERT INTO verification_results (id, aid_record_id, status, differences_json, checked_at)
       VALUES ($1, $2, 'mismatch', '["Destination differs."]'::jsonb, NOW() - INTERVAL '2 hours')`,
      [extraVrId2, r1],
    );
    // Second distinct record
    await seedMismatch(org.publicKey());

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches`)
      .set('Cookie', session.cookie);

    expect(response.status).toBe(200);
    // Still only 2 distinct records, so not triggered
    expect(response.body.live.mismatchCount).toBe(2);
    expect(response.body.live.triggered).toBe(false);
  }, 30_000);

  // -------------------------------------------------------------------------
  // Boundary: records outside the 30-day window are excluded
  // -------------------------------------------------------------------------

  it('excludes mismatch results whose checked_at is outside the 30-day window', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    // 2 mismatches inside window
    await seedMismatch(org.publicKey(), new Date());
    await seedMismatch(org.publicKey(), new Date());
    // 1 mismatch outside window (31 days ago)
    const outside = new Date(Date.now() - (WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000);
    await seedMismatch(org.publicKey(), outside);

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches`)
      .set('Cookie', session.cookie);

    expect(response.status).toBe(200);
    // Only 2 within-window records; threshold not met
    expect(response.body.live.mismatchCount).toBe(2);
    expect(response.body.live.triggered).toBe(false);
  }, 30_000);

  // -------------------------------------------------------------------------
  // Tenant isolation
  // -------------------------------------------------------------------------

  it('mismatches for one organisation are invisible to another', async () => {
    const orgA = Keypair.random();
    const orgB = Keypair.random();
    await assignRole(adminSession, orgA, 'organization');
    await assignRole(adminSession, orgB, 'organization');
    const sessionB = await login(orgB);

    // Seed 3 mismatches for orgA only
    await seedMismatch(orgA.publicKey());
    await seedMismatch(orgA.publicKey());
    await seedMismatch(orgA.publicKey());

    const response = await request(app)
      .get(`/api/orgs/${orgB.publicKey()}/risk/repeated-mismatches`)
      .set('Cookie', sessionB.cookie);

    expect(response.status).toBe(200);
    expect(response.body.live.mismatchCount).toBe(0);
    expect(response.body.live.triggered).toBe(false);
  }, 30_000);

  it('admin can read any organisation's risk signal', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');

    await seedMismatch(org.publicKey());
    await seedMismatch(org.publicKey());
    await seedMismatch(org.publicKey());

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches`)
      .set('Cookie', adminSession.cookie);

    expect(response.status).toBe(200);
    expect(response.body.live.mismatchCount).toBeGreaterThanOrEqual(MISMATCH_THRESHOLD);
  }, 30_000);

  // -------------------------------------------------------------------------
  // Authorization
  // -------------------------------------------------------------------------

  it('returns 403 when a donor accesses the risk signal', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const donor = Keypair.random();
    wallets.add(donor.publicKey());
    const donorSession = await login(donor);

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches`)
      .set('Cookie', donorSession.cookie);

    expect(response.status).toBe(403);
  }, 30_000);

  it('returns 403 when a beneficiary accesses the risk signal', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const beneficiary = Keypair.random();
    await assignRole(adminSession, beneficiary, 'beneficiary');
    const beneficiarySession = await login(beneficiary);

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches`)
      .set('Cookie', beneficiarySession.cookie);

    expect(response.status).toBe(403);
  }, 30_000);

  it('returns 403 when an organisation member accesses another org's risk signal', async () => {
    const orgA = Keypair.random();
    const orgB = Keypair.random();
    await assignRole(adminSession, orgA, 'organization');
    await assignRole(adminSession, orgB, 'organization');
    const sessionA = await login(orgA);

    const response = await request(app)
      .get(`/api/orgs/${orgB.publicKey()}/risk/repeated-mismatches`)
      .set('Cookie', sessionA.cookie);

    expect(response.status).toBe(403);
  }, 30_000);

  it('returns 403 on POST evaluate when CSRF token is missing', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    const response = await request(app)
      .post(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches/evaluate`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({});

    expect(response.status).toBe(403);
  }, 30_000);

  it('returns 403 on POST evaluate when Origin header is absent', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    const response = await request(app)
      .post(`/api/orgs/${org.publicKey()}/risk/repeated-mismatches/evaluate`)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken });

    expect(response.status).toBe(403);
  }, 30_000);

  it('returns 403 on POST evaluate when an org member targets another org', async () => {
    const orgA = Keypair.random();
    const orgB = Keypair.random();
    await assignRole(adminSession, orgA, 'organization');
    await assignRole(adminSession, orgB, 'organization');
    const sessionA = await login(orgA);

    const response = await request(app)
      .post(`/api/orgs/${orgB.publicKey()}/risk/repeated-mismatches/evaluate`)
      .set('Origin', origin)
      .set('Cookie', sessionA.cookie)
      .send({ csrfToken: sessionA.csrfToken });

    expect(response.status).toBe(403);
  }, 30_000);
});
