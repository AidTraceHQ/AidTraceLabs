import { createHash } from 'node:crypto';
import { Horizon, Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';
import { installFakeStorage, type FakeStorage } from './helpers/fake-storage.js';

const origin = 'http://localhost:5173';

type WalletSession = { cookie: string; csrfToken: string };

async function login(wallet: Keypair): Promise<WalletSession> {
  const address = wallet.publicKey();
  const challenge = await request(app)
    .post('/api/auth/challenge')
    .set('Origin', origin)
    .send({ address, network: 'testnet' });
  expect(challenge.status).toBe(200);

  const digest = createHash('sha256')
    .update('Stellar Signed Message:\n')
    .update(challenge.body.message as string)
    .digest();
  const signature = Buffer.from(wallet.sign(digest)).toString('base64');
  const verified = await request(app)
    .post('/api/auth/verify')
    .set('Origin', origin)
    .send({ challengeId: challenge.body.challengeId, address, network: 'testnet', signature });
  expect(verified.status).toBe(200);

  const token = /aidtrace_session=([^;]+)/.exec(String(verified.headers['set-cookie']))![1];
  return {
    cookie: 'aidtrace_session=' + token,
    csrfToken: verified.body.session.csrfToken as string,
  };
}

describe('payment recording does not execute payments', () => {
  let storage: FakeStorage;

  beforeAll(() => {
    storage = installFakeStorage();
  });

  afterAll(() => {
    storage.restore();
    vi.unstubAllGlobals();
  });

  it('stores the selected-network reference and rejects outbound submission requests', async () => {
    const submitTransaction = vi
      .spyOn(Horizon.Server.prototype, 'submitTransaction')
      .mockRejectedValue(new Error('Payment submission is outside AidTrace.'));
    const rejectSubmission = vi.fn(async () => {
      throw new Error('Payment submission is outside AidTrace.');
    });
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method !== 'GET') return rejectSubmission();

      const url = new URL(String(input));
      if (url.hostname !== 'horizon-testnet.stellar.org') {
        throw new Error('Payment verification used an unexpected network.');
      }
      const body = url.pathname.endsWith('/operations')
        ? { _embedded: { records: [] } }
        : { successful: true };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const organization = Keypair.random();
    const recipient = Keypair.random();
    storage.setRole(organization.publicKey(), 'organization');
    const session = await login(organization);
    const txHash = 'ab'.repeat(32);

    const recorded = await request(app)
      .post('/api/records')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({
        csrfToken: session.csrfToken,
        recipient: 'Payment recipient',
        recipientAddress: recipient.publicKey(),
        purpose: 'Emergency supplies',
        amount: '10',
        asset: 'XLM',
        network: 'testnet',
        date: '2026-12-01',
        txHash,
        note: '',
        recipientConsent: false,
      });

    expect(recorded.status).toBe(201);
    expect(recorded.body.record).toMatchObject({
      txHash,
      network: 'testnet',
      recipientAddress: recipient.publicKey(),
      amount: '10',
      asset: 'XLM',
      verification: {
        status: 'mismatch',
        network: 'testnet',
        reference: txHash,
      },
    });

    const verification = await request(app)
      .post('/api/records/' + recorded.body.record.id + '/verify')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken });
    expect(verification.status).toBe(200);
    expect(verification.body.record.verification.status).toBe('mismatch');

    expect(fetchMock.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'GET']);
    expect(rejectSubmission).not.toHaveBeenCalled();
    expect(submitTransaction).not.toHaveBeenCalled();
    submitTransaction.mockRestore();
    expect(pool.totalCount).toBe(0);
  });
});
