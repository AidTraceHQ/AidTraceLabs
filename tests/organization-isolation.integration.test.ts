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

integration('Organization isolation across tenants', () => {
  const wallets = new Set<string>();
  const recordIds = new Set<string>();
  let admin: Keypair;
  let adminSession: {
    address: string;
    cookie: string;
    csrfToken: string;
    challengeId: string;
  };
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
    expect(typeof challenge.body.expiresAt).toBe('number');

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
      challengeId: challenge.body.challengeId,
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

  function stubMatchingPayment(organization: Keypair, recipient: Keypair, amount = '1.25') {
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
                    amount,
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
    options: { txHash?: string; note?: string; consent?: boolean } = {},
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
        note: options.note ?? 'Private contact note',
        recipientConsent: options.consent || false,
      });
    if (response.body.record?.id) recordIds.add(response.body.record.id);
    return response;
  }

  async function fullRecordBody(
    session: { cookie: string; csrfToken: string },
    record: { id: string },
  ) {
    const fetched = await request(app)
      .get('/api/records/' + record.id)
      .set('Cookie', session.cookie);
    return {
      csrfToken: session.csrfToken,
      recipient: fetched.body.record.recipient,
      recipientAddress: fetched.body.record.recipientAddress,
      purpose: fetched.body.record.purpose,
      amount: fetched.body.record.amount,
      asset: fetched.body.record.asset,
      assetIssuer: fetched.body.record.assetIssuer || '',
      network: fetched.body.record.network,
      txHash: fetched.body.record.txHash,
      date: fetched.body.record.date,
      note: fetched.body.record.note,
      recipientConsent: fetched.body.record.recipientConsent || false,
    };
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

  it('keeps two organizations, their members, and their records in distinct tenants', async () => {
    const recipientA = Keypair.random();
    const recipientB = Keypair.random();
    wallets.add(recipientA.publicKey());
    wallets.add(recipientB.publicKey());

    const sessionA = await login(organizationA);
    const sessionB = await login(organizationB);

    stubMatchingPayment(organizationA, recipientA);
    const recordA = await createRecord(sessionA, recipientA, 'Tenant A disbursement');
    expect(recordA.status).toBe(201);
    expect(recordA.body.record.organization).toBe(organizationA.publicKey());

    stubMatchingPayment(organizationB, recipientB);
    const recordB = await createRecord(sessionB, recipientB, 'Tenant B disbursement');
    expect(recordB.status).toBe(201);
    expect(recordB.body.record.organization).toBe(organizationB.publicKey());

    const tenants = await pool.query<{ organization_wallet: string }>(
      `SELECT DISTINCT organization_wallet
       FROM aid_records
       WHERE id = ANY($1::text[])
       ORDER BY organization_wallet`,
      [[recordA.body.record.id, recordB.body.record.id]],
    );
    expect(tenants.rows.map((row) => row.organization_wallet).sort()).toEqual(
      [organizationA.publicKey(), organizationB.publicKey()].sort(),
    );

    const viewA = await request(app)
      .get('/api/transparency')
      .query({ organization: organizationA.publicKey() })
      .set('Cookie', sessionA.cookie);
    expect(viewA.status).toBe(200);
    expect(viewA.body.records.map((record: { id: string }) => record.id)).toEqual([
      recordA.body.record.id,
    ]);

    const viewB = await request(app)
      .get('/api/transparency')
      .query({ organization: organizationB.publicKey() })
      .set('Cookie', sessionB.cookie);
    expect(viewB.status).toBe(200);
    expect(viewB.body.records.map((record: { id: string }) => record.id)).toEqual([
      recordB.body.record.id,
    ]);
  }, 120_000);

  it('denies cross-organization writes', async () => {
    const recipient = Keypair.random();
    wallets.add(recipient.publicKey());

    const sessionA = await login(organizationA);
    const sessionB = await login(organizationB);
    const donor = Keypair.random();
    wallets.add(donor.publicKey());
    const donorSession = await login(donor);

    stubMatchingPayment(organizationA, recipient);
    const owned = await createRecord(sessionA, recipient, 'Owned record');
    expect(owned.status).toBe(201);
    const recordId = owned.body.record.id;

    const editForeign = await request(app)
      .put('/api/records/' + recordId)
      .set('Origin', origin)
      .set('Cookie', sessionB.cookie)
      .send(await fullRecordBody(sessionB, owned.body.record));
    expect(editForeign.status).toBe(403);

    const voidForeign = await request(app)
      .post('/api/records/' + recordId + '/void')
      .set('Origin', origin)
      .set('Cookie', sessionB.cookie)
      .send({ csrfToken: sessionB.csrfToken, reason: 'Cross-tenant void attempt' });
    expect(voidForeign.status).toBe(403);

    const createAsDonor = await createRecord(donorSession, recipient, 'Donor record');
    expect(createAsDonor.status).toBe(403);

    const untouched = await request(app).get('/api/records/' + recordId);
    expect(untouched.status).toBe(200);
    expect(untouched.body.record.id).toBe(recordId);
    expect(untouched.body.record.note).toBe('Private contact note');
  }, 120_000);

  it('denies cross-organization reads of private data while keeping public routes open', async () => {
    const recipient = Keypair.random();
    wallets.add(recipient.publicKey());

    const sessionA = await login(organizationA);
    const sessionB = await login(organizationB);

    const created = await createRecord(sessionA, recipient, 'Cross-tenant private record', {
      txHash: '',
    });
    expect(created.status).toBe(201);
    const recordId = created.body.record.id;

    const foreignView = await request(app)
      .get('/api/records/' + recordId)
      .set('Cookie', sessionB.cookie);
    expect(foreignView.status).toBe(200);
    expect(foreignView.body.record.recipient).toMatch(/^Beneficiary-/);
    expect(foreignView.body.record.recipientAddress).toBe('');
    expect(foreignView.body.record.txHash).toBe('');
    expect(foreignView.body.record.note).toBe('');
    expect(foreignView.body.record.verification?.destination).toBeUndefined();

    const foreignList = await request(app)
      .get('/api/transparency')
      .query({ q: 'Cross-tenant private record' })
      .set('Cookie', sessionB.cookie);
    expect(foreignList.status).toBe(200);
    const foreignRow = foreignList.body.records.find(
      (record: { id: string }) => record.id === recordId,
    );
    expect(foreignRow?.recipientAddress).toBe('');
    expect(foreignRow?.note).toBe('');

    const ownerView = await request(app)
      .get('/api/records/' + recordId)
      .set('Cookie', sessionA.cookie);
    expect(ownerView.status).toBe(200);
    expect(ownerView.body.record.recipient).toBe('Confidential beneficiary');
    expect(ownerView.body.record.recipientAddress).toBe(recipient.publicKey());
    expect(ownerView.body.record.note).toBe('Private contact note');

    const adminView = await request(app)
      .get('/api/records/' + recordId)
      .set('Cookie', adminSession.cookie);
    expect(adminView.status).toBe(200);
    expect(adminView.body.record.recipientAddress).toBe(recipient.publicKey());

    const anonymous = await request(app).get('/api/transparency');
    expect(anonymous.status).toBe(200);

    const anonymousRecord = await request(app).get('/api/records/' + recordId);
    expect(anonymousRecord.status).toBe(200);
    expect(anonymousRecord.body.record.recipientAddress).toBe('');

    const anonymousWrite = await request(app).post('/api/records').set('Origin', origin).send({});
    expect(anonymousWrite.status).toBe(401);

    const health = await request(app).get('/api/_healthcheck');
    expect(health.status).toBe(200);
  }, 120_000);

  it('preserves public record privacy for viewers outside the organization', async () => {
    const recipient = Keypair.random();
    wallets.add(recipient.publicKey());

    const sessionB = await login(organizationB);
    const created = await createRecord(sessionB, recipient, 'Public privacy record', {
      txHash: '',
    });
    expect(created.status).toBe(201);
    const recordId = created.body.record.id;

    const publicResponse = await request(app).get('/api/records/' + encodeURIComponent(recordId));
    expect(publicResponse.status).toBe(200);
    expect(publicResponse.body.record.recipient).toMatch(/^Beneficiary-/);
    expect(publicResponse.body.record.recipient).not.toBe('Confidential beneficiary');
    expect(publicResponse.body.record.recipientAddress).toBe('');
    expect(publicResponse.body.record.txHash).toBe('');
    expect(publicResponse.body.record.note).toBe('');

    const ownerResponse = await request(app)
      .get('/api/records/' + recordId)
      .set('Cookie', sessionB.cookie);
    expect(ownerResponse.status).toBe(200);
    expect(ownerResponse.body.record.recipient).toBe('Confidential beneficiary');
    expect(ownerResponse.body.record.recipientAddress).toBe(recipient.publicKey());
    expect(ownerResponse.body.record.txHash).toBe('');
    expect(ownerResponse.body.record.note).toBe('Private contact note');
  }, 120_000);
});
