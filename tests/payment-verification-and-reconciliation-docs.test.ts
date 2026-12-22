import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';
import { checkTransaction, type AidPayment } from '../server/stellar-verification.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

const docPath = fileURLToPath(
  new URL('../docs/payment-verification-and-reconciliation.md', import.meta.url),
);
const doc = readFileSync(docPath, 'utf8');
const summaryExample = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(doc)![1]!) as {
  byStatus: Array<{ status: string; asset: string; amount: string }>;
};

const organization = Keypair.random().publicKey();
const recipient = Keypair.random().publicKey();
const issuer = Keypair.random().publicKey();
const txHash = 'ab'.repeat(32);

function samplePayment(overrides: Partial<AidPayment> = {}): AidPayment {
  return {
    network: 'testnet',
    txHash,
    organizationWallet: organization,
    recipientWallet: recipient,
    amountStroops: '250000000',
    assetCode: 'USDC',
    assetIssuer: issuer,
    ...overrides,
  };
}

function stubHorizon(
  operations: Array<Record<string, unknown>>,
  transaction: Record<string, unknown> = {
    successful: true,
    source_account: organization,
    ledger: 1200,
    created_at: '2026-12-01T10:00:00Z',
  },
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

describe('payment verification and reconciliation documentation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves every relative markdown link to an existing repository file', () => {
    const links = [...doc.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)]
      .map((match) => match[1]!)
      .filter((target) => !/^https?:\/\//.test(target));

    expect(links.length).toBeGreaterThan(0);
    for (const target of links) {
      expect(existsSync(resolve(dirname(docPath), target)), `missing link target: ${target}`).toBe(
        true,
      );
    }
  });

  it('documents all implemented statuses and separates planned roadmap issues from live main', () => {
    for (const status of ['verified', 'mismatch', 'not-found', 'unverified', 'pending', 'voided']) {
      expect(doc).toContain('| `' + status + '`');
    }
    expect(doc).toMatch(/transaction hash alone never produces `verified`/i);
    expect(doc).toMatch(/Payment verification is not delivery/i);
    expect(doc).toMatch(/#257.*#258.*#259/);
    expect(doc).toMatch(/not yet implemented on `main`/i);
  });

  it('matches checkTransaction acceptance and denied/boundary cases', async () => {
    // Accepted case: complete matching payment operation produces verified.
    stubHorizon([
      {
        type: 'payment',
        from: organization,
        to: recipient,
        amount: '25.0000000',
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: issuer,
      },
    ]);
    const verified = await checkTransaction(samplePayment());
    expect(verified.status).toBe('verified');
    expect(verified.differences).toEqual([]);
    expect(verified.network).toBe('testnet');
    expect(verified.reference).toBe(txHash);

    // Denied/boundary case 1: hash alone with missing target fields stays unverified, never verified.
    const missingRecipient = await checkTransaction(samplePayment({ recipientWallet: '' }));
    expect(missingRecipient.status).toBe('unverified');
    expect(missingRecipient.reason).toBe('The recipient wallet is missing.');

    // Denied/boundary case 2: transaction with no payment operation is mismatch, never verified.
    stubHorizon([{ type: 'manage_data', source_account: organization, name: 'k', value: 'v' }]);
    const noPaymentOp = await checkTransaction(samplePayment());
    expect(noPaymentOp.status).toBe('mismatch');
    expect(noPaymentOp.differences).toContain(
      'No payment operation was found in this transaction.',
    );

    // Denied/boundary case 3: fields split across two operations still mismatch.
    stubHorizon([
      {
        type: 'payment',
        from: organization,
        to: recipient,
        amount: '10.0000000',
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: issuer,
      },
      {
        type: 'payment',
        from: organization,
        to: Keypair.random().publicKey(),
        amount: '25.0000000',
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: issuer,
      },
    ]);
    const splitMatch = await checkTransaction(samplePayment());
    expect(splitMatch.status).toBe('mismatch');
    expect(splitMatch.differences).toContain(
      'No single payment operation matches all recorded fields.',
    );
  });

  it('matches GET /api/transparency reconciliation summary grouping and rejects unimplemented status filters', async () => {
    vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      if (sql.includes('rate_limits')) return { rows: [], rowCount: 1 };
      if (sql.includes('GROUP BY r.status')) {
        return {
          rows: [
            { status: 'mismatch', asset_code: 'USDC', amount_stroops: '105000000' },
            { status: 'pending', asset_code: 'XLM', amount_stroops: '50000000' },
            { status: 'verified', asset_code: 'USDC', amount_stroops: '250000000' },
            { status: 'verified', asset_code: 'XLM', amount_stroops: '122500000' },
            { status: 'voided', asset_code: 'USDC', amount_stroops: '30000000' },
          ],
          rowCount: 5,
        };
      }
      if (sql.includes('COUNT(*)')) return { rows: [{ total: 5 }], rowCount: 1 };
      if (sql.includes('SELECT ARRAY(')) {
        return { rows: [{ organizations: [organization], assets: ['USDC', 'XLM'] }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }) as never);

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    expect((response.body as { summary: typeof summaryExample }).summary).toEqual(summaryExample);

    // Boundary/denied case: planned `duplicate` status (#258) is not yet an accepted filter on main.
    const invalidStatus = await request(app).get('/api/transparency?status=duplicate');
    expect(invalidStatus.status).toBe(400);
    expect(invalidStatus.body).toEqual({ error: 'Invalid status filter.' });
  });
});
