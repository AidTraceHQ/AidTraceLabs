/**
 * tests/public-report-language.test.ts
 *
 * Focused assertions for the semantic contracts described in
 * docs/public-report-language.md, specifically:
 *
 *   1. The API never conflates a verified payment with delivery proof.
 *   2. The summary never uses impact or delivery language.
 *   3. Money sent (disbursed total) and aid delivered are kept as separate measures.
 *   4. Beneficiary data and evidence files stay private.
 *   5. Public fields are limited to the explicit allowlist.
 *   6. Verified/mismatch states are expressed without overstating what they prove.
 *
 * These tests operate at the HTTP layer (Supertest + Express app) and mock the
 * database pool so no live database is required.
 */

import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { getSession } from '../server/auth.js';
import { pool } from '../server/db.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const orgWallet = 'G' + 'A'.repeat(55);
const recipientWallet = 'G' + 'C'.repeat(55);
const txHash = 'a'.repeat(64);

function makeRow(status: 'verified' | 'mismatch' | 'not-found' | 'unverified', consent: boolean) {
  return {
    id: 'rec-lang-1',
    recipient_name: 'Fatima Al-Rashid',
    recipient_wallet: recipientWallet,
    purpose: 'Emergency food parcels',
    amount_stroops: '500000000',
    asset_code: 'USDC',
    asset_issuer: null,
    network: 'testnet',
    tx_hash: consent ? txHash : null,
    disbursement_date: '2026-11-15',
    note: consent ? 'Distributed at Camp 7' : '',
    organization_wallet: orgWallet,
    organization_name: 'Relief Without Borders',
    created_at: '2026-11-15T08:00:00.000Z',
    updated_at: null,
    status,
    created_by: orgWallet,
    recipient_consent: consent,
    void_reason: null,
    voided_at: null,
    version: 1,
    verification_status: status === 'unverified' ? null : status,
    verification_checked_at: status === 'unverified' ? null : '2026-11-15T09:00:00.000Z',
    verification_differences: status === 'mismatch' ? ['amount'] : [],
    verification_reason: status === 'mismatch' ? 'Amount on-chain differed from record' : null,
    verification_ledger: status === 'unverified' ? null : 5050,
    verification_transaction_created_at:
      status === 'unverified' ? null : '2026-11-15T08:30:00.000Z',
    verification_source_account: orgWallet,
    verification_destination: consent ? recipientWallet : null,
    verification_amount_stroops: '500000000',
    verification_asset_code: 'USDC',
    verification_asset_issuer: null,
    verification_link: consent ? 'https://stellar.expert/explorer/testnet/tx/' + txHash : null,
    verification_memo: consent ? 'camp-7-ref' : null,
    verification_memo_type: consent ? 'text' : null,
    verification_reference: null,
    verification_network: 'testnet',
  };
}

function mockPool(
  status: 'verified' | 'mismatch' | 'not-found' | 'unverified' = 'verified',
  consent = false,
) {
  return vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
    if (sql.includes('SELECT ARRAY(')) {
      return { rows: [{ organizations: [orgWallet], assets: ['USDC'] }], rowCount: 1 };
    }
    if (sql.includes('COUNT(*)')) return { rows: [{ total: 1 }], rowCount: 1 };
    if (sql.includes('GROUP BY r.status')) {
      return {
        rows: [{ status, asset_code: 'USDC', amount_stroops: '500000000' }],
        rowCount: 1,
      };
    }
    return { rows: [makeRow(status, consent)], rowCount: 1 };
  }) as never);
}

async function getTransparency() {
  const res = await request(app).get('/api/transparency');
  expect(res.status).toBe(200);
  return res.body as {
    records: Record<string, unknown>[];
    summary: { byStatus: Record<string, unknown>[] };
    total: number;
    facets: { organizations: string[]; assets: string[] };
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('public report language — evidence and verification limits', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(getSession).mockResolvedValue(null);
  });

  describe('verified payment is not delivery proof', () => {
    it('a verified record carries status "verified" but no delivery confirmation field', async () => {
      mockPool('verified', false);
      const body = await getTransparency();
      const record = body.records[0]!;

      // The record is marked verified on-chain.
      expect(record.status).toBe('verified');

      // No field should imply delivery has been independently confirmed.
      expect(record).not.toHaveProperty('deliveryConfirmed');
      expect(record).not.toHaveProperty('deliveredAt');
      expect(record).not.toHaveProperty('impactConfirmed');
    });

    it('verified status appears in summary without delivery or impact language', async () => {
      mockPool('verified', false);
      const body = await getTransparency();
      const serialized = JSON.stringify(body.summary);

      expect(serialized).not.toMatch(/delivered|impact|beneficiaries reached/i);
      expect(body.summary.byStatus[0]).toMatchObject({ status: 'verified', asset: 'USDC' });
    });

    it('a mismatch record does not claim payment was not made — it records the discrepancy', async () => {
      mockPool('mismatch', false);
      const body = await getTransparency();
      const record = body.records[0]!;

      expect(record.status).toBe('mismatch');
      // The verification sub-object surfaces the differences list, not a delivery verdict.
      const verification = record.verification as Record<string, unknown> | undefined;
      expect(verification).toBeDefined();
      expect(Array.isArray(verification!.differences)).toBe(true);
    });
  });

  describe('hash proves integrity, not truth', () => {
    it('txHash is withheld when consent is false — hash cannot be used to assert truth', async () => {
      mockPool('verified', false);
      const body = await getTransparency();
      const record = body.records[0]!;

      // Without consent the hash is redacted; a reader cannot independently look it up
      // and infer that all record fields are truthful.
      expect(record.txHash).toBe('');
    });

    it('when consent is true, txHash is present but no "truth" assertion is added to the record', async () => {
      mockPool('verified', true);
      const body = await getTransparency();
      const record = body.records[0]!;

      expect(typeof record.txHash).toBe('string');
      expect((record.txHash as string).length).toBeGreaterThan(0);

      // Still no delivery or truth fields appended.
      expect(record).not.toHaveProperty('deliveryConfirmed');
      expect(record).not.toHaveProperty('truthVerified');
    });

    it('verification object exposes differences but never a "truth" assertion field', async () => {
      mockPool('mismatch', false);
      const body = await getTransparency();
      const verification = body.records[0]!.verification as Record<string, unknown>;

      expect(verification).not.toHaveProperty('truthVerified');
      expect(verification).not.toHaveProperty('contentVerified');
      expect(Array.isArray(verification.differences)).toBe(true);
    });
  });

  describe('delivery and independent verification are separate', () => {
    it('the response has no independent-verification or audit-confirmation field', async () => {
      mockPool('verified', false);
      const body = await getTransparency();
      const serialized = JSON.stringify(body);

      expect(serialized).not.toMatch(/independent.?verification|third.?party|audited/i);
      expect(body.records[0]).not.toHaveProperty('independentlyVerified');
      expect(body.records[0]).not.toHaveProperty('auditConfirmed');
    });

    it('unverified records are expressed as such — absence of on-chain match is not delivery failure', async () => {
      mockPool('unverified', false);
      const body = await getTransparency();
      const record = body.records[0]!;

      expect(record.status).toBe('unverified');
      // The verification object may be absent for unverified records; that is fine.
      // No delivery-failed or not-delivered field should be injected.
      expect(record).not.toHaveProperty('deliveryFailed');
      expect(record).not.toHaveProperty('notDelivered');
    });
  });

  describe('money sent and aid delivered are separate measures', () => {
    it('summary.byStatus entries contain only status, asset, and amount — no delivery count', async () => {
      mockPool('verified', false);
      const body = await getTransparency();

      for (const entry of body.summary.byStatus) {
        expect(Object.keys(entry).sort()).toEqual(['amount', 'asset', 'status']);
      }
    });

    it('no "beneficiaries reached" or "impact" key appears anywhere in the response', async () => {
      mockPool('verified', false);
      const serialized = JSON.stringify(await getTransparency());

      expect(serialized).not.toMatch(/beneficiaries.?reached|impact|aid.?delivered/i);
    });

    it('the disbursed total field is "amount" not "delivered" or "impact"', async () => {
      mockPool('verified', false);
      const body = await getTransparency();
      const entry = body.summary.byStatus[0]!;

      expect(entry).toHaveProperty('amount');
      expect(entry).not.toHaveProperty('delivered');
      expect(entry).not.toHaveProperty('impact');
    });
  });

  describe('public field allowlist — beneficiary data and evidence files stay private', () => {
    it('real recipient name, wallet, and transaction hash are withheld without consent', async () => {
      mockPool('verified', false);
      const body = await getTransparency();
      const serialized = JSON.stringify(body);

      expect(serialized).not.toContain('Fatima Al-Rashid');
      expect(serialized).not.toContain(recipientWallet);
      expect(serialized).not.toContain(txHash);
    });

    it('no audit, evidence, or internal column names leak into the public response', async () => {
      mockPool('verified', false);
      const serialized = JSON.stringify(await getTransparency()).toLowerCase();

      for (const forbidden of [
        'audit',
        'evidence',
        'recipient_wallet',
        'recipient_name',
        'actor_wallet',
        'subject_wallet',
        'differences_json',
        'session',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    });

    it('verification object exposes only the public sub-fields when consent is false', async () => {
      const allowedVerificationFields = [
        'amount',
        'asset',
        'assetIssuer',
        'checkedAt',
        'differences',
        'network',
        'reason',
        'sourceAccount',
        'status',
      ];
      const hiddenVerificationFields = [
        'destination',
        'link',
        'createdAt',
        'ledger',
        'memo',
        'memoType',
        'reference',
      ];

      mockPool('verified', false);
      const body = await getTransparency();
      const verification = body.records[0]!.verification as Record<string, unknown>;

      for (const key of Object.keys(verification)) {
        expect(allowedVerificationFields).toContain(key);
      }
      for (const hidden of hiddenVerificationFields) {
        expect(verification).not.toHaveProperty(hidden);
      }
    });

    it('owning organisation session sees full record; anonymous session sees redacted record', async () => {
      mockPool('verified', false);

      // Anonymous: withheld fields are empty strings.
      const anonymousBody = await getTransparency();
      expect(anonymousBody.records[0]!.recipientAddress).toBe('');
      expect(anonymousBody.records[0]!.txHash).toBe('');

      // Owning organisation: private fields are restored.
      vi.mocked(getSession).mockResolvedValue({
        session: {
          sessionHash: 'h',
          address: orgWallet,
          network: 'testnet',
          role: 'organization',
          activeOrganization: orgWallet,
          csrfTokenHash: 'csrf',
          expiresAt: new Date(Date.now() + 60_000),
        },
        csrfToken: 'csrf',
      } as never);

      mockPool('verified', false);
      const ownerBody = await getTransparency();
      expect(ownerBody.records[0]!.recipientAddress).toBe(recipientWallet);
    });
  });
});
