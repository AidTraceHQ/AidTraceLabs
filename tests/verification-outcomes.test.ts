import { readFile } from 'node:fs/promises';
import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkTransaction,
  verificationStatuses,
  type AidPayment,
} from '../server/stellar-verification.js';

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

function stubHorizon(
  transactionStatus: number,
  transaction: Record<string, unknown> = { successful: true },
) {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/operations')) {
      return new Response(JSON.stringify({ _embedded: { records: [] } }), { status: 200 });
    }
    return new Response(JSON.stringify(transaction), { status: transactionStatus });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('verification outcome mapping', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('distinguishes a failed on-chain transaction from a successful mismatch', async () => {
    stubHorizon(200, { successful: false });
    expect(await checkTransaction(payment())).toMatchObject({
      status: 'failed',
      differences: ['Transaction failed on Stellar.'],
    });

    stubHorizon(200, { successful: true });
    expect(await checkTransaction(payment())).toMatchObject({
      status: 'mismatch',
      differences: ['No payment operation was found in this transaction.'],
    });
  });

  it('keeps missing payment details in manual review without querying Horizon', async () => {
    const fetchMock = stubHorizon(200);
    const result = await checkTransaction(payment({ txHash: '' }));
    expect(result.status).toBe('manual-review');
    expect(result.reason).toContain('manual review');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps transient Horizon errors pending and returns not-found only for 404', async () => {
    stubHorizon(503);
    expect((await checkTransaction(payment())).status).toBe('pending');

    stubHorizon(404);
    expect((await checkTransaction(payment())).status).toBe('not-found');
  });
});

describe('verification outcome migration', () => {
  it('adds supported outcomes while retaining existing status values unchanged', async () => {
    const migration = await readFile(
      new URL('../migrations/031_verification_outcomes.sql', import.meta.url),
      'utf8',
    );
    const constraints = [...migration.matchAll(/CHECK\s*\(status IN \(([\s\S]*?)\)\)/g)].map(
      (match) => [...match[1].matchAll(/'([^']+)'/g)].map((value) => value[1]),
    );

    expect(constraints).toHaveLength(2);
    expect(new Set(constraints[0])).toEqual(
      new Set([...verificationStatuses, 'unverified', 'voided']),
    );
    expect(new Set(constraints[1])).toEqual(new Set([...verificationStatuses, 'unverified']));
    expect(migration).not.toMatch(/\b(?:UPDATE|DELETE)\s+/i);
  });
});
