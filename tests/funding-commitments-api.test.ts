import { createHash, randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';

const origin = 'http://localhost:5173';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('Funding commitments API', () => {
  const wallets = new Set<string>();
  const commitmentIds = new Set<string>();
  let admin: Keypair;

  afterEach(() => {
    // No global stubs are used in this suite; keep the hook for parity with other suites.
  });

  async function expectAuditEvent(
    action: string,
    actorWallet: string,
    expected: {
      subjectWallet?: string;
      commitmentId?: string;
      metadata?: Record<string, unknown>;
    } = {},
  ) {
    const subjectWallet = expected.subjectWallet ?? null;
    const result = await pool.query<{
      action: string;
      actor_wallet: string;
      subject_wallet: string | null;
      metadata_json: Record<string, unknown>;
    }>(
      `SELECT action, actor_wallet, subject_wallet, metadata_json
       FROM audit_events
       WHERE action = $1 AND actor_wallet = $2
         AND subject_wallet IS NOT DISTINCT FROM $3
       ORDER BY created_at DESC
       LIMIT 1`,
      [action, actorWallet, subjectWallet],
    );
    expect(result.rows[0], `Missing ${action} audit event for ${actorWallet}`).toMatchObject({
      action,
      actor_wallet: actorWallet,
      subject_wallet: subjectWallet,
      ...(expected.metadata ? { metadata_json: expected.metadata } : {}),
    });
  }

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

  async function selectOrganization(
    session: { cookie: string; csrfToken: string },
    organizationWallet: string | null,
  ) {
    const result = await request(app)
      .post('/api/organizations/active')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, organizationWallet: organizationWallet });
    expect(result.status).toBe(200);
    expect(result.body.activeOrganization).toBe(organizationWallet);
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
  });

  afterAll(async () => {
    const addresses = [...wallets];
    const ids = [...commitmentIds];
    const maintenancePool = new Pool({ connectionString: process.env.DATABASE_URL_UNPOOLED });
    try {
      if (addresses.length) {
        await maintenancePool.query(
          `DELETE FROM audit_events
           WHERE actor_wallet = ANY($1::text[]) OR subject_wallet = ANY($1::text[])`,
          [addresses],
        );
        if (ids.length) {
          await maintenancePool.query(
            'DELETE FROM funding_commitment_versions WHERE commitment_id = ANY($1::text[])',
            [ids],
          );
          await maintenancePool.query(
            'DELETE FROM funding_commitments WHERE id = ANY($1::text[])',
            [ids],
          );
        }
        await maintenancePool.query(
          'DELETE FROM organizations WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
        await maintenancePool.query(
          `DELETE FROM wallet_roles
           WHERE wallet_address = ANY($1::text[]) OR updated_by = ANY($1::text[])`,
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

  it('exposes the authorization matrix for funding commitments', async () => {
    const adminSession = await login(admin);
    const donorWallet = Keypair.random();
    const beneficiaryWallet = Keypair.random();
    const organizationWallet = Keypair.random();
    await assignRole(adminSession, beneficiaryWallet, 'beneficiary');
    await assignRole(adminSession, organizationWallet, 'organization');
    const donorSession = await login(donorWallet);
    const beneficiarySession = await login(beneficiaryWallet);
    const organizationSession = await login(organizationWallet);
    await selectOrganization(organizationSession, organizationWallet.publicKey());

    type Session = Awaited<ReturnType<typeof login>>;
    type MatrixRecord = { purpose: string };
    type Route = {
      name: string;
      method: 'get' | 'post';
      path: string | ((commitmentId: string) => string);
      allowed: string[];
      write?: boolean;
      commitment?: boolean;
      body?: (session: Session, commitment: MatrixRecord | null) => Record<string, unknown>;
    };

    const principals: { name: string; session: Session | null; role: string | null }[] = [
      { name: 'anonymous', session: null, role: null },
      { name: 'donor', session: donorSession, role: 'donor' },
      { name: 'beneficiary', session: beneficiarySession, role: 'beneficiary' },
      { name: 'organization', session: organizationSession, role: 'organization' },
      { name: 'admin', session: adminSession, role: 'admin' },
    ];

    let createdCommitmentId: string | null = null;
    const routes: Route[] = [
      {
        name: 'GET /api/funding-commitments',
        method: 'get',
        path: '/api/funding-commitments',
        allowed: ['organization', 'admin'],
      },
      {
        name: 'POST /api/funding-commitments',
        method: 'post',
        path: '/api/funding-commitments',
        allowed: ['organization', 'admin'],
        write: true,
        body: () => ({
          csrfToken: '',
          committedAmount: 1_000,
          approvedAmount: 800,
          allocatedAmount: 500,
          disbursedAmount: 200,
          reason: 'Initial commitment ' + randomBytes(8).toString('hex'),
        }),
      },
      {
        name: 'GET /api/funding-commitments/:id',
        method: 'get',
        path: (commitmentId) => '/api/funding-commitments/' + commitmentId,
        allowed: ['organization', 'admin'],
        commitment: true,
      },
    ];

    const send = (method: Route['method'], path: string) =>
      method === 'get' ? request(app).get(path) : request(app).post(path);

    for (const route of routes) {
      for (const principal of principals) {
        const label = route.name + ' as ' + principal.name;
        let commitment: MatrixRecord | null = null;
        if (route.commitment) {
          if (!createdCommitmentId) {
            const created = await request(app)
              .post('/api/funding-commitments')
              .set('Origin', origin)
              .set('Cookie', organizationSession.cookie)
              .send({
                csrfToken: organizationSession.csrfToken,
                committedAmount: 1_000,
                approvedAmount: 800,
                allocatedAmount: 500,
                disbursedAmount: 200,
                reason: 'Matrix commitment ' + randomBytes(8).toString('hex'),
              });
            expect(created.status, label).toBe(201);
            createdCommitmentId = created.body.commitment.id;
            commitmentIds.add(createdCommitmentId!);
          }
          commitment = { purpose: 'matrix' };
        }
        const path =
          typeof route.path === 'function' ? route.path(createdCommitmentId!) : route.path;
        const http = send(route.method, path);
        if (principal.session) http.set('Cookie', principal.session.cookie);
        if (route.write) {
          http.set('Origin', origin);
          http.send(principal.session ? route.body!(principal.session, commitment) : {});
        }
        const response = await http;
        if (!principal.session) {
          expect(response.status, label).toBe(401);
        } else if (!route.allowed.includes(principal.role!)) {
          expect(response.status, label).toBe(403);
        } else {
          expect([200, 201], label).toContain(response.status);
          if (route.name === 'POST /api/funding-commitments' && response.body.commitment?.id) {
            commitmentIds.add(response.body.commitment.id);
          }
        }
      }
    }
  }, 120_000);

  it('creates a commitment with separately represented amounts and an audit event', async () => {
    const adminSession = await login(admin);
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const session = await login(organization);
    await selectOrganization(session, organization.publicKey());
    const beforeRecords = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM aid_records',
    );
    const beforeBatches = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM disbursement_batches',
    );

    const created = await request(app)
      .post('/api/funding-commitments')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        committedAmount: 1_000,
        approvedAmount: 800,
        allocatedAmount: 500,
        disbursedAmount: 200,
        reason: 'Initial program commitment',
      });
    expect(created.status).toBe(201);
    expect(created.body.commitment).toMatchObject({
      organizationWallet: organization.publicKey(),
      committedAmount: 1_000,
      approvedAmount: 800,
      allocatedAmount: 500,
      disbursedAmount: 200,
      version: 1,
      createdBy: session.address,
    });
    const commitmentId = created.body.commitment.id;
    commitmentIds.add(commitmentId);
    expect(created.body.versions).toHaveLength(1);
    expect(created.body.versions[0]).toMatchObject({
      version: 1,
      actorWallet: session.address,
      changedFields: {
        committedAmount: 1_000,
        approvedAmount: 800,
        allocatedAmount: 500,
        disbursedAmount: 200,
      },
      reason: 'Initial program commitment',
    });
    expect(typeof created.body.commitment.createdAt).toBe('string');

    // Creating a commitment never creates a disbursement or aid record.
    const afterRecords = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM aid_records',
    );
    const afterBatches = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM disbursement_batches',
    );
    expect(Number(afterRecords.rows[0].count)).toBe(Number(beforeRecords.rows[0].count));
    expect(Number(afterBatches.rows[0].count)).toBe(Number(beforeBatches.rows[0].count));

    await expectAuditEvent('funding_commitment_created', session.address, {
      metadata: { organizationWallet: organization.publicKey(), version: 1 },
    });
  }, 120_000);

  it('rejects invalid amounts and unknown organizations with 4xx', async () => {
    const adminSession = await login(admin);
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const session = await login(organization);
    await selectOrganization(session, organization.publicKey());

    const invalidAmounts = [
      { committedAmount: -100, approvedAmount: 0, allocatedAmount: 0, disbursedAmount: 0 },
      { committedAmount: 1.5, approvedAmount: 0, allocatedAmount: 0, disbursedAmount: 0 },
      { committedAmount: '1000', approvedAmount: 0, allocatedAmount: 0, disbursedAmount: 0 },
      { approvedAmount: 0, allocatedAmount: 0, disbursedAmount: 0 },
      { committedAmount: 1_000, approvedAmount: 0, allocatedAmount: 0, disbursedAmount: null },
    ];
    for (const amounts of invalidAmounts) {
      const response = await request(app)
        .post('/api/funding-commitments')
        .set('Origin', origin)
        .set('Cookie', session.cookie)
        .send({ csrfToken: session.csrfToken, ...amounts, reason: 'Invalid amount probe' });
      expect(response.status).toBe(400);
      expect(response.body.error).toBeTruthy();
    }

    // Unknown organization: tenant denial.
    const unknownOrg = Keypair.random().publicKey();
    const unknownOrgResponse = await request(app)
      .post('/api/funding-commitments')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: unknownOrg,
        committedAmount: 1_000,
        approvedAmount: 0,
        allocatedAmount: 0,
        disbursedAmount: 0,
        reason: 'Tenant denial probe',
      });
    expect(unknownOrgResponse.status).toBe(404);
    expect(unknownOrgResponse.body.error).toMatch(/organization/i);

    // Forged organization context from a single-organization wallet.
    const forgedResponse = await request(app)
      .post('/api/funding-commitments')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: admin.publicKey(),
        committedAmount: 1_000,
        approvedAmount: 0,
        allocatedAmount: 0,
        disbursedAmount: 0,
        reason: 'Forged context probe',
      });
    expect(forgedResponse.status).toBe(403);

    const missingReason = await request(app)
      .post('/api/funding-commitments')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        committedAmount: 1_000,
        approvedAmount: 0,
        allocatedAmount: 0,
        disbursedAmount: 0,
      });
    expect(missingReason.status).toBe(400);
  }, 120_000);

  it('reads one commitment scoped to the active organization', async () => {
    const adminSession = await login(admin);
    const organization = Keypair.random();
    const otherOrganization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    await assignRole(adminSession, otherOrganization, 'organization');
    const session = await login(organization);
    await selectOrganization(session, organization.publicKey());

    const created = await request(app)
      .post('/api/funding-commitments')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        committedAmount: 2_000,
        approvedAmount: 1_000,
        allocatedAmount: 700,
        disbursedAmount: 300,
        reason: 'Scoped read probe',
      });
    expect(created.status).toBe(201);
    const commitmentId = created.body.commitment.id;
    commitmentIds.add(commitmentId);

    const fetched = await request(app)
      .get('/api/funding-commitments/' + commitmentId)
      .set('Cookie', session.cookie);
    expect(fetched.status).toBe(200);
    expect(fetched.body.commitment.id).toBe(commitmentId);
    expect(fetched.body.commitment.committedAmount).toBe(2_000);
    expect(fetched.body.commitment.approvedAmount).toBe(1_000);
    expect(fetched.body.commitment.allocatedAmount).toBe(700);
    expect(fetched.body.commitment.disbursedAmount).toBe(300);
    expect(fetched.body.versions).toHaveLength(1);

    // Another organization cannot read the commitment.
    const otherSession = await login(otherOrganization);
    await selectOrganization(otherSession, otherOrganization.publicKey());
    const denied = await request(app)
      .get('/api/funding-commitments/' + commitmentId)
      .set('Cookie', otherSession.cookie);
    expect(denied.status).toBe(403);

    const missing = await request(app)
      .get('/api/funding-commitments/no-such-commitment')
      .set('Cookie', session.cookie);
    expect(missing.status).toBe(404);
  }, 120_000);

  it('amends amounts by appending history and retains earlier versions', async () => {
    const adminSession = await login(admin);
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const session = await login(organization);
    await selectOrganization(session, organization.publicKey());

    const created = await request(app)
      .post('/api/funding-commitments')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        committedAmount: 1_000,
        approvedAmount: 800,
        allocatedAmount: 500,
        disbursedAmount: 200,
        reason: 'Amendment probe initial',
      });
    expect(created.status).toBe(201);
    const commitmentId = created.body.commitment.id;
    commitmentIds.add(commitmentId);

    const amended = await request(app)
      .post('/api/funding-commitments/' + commitmentId + '/amend')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        changedFields: { approvedAmount: 900, allocatedAmount: 600 },
        reason: 'Approval and allocation increased',
      });
    expect(amended.status).toBe(200);
    expect(amended.body.commitment.version).toBe(2);
    expect(amended.body.commitment.committedAmount).toBe(1_000);
    expect(amended.body.commitment.approvedAmount).toBe(900);
    expect(amended.body.commitment.allocatedAmount).toBe(600);
    expect(amended.body.commitment.disbursedAmount).toBe(200);
    expect(amended.body.versions).toHaveLength(2);
    expect(amended.body.versions.map((version: { version: number }) => version.version)).toEqual([
      1, 2,
    ]);
    expect(amended.body.versions[1]).toMatchObject({
      version: 2,
      actorWallet: session.address,
      changedFields: { approvedAmount: 900, allocatedAmount: 600 },
      reason: 'Approval and allocation increased',
    });
    await expectAuditEvent('funding_commitment_amended', session.address, {
      metadata: { commitmentId, version: 2 },
    });

    // Amending with an unchanged value is rejected.
    const unchanged = await request(app)
      .post('/api/funding-commitments/' + commitmentId + '/amend')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        changedFields: { allocatedAmount: 600 },
        reason: 'No real change',
      });
    expect(unchanged.status).toBe(400);

    // Earlier history is retained: version 1 still reads as recorded.
    const history = await pool.query<{ version: number; changed_fields: Record<string, number> }>(
      `SELECT version, changed_fields FROM funding_commitment_versions
       WHERE commitment_id = $1 ORDER BY version ASC`,
      [commitmentId],
    );
    expect(history.rows).toHaveLength(2);
    expect(history.rows[0].changed_fields).toEqual({
      committedAmount: 1_000,
      approvedAmount: 800,
      allocatedAmount: 500,
      disbursedAmount: 200,
    });
  }, 120_000);
});
