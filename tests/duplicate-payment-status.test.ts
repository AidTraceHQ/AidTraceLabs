import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { referenceClaimedElsewhere } from '../server/payment-references.js';
import {
  DUPLICATE_REFERENCE_REASON,
  checkTransaction,
  type AidPayment,
} from '../server/stellar-verification.js';
import { installFakeStorage, type FakeStorage } from './helpers/fake-storage.js';

const origin = 'http://localhost:5173';
const hosts = {
  testnet: 'horizon-testnet.stellar.org',
  mainnet: 'horizon.stellar.org',
} as const;
type Network = keyof typeof hosts;
type Settled = { source: string; destination: string; amount: string };

// Horizon double for both networks. Each network has its own ledger, so an equal hash can name
// different transactions on testnet and mainnet. Anything but a GET to a known host fails.
function installLedgers() {
  const ledgers: Record<Network, Map<string, Settled>> = { testnet: new Map(), mainnet: new Map() };
  const calls: URL[] = [];
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    if ((init?.method ?? 'GET').toUpperCase() !== 'GET') throw new Error('Only reads allowed.');
    const url = new URL(String(input));
    calls.push(url);
    const network = (Object.keys(hosts) as Network[]).find((name) => hosts[name] === url.host);
    if (!network) throw new Error('Unexpected Horizon host: ' + url.host);
    const segments = url.pathname.split('/').filter(Boolean);
    const settled = ledgers[network].get(segments[segments.indexOf('transactions') + 1] ?? '');
    if (!settled) return new Response('{}', { status: 404 });
    const body = url.pathname.endsWith('/operations')
      ? {
          _embedded: {
            records: [
              {
                type: 'payment',
                from: settled.source,
                to: settled.destination,
                amount: settled.amount,
                asset_type: 'native',
              },
            ],
          },
        }
      : { successful: true, source_account: settled.source, ledger: 100 };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    calls,
    fetchMock,
    settle: (network: Network, hash: string, settled: Settled) =>
      void ledgers[network].set(hash, settled),
  };
}

type WalletSession = { address: string; cookie: string; csrfToken: string };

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

async function organization(storage: FakeStorage): Promise<WalletSession> {
  const wallet = Keypair.random();
  storage.setRole(wallet.publicKey(), 'organization');
  return login(wallet);
}

function recordBody(
  session: WalletSession,
  fields: { txHash: string; network: Network; recipientAddress: string; recipient?: string },
) {
  return {
    csrfToken: session.csrfToken,
    recipient: fields.recipient ?? 'Recipient',
    recipientAddress: fields.recipientAddress,
    purpose: 'Water purification tablets',
    amount: '25',
    asset: 'XLM',
    network: fields.network,
    date: '2026-12-01',
    txHash: fields.txHash,
    note: '',
  };
}

function createRecord(session: WalletSession, body: ReturnType<typeof recordBody>) {
  return request(app)
    .post('/api/records')
    .set('Origin', origin)
    .set('Cookie', session.cookie)
    .send(body);
}

function verifyRecord(session: WalletSession, id: string) {
  return request(app)
    .post('/api/records/' + id + '/verify')
    .set('Origin', origin)
    .set('Cookie', session.cookie)
    .send({ csrfToken: session.csrfToken });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('verifier duplicate outcome', () => {
  const organizationWallet = Keypair.random().publicKey();
  const recipientWallet = Keypair.random().publicKey();
  const payment: AidPayment = {
    network: 'testnet',
    txHash: 'aa'.repeat(32),
    organizationWallet,
    recipientWallet,
    amountStroops: '250000000',
    assetCode: 'XLM',
    assetIssuer: null,
  };

  function settleMatchingPayment() {
    const ledgers = installLedgers();
    ledgers.settle('testnet', payment.txHash, {
      source: organizationWallet,
      destination: recipientWallet,
      amount: '25',
    });
    return ledgers;
  }

  it('reports a reference claimed by another active record as duplicate, never verified', async () => {
    const ledgers = settleMatchingPayment();
    const lookup = vi.fn(async () => true);

    const result = await checkTransaction(
      { ...payment, txHash: payment.txHash.toUpperCase() },
      { isReferenceClaimedElsewhere: lookup },
    );

    expect(result).toMatchObject({
      status: 'duplicate',
      reason: DUPLICATE_REFERENCE_REASON,
      differences: [DUPLICATE_REFERENCE_REASON],
      network: 'testnet',
    });
    // The lookup is scoped to the selected network and the normalized hash.
    expect(lookup).toHaveBeenCalledWith({ network: 'testnet', txHash: payment.txHash });
    // A duplicate is decided before Horizon is read, even though the payment would match.
    expect(ledgers.fetchMock).not.toHaveBeenCalled();
  });

  it('verifies the same payment when no other active record claims it', async () => {
    settleMatchingPayment();
    const result = await checkTransaction(payment, {
      isReferenceClaimedElsewhere: async () => false,
    });
    expect(result.status).toBe('verified');
  });

  it.each([
    ['throws', async () => Promise.reject(new Error('database unavailable'))],
    ['returns a non-boolean', async () => 'yes' as never],
  ])('fails closed as pending when the lookup %s', async (_label, lookup) => {
    const ledgers = settleMatchingPayment();
    const result = await checkTransaction(payment, { isReferenceClaimedElsewhere: lookup });
    expect(result.status).toBe('pending');
    expect(ledgers.fetchMock).not.toHaveBeenCalled();
  });

  it('never verifies a hash alone, before or after the duplicate check', async () => {
    const ledgers = settleMatchingPayment();
    const lookup = vi.fn(async () => false);
    const hashOnly: AidPayment = {
      ...payment,
      organizationWallet: '',
      recipientWallet: '',
      amountStroops: '',
      assetCode: '',
    };
    const result = await checkTransaction(hashOnly, { isReferenceClaimedElsewhere: lookup });
    expect(result.status).toBe('unverified');
    expect(lookup).not.toHaveBeenCalled();
    expect(ledgers.fetchMock).not.toHaveBeenCalled();
  });
});

describe('referenceClaimedElsewhere lookup', () => {
  it('asks only whether another active record holds the network and hash', async () => {
    const query = vi.fn(async () => ({ rows: [{ '?column?': 1 }], rowCount: 1 }));
    const claimed = await referenceClaimedElsewhere(
      { query } as never,
      'own-record',
    )({
      network: 'mainnet',
      txHash: 'AB'.repeat(32),
    });

    expect(claimed).toBe(true);
    const [sql, values] = query.mock.calls[0] as unknown as [string, unknown[]];
    const text = sql.replace(/\s+/g, ' ');
    expect(text).toMatch(/^SELECT 1 FROM aid_records /);
    expect(text).toContain('network = $1 AND tx_hash = $2 AND id <> $3 AND voided_at IS NULL');
    expect(values).toEqual(['mainnet', 'ab'.repeat(32), 'own-record']);
  });

  it('reports no claim when no row matches', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const claimed = await referenceClaimedElsewhere(
      { query } as never,
      'r',
    )({
      network: 'testnet',
      txHash: 'cd'.repeat(32),
    });
    expect(claimed).toBe(false);
  });
});

describe('unique network/hash protection', () => {
  it('keeps the database constraint and allows the duplicate status in both status checks', async () => {
    const unique = await readFile('migrations/002_unique_network_tx_hash.sql', 'utf8');
    expect(unique).toContain('UNIQUE (network, tx_hash)');
    const migration = await readFile('migrations/028_duplicate_verification_status.sql', 'utf8');
    expect(migration).not.toMatch(/aid_records_network_tx_hash_unique/);
    expect(migration).toMatch(/aid_records_status_check[\s\S]*'duplicate'/);
    expect(migration).toMatch(/verification_results_status_check[\s\S]*'duplicate'/);
  });
});

describe('same-network duplicates through the API', () => {
  let storage: FakeStorage | undefined;

  afterEach(() => {
    storage?.restore();
    storage = undefined;
  });

  it('rejects a reused reference with an explicit duplicate outcome that reveals no other tenant', async () => {
    storage = installFakeStorage({ uniqueNetworkTxHash: true });
    const ledgers = installLedgers();
    const first = await organization(storage);
    const second = await organization(storage);
    const recipient = Keypair.random().publicKey();
    const txHash = '11'.repeat(32);
    ledgers.settle('testnet', txHash, {
      source: first.address,
      destination: recipient,
      amount: '25',
    });

    const original = await createRecord(
      first,
      recordBody(first, {
        txHash,
        network: 'testnet',
        recipientAddress: recipient,
        recipient: 'Amina Private',
      }),
    );
    expect(original.status).toBe(201);
    expect(original.body.record.verification.status).toBe('verified');

    const reused = await createRecord(
      second,
      recordBody(second, {
        txHash: txHash.toUpperCase(),
        network: 'testnet',
        recipientAddress: recipient,
      }),
    );

    expect(reused.status).toBe(409);
    expect(reused.body).toEqual({
      error: DUPLICATE_REFERENCE_REASON,
      code: 'duplicate_reference',
      status: 'duplicate',
    });
    const exposed = JSON.stringify(reused.body);
    for (const secret of [original.body.record.id, first.address, 'Amina Private']) {
      expect(exposed).not.toContain(secret);
    }

    // Editing another record onto the same reference is rejected the same way.
    const otherHash = '12'.repeat(32);
    const own = await createRecord(
      second,
      recordBody(second, { txHash: otherHash, network: 'testnet', recipientAddress: recipient }),
    );
    expect(own.status).toBe(201);
    const edited = await request(app)
      .put('/api/records/' + own.body.record.id)
      .set('Origin', origin)
      .set('Cookie', second.cookie)
      .send(recordBody(second, { txHash, network: 'testnet', recipientAddress: recipient }));
    expect(edited.status).toBe(409);
    expect(edited.body.code).toBe('duplicate_reference');
    expect(JSON.stringify(edited.body)).not.toContain(original.body.record.id);

    // The original record is unaffected and still the only verified payment for the hash.
    const reread = await request(app)
      .get('/api/records/' + original.body.record.id)
      .set('Cookie', first.cookie);
    expect(reread.body.record.verification.status).toBe('verified');
  });

  it('never verifies a second active record on the same reference when the constraint is absent', async () => {
    // Models rows that predate the unique constraint: the verifier is the second guard.
    storage = installFakeStorage({ uniqueNetworkTxHash: false });
    const ledgers = installLedgers();
    const first = await organization(storage);
    const second = await organization(storage);
    const recipient = Keypair.random().publicKey();
    const txHash = '21'.repeat(32);
    ledgers.settle('testnet', txHash, {
      source: second.address,
      destination: recipient,
      amount: '25',
    });

    const original = await createRecord(
      first,
      recordBody(first, {
        txHash,
        network: 'testnet',
        recipientAddress: recipient,
        recipient: 'Amina Private',
      }),
    );
    expect(original.status).toBe(201);
    ledgers.fetchMock.mockClear();

    // The second record matches the on-chain payment exactly, yet one transaction is one payment.
    const reused = await createRecord(
      second,
      recordBody(second, { txHash, network: 'testnet', recipientAddress: recipient }),
    );
    expect(reused.status).toBe(201);
    expect(reused.body.record.status).toBe('duplicate');
    expect(reused.body.record.verification).toMatchObject({
      status: 'duplicate',
      reason: DUPLICATE_REFERENCE_REASON,
      differences: [DUPLICATE_REFERENCE_REASON],
      network: 'testnet',
      reference: txHash,
    });
    expect(ledgers.fetchMock).not.toHaveBeenCalled();
    const exposed = JSON.stringify(reused.body);
    for (const secret of [original.body.record.id, first.address, 'Amina Private']) {
      expect(exposed).not.toContain(secret);
    }

    // Re-checking keeps it duplicate while the other record is active.
    const again = await verifyRecord(second, reused.body.record.id);
    expect(again.status).toBe(200);
    expect(again.body.record.verification.status).toBe('duplicate');

    // Only active records claim a reference: once the other is voided, the check can proceed.
    storage.voidRecord(original.body.record.id);
    const afterVoid = await verifyRecord(second, reused.body.record.id);
    expect(afterVoid.status).toBe(200);
    expect(afterVoid.body.record.verification.status).toBe('verified');
  });
});

describe('equal hashes on distinct networks', () => {
  let storage: FakeStorage | undefined;

  afterEach(() => {
    storage?.restore();
    storage = undefined;
  });

  it('treats each network reference separately and verifies each against its own network', async () => {
    storage = installFakeStorage({ uniqueNetworkTxHash: true });
    const ledgers = installLedgers();
    const testnetOrganization = await organization(storage);
    const mainnetOrganization = await organization(storage);
    const testnetRecipient = Keypair.random().publicKey();
    const mainnetRecipient = Keypair.random().publicKey();
    const txHash = '31'.repeat(32);
    ledgers.settle('testnet', txHash, {
      source: testnetOrganization.address,
      destination: testnetRecipient,
      amount: '25',
    });
    ledgers.settle('mainnet', txHash, {
      source: mainnetOrganization.address,
      destination: mainnetRecipient,
      amount: '25',
    });

    const onTestnet = await createRecord(
      testnetOrganization,
      recordBody(testnetOrganization, {
        txHash,
        network: 'testnet',
        recipientAddress: testnetRecipient,
      }),
    );
    const onMainnet = await createRecord(
      mainnetOrganization,
      recordBody(mainnetOrganization, {
        txHash,
        network: 'mainnet',
        recipientAddress: mainnetRecipient,
      }),
    );

    expect(onTestnet.status).toBe(201);
    expect(onMainnet.status).toBe(201);
    expect(onTestnet.body.record.verification).toMatchObject({
      status: 'verified',
      network: 'testnet',
      reference: txHash,
    });
    expect(onMainnet.body.record.verification).toMatchObject({
      status: 'verified',
      network: 'mainnet',
      reference: txHash,
    });
    // Each record was looked up only on its own network's Horizon.
    const hostsRead = ledgers.calls.map((url) => url.host);
    expect(hostsRead.filter((host) => host === hosts.testnet)).toHaveLength(2);
    expect(hostsRead.filter((host) => host === hosts.mainnet)).toHaveLength(2);
  });

  it('does not let a testnet payment verify a mainnet record with the same hash', async () => {
    storage = installFakeStorage({ uniqueNetworkTxHash: true });
    const ledgers = installLedgers();
    const session = await organization(storage);
    const recipient = Keypair.random().publicKey();
    const txHash = '41'.repeat(32);
    ledgers.settle('testnet', txHash, {
      source: session.address,
      destination: recipient,
      amount: '25',
    });

    const onMainnet = await createRecord(
      session,
      recordBody(session, { txHash, network: 'mainnet', recipientAddress: recipient }),
    );

    expect(onMainnet.status).toBe(201);
    expect(onMainnet.body.record.verification.status).toBe('not-found');
    expect(ledgers.calls.map((url) => url.host)).toEqual([hosts.mainnet]);
  });
});
