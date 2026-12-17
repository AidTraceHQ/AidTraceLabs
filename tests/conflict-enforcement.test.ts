import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';

const origin = 'http://localhost:5173';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('COI Enforcement: Auditor assignments and conflict declarations', () => {
  const wallets = new Set<string>();
  const recordIds = new Set<string>();
  let admin: Keypair;
  let adminSession: { cookie: string; csrfToken: string; address: string };

  afterEach(() => vi.unstubAllGlobals());

  async function expectAuditEvent(
    action: string,
    actorWallet: string,
    expected: {
      subjectWallet?: string;
      recordId?: string;
      metadata?: Record<string, unknown>;
    } = {},
  ) {
    const subjectWallet = expected.subjectWallet ?? null;
    const recordId = expected.recordId ?? null;
    const result = await pool.query<{
      action: string;
      actor_wallet: string;
      subject_wallet: string | null;
      record_id: string | null;
      metadata_json: Record<string, unknown>;
    }>(
      `SELECT action, actor_wallet, subject_wallet, record_id, metadata_json
       FROM audit_events
       WHERE action = $1 AND actor_wallet = $2
         AND subject_wallet IS NOT DISTINCT FROM $3
         AND record_id IS NOT DISTINCT FROM $4
       ORDER BY created_at DESC
       LIMIT 1`,
      [action, actorWallet, subjectWallet, recordId],
    );
    expect(result.rows[0], `Missing ${action} audit event for ${actorWallet}`).toMatchObject({
      action,
      actor_wallet: actorWallet,
      subject_wallet: subjectWallet,
      record_id: recordId,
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
    return { address, cookie, csrfToken: verified.body.session.csrfToken };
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

  async function createRecord(
    session: { cookie: string; csrfToken: string },
    recipient: Keypair,
    purpose: string,
    options: { txHash?: string; consent?: boolean } = {},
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
        recipientConsent: options.consent || false,
      });
    if (response.body.record?.id) recordIds.add(response.body.record.id);
    return response;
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
  });

  afterAll(async () => {
    const addresses = [...wallets];
    const ids = [...recordIds];
    const maintenancePool = new Pool({
      connectionString: process.env.DATABASE_URL_UNPOOLED,
    });
    try {
      if (addresses.length) {
        await maintenancePool.query(
          `DELETE FROM audit_events
           WHERE actor_wallet = ANY($1::text[]) OR subject_wallet = ANY($1::text[])
              OR record_id = ANY($2::text[])`,
          [addresses, ids],
        );
        if (ids.length) {
          await maintenancePool.query(
            'DELETE FROM verification_results WHERE aid_record_id = ANY($1::text[])',
            [ids],
          );
          await maintenancePool.query('DELETE FROM aid_records WHERE id = ANY($1::text[])', [ids]);
        }
        await maintenancePool.query(
          'DELETE FROM auditor_assignment_versions WHERE changed_by = ANY($1::text[])',
          [addresses],
        );
        await maintenancePool.query(
          'DELETE FROM auditor_assignments WHERE assigned_by = ANY($1::text[]) OR auditor_wallet = ANY($1::text[])',
          [addresses],
        );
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

  it('denies review when no auditor is assigned', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'No auditor test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const response = await request(app)
      .get(`/api/records/${recordId}/review-status`)
      .set('Cookie', orgSession.cookie);
    expect(response.status).toBe(200);
    expect(response.body.reviewStatus).toBe('no-auditor-assigned');
    expect(response.body.canApprove).toBe(false);
    expect(response.body.riskIndicators).toEqual([]);
    expect(response.body.assignments).toEqual([]);
  });

  it('allows admin to assign an auditor', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Assign auditor test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    expect(assignResponse.status).toBe(201);
    expect(assignResponse.body.assignment.recordId).toBe(recordId);
    expect(assignResponse.body.assignment.auditorWallet).toBe(auditor.publicKey());
    expect(assignResponse.body.assignment.conflictDeclared).toBe(false);
    expect(assignResponse.body.assignment.declaredAt).toBeUndefined();
    expect(assignResponse.body.assignment.version).toBe(1);

    await expectAuditEvent('auditor_assigned', admin.publicKey(), {
      subjectWallet: auditor.publicKey(),
      recordId,
      metadata: { assignedBy: admin.publicKey() },
    });
  });

  it('rejects assigning auditor who is the record organization', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Self-audit rejection test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({
        csrfToken: adminSession.csrfToken,
        recordId,
        auditorWallet: organization.publicKey(),
      });
    expect(assignResponse.status).toBe(409);
    expect(assignResponse.body.error).toContain('Auditor cannot be the record organization');
  });

  it('rejects duplicate auditor assignment', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Duplicate assignment test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });

    const duplicateResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    expect(duplicateResponse.status).toBe(409);
    expect(duplicateResponse.body.error).toContain('already assigned');
  });

  it('shows pending-declaration when auditor has not declared', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Pending declaration test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });

    const reviewResponse = await request(app)
      .get(`/api/records/${recordId}/review-status`)
      .set('Cookie', orgSession.cookie);
    expect(reviewResponse.status).toBe(200);
    expect(reviewResponse.body.reviewStatus).toBe('pending-declaration');
    expect(reviewResponse.body.canApprove).toBe(false);
    expect(reviewResponse.body.riskIndicators).toContain(
      '1 auditor(s) have not yet declared conflict of interest status.',
    );
    expect(reviewResponse.body.assignments).toHaveLength(1);
  });

  it('allows auditor to declare no conflict', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const auditorSession = await login(auditor);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'No conflict declaration test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    const assignmentId = assignResponse.body.assignment.id;

    const declareResponse = await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditorSession.cookie)
      .send({ csrfToken: auditorSession.csrfToken, assignmentId, conflictDeclared: false });
    expect(declareResponse.status).toBe(200);
    expect(declareResponse.body.assignment.conflictDeclared).toBe(false);
    expect(declareResponse.body.assignment.declaredAt).toBeDefined();
    expect(declareResponse.body.assignment.version).toBe(2);

    await expectAuditEvent('auditor_conflict_declared', auditor.publicKey(), {
      subjectWallet: auditor.publicKey(),
      recordId,
      metadata: {
        conflictDeclared: false,
        conflictSummary: '',
        previousConflictDeclared: false,
        version: 2,
      },
    });

    const reviewResponse = await request(app)
      .get(`/api/records/${recordId}/review-status`)
      .set('Cookie', orgSession.cookie);
    expect(reviewResponse.status).toBe(200);
    expect(reviewResponse.body.reviewStatus).toBe('ready-for-review');
    expect(reviewResponse.body.canApprove).toBe(true);
    expect(reviewResponse.body.riskIndicators).toEqual([]);
  });

  it('allows auditor to declare conflict with summary', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const auditorSession = await login(auditor);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Conflict declaration test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    const assignmentId = assignResponse.body.assignment.id;

    const declareResponse = await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditorSession.cookie)
      .send({
        csrfToken: auditorSession.csrfToken,
        assignmentId,
        conflictDeclared: true,
        conflictSummary: 'Auditor has a financial interest in the recipient organization.',
      });
    expect(declareResponse.status).toBe(200);
    expect(declareResponse.body.assignment.conflictDeclared).toBe(true);
    expect(declareResponse.body.assignment.conflictSummary).toBe(
      'Auditor has a financial interest in the recipient organization.',
    );
    expect(declareResponse.body.assignment.declaredAt).toBeDefined();
    expect(declareResponse.body.assignment.version).toBe(2);

    await expectAuditEvent('auditor_conflict_declared', auditor.publicKey(), {
      subjectWallet: auditor.publicKey(),
      recordId,
      metadata: {
        conflictDeclared: true,
        conflictSummary: 'Auditor has a financial interest in the recipient organization.',
        previousConflictDeclared: false,
        version: 2,
      },
    });

    const reviewResponse = await request(app)
      .get(`/api/records/${recordId}/review-status`)
      .set('Cookie', orgSession.cookie);
    expect(reviewResponse.status).toBe(200);
    expect(reviewResponse.body.reviewStatus).toBe('conflict-declared');
    expect(reviewResponse.body.canApprove).toBe(false);
    expect(reviewResponse.body.riskIndicators).toContain(
      'Conflict of interest declared by 1 auditor(s).',
    );
    expect(reviewResponse.body.riskIndicators).toContain(
      'Conflict detail: Auditor has a financial interest in the recipient organization.',
    );
  });

  it('rejects conflict declaration without summary', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const auditorSession = await login(auditor);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Missing summary test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    const assignmentId = assignResponse.body.assignment.id;

    const declareResponse = await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditorSession.cookie)
      .send({ csrfToken: auditorSession.csrfToken, assignmentId, conflictDeclared: true });
    expect(declareResponse.status).toBe(400);
    expect(declareResponse.body.error).toContain('Conflict summary must be at least 5 characters');
  });

  it('rejects conflict declaration with too short summary', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const auditorSession = await login(auditor);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Short summary test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    const assignmentId = assignResponse.body.assignment.id;

    const declareResponse = await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditorSession.cookie)
      .send({
        csrfToken: auditorSession.csrfToken,
        assignmentId,
        conflictDeclared: true,
        conflictSummary: 'Yes',
      });
    expect(declareResponse.status).toBe(400);
    expect(declareResponse.body.error).toContain('at least 5 characters');
  });

  it('rejects no-conflict declaration with summary', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const auditorSession = await login(auditor);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'No conflict with summary test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    const assignmentId = assignResponse.body.assignment.id;

    const declareResponse = await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditorSession.cookie)
      .send({
        csrfToken: auditorSession.csrfToken,
        assignmentId,
        conflictDeclared: false,
        conflictSummary: 'No conflict here',
      });
    expect(declareResponse.status).toBe(400);
    expect(declareResponse.body.error).toContain(
      'Conflict summary must be empty when not declaring a conflict',
    );
  });

  it('allows auditor to update declaration from no-conflict to conflict', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const auditorSession = await login(auditor);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Update declaration test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    const assignmentId = assignResponse.body.assignment.id;

    await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditorSession.cookie)
      .send({ csrfToken: auditorSession.csrfToken, assignmentId, conflictDeclared: false });

    const updateResponse = await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditorSession.cookie)
      .send({
        csrfToken: auditorSession.csrfToken,
        assignmentId,
        conflictDeclared: true,
        conflictSummary: 'Discovered new financial relationship.',
      });
    expect(updateResponse.status).toBe(200);
    expect(updateResponse.body.assignment.conflictDeclared).toBe(true);
    expect(updateResponse.body.assignment.conflictSummary).toBe(
      'Discovered new financial relationship.',
    );
    expect(updateResponse.body.assignment.version).toBe(3);

    const versionsResponse = await request(app)
      .get(`/api/auditor/assignments/${assignmentId}/versions`)
      .set('Cookie', auditorSession.cookie);
    expect(versionsResponse.status).toBe(200);
    expect(versionsResponse.body.versions).toHaveLength(2);
    expect(versionsResponse.body.versions[0].version).toBe(2);
    expect(versionsResponse.body.versions[0].conflictDeclared).toBe(false);
    expect(versionsResponse.body.versions[1].version).toBe(3);
    expect(versionsResponse.body.versions[1].conflictDeclared).toBe(true);
    expect(versionsResponse.body.versions[1].conflictSummary).toBe(
      'Discovered new financial relationship.',
    );
  });

  it('allows auditor to update declaration from conflict to no-conflict', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const auditorSession = await login(auditor);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Resolve conflict test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    const assignmentId = assignResponse.body.assignment.id;

    await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditorSession.cookie)
      .send({
        csrfToken: auditorSession.csrfToken,
        assignmentId,
        conflictDeclared: true,
        conflictSummary: 'Initial conflict.',
      });

    const resolveResponse = await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditorSession.cookie)
      .send({ csrfToken: auditorSession.csrfToken, assignmentId, conflictDeclared: false });
    expect(resolveResponse.status).toBe(200);
    expect(resolveResponse.body.assignment.conflictDeclared).toBe(false);
    expect(resolveResponse.body.assignment.conflictSummary).toBeUndefined();
    expect(resolveResponse.body.assignment.version).toBe(3);

    const reviewResponse = await request(app)
      .get(`/api/records/${recordId}/review-status`)
      .set('Cookie', orgSession.cookie);
    expect(reviewResponse.body.reviewStatus).toBe('ready-for-review');
    expect(reviewResponse.body.canApprove).toBe(true);
  });

  it('blocks approval when any auditor declares conflict', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor1 = Keypair.random();
    const auditor2 = Keypair.random();
    await assignRole(adminSession, auditor1, 'organization');
    await assignRole(adminSession, auditor2, 'organization');
    const auditor1Session = await login(auditor1);
    const auditor2Session = await login(auditor2);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Multiple auditors conflict test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor1.publicKey() });
    const assign2 = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor2.publicKey() });

    await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditor1Session.cookie)
      .send({
        csrfToken: auditor1Session.csrfToken,
        assignmentId: assign2.body.assignment.id,
        conflictDeclared: false,
      });

    await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditor2Session.cookie)
      .send({
        csrfToken: auditor2Session.csrfToken,
        assignmentId: assign2.body.assignment.id,
        conflictDeclared: true,
        conflictSummary: 'Auditor 2 has conflict.',
      });

    const reviewResponse = await request(app)
      .get(`/api/records/${recordId}/review-status`)
      .set('Cookie', orgSession.cookie);
    expect(reviewResponse.body.reviewStatus).toBe('conflict-declared');
    expect(reviewResponse.body.canApprove).toBe(false);
    expect(reviewResponse.body.riskIndicators).toContain(
      'Conflict of interest declared by 1 auditor(s).',
    );
  });

  it('allows organization to view their record assignments', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Org view assignments test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });

    const listResponse = await request(app)
      .get('/api/auditor/assignments')
      .query({ recordId })
      .set('Cookie', orgSession.cookie);
    expect(listResponse.status).toBe(200);
    expect(listResponse.body.assignments).toHaveLength(1);
    expect(listResponse.body.assignments[0].recordId).toBe(recordId);
    expect(listResponse.body.assignments[0].auditorWallet).toBe(auditor.publicKey());
  });

  it('allows auditor to view their own assignments', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const auditorSession = await login(auditor);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Auditor view assignments test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });

    const listResponse = await request(app)
      .get('/api/auditor/assignments')
      .query({ auditorWallet: auditor.publicKey() })
      .set('Cookie', auditorSession.cookie);
    expect(listResponse.status).toBe(200);
    expect(listResponse.body.assignments).toHaveLength(1);
    expect(listResponse.body.assignments[0].auditorWallet).toBe(auditor.publicKey());
  });

  it('denies unauthorized access to assignment details', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const otherOrg = Keypair.random();
    await assignRole(adminSession, otherOrg, 'organization');
    const otherOrgSession = await login(otherOrg);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Unauthorized access test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    const assignmentId = assignResponse.body.assignment.id;

    const detailResponse = await request(app)
      .get(`/api/auditor/assignments/${assignmentId}`)
      .set('Cookie', otherOrgSession.cookie);
    expect(detailResponse.status).toBe(404);
  });

  it('risk indicators explain trigger without labeling organization fraudulent', async () => {
    const organization = Keypair.random();
    await assignRole(adminSession, organization, 'organization');
    const orgSession = await login(organization);
    const auditor = Keypair.random();
    await assignRole(adminSession, auditor, 'organization');
    const auditorSession = await login(auditor);
    const recipient = Keypair.random();
    const record = await createRecord(orgSession, recipient, 'Risk indicator test');
    expect(record.status).toBe(201);
    const recordId = record.body.record.id;

    const assignResponse = await request(app)
      .post('/api/auditor/assign')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, recordId, auditorWallet: auditor.publicKey() });
    const assignmentId = assignResponse.body.assignment.id;

    await request(app)
      .post('/api/auditor/declare')
      .set('Origin', origin)
      .set('Cookie', auditorSession.cookie)
      .send({
        csrfToken: auditorSession.csrfToken,
        assignmentId,
        conflictDeclared: true,
        conflictSummary: 'Auditor serves on recipient board.',
      });

    const reviewResponse = await request(app)
      .get(`/api/records/${recordId}/review-status`)
      .set('Cookie', orgSession.cookie);

    expect(reviewResponse.body.riskIndicators).toContain(
      'Conflict of interest declared by 1 auditor(s).',
    );
    expect(reviewResponse.body.riskIndicators).toContain(
      'Conflict detail: Auditor serves on recipient board.',
    );
    for (const indicator of reviewResponse.body.riskIndicators) {
      expect(indicator.toLowerCase()).not.toContain('fraud');
      expect(indicator.toLowerCase()).not.toContain('fraudulent');
    }
  });
});
