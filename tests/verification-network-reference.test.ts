import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkTransaction, type AidPayment } from '../server/stellar-verification.js';

// No other active record claims the reference; duplicate handling is covered in
// tests/duplicate-payment-status.test.ts.
const unclaimed = { isReferenceClaimedElsewhere: async () => false };

const organization = Keypair.random().publicKey();
const recipient = Keypair.random().publicKey();
const txHash = 'ab'.repeat(32);

function payment(overrides: Partial<AidPayment> = {}): AidPayment {
  return {
    network: 'testnet',
    txHash,
    organizationWallet: organization,
    recipientWallet: recipient,
    amountStroops: '12500000',
    assetCode: 'XLM',
    assetIssuer: null,
    ...overrides,
  };
}

function stubHorizon(status: number, operations: Record<string, unknown>[] = []) {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = new URL(String(input));
    if (status !== 200) return new Response('{}', { status });
    const body = url.pathname.endsWith('/operations')
      ? { _embedded: { records: operations } }
      : { successful: true, source_account: organization, ledger: 9 };
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const matching = [
  { type: 'payment', from: organization, to: recipient, amount: '1.25', asset_type: 'native' },
];

describe('verification results carry the network and transaction reference', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('stamps status, network, reference and checkedAt on a verified result', async () => {
    stubHorizon(200, matching);
    const before = Date.now();
    const result = await checkTransaction(payment(), unclaimed);
    expect(result).toMatchObject({ status: 'verified', network: 'testnet', reference: txHash });
    expect(Date.parse(result.checkedAt)).toBeGreaterThanOrEqual(before);
    expect(new Date(result.checkedAt).toISOString()).toBe(result.checkedAt);
  });

  it('stamps mismatch, not-found and pending results too', async () => {
    stubHorizon(200, [{ ...matching[0], amount: '9' }]);
    expect(await checkTransaction(payment(), unclaimed)).toMatchObject({
      status: 'mismatch',
      network: 'testnet',
      reference: txHash,
    });

    stubHorizon(404);
    expect(await checkTransaction(payment({ network: 'mainnet' }), unclaimed)).toMatchObject({
      status: 'not-found',
      network: 'mainnet',
      reference: txHash,
    });

    stubHorizon(500);
    expect(await checkTransaction(payment(), unclaimed)).toMatchObject({
      status: 'pending',
      network: 'testnet',
      reference: txHash,
    });
  });

  it('queries Horizon for the selected network only', async () => {
    const fetchMock = stubHorizon(200, matching);
    await checkTransaction(payment({ network: 'mainnet' }), unclaimed);
    const hosts = fetchMock.mock.calls.map(([input]) => new URL(String(input)).host);
    expect(new Set(hosts)).toEqual(new Set(['horizon.stellar.org']));
  });

  it('does not call Horizon for an unsupported network', async () => {
    const fetchMock = stubHorizon(200, matching);
    const result = await checkTransaction(
      payment({ network: 'futurenet' as 'testnet' }),
      unclaimed,
    );
    expect(result.status).toBe('unverified');
    expect(result.reason).toContain('network');
    expect(result).not.toHaveProperty('network');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a reference that is not a transaction hash without calling Horizon', async () => {
    const fetchMock = stubHorizon(200, matching);
    for (const bad of ['not-a-hash', 'ab'.repeat(31), '../' + 'a'.repeat(61), 'g'.repeat(64)]) {
      const result = await checkTransaction(payment({ txHash: bad }), unclaimed);
      expect(result.status).toBe('unverified');
      expect(result.reason).toContain('64-character');
      expect(result.network).toBe('testnet');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['organizationWallet', { organizationWallet: '' }],
    ['recipientWallet', { recipientWallet: '' }],
    ['amountStroops', { amountStroops: '' }],
    ['amountStroops', { amountStroops: '0' }],
    ['assetCode', { assetCode: '' }],
  ])('treats a missing %s as unverified instead of a mismatch', async (_field, overrides) => {
    const fetchMock = stubHorizon(200, matching);
    const result = await checkTransaction(payment(overrides), unclaimed);
    expect(result.status).toBe('unverified');
    expect(result.reference).toBe(txHash);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the no-hash result unverified and without a reference', async () => {
    const result = await checkTransaction(payment({ txHash: '' }), unclaimed);
    expect(result.status).toBe('unverified');
    expect(result).not.toHaveProperty('reference');
    expect(result.network).toBe('testnet');
  });

  it('flags a non-native asset recorded without an issuer', async () => {
    stubHorizon(200, [
      {
        type: 'payment',
        from: organization,
        to: recipient,
        amount: '1.25',
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: Keypair.random().publicKey(),
      },
    ]);
    const result = await checkTransaction(
      payment({ assetCode: 'USDC', assetIssuer: null }),
      unclaimed,
    );
    expect(result.status).toBe('mismatch');
    expect(result.differences.join(' ')).toContain('requires an issuer');
  });

  it('returns a fresh checkedAt for each check so results can be appended in order', async () => {
    stubHorizon(200, matching);
    const first = await checkTransaction(payment(), unclaimed);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await checkTransaction(payment(), unclaimed);
    expect(Date.parse(second.checkedAt)).toBeGreaterThan(Date.parse(first.checkedAt));
    expect(second).not.toBe(first);
  });
});
