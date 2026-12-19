import { createHash, randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';

const origin = 'http://localhost:5173';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('Programmes API', () => {
  const wallets = new Set<string>();
  const programmeIds = new Set<string>();
  let admin: Keypair;

  async function expectAuditEvent(
    action: string,
    actorWallet: string,
    expected: {
      subjectWallet?: string;
      programmeId?: string;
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
    const ids = [...programmeIds];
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
            'DELETE FROM programme_versions WHERE programme_id = ANY($1::text[])',
            [ids],
          );
          await maintenancePool.query('DELETE FROM programmes WHERE id = ANY($1::text[])', [ids]);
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

  it('exposes the CRUD authorization matrix for programmes', async () => {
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
    type MatrixRecord = { name: string };
    type Route = {
      name: string;
      method: 'get' | 'post' | 'put';
      path: string | ((programmeId: string) => string);
      allowed: string[];
      write?: boolean;
      programme?: boolean;
      body?: (session: Session, programme: MatrixRecord | null) => Record<string, unknown>;
    };

    const principals: { name: string; session: Session | null; role: string | null }[] = [
      { name: 'anonymous', session: null, role: null },
      { name: 'donor', session: donorSession, role: 'donor' },
      { name: 'beneficiary', session: beneficiarySession, role: 'beneficiary' },
      { name: 'organization', session: organizationSession, role: 'organization' },
      { name: 'admin', session: adminSession, role: 'admin' },
    ];

    let createdProgrammeId: string | null = null;
    const routes: Route[] = [
      {
        name: 'GET /api/programmes',
        method: 'get',
        path: '/api/programmes',
        allowed: ['organization', 'admin'],
      },
      {
        name: 'POST /api/programmes',
        method: 'post',
        path: '/api/programmes',
        allowed: ['organization', 'admin'],
        write: true,
        body: () => ({
          csrfToken: '',
          name: 'Programme ' + randomBytes(8).toString('hex'),
          startDate: '2026-01-01',
          endDate: '2026-12-31',
          committedAmount: 1_000,
          approvedAmount: 800,
          allocatedAmount: 500,
          disbursedAmount: 200,
          reason: 'Initial programme',
        }),
      },
      {
        name: 'GET /api/programmes/:id',
        method: 'get',
        path: (programmeId) => '/api/programmes/' + programmeId,
        allowed: ['organization', 'admin'],
        programme: true,
      },
      {
        name: 'PUT /api/programmes/:id',
        method: 'put',
        path: (programmeId) => '/api/programmes/' + programmeId,
        allowed: ['organization', 'admin'],
        write: true,
        programme: true,
        body: (session, programme) => ({
          csrfToken: session.csrfToken,
          name: programme!.name,
          startDate: '2026-01-01',
          endDate: '2026-12-31',
          committedAmount: 1_000,
          approvedAmount: 800,
          allocatedAmount: 500,
          disbursedAmount: 200,
          reason: 'Programme update',
        }),
      },
    ];

    const send = (method: Route['method'], path: string) =>
      method === 'get'
        ? request(app).get(path)
        : method === 'post'
          ? request(app).post(path)
          : request(app).put(path);

    for (const route of routes) {
      for (const principal of principals) {
        const label = route.name + ' as ' + principal.name;
        let programme: MatrixRecord | null = null;
        if (route.programme) {
          if (!createdProgrammeId) {
            const created = await request(app)
              .post('/api/programmes')
              .set('Origin', origin)
              .set('Cookie', organizationSession.cookie)
              .send({
                csrfToken: organizationSession.csrfToken,
                name: 'Matrix programme ' + randomBytes(8).toString('hex'),
                startDate: '2026-01-01',
                endDate: '2026-12-31',
                committedAmount: 1_000,
                approvedAmount: 800,
                allocatedAmount: 500,
                disbursedAmount: 200,
                reason: 'Matrix programme',
              });
            expect(created.status, label).toBe(201);
            createdProgrammeId = created.body.programme.id;
            programmeIds.add(createdProgrammeId!);
          }
          programme = { name: 'matrix' };
        }
        const path =
          typeof route.path === 'function' ? route.path(createdProgrammeId!) : route.path;
        const http = send(route.method, path);
        if (principal.session) http.set('Cookie', principal.session.cookie);
        if (route.write) {
          http.set('Origin', origin);
          http.send(principal.session ? route.body!(principal.session, programme) : {});
        }
        const response = await http;
        if (!principal.session) {
          expect(response.status, label).toBe(401);
        } else if (!route.allowed.includes(principal.role!)) {
          expect(response.status, label).toBe(403);
        } else {
          expect([200, 201], label).toContain(response.status);
          if (route.name === 'POST /api/programmes' && response.body.programme?.id) {
            programmeIds.add(response.body.programme.id);
          }
        }
      }
    }
  }, 120_000);

  it('creates a programme with separately represented amounts and an audit event', async () => {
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
      .post('/api/programmes')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        name: 'Emergency relief 2026',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        committedAmount: 10_000,
        approvedAmount: 8_000,
        allocatedAmount: 5_000,
        disbursedAmount: 2_000,
        reason: 'Initial programme commitment',
      });
    expect(created.status).toBe(201);
    expect(created.body.programme).toMatchObject({
      organizationWallet: organization.publicKey(),
      name: 'Emergency relief 2026',
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      committedAmount: 10_000,
      approvedAmount: 8_000,
      allocatedAmount: 5_000,
      disbursedAmount: 2_000,
      version: 1,
      createdBy: session.address,
    });
    const programmeId = created.body.programme.id;
    programmeIds.add(programmeId);
    expect(created.body.versions).toHaveLength(1);
    expect(created.body.versions[0]).toMatchObject({
      version: 1,
      actorWallet: session.address,
      changedFields: {
        committedAmount: 10_000,
        approvedAmount: 8_000,
        allocatedAmount: 5_000,
        disbursedAmount: 2_000,
      },
      reason: 'Initial programme commitment',
    });

    // Creating a programme never creates an aid record or disbursement batch.
    const afterRecords = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM aid_records',
    );
    const afterBatches = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM disbursement_batches',
    );
    expect(Number(afterRecords.rows[0].count)).toBe(Number(beforeRecords.rows[0].count));
    expect(Number(afterBatches.rows[0].count)).toBe(Number(beforeBatches.rows[0].count));

    await expectAuditEvent('programme_created', session.address, {
      metadata: { organizationWallet: organization.publicKey(), version: 1 },
    });
  }, 120_000);

  it('rejects invalid dates and unknown organizations with 4xx', async () => {
    const adminSession = await login(admin);
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const session = await login(organization);
    await selectOrganization(session, organization.publicKey());

    const invalidDateCases = [
      { startDate: 'not-a-date', endDate: '2026-12-31' },
      { startDate: '2026-13-01', endDate: '2026-12-31' },
      { startDate: '2026-12-31', endDate: '2026-01-01' },
      { startDate: '2026-01-01', endDate: '2026-13-01' },
    ];
    for (const dates of invalidDateCases) {
      const response = await request(app)
        .post('/api/programmes')
        .set('Origin', origin)
        .set('Cookie', session.cookie)
        .send({
          csrfToken: session.csrfToken,
          name: 'Date probe ' + randomBytes(4).toString('hex'),
          ...dates,
          committedAmount: 1_000,
          approvedAmount: 0,
          allocatedAmount: 0,
          disbursedAmount: 0,
          reason: 'Date validation probe',
        });
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/date/i);
    }

    // Unknown organization: tenant denial.
    const unknownOrg = Keypair.random().publicKey();
    const unknownOrgResponse = await request(app)
      .post('/api/programmes')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: unknownOrg,
        name: 'Tenant probe',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        committedAmount: 1_000,
        approvedAmount: 0,
        allocatedAmount: 0,
        disbursedAmount: 0,
        reason: 'Tenant denial probe',
      });
    expect(unknownOrgResponse.status).toBe(404);
    expect(unknownOrgResponse.body.error).toMatch(/organization/i);

    // Forged organization context.
    const forgedResponse = await request(app)
      .post('/api/programmes')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: admin.publicKey(),
        name: 'Forged probe',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        committedAmount: 1_000,
        approvedAmount: 0,
        allocatedAmount: 0,
        disbursedAmount: 0,
        reason: 'Forged context probe',
      });
    expect(forgedResponse.status).toBe(403);
  }, 120_000);

  it('reads one programme scoped to the active organization', async () => {
    const adminSession = await login(admin);
    const organization = Keypair.random();
    const otherOrganization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    await assignRole(adminSession, otherOrganization, 'organization');
    const session = await login(organization);
    await selectOrganization(session, organization.publicKey());

    const created = await request(app)
      .post('/api/programmes')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        name: 'Scoped read programme',
        startDate: '2026-02-01',
        endDate: '2026-11-30',
        committedAmount: 5_000,
        approvedAmount: 4_000,
        allocatedAmount: 3_000,
        disbursedAmount: 1_000,
        reason: 'Scoped read probe',
      });
    expect(created.status).toBe(201);
    const programmeId = created.body.programme.id;
    programmeIds.add(programmeId);

    const fetched = await request(app)
      .get('/api/programmes/' + programmeId)
      .set('Cookie', session.cookie);
    expect(fetched.status).toBe(200);
    expect(fetched.body.programme.id).toBe(programmeId);
    expect(fetched.body.programme.name).toBe('Scoped read programme');
    expect(fetched.body.programme.committedAmount).toBe(5_000);
    expect(fetched.body.programme.approvedAmount).toBe(4_000);
    expect(fetched.body.programme.allocatedAmount).toBe(3_000);
    expect(fetched.body.programme.disbursedAmount).toBe(1_000);
    expect(fetched.body.versions).toHaveLength(1);

    // Another organization cannot read the programme.
    const otherSession = await login(otherOrganization);
    await selectOrganization(otherSession, otherOrganization.publicKey());
    const denied = await request(app)
      .get('/api/programmes/' + programmeId)
      .set('Cookie', otherSession.cookie);
    expect(denied.status).toBe(403);

    const missing = await request(app)
      .get('/api/programmes/no-such-programme')
      .set('Cookie', session.cookie);
    expect(missing.status).toBe(404);
  }, 120_000);

  it('updates a programme, bumps version, appends history, and emits audit', async () => {
    const adminSession = await login(admin);
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const session = await login(organization);
    await selectOrganization(session, organization.publicKey());

    const created = await request(app)
      .post('/api/programmes')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        name: 'Update probe programme',
        startDate: '2026-01-01',
        endDate: '2026-06-30',
        committedAmount: 1_000,
        approvedAmount: 800,
        allocatedAmount: 500,
        disbursedAmount: 200,
        reason: 'Update probe initial',
      });
    expect(created.status).toBe(201);
    const programmeId = created.body.programme.id;
    programmeIds.add(programmeId);

    const updated = await request(app)
      .put('/api/programmes/' + programmeId)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        name: 'Update probe programme revised',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        committedAmount: 1_000,
        approvedAmount: 1_200,
        allocatedAmount: 700,
        disbursedAmount: 300,
        reason: 'Increased approvals and allocation',
      });
    expect(updated.status).toBe(200);
    expect(updated.body.programme.version).toBe(2);
    expect(updated.body.programme.name).toBe('Update probe programme revised');
    expect(updated.body.programme.startDate).toBe('2026-01-01');
    expect(updated.body.programme.endDate).toBe('2026-12-31');
    expect(updated.body.programme.committedAmount).toBe(1_000);
    expect(updated.body.programme.approvedAmount).toBe(1_200);
    expect(updated.body.programme.allocatedAmount).toBe(700);
    expect(updated.body.programme.disbursedAmount).toBe(300);
    expect(updated.body.versions).toHaveLength(2);
    expect(updated.body.versions.map((version: { version: number }) => version.version)).toEqual([
      1, 2,
    ]);
    expect(updated.body.versions[1]).toMatchObject({
      version: 2,
      actorWallet: session.address,
      changedFields: { approvedAmount: 1_200, allocatedAmount: 700, disbursedAmount: 300 },
      reason: 'Increased approvals and allocation',
    });
    await expectAuditEvent('programme_updated', session.address, {
      metadata: { programmeId, version: 2 },
    });

    // Updating with nothing changed is rejected.
    const unchanged = await request(app)
      .put('/api/programmes/' + programmeId)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        name: 'Update probe programme revised',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        committedAmount: 1_000,
        approvedAmount: 1_200,
        allocatedAmount: 700,
        disbursedAmount: 300,
        reason: 'No real change',
      });
    expect(unchanged.status).toBe(400);

    // Earlier history is retained.
    const history = await pool.query<{ version: number; changed_fields: Record<string, number> }>(
      `SELECT version, changed_fields FROM programme_versions
       WHERE programme_id = $1 ORDER BY version ASC`,
      [programmeId],
    );
    expect(history.rows).toHaveLength(2);
    expect(history.rows[0].changed_fields).toEqual({
      committedAmount: 1_000,
      approvedAmount: 800,
      allocatedAmount: 500,
      disbursedAmount: 200,
    });
  }, 120_000);

  it('lists programmes only for the active organization and allows admin cross-org filter', async () => {
    const adminSession = await login(admin);
    const organization = Keypair.random();
    const otherOrganization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    await assignRole(adminSession, otherOrganization, 'organization');
    const session = await login(organization);
    await selectOrganization(session, organization.publicKey());

    await request(app)
      .post('/api/programmes')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        name: 'Org A programme',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        committedAmount: 1_000,
        approvedAmount: 0,
        allocatedAmount: 0,
        disbursedAmount: 0,
        reason: 'Org A',
      });

    const otherSession = await login(otherOrganization);
    await selectOrganization(otherSession, otherOrganization.publicKey());
    await request(app)
      .post('/api/programmes')
      .set('Origin', origin)
      .set('Cookie', otherSession.cookie)
      .send({
        csrfToken: otherSession.csrfToken,
        name: 'Org B programme',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        committedAmount: 2_000,
        approvedAmount: 0,
        allocatedAmount: 0,
        disbursedAmount: 0,
        reason: 'Org B',
      });

    const orgAList = await request(app).get('/api/programmes').set('Cookie', session.cookie);
    expect(orgAList.status).toBe(200);
    expect(orgAList.body.programmes).toHaveLength(1);
    expect(orgAList.body.programmes[0].name).toBe('Org A programme');

    const adminList = await request(app).get('/api/programmes').set('Cookie', adminSession.cookie);
    expect(adminList.status).toBe(200);
    const names = adminList.body.programmes.map((programme: { name: string }) => programme.name);
    expect(names).toContain('Org A programme');
    expect(names).toContain('Org B programme');

    const adminOrgB = await request(app)
      .get('/api/programmes')
      .query({ organization: otherOrganization.publicKey() })
      .set('Cookie', adminSession.cookie);
    expect(adminOrgB.status).toBe(200);
    expect(adminOrgB.body.programmes).toHaveLength(1);
    expect(adminOrgB.body.programmes[0].name).toBe('Org B programme');
  }, 120_000);
});
