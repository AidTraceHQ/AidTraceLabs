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

integration(
  'Append-Only Corrections: Sequential corrections, permissions, immutable prior versions',
  () => {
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
            await maintenancePool.query('DELETE FROM aid_records WHERE id = ANY($1::text[])', [
              ids,
            ]);
          }
          await maintenancePool.query(
            'DELETE FROM record_corrections WHERE corrected_by = ANY($1::text[]) OR record_id = ANY($2::text[])',
            [addresses, ids],
          );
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
          await maintenancePool.query(
            'DELETE FROM sessions WHERE wallet_address = ANY($1::text[])',
            [addresses],
          );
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

    it('creates a correction with reason and actor, increments version', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'Correction test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;
      const originalVersion = record.body.record.version;

      const correctionResponse = await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Corrected recipient name typo',
          recipient: 'Corrected Beneficiary Name',
          recipientAddress: recipient.publicKey(),
          purpose: 'Correction test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });
      expect(correctionResponse.status).toBe(201);
      expect(correctionResponse.body.correction.correctionNumber).toBe(1);
      expect(correctionResponse.body.correction.correctedBy).toBe(organization.publicKey());
      expect(correctionResponse.body.correction.reason).toBe('Corrected recipient name typo');
      expect(correctionResponse.body.correction.fieldsChanged).toContain('recipientName');

      const updatedRecord = await request(app)
        .get(`/api/records/${recordId}`)
        .set('Cookie', orgSession.cookie);
      expect(updatedRecord.body.record.version).toBe(originalVersion + 1);

      await expectAuditEvent('record_corrected', organization.publicKey(), {
        recordId,
        metadata: {
          correctionNumber: 1,
          fieldsChanged: expect.arrayContaining(['recipientName']),
          newVersion: originalVersion + 1,
        },
      });
    });

    it('stores previous and new values for each corrected field', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'Field tracking test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      const correctionResponse = await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Updated amount and purpose',
          recipient: 'Original Beneficiary',
          recipientAddress: recipient.publicKey(),
          purpose: 'Updated purpose for clarity',
          amount: '2.50',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });
      expect(correctionResponse.status).toBe(201);

      const correctionsList = await request(app)
        .get(`/api/records/${recordId}/corrections`)
        .set('Cookie', orgSession.cookie);
      expect(correctionsList.status).toBe(200);
      expect(correctionsList.body.corrections).toHaveLength(1);
      const correction = correctionsList.body.corrections[0];
      expect(correction.previousValues.amountStroops).toBe('12500000');
      expect(correction.newValues.amountStroops).toBe('25000000');
      expect(correction.previousValues.purpose).toBe('Field tracking test');
      expect(correction.newValues.purpose).toBe('Updated purpose for clarity');
      expect(correction.fieldsChanged).toContain('amountStroops');
      expect(correction.fieldsChanged).toContain('purpose');
    });

    it('allows sequential corrections, each with incrementing correction number', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'Sequential corrections test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'First correction',
          recipient: 'First Corrected Name',
          recipientAddress: recipient.publicKey(),
          purpose: 'Sequential corrections test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });

      await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Second correction',
          recipient: 'Second Corrected Name',
          recipientAddress: recipient.publicKey(),
          purpose: 'Sequential corrections test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });

      const correctionsList = await request(app)
        .get(`/api/records/${recordId}/corrections`)
        .set('Cookie', orgSession.cookie);
      expect(correctionsList.status).toBe(200);
      expect(correctionsList.body.corrections).toHaveLength(2);
      expect(correctionsList.body.corrections[0].correctionNumber).toBe(1);
      expect(correctionsList.body.corrections[1].correctionNumber).toBe(2);
      expect(correctionsList.body.corrections[0].reason).toBe('First correction');
      expect(correctionsList.body.corrections[1].reason).toBe('Second correction');
    });

    it('prior correction versions remain immutable and accessible', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'Immutable history test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Initial correction',
          recipient: 'Corrected Once',
          recipientAddress: recipient.publicKey(),
          purpose: 'Immutable history test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });

      await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Follow-up correction',
          recipient: 'Corrected Twice',
          recipientAddress: recipient.publicKey(),
          purpose: 'Immutable history test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });

      const correctionsList = await request(app)
        .get(`/api/records/${recordId}/corrections`)
        .set('Cookie', orgSession.cookie);
      expect(correctionsList.body.corrections).toHaveLength(2);

      const firstCorrection = correctionsList.body.corrections[0];
      expect(firstCorrection.correctionNumber).toBe(1);
      expect(firstCorrection.previousValues.recipientName).toBe('Confidential beneficiary');
      expect(firstCorrection.newValues.recipientName).toBe('Corrected Once');

      const secondCorrection = correctionsList.body.corrections[1];
      expect(secondCorrection.correctionNumber).toBe(2);
      expect(secondCorrection.previousValues.recipientName).toBe('Corrected Once');
      expect(secondCorrection.newValues.recipientName).toBe('Corrected Twice');
    });

    it('rejects correction with no actual field changes', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'No changes test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      const correctionResponse = await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Attempting correction with no changes',
          recipient: 'Confidential beneficiary',
          recipientAddress: recipient.publicKey(),
          purpose: 'No changes test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });
      expect(correctionResponse.status).toBe(400);
      expect(correctionResponse.body.error).toContain('requires at least one field change');
    });

    it('rejects correction on voided record', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'Void then correct test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      await request(app)
        .post(`/api/records/${recordId}/void`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({ csrfToken: orgSession.csrfToken, reason: 'Record was voided' });

      const correctionResponse = await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Trying to correct voided record',
          recipient: 'Confidential beneficiary',
          recipientAddress: recipient.publicKey(),
          purpose: 'Void then correct test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });
      expect(correctionResponse.status).toBe(409);
      expect(correctionResponse.body.error).toContain('Voided records cannot be corrected');
    });

    it('enforces optimistic locking with expectedVersion', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'Optimistic locking test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;
      const originalVersion = record.body.record.version;

      await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'First correction',
          recipient: 'Corrected Name',
          recipientAddress: recipient.publicKey(),
          purpose: 'Optimistic locking test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });

      const staleResponse = await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Stale correction attempt',
          expectedVersion: originalVersion,
          recipient: 'Stale Attempt',
          recipientAddress: recipient.publicKey(),
          purpose: 'Optimistic locking test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });
      expect(staleResponse.status).toBe(409);
      expect(staleResponse.body.error).toContain('Record changed concurrently');
    });

    it('denies correction by non-owner organization', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const otherOrg = Keypair.random();
      await assignRole(adminSession, otherOrg, 'organization');
      const otherOrgSession = await login(otherOrg);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'Ownership test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      const correctionResponse = await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', otherOrgSession.cookie)
        .send({
          csrfToken: otherOrgSession.csrfToken,
          reason: 'Unauthorized correction attempt',
          recipient: 'Hacked Name',
          recipientAddress: recipient.publicKey(),
          purpose: 'Ownership test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });
      expect(correctionResponse.status).toBe(403);
      expect(correctionResponse.body.error).toContain('can correct only their own records');
    });

    it('allows admin to correct any record', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'Admin correction test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      const correctionResponse = await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', adminSession.cookie)
        .send({
          csrfToken: adminSession.csrfToken,
          reason: 'Admin correcting record',
          recipient: 'Admin Corrected',
          recipientAddress: recipient.publicKey(),
          purpose: 'Admin correction test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });
      expect(correctionResponse.status).toBe(201);
      expect(correctionResponse.body.correction.correctedBy).toBe(admin.publicKey());
    });

    it('current-vs-history endpoint shows current values and full history', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'History view test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Correction one',
          recipient: 'First Correction',
          recipientAddress: recipient.publicKey(),
          purpose: 'History view test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });

      const historyResponse = await request(app)
        .get(`/api/records/${recordId}/current-vs-history`)
        .set('Cookie', orgSession.cookie);
      expect(historyResponse.status).toBe(200);
      expect(historyResponse.body.currentValues.recipientName).toBe('First Correction');
      expect(historyResponse.body.currentValues.version).toBe(2);
      expect(historyResponse.body.history).toHaveLength(1);
      expect(historyResponse.body.history[0].correctionNumber).toBe(1);
      expect(historyResponse.body.riskIndicators).toContain('Record has 1 correction(s) applied.');
      expect(historyResponse.body.riskIndicators[1]).toContain('Last correction (#1) by');
      expect(historyResponse.body.riskIndicators[1]).toContain('Correction one');
    });

    it('risk indicators explain trigger without labeling organization fraudulent', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'Risk indicator test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Fixed data entry error in amount',
          recipient: 'Confidential beneficiary',
          recipientAddress: recipient.publicKey(),
          purpose: 'Risk indicator test',
          amount: '5.00',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });

      const historyResponse = await request(app)
        .get(`/api/records/${recordId}/current-vs-history`)
        .set('Cookie', orgSession.cookie);
      expect(historyResponse.status).toBe(200);
      for (const indicator of historyResponse.body.riskIndicators) {
        expect(indicator.toLowerCase()).not.toContain('fraud');
        expect(indicator.toLowerCase()).not.toContain('fraudulent');
      }
    });

    it('beneficiary can view corrections for their records', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const recipient = Keypair.random();
      await assignRole(adminSession, recipient, 'beneficiary');
      const recipientSession = await login(recipient);
      const record = await createRecord(orgSession, recipient, 'Beneficiary view test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Correction for beneficiary view',
          recipient: 'Updated Name',
          recipientAddress: recipient.publicKey(),
          purpose: 'Beneficiary view test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });

      const correctionsList = await request(app)
        .get(`/api/records/${recordId}/corrections`)
        .set('Cookie', recipientSession.cookie);
      expect(correctionsList.status).toBe(200);
      expect(correctionsList.body.corrections).toHaveLength(1);

      const historyResponse = await request(app)
        .get(`/api/records/${recordId}/current-vs-history`)
        .set('Cookie', recipientSession.cookie);
      expect(historyResponse.status).toBe(200);
      expect(historyResponse.body.history).toHaveLength(1);
    });

    it('unauthorized user cannot view corrections', async () => {
      const organization = Keypair.random();
      await assignRole(adminSession, organization, 'organization');
      const orgSession = await login(organization);
      const otherOrg = Keypair.random();
      await assignRole(adminSession, otherOrg, 'organization');
      const otherOrgSession = await login(otherOrg);
      const recipient = Keypair.random();
      const record = await createRecord(orgSession, recipient, 'Unauthorized view test');
      expect(record.status).toBe(201);
      const recordId = record.body.record.id;

      await request(app)
        .post(`/api/records/${recordId}/corrections`)
        .set('Origin', origin)
        .set('Cookie', orgSession.cookie)
        .send({
          csrfToken: orgSession.csrfToken,
          reason: 'Correction to test unauthorized view',
          recipient: 'Updated Name',
          recipientAddress: recipient.publicKey(),
          purpose: 'Unauthorized view test',
          amount: '1.25',
          asset: 'XLM',
          assetIssuer: '',
          network: 'testnet',
          txHash: '',
          date: '2026-01-15',
          note: 'Private contact note',
          recipientConsent: false,
        });

      const correctionsList = await request(app)
        .get(`/api/records/${recordId}/corrections`)
        .set('Cookie', otherOrgSession.cookie);
      expect(correctionsList.status).toBe(403);
    });
  },
);
