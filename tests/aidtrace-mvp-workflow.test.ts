import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';
import { installFakeStorage, type FakeStorage } from './helpers/fake-storage.js';
import { installHorizonMock } from './helpers/horizon-mock.js';

// Donor-to-public-report journey over the modules that exist today: wallet login, organization
// payment record, independent Horizon verification, beneficiary view and the public report.
// Delivery and acknowledgement have no module yet, so the test pins that they are NOT implied.
const origin = 'http://localhost:5173';
const txHash = 'c'.repeat(64);
const recipientName = 'Amina Okafor';
const privateNote = 'Handed over at the clinic on Tuesday';

type Wallet = { keypair: Keypair; cookie: string; csrfToken: string };

async function login(storage: FakeStorage, role?: string): Promise<Wallet> {
  const keypair = Keypair.random();
  if (role) storage.setRole(keypair.publicKey(), role);
  const address = keypair.publicKey();
  const challenge = await request(app)
    .post('/api/auth/challenge')
    .set('Origin', origin)
    .send({ address, network: 'testnet' });
  expect(challenge.status).toBe(200);
  const digest = createHash('sha256')
    .update('Stellar Signed Message:\n')
    .update(challenge.body.message as string)
    .digest();
  const signature = Buffer.from(keypair.sign(digest)).toString('base64');
  const verified = await request(app)
    .post('/api/auth/verify')
    .set('Origin', origin)
    .send({ challengeId: challenge.body.challengeId, address, network: 'testnet', signature });
  expect(verified.status).toBe(200);
  const setCookie = String(verified.headers['set-cookie']);
  const token = /aidtrace_session=([^;]+)/.exec(setCookie)![1];
  return {
    keypair,
    cookie: 'aidtrace_session=' + token,
    csrfToken: verified.body.session.csrfToken as string,
  };
}

describe('AidTrace MVP workflow: donor to public report (deterministic, local mocks)', () => {
  let storage: FakeStorage;
  let horizon: ReturnType<typeof installHorizonMock>;

  beforeAll(() => {
    storage = installFakeStorage();
    horizon = installHorizonMock();
  });
  afterAll(() => {
    horizon.restore();
    storage.restore();
  });

  it('runs every stage in sequence and keeps the stages distinct', async () => {
    const stages: string[] = [];

    // Stage 1: donor signs in with the existing wallet challenge flow (default role).
    const donor = await login(storage);
    const donorMe = await request(app).get('/api/me').set('Cookie', donor.cookie);
    expect(donorMe.body.session).toMatchObject({
      address: donor.keypair.publicKey(),
      role: 'donor',
    });
    stages.push('donor-login');

    // Stage 2: organization and beneficiary sign in; roles come from wallet_roles, not the client.
    const organization = await login(storage, 'organization');
    const beneficiary = await login(storage, 'beneficiary');
    const orgMe = await request(app).get('/api/me').set('Cookie', organization.cookie);
    expect(orgMe.body.session.role).toBe('organization');
    stages.push('organization-and-beneficiary-login');

    // Stage 3: organization records the payment BEFORE the ledger has settled it.
    const created = await request(app)
      .post('/api/records')
      .set('Origin', origin)
      .set('Cookie', organization.cookie)
      .send({
        csrfToken: organization.csrfToken,
        recipient: recipientName,
        recipientAddress: beneficiary.keypair.publicKey(),
        purpose: 'Winter blankets',
        amount: '25',
        asset: 'XLM',
        network: 'testnet',
        date: '2026-12-01',
        txHash,
        note: privateNote,
        recipientConsent: false,
      });
    expect(created.status).toBe(201);
    const recordId = created.body.record.id as string;
    // Payment is recorded, but nothing independent has confirmed it.
    expect(created.body.record.verification.status).toBe('not-found');
    expect(created.body.record.status).toBe('not-found');
    stages.push('payment-recorded');

    // Stage 4: the transaction settles on the (mock) ledger.
    horizon.settle(txHash, {
      sourceAccount: organization.keypair.publicKey(),
      ledger: 4242,
      operations: [
        {
          type: 'payment',
          from: organization.keypair.publicKey(),
          to: beneficiary.keypair.publicKey(),
          amount: '25',
          asset_type: 'native',
        },
      ],
    });
    stages.push('payment-settled-on-ledger');

    // Stage 5: the donor, not the organization, triggers the independent Horizon check.
    const verified = await request(app)
      .post(`/api/records/${recordId}/verify`)
      .set('Origin', origin)
      .set('Cookie', donor.cookie)
      .send({ csrfToken: donor.csrfToken });
    expect(verified.status).toBe(200);
    expect(verified.body.record.verification).toMatchObject({
      status: 'verified',
      network: 'testnet',
      reference: txHash,
      ledger: 4242,
    });
    stages.push('independent-verification');

    // Stage 6: the beneficiary sees the record addressed to their wallet.
    const mine = await request(app).get('/api/beneficiary').set('Cookie', beneficiary.cookie);
    expect(mine.status).toBe(200);
    expect(mine.body.records.map((r: { id: string }) => r.id)).toEqual([recordId]);
    stages.push('beneficiary-view');

    // Stage 7: the public report, read anonymously, honours the privacy boundary.
    const report = await request(app).get('/api/transparency');
    expect(report.status).toBe(200);
    const [publicRecord] = report.body.records as Record<string, unknown>[];
    expect(publicRecord).toMatchObject({
      id: recordId,
      purpose: 'Winter blankets',
      amount: '25',
      asset: 'XLM',
      status: 'verified',
    });
    expect(publicRecord).toMatchObject({ recipientAddress: '', txHash: '', note: '' });
    expect(String(publicRecord.recipient)).toMatch(/^Beneficiary-[0-9a-f]{12}$/);
    const serialized = JSON.stringify(report.body);
    for (const secret of [
      recipientName,
      privateNote,
      txHash,
      beneficiary.keypair.publicKey(),
      donor.keypair.publicKey(),
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(report.body.summary.byStatus).toEqual([
      { status: 'verified', asset: 'XLM', amount: '25' },
    ]);
    stages.push('public-report');

    expect(stages).toEqual([
      'donor-login',
      'organization-and-beneficiary-login',
      'payment-recorded',
      'payment-settled-on-ledger',
      'independent-verification',
      'beneficiary-view',
      'public-report',
    ]);

    // Distinct stages: a verified payment says nothing about delivery or acknowledgement.
    const forbidden = /deliver|acknowledg/i;
    expect(Object.keys(publicRecord).filter((key) => forbidden.test(key))).toEqual([]);
    expect(Object.keys(verified.body.record).filter((key) => forbidden.test(key))).toEqual([]);
    expect(publicRecord.status).toBe('verified');
    expect(created.body.record.status).not.toBe(publicRecord.status);
    expect(created.body.record.createdBy).toBe(organization.keypair.publicKey());
    expect(created.body.record.createdBy).not.toBe(donor.keypair.publicKey());

    // The audit trail attributes creation to the organization and the check to the donor.
    expect(storage.audit.filter((e) => e.recordId === recordId)).toEqual([
      { action: 'record_created', actor: organization.keypair.publicKey(), recordId },
      { action: 'record_verification_checked', actor: donor.keypair.publicKey(), recordId },
    ]);
  });

  it('used only local mocks for Horizon and storage', () => {
    expect(vi.isMockFunction(horizon.fetchMock)).toBe(true);
    expect(horizon.fetchMock.mock.calls.length).toBeGreaterThan(0);
    expect(new Set(horizon.calls.map((url) => url.host))).toEqual(
      new Set(['horizon-testnet.stellar.org']),
    );
    expect(vi.isMockFunction(pool.query)).toBe(true);
    expect(vi.isMockFunction(pool.connect)).toBe(true);
    // The real pg pool never opened a connection.
    expect(pool.totalCount).toBe(0);
    expect(storage.statements.length).toBeGreaterThan(0);
  });
});
