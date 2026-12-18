import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkTransaction, type AidPayment } from '../server/stellar-verification.js';

// No other active record claims the reference; duplicate handling is covered in
// tests/duplicate-payment-status.test.ts.
const unclaimed = { isReferenceClaimedElsewhere: async () => false };

const organization = Keypair.random().publicKey();
const recipient = Keypair.random().publicKey();
const otherAccount = Keypair.random().publicKey();
const issuer = Keypair.random().publicKey();
const otherIssuer = Keypair.random().publicKey();
const txHash = 'cd'.repeat(32);

type Operation = Record<string, unknown>;
type Transaction = Record<string, unknown>;

function xlmPayment(overrides: Partial<AidPayment> = {}): AidPayment {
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

function usdcPayment(overrides: Partial<AidPayment> = {}): AidPayment {
  return xlmPayment({ assetCode: 'USDC', assetIssuer: issuer, ...overrides });
}

const xlmOperation: Operation = {
  type: 'payment',
  from: organization,
  to: recipient,
  amount: '1.25',
  asset_type: 'native',
};

const usdcOperation: Operation = {
  type: 'payment',
  from: organization,
  to: recipient,
  amount: '1.25',
  asset_type: 'credit_alphanum4',
  asset_code: 'USDC',
  asset_issuer: issuer,
};

// Answers Horizon requests from fixed data, so every run sees the same responses.
function stubHorizon(
  operations: Operation[],
  transaction: Transaction = { successful: true, source_account: organization, ledger: 7 },
) {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = new URL(String(input));
    const body = url.pathname.endsWith('/operations')
      ? { _embedded: { records: operations } }
      : transaction;
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('one field differs at a time', () => {
  it('verifies when every recorded field matches the operation', async () => {
    stubHorizon([xlmOperation]);
    const result = await checkTransaction(xlmPayment(), unclaimed);
    expect(result.status).toBe('verified');
    expect(result.differences).toEqual([]);
  });

  it('matches and mismatches the destination', async () => {
    stubHorizon([xlmOperation]);
    expect((await checkTransaction(xlmPayment(), unclaimed)).status).toBe('verified');

    const wrong = await checkTransaction(xlmPayment({ recipientWallet: otherAccount }), unclaimed);
    expect(wrong.status).toBe('mismatch');
    expect(wrong.differences).toEqual(['Destination differs from the recorded beneficiary.']);
  });

  it('matches and mismatches the payment source', async () => {
    stubHorizon([xlmOperation]);
    expect((await checkTransaction(xlmPayment(), unclaimed)).status).toBe('verified');

    const wrong = await checkTransaction(
      xlmPayment({ organizationWallet: otherAccount }),
      unclaimed,
    );
    expect(wrong.status).toBe('mismatch');
    expect(wrong.differences).toEqual(['Payment source differs from the organization wallet.']);
  });

  it('matches and mismatches the amount, including a one stroop difference', async () => {
    stubHorizon([xlmOperation]);
    expect(
      (await checkTransaction(xlmPayment({ amountStroops: '12500000' }), unclaimed)).status,
    ).toBe('verified');

    for (const amountStroops of ['12500001', '12499999', '25000000']) {
      const wrong = await checkTransaction(xlmPayment({ amountStroops }), unclaimed);
      expect(wrong.status).toBe('mismatch');
      expect(wrong.differences).toEqual(['Amount differs from the recorded amount.']);
    }
  });

  it('matches and mismatches the asset code', async () => {
    stubHorizon([usdcOperation]);
    expect((await checkTransaction(usdcPayment(), unclaimed)).status).toBe('verified');

    const wrong = await checkTransaction(usdcPayment({ assetCode: 'EURC' }), unclaimed);
    expect(wrong.status).toBe('mismatch');
    expect(wrong.differences).toEqual(['Asset differs from the recorded asset.']);
  });

  it('treats a native payment as a mismatch for a recorded credit asset', async () => {
    stubHorizon([xlmOperation]);
    const wrong = await checkTransaction(usdcPayment(), unclaimed);
    expect(wrong.status).toBe('mismatch');
    expect(wrong.differences).toContain('Asset differs from the recorded asset.');
  });

  it('matches and mismatches the asset issuer', async () => {
    stubHorizon([usdcOperation]);
    expect((await checkTransaction(usdcPayment(), unclaimed)).status).toBe('verified');

    const wrong = await checkTransaction(usdcPayment({ assetIssuer: otherIssuer }), unclaimed);
    expect(wrong.status).toBe('mismatch');
    expect(wrong.differences).toEqual(['Asset issuer differs from the recorded issuer.']);
  });

  it('does not verify a credit asset recorded without an issuer', async () => {
    stubHorizon([usdcOperation]);
    const result = await checkTransaction(usdcPayment({ assetIssuer: null }), unclaimed);
    expect(result.status).toBe('mismatch');
    expect(result.differences).toContain('A non-native recorded asset requires an issuer.');
  });
});

describe('transaction success', () => {
  it('verifies a successful transaction', async () => {
    stubHorizon([xlmOperation], { successful: true, source_account: organization });
    expect((await checkTransaction(xlmPayment(), unclaimed)).status).toBe('verified');
  });

  it('never verifies a transaction marked unsuccessful, even with a matching operation', async () => {
    stubHorizon([xlmOperation], { successful: false, source_account: organization, ledger: 7 });
    const result = await checkTransaction(xlmPayment(), unclaimed);
    expect(result.status).toBe('mismatch');
    expect(result.differences).toEqual(['Transaction is marked unsuccessful on Stellar.']);
  });

  it('stays pending when Horizon does not state whether the transaction succeeded', async () => {
    stubHorizon([xlmOperation], { source_account: organization });
    const result = await checkTransaction(xlmPayment(), unclaimed);
    expect(result.status).toBe('pending');
    expect(result.status).not.toBe('verified');
  });
});

describe('the whole payment must match in a single operation', () => {
  it('does not combine fields from different operations', async () => {
    stubHorizon([
      { ...xlmOperation, to: otherAccount },
      { ...xlmOperation, amount: '9' },
    ]);
    const result = await checkTransaction(xlmPayment(), unclaimed);
    expect(result.status).toBe('mismatch');
    expect(result.differences).toEqual([
      'No single payment operation matches all recorded fields.',
    ]);
  });

  it('verifies when one operation among several matches', async () => {
    stubHorizon([{ ...xlmOperation, to: otherAccount }, xlmOperation]);
    expect((await checkTransaction(xlmPayment(), unclaimed)).status).toBe('verified');
  });

  it('does not add up repeated operations to reach the recorded amount', async () => {
    stubHorizon([
      { ...xlmOperation, amount: '0.625' },
      { ...xlmOperation, amount: '0.625' },
    ]);
    const result = await checkTransaction(xlmPayment(), unclaimed);
    expect(result.status).toBe('mismatch');
    expect(result.differences).toEqual(['Amount differs from the recorded amount.']);
  });

  it('reports a transaction without any payment operation', async () => {
    stubHorizon([{ type: 'manage_data', source_account: organization }]);
    const result = await checkTransaction(xlmPayment(), unclaimed);
    expect(result.status).toBe('mismatch');
    expect(result.differences).toEqual(['No payment operation was found in this transaction.']);
  });
});

describe('a transaction hash alone is never enough', () => {
  it('returns unverified without calling Horizon when the hash is missing', async () => {
    const fetchMock = stubHorizon([xlmOperation]);
    const result = await checkTransaction(xlmPayment({ txHash: '' }), unclaimed);
    expect(result.status).toBe('unverified');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['organization wallet', { organizationWallet: '' }],
    ['recipient wallet', { recipientWallet: '' }],
    ['amount', { amountStroops: '' }],
    ['zero amount', { amountStroops: '0' }],
    ['asset', { assetCode: '' }],
  ])('does not verify a hash recorded without the %s', async (_name, overrides) => {
    const fetchMock = stubHorizon([xlmOperation]);
    const result = await checkTransaction(xlmPayment(overrides), unclaimed);
    expect(result.status).toBe('unverified');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not verify a reference that is not a transaction hash', async () => {
    const fetchMock = stubHorizon([xlmOperation]);
    const result = await checkTransaction(xlmPayment({ txHash: 'not-a-hash' }), unclaimed);
    expect(result.status).toBe('unverified');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not verify a hash that Horizon cannot find', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 404 })),
    );
    const result = await checkTransaction(xlmPayment(), unclaimed);
    expect(result.status).toBe('not-found');
  });

  it('does not verify when Horizon is unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      }),
    );
    const result = await checkTransaction(xlmPayment(), unclaimed);
    expect(result.status).toBe('pending');
  });
});

describe('the same reference on different networks stays separate', () => {
  it('asks only the selected network and stamps the result with it', async () => {
    const fetchMock = stubHorizon([xlmOperation]);

    const testnet = await checkTransaction(xlmPayment({ network: 'testnet' }), unclaimed);
    const mainnet = await checkTransaction(xlmPayment({ network: 'mainnet' }), unclaimed);

    expect(testnet).toMatchObject({ status: 'verified', network: 'testnet', reference: txHash });
    expect(mainnet).toMatchObject({ status: 'verified', network: 'mainnet', reference: txHash });

    const hostsByCall = fetchMock.mock.calls.map(([input]) => new URL(String(input)).host);
    expect(hostsByCall.slice(0, 2)).toEqual([
      'horizon-testnet.stellar.org',
      'horizon-testnet.stellar.org',
    ]);
    expect(hostsByCall.slice(2)).toEqual(['horizon.stellar.org', 'horizon.stellar.org']);
  });

  it('does not reuse a match found on one network for the other', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = new URL(String(input));
        if (url.host !== 'horizon-testnet.stellar.org') return new Response('{}', { status: 404 });
        const body = url.pathname.endsWith('/operations')
          ? { _embedded: { records: [xlmOperation] } }
          : { successful: true, source_account: organization, ledger: 7 };
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );

    const testnet = await checkTransaction(xlmPayment({ network: 'testnet' }), unclaimed);
    const mainnet = await checkTransaction(xlmPayment({ network: 'mainnet' }), unclaimed);

    expect(testnet.status).toBe('verified');
    expect(mainnet.status).toBe('not-found');
    expect(mainnet.network).toBe('mainnet');
    expect(testnet.link).toContain('/explorer/testnet/tx/');
  });

  it('builds the explorer link for the selected network', async () => {
    stubHorizon([xlmOperation]);
    const testnet = await checkTransaction(xlmPayment({ network: 'testnet' }), unclaimed);
    const mainnet = await checkTransaction(xlmPayment({ network: 'mainnet' }), unclaimed);
    expect(testnet.link).toBe(`https://stellar.expert/explorer/testnet/tx/${txHash}`);
    expect(mainnet.link).toBe(`https://stellar.expert/explorer/public/tx/${txHash}`);
  });

  it('refuses a network that is not supported', async () => {
    const fetchMock = stubHorizon([xlmOperation]);
    const result = await checkTransaction(xlmPayment({ network: 'futurenet' as never }), unclaimed);
    expect(result.status).toBe('unverified');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('repeated checks', () => {
  it('gives the same outcome when the same payment is checked twice', async () => {
    stubHorizon([xlmOperation]);
    const first = await checkTransaction(xlmPayment(), unclaimed);
    const second = await checkTransaction(xlmPayment(), unclaimed);
    expect(second.status).toBe(first.status);
    expect(second.differences).toEqual(first.differences);
    expect(second.reference).toBe(first.reference);
  });

  it('only reads from Horizon and never sends a transaction', async () => {
    const fetchMock = stubHorizon([xlmOperation]);
    await checkTransaction(xlmPayment(), unclaimed);
    for (const [input, init] of fetchMock.mock.calls as unknown as [unknown, RequestInit?][]) {
      expect(init?.method ?? 'GET').toBe('GET');
      expect(new URL(String(input)).pathname).toMatch(/^\/transactions\//);
    }
  });
});
