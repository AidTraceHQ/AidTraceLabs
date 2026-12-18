import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';
import {
  ACTION_FIELDS,
  FIELD_MAX_LENGTH,
  INCOMPLETE_EVIDENCE_DIFFERENCE,
  RECORD_ACTION_LIMIT,
  WALLET_ACTION_LIMIT,
  parseVerificationAction,
  requireCompleteEvidence,
  verificationRateLimitKeys,
} from '../server/disbursement-verification.js';
import type { AidPayment, Verification } from '../server/stellar-verification.js';
import { installFakeStorage, type FakeStorage } from './helpers/fake-storage.js';
import { installHorizonMock } from './helpers/horizon-mock.js';

const origin = 'http://localhost:5173';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

type WalletSession = { address: string; cookie: string; csrfToken: string };
type Query = { sql: string; values: unknown[] };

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

const issuer = Keypair.random().publicKey();
const recipient = Keypair.random().publicKey();

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    network: 'testnet',
    txHash: 'ab'.repeat(32),
    recipientAddress: recipient,
    amount: '10',
    asset: 'XLM',
    ...overrides,
  };
}

describe('parseVerificationAction schema', () => {
  it('accepts complete payment details and normalizes hash and asset case', () => {
    const parsed = parseVerificationAction(
      validBody({ txHash: 'AB'.repeat(32), asset: 'usdc', assetIssuer: issuer, amount: '1.5' }),
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        network: 'testnet',
        txHash: 'ab'.repeat(32),
        recipientAddress: recipient,
        amountStroops: '15000000',
        asset: 'USDC',
        assetIssuer: issuer,
      },
    });
  });

  it.each([
    ['null', null],
    ['an array', [validBody()]],
    ['a string', 'testnet'],
    ['a number', 42],
    ['a class instance', new Date()],
  ])('rejects a body that is %s', (_label, body) => {
    expect(parseVerificationAction(body)).toEqual({
      ok: false,
      issues: ['Body must be a JSON object.'],
    });
  });

  it('rejects unsupported fields without echoing their names', () => {
    const parsed = parseVerificationAction(validBody({ '<script>alert(1)</script>': 'x' }));
    expect(parsed.ok).toBe(false);
    expect(JSON.stringify(parsed)).not.toContain('script');
  });

  it('rejects a transaction hash alone: complete payment details are required', () => {
    const parsed = parseVerificationAction({ network: 'testnet', txHash: 'ab'.repeat(32) });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues.join(' ')).toMatch(/recipientAddress/);
    expect(parsed.issues.join(' ')).toMatch(/amount/);
    expect(parsed.issues.join(' ')).toMatch(/asset/);
  });

  it.each(ACTION_FIELDS)('bounds %s before parsing it', (field) => {
    const oversized = 'A'.repeat(FIELD_MAX_LENGTH[field] + 1);
    const parsed = parseVerificationAction(validBody({ [field]: oversized }));
    expect(parsed).toEqual({
      ok: false,
      issues: [`${field} exceeds ${FIELD_MAX_LENGTH[field]} characters.`],
    });
  });

  it.each([
    ['unsupported network', { network: 'futurenet' }, 'network'],
    ['network as a non-string', { network: ['testnet'] }, 'network'],
    ['short hash', { txHash: 'ab'.repeat(31) }, 'txHash'],
    ['non-hex hash', { txHash: 'zz'.repeat(32) }, 'txHash'],
    ['invalid recipient', { recipientAddress: 'GNOTAKEY' }, 'recipientAddress'],
    [
      'secret seed as recipient',
      { recipientAddress: Keypair.random().secret() },
      'recipientAddress',
    ],
    ['zero amount', { amount: '0' }, 'amount'],
    ['negative amount', { amount: '-1' }, 'amount'],
    ['eight decimals', { amount: '1.00000001' }, 'amount'],
    ['numeric amount', { amount: 10 }, 'amount'],
    ['amount over the Stellar maximum', { amount: '922337203686' }, 'amount'],
    ['bad asset code', { asset: 'US-D' }, 'asset'],
    ['XLM with an issuer', { assetIssuer: issuer }, 'assetIssuer'],
    ['non-XLM without an issuer', { asset: 'USDC' }, 'assetIssuer'],
    ['non-XLM with an invalid issuer', { asset: 'USDC', assetIssuer: 'GBAD' }, 'assetIssuer'],
  ])('rejects %s', (_label, overrides, field) => {
    const parsed = parseVerificationAction(validBody(overrides));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues.some((issue) => issue.startsWith(field))).toBe(true);
    // Issues describe rules; they never reflect the submitted value back.
    for (const value of Object.values(overrides)) {
      if (typeof value === 'string' && value.length > 4) {
        expect(parsed.issues.join(' ')).not.toContain(value);
      }
    }
  });
});

describe('verificationRateLimitKeys', () => {
  it('keys the persistent limiter by a keyed pseudonym, never the raw wallet', () => {
    const wallet = Keypair.random().publicKey();
    const keys = verificationRateLimitKeys(wallet, 'record-1');
    expect(keys.wallet).not.toContain(wallet);
    expect(keys.wallet.toLowerCase()).not.toContain(wallet.toLowerCase());
    expect(keys.wallet).not.toContain(sha256(wallet));
    expect(keys.wallet).toMatch(/^disbursement-verify:wallet:[0-9a-f]{64}$/);
    expect(keys.record).toBe('disbursement-verify:record:record-1');
  });

  it('is stable per wallet and distinct across wallets', () => {
    const first = Keypair.random().publicKey();
    const second = Keypair.random().publicKey();
    expect(verificationRateLimitKeys(first, 'r').wallet).toBe(
      verificationRateLimitKeys(first, 'r').wallet,
    );
    expect(verificationRateLimitKeys(first, 'r').wallet).not.toBe(
      verificationRateLimitKeys(second, 'r').wallet,
    );
  });
});

describe('requireCompleteEvidence', () => {
  const organization = Keypair.random().publicKey();
  const payment: AidPayment = {
    network: 'testnet',
    txHash: 'cd'.repeat(32),
    organizationWallet: organization,
    recipientWallet: recipient,
    amountStroops: '100000000',
    assetCode: 'XLM',
    assetIssuer: null,
  };
  const verified: Verification = {
    status: 'verified',
    checkedAt: '2026-12-18T00:00:00.000Z',
    network: 'testnet',
    reference: payment.txHash,
    differences: [],
    sourceAccount: organization,
    destination: recipient,
    amount: '10',
    asset: 'XLM',
  };

  it('keeps a verified result whose evidence covers every payment detail', () => {
    expect(requireCompleteEvidence(verified, payment)).toBe(verified);
  });

  it.each([
    [
      'no evidence beyond the hash',
      { sourceAccount: undefined, destination: undefined, amount: undefined, asset: undefined },
    ],
    ['another network', { network: 'mainnet' as const }],
    ['another reference', { reference: 'ef'.repeat(32) }],
    ['a different destination', { destination: Keypair.random().publicKey() }],
    ['a different source', { sourceAccount: Keypair.random().publicKey() }],
    ['a different amount', { amount: '10.0000001' }],
    ['a different asset', { asset: 'USDC' }],
    ['an unexpected issuer', { assetIssuer: issuer }],
  ])('downgrades verified with %s to mismatch', (_label, change) => {
    const result = requireCompleteEvidence({ ...verified, ...change }, payment);
    expect(result.status).toBe('mismatch');
    expect(result.differences).toContain(INCOMPLETE_EVIDENCE_DIFFERENCE);
  });

  it('never verifies a payment described only by its hash', () => {
    const hashOnly: AidPayment = {
      ...payment,
      organizationWallet: '',
      recipientWallet: '',
      amountStroops: '',
      assetCode: '',
    };
    const result = requireCompleteEvidence(
      { ...verified, sourceAccount: '', destination: '', amount: '', asset: '' },
      hashOnly,
    );
    expect(result.status).toBe('mismatch');
  });

  it('passes non-verified results through unchanged', () => {
    const pending: Verification = { ...verified, status: 'pending', differences: [] };
    expect(requireCompleteEvidence(pending, payment)).toBe(pending);
  });
});

describe('POST /api/records/:id/reconcile', () => {
  let storage: FakeStorage;
  let horizon: ReturnType<typeof installHorizonMock>;
  let organizationKey: Keypair;
  let organization: WalletSession;
  let otherOrganization: WalletSession;
  const counts = new Map<string, number>();
  const limiterKeyHashes: string[] = [];
  const writes: Query[] = [];

  async function createRecord(txHash: string): Promise<string> {
    const created = await request(app)
      .post('/api/records')
      .set('Origin', origin)
      .set('Cookie', organization.cookie)
      .send({
        csrfToken: organization.csrfToken,
        recipient: 'Reconciliation recipient',
        recipientAddress: recipient,
        purpose: 'Food parcels',
        amount: '10',
        asset: 'XLM',
        network: 'testnet',
        date: '2026-12-01',
        txHash,
        note: '',
      });
    expect(created.status).toBe(201);
    // The hash is not on the ledger yet, so the first check is an uncached not-found.
    expect(created.body.record.verification.status).toBe('not-found');
    return created.body.record.id as string;
  }

  function reconcile(id: string, body: unknown, session: WalletSession = organization) {
    return request(app)
      .post('/api/records/' + id + '/reconcile')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send(
        typeof body === 'object' && body !== null && !Array.isArray(body)
          ? { csrfToken: session.csrfToken, ...body }
          : (body as object),
      );
  }

  const resultInserts = () =>
    writes.filter((query) => query.sql.includes('INSERT INTO verification_results'));
  const reconciliationAudits = () =>
    writes.filter(
      (query) =>
        query.sql.includes('INSERT INTO audit_events') &&
        query.values[1] === 'record_reconciliation_checked',
    );

  beforeAll(async () => {
    storage = installFakeStorage();
    horizon = installHorizonMock();

    // Emulate the persistent limiter's SQL semantics so budgets can be exhausted.
    const fakeQuery = vi.mocked(pool.query).getMockImplementation()! as unknown as (
      sql: string,
      values: unknown[],
    ) => Promise<unknown>;
    vi.mocked(pool.query).mockImplementation((async (sql: string, values: unknown[] = []) => {
      if (sql.includes('INSERT INTO rate_limits')) {
        const [keyHash, , , max] = values as [string, Date, Date, number];
        limiterKeyHashes.push(keyHash);
        const used = counts.get(keyHash) ?? 0;
        if (used >= max) return { rows: [], rowCount: 0 };
        counts.set(keyHash, used + 1);
        return { rows: [{ request_count: used + 1 }], rowCount: 1 };
      }
      return fakeQuery(sql, values);
    }) as never);
    const fakeConnect = vi.mocked(pool.connect).getMockImplementation()!;
    vi.mocked(pool.connect).mockImplementation((async () => {
      const client = (await (fakeConnect as () => Promise<unknown>)()) as {
        query: (sql: string, values?: unknown[]) => Promise<unknown>;
        release: () => void;
      };
      return {
        ...client,
        query: (sql: string, values: unknown[] = []) => {
          writes.push({ sql: sql.replace(/\s+/g, ' ').trim(), values });
          return client.query(sql, values);
        },
      };
    }) as never);

    organizationKey = Keypair.random();
    storage.setRole(organizationKey.publicKey(), 'organization');
    organization = await login(organizationKey);
    const otherKey = Keypair.random();
    storage.setRole(otherKey.publicKey(), 'organization');
    otherOrganization = await login(otherKey);
  });

  beforeEach(() => {
    counts.clear();
    limiterKeyHashes.length = 0;
    writes.length = 0;
    horizon.fetchMock.mockClear();
  });

  afterAll(() => {
    horizon.restore();
    storage.restore();
  });

  it('verifies complete matching details, stores one result and audits it without wallets', async () => {
    const txHash = '01'.repeat(32);
    const id = await createRecord(txHash);
    horizon.settle(txHash, {
      sourceAccount: organization.address,
      ledger: 4242,
      operations: [
        {
          type: 'payment',
          from: organization.address,
          to: recipient,
          amount: '10.0000000',
          asset_type: 'native',
        },
      ],
    });
    writes.length = 0;
    horizon.fetchMock.mockClear();

    const response = await reconcile(id, validBody({ txHash }));

    expect(response.status).toBe(200);
    expect(response.body.cached).toBe(false);
    expect(response.body.record.verification).toMatchObject({
      status: 'verified',
      network: 'testnet',
      reference: txHash,
      destination: recipient,
      amount: '10',
    });
    expect(resultInserts()).toHaveLength(1);
    const audits = reconciliationAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0].values[2]).toBe(organization.address); // actor column
    expect(audits[0].values[4]).toBe(id);
    const metadata = String(audits[0].values[6]);
    expect(JSON.parse(metadata)).toEqual({ status: 'verified', network: 'testnet', ledger: 4242 });
    expect(metadata).not.toContain(organization.address);
    expect(metadata).not.toContain(recipient);
    // Only reads against the selected network; nothing is submitted.
    expect(horizon.calls.every((url) => url.host === 'horizon-testnet.stellar.org')).toBe(true);
    expect(
      (horizon.fetchMock.mock.calls as unknown as [unknown, RequestInit?][]).every(
        ([, init]) => (init?.method ?? 'GET') === 'GET',
      ),
    ).toBe(true);

    // A fresh verified result is reused: no new result, audit or Horizon call.
    writes.length = 0;
    horizon.fetchMock.mockClear();
    const again = await reconcile(id, validBody({ txHash }));
    expect(again.status).toBe(200);
    expect(again.body.cached).toBe(true);
    expect(resultInserts()).toHaveLength(0);
    expect(reconciliationAudits()).toHaveLength(0);
    expect(horizon.fetchMock).not.toHaveBeenCalled();
  });

  it('records mismatch, not verified, when the hash exists but no payment matches', async () => {
    const txHash = '02'.repeat(32);
    const id = await createRecord(txHash);
    horizon.settle(txHash, {
      sourceAccount: organization.address,
      ledger: 77,
      operations: [{ type: 'manage_data', name: 'aid', value: 'MTA=' }],
    });
    writes.length = 0;

    const response = await reconcile(id, validBody({ txHash }));

    expect(response.status).toBe(200);
    expect(response.body.record.verification.status).toBe('mismatch');
    expect(response.body.record.verification.differences).toContain(
      'No payment operation was found in this transaction.',
    );
  });

  it('reports duplicate, not verified, when another active record holds the reference', async () => {
    // This fake storage has no unique constraint, which models rows that predate it.
    const txHash = '08'.repeat(32);
    const id = await createRecord(txHash);
    horizon.settle(txHash, {
      sourceAccount: organization.address,
      ledger: 88,
      operations: [
        {
          type: 'payment',
          from: organization.address,
          to: recipient,
          amount: '10',
          asset_type: 'native',
        },
      ],
    });
    const reused = await request(app)
      .post('/api/records')
      .set('Origin', origin)
      .set('Cookie', otherOrganization.cookie)
      .send({
        csrfToken: otherOrganization.csrfToken,
        recipient: 'Other tenant recipient',
        recipientAddress: recipient,
        purpose: 'Food parcels',
        amount: '10',
        asset: 'XLM',
        network: 'testnet',
        date: '2026-12-01',
        txHash,
        note: '',
      });
    expect(reused.body.record.verification.status).toBe('duplicate');
    writes.length = 0;
    horizon.fetchMock.mockClear();

    const response = await reconcile(id, validBody({ txHash }));

    expect(response.status).toBe(200);
    expect(response.body.record.verification.status).toBe('duplicate');
    expect(JSON.stringify(response.body)).not.toContain(reused.body.record.id);
    expect(JSON.stringify(response.body)).not.toContain(otherOrganization.address);
    expect(horizon.fetchMock).not.toHaveBeenCalled();
    expect(reconciliationAudits()).toHaveLength(1);
    expect(JSON.parse(String(reconciliationAudits()[0].values[6])).status).toBe('duplicate');
  });

  describe('rejected requests create no result and no audit event', () => {
    let id: string;
    const txHash = '03'.repeat(32);

    beforeAll(async () => {
      id = await createRecord(txHash);
      horizon.settle(txHash, {
        sourceAccount: organization.address,
        ledger: 9,
        operations: [
          {
            type: 'payment',
            from: organization.address,
            to: recipient,
            amount: '10',
            asset_type: 'native',
          },
        ],
      });
    });

    function expectNothingStored() {
      expect(resultInserts()).toHaveLength(0);
      expect(reconciliationAudits()).toHaveLength(0);
      expect(writes.some((query) => query.sql.startsWith('UPDATE aid_records'))).toBe(false);
      expect(horizon.fetchMock).not.toHaveBeenCalled();
    }

    it.each([
      ['a transaction hash alone', { network: 'testnet', txHash }],
      ['an unsupported field', validBody({ txHash, release: true })],
      ['an oversized hash', validBody({ txHash: txHash + '00' })],
      ['an oversized amount', validBody({ txHash, amount: '1'.repeat(1000) })],
      ['an unsupported network', validBody({ txHash, network: 'futurenet' })],
    ])('400 for %s', async (_label, body) => {
      const response = await reconcile(id, body);
      expect(response.status).toBe(400);
      expect(response.body.error).toBe('Invalid reconciliation request.');
      expect(Array.isArray(response.body.issues)).toBe(true);
      expectNothingStored();
    });

    it('rejects an array body before reading it', async () => {
      const response = await request(app)
        .post('/api/records/' + id + '/reconcile')
        .set('Origin', origin)
        .set('Cookie', organization.cookie)
        .send([validBody({ txHash })]);
      // Without an object body there is no CSRF token either.
      expect(response.status).toBe(403);
      expectNothingStored();
    });

    it('400 for a malformed record id', async () => {
      const response = await reconcile('x'.repeat(65), validBody({ txHash }));
      expect(response.status).toBe(400);
      expectNothingStored();
    });

    it('409 when the selected network differs from the record', async () => {
      const response = await reconcile(id, validBody({ txHash, network: 'mainnet' }));
      expect(response.status).toBe(409);
      expect(response.body.differences).toEqual(['network']);
      expectNothingStored();
    });

    it('409 when submitted payment details differ from the record', async () => {
      const response = await reconcile(
        id,
        validBody({ txHash, amount: '11', recipientAddress: Keypair.random().publicKey() }),
      );
      expect(response.status).toBe(409);
      expect(response.body.differences).toEqual(['recipientAddress', 'amount']);
      expectNothingStored();
    });

    it('409 when the reference is a different hash', async () => {
      const response = await reconcile(id, validBody({ txHash: '04'.repeat(32) }));
      expect(response.status).toBe(409);
      expect(response.body.differences).toEqual(['txHash']);
      expectNothingStored();
    });

    it('404 for an unknown record', async () => {
      const response = await reconcile('f'.repeat(32), validBody({ txHash }));
      expect(response.status).toBe(404);
      expectNothingStored();
    });

    it('403 for another organization', async () => {
      const response = await reconcile(id, validBody({ txHash }), otherOrganization);
      expect(response.status).toBe(403);
      expectNothingStored();
    });

    it('403 without a valid CSRF token', async () => {
      const response = await reconcile(id, validBody({ txHash, csrfToken: 'wrong' }));
      expect(response.status).toBe(403);
      expectNothingStored();
    });

    it('401 without a session', async () => {
      const response = await request(app)
        .post('/api/records/' + id + '/reconcile')
        .set('Origin', origin)
        .send(validBody({ txHash }));
      expect(response.status).toBe(401);
      expectNothingStored();
    });
  });

  describe('persistent rate limits', () => {
    it('spends the wallet budget on malformed requests and then rejects valid ones', async () => {
      const txHash = '05'.repeat(32);
      const id = await createRecord(txHash);
      counts.clear();
      limiterKeyHashes.length = 0;
      writes.length = 0;
      horizon.fetchMock.mockClear();

      for (let attempt = 0; attempt < WALLET_ACTION_LIMIT.max; attempt += 1) {
        const malformed = await reconcile(id, { network: 'testnet', txHash });
        expect(malformed.status).toBe(400);
      }
      const limited = await reconcile(id, validBody({ txHash }));
      expect(limited.status).toBe(429);
      expect(limited.body.code).toBe('rate_limit_exceeded');
      expect(resultInserts()).toHaveLength(0);
      expect(reconciliationAudits()).toHaveLength(0);
      expect(horizon.fetchMock).not.toHaveBeenCalled();

      // Another wallet keeps its own budget.
      const other = await reconcile(id, validBody({ txHash }), otherOrganization);
      expect(other.status).toBe(403);
    });

    it('uses only pseudonymous limiter keys, never one derived from the raw wallet', async () => {
      const txHash = '06'.repeat(32);
      const id = await createRecord(txHash);
      limiterKeyHashes.length = 0;

      await reconcile(id, validBody({ txHash }));

      const keys = verificationRateLimitKeys(organization.address, id);
      expect(limiterKeyHashes).toEqual([sha256(keys.wallet), sha256(keys.record)]);
      for (const prefix of ['write:', 'record-verify:', 'disbursement-verify:', '']) {
        expect(limiterKeyHashes).not.toContain(sha256(prefix + organization.address));
      }
    });

    it('limits repeated reconciliation of one record', async () => {
      const txHash = '07'.repeat(32);
      const id = await createRecord(txHash);
      counts.clear();
      writes.length = 0;

      // Not on the ledger yet: each accepted check stores an uncached not-found.
      for (let attempt = 0; attempt < RECORD_ACTION_LIMIT.max; attempt += 1) {
        const accepted = await reconcile(id, validBody({ txHash }));
        expect(accepted.status).toBe(200);
        expect(accepted.body.record.verification.status).toBe('not-found');
      }
      expect(resultInserts()).toHaveLength(RECORD_ACTION_LIMIT.max);
      expect(reconciliationAudits()).toHaveLength(RECORD_ACTION_LIMIT.max);

      const limited = await reconcile(id, validBody({ txHash }));
      expect(limited.status).toBe(429);
      expect(limited.body.error).toMatch(/record/i);
      expect(resultInserts()).toHaveLength(RECORD_ACTION_LIMIT.max);
      expect(reconciliationAudits()).toHaveLength(RECORD_ACTION_LIMIT.max);
    });
  });
});
