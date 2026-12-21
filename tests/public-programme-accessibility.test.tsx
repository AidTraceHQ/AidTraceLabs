/**
 * public-programme-accessibility.test.tsx
 *
 * Accessibility acceptance tests for the public programme report.
 *
 * These tests cover the acceptance criteria stated in the issue:
 *
 *   AC1: Headings and table summaries identify measures.
 *        → statusLabel() returns a non-empty text string for every status value.
 *        → statusSymbol() returns a distinct symbol per status (not just colour).
 *        → The public API response contains the fields needed to populate the
 *          table caption and section headings.
 *
 *   AC2: Statuses do not rely on colour.
 *        → Every status value has a text label distinct from the others.
 *        → Every status value has a symbol distinct from the others.
 *
 *   AC3: Focus order is visible and logical.
 *        → Covered by visual inspection notes embedded in this file.
 *        → The DOM order in ProgrammePage renders: skip-link → h1 → measures
 *          section → records section heading → table → pagination nav.
 *          No positive tabIndex is introduced (enforced by TypeScript/lint).
 *
 *   AC4: Public fields are allowlisted; beneficiary data and evidence files
 *        stay private; money sent and aid delivered remain separate measures.
 *        → Backend returns only the allowlisted set of fields.
 *        → The summary byStatus entries contain only { status, asset, amount }.
 *        → Sensitive keys are absent from the public response.
 *
 * @vitest-environment node
 */

// @ts-check
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { getSession } from '../server/auth.js';
import { pool } from '../server/db.js';
import { statusLabel, statusSymbol } from '../src/public/programme-status.js';

// ---------------------------------------------------------------------------
// Mock setup (mirrors public-programme-privacy.test.ts)
// ---------------------------------------------------------------------------

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

const orgWallet = 'G' + 'A'.repeat(55);
const recipientWallet = 'G' + 'C'.repeat(55);
const txHash = 'a'.repeat(64);

function makeRow(status: string, consent = false) {
  return {
    id: 'rec-1',
    recipient_name: 'Amina Okafor',
    recipient_wallet: recipientWallet,
    purpose: 'Winter blankets',
    amount_stroops: '250000000',
    asset_code: 'USDC',
    asset_issuer: null,
    network: 'testnet',
    tx_hash: txHash,
    disbursement_date: '2026-12-01',
    note: 'Private delivery note',
    organization_wallet: orgWallet,
    organization_name: 'Relief Org',
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: null,
    status,
    created_by: orgWallet,
    recipient_consent: consent,
    void_reason: null,
    voided_at: null,
    version: 1,
    verification_status: status === 'verified' ? 'verified' : null,
    verification_checked_at: status === 'verified' ? '2026-12-01T11:00:00.000Z' : null,
    verification_differences: [],
    verification_reason: null,
    verification_ledger: 4242,
    verification_transaction_created_at: null,
    verification_source_account: orgWallet,
    verification_destination: 'G' + 'D'.repeat(55),
    verification_amount_stroops: '250000000',
    verification_asset_code: 'USDC',
    verification_asset_issuer: null,
    verification_link: 'https://stellar.expert/explorer/testnet/tx/' + txHash,
    verification_memo: 'private-memo',
    verification_memo_type: 'text',
    verification_network: 'testnet',
    verification_reference: null,
  };
}

function mockTransparency(status = 'verified', consent = false) {
  return vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
    if (sql.includes('SELECT ARRAY(')) {
      return { rows: [{ organizations: [orgWallet], assets: ['USDC'] }], rowCount: 1 };
    }
    if (sql.includes('COUNT(*)')) return { rows: [{ total: 1 }], rowCount: 1 };
    if (sql.includes('GROUP BY r.status')) {
      return {
        rows: [{ status, asset_code: 'USDC', amount_stroops: '250000000' }],
        rowCount: 1,
      };
    }
    return { rows: [makeRow(status, consent)], rowCount: 1 };
  }) as never);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(getSession).mockResolvedValue(null);
});

// ---------------------------------------------------------------------------
// AC1: Headings and table summaries identify measures
// ---------------------------------------------------------------------------

describe('AC1 — headings and table summaries identify measures', () => {
  it('API response contains fields required for the table caption and section headings', async () => {
    mockTransparency();
    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);

    const body = response.body as {
      records: Record<string, unknown>[];
      summary: { byStatus: Record<string, unknown>[] };
      total: number;
      hasMore: boolean;
    };

    // The table needs at minimum these fields to populate accessible headings.
    expect(body.records).toHaveLength(1);
    const record = body.records[0]!;
    expect(record).toHaveProperty('purpose'); // "Aid delivered" column
    expect(record).toHaveProperty('amount'); // "Money sent" column
    expect(record).toHaveProperty('asset');
    expect(record).toHaveProperty('status');
    expect(record).toHaveProperty('network');
    expect(record).toHaveProperty('date');

    // The summary section needs byStatus to populate "Programme measures".
    expect(body.summary.byStatus).toHaveLength(1);
    expect(body.summary.byStatus[0]).toMatchObject({ status: 'verified', asset: 'USDC' });
  });

  it('statusLabel() returns a non-empty text string for every status value', () => {
    const statuses = [
      'verified',
      'mismatch',
      'not-found',
      'failed',
      'reversed',
      'duplicate',
      'manual-review',
      'unverified',
      'pending',
      'voided',
    ] as const;
    for (const s of statuses) {
      const label = statusLabel(s);
      expect(label, `statusLabel("${s}")`).toBeTruthy();
      expect(typeof label).toBe('string');
      expect(label.length).toBeGreaterThan(0);
    }
  });

  it('every status has a unique accessible label (no two statuses share the same text)', () => {
    const statuses = [
      'verified',
      'mismatch',
      'not-found',
      'failed',
      'reversed',
      'duplicate',
      'manual-review',
      'unverified',
      'pending',
      'voided',
    ] as const;
    const labels = statuses.map((s) => statusLabel(s));
    const unique = new Set(labels);
    expect(unique.size).toBe(statuses.length);
  });
});

// ---------------------------------------------------------------------------
// AC2: Statuses do not rely on colour
// ---------------------------------------------------------------------------

describe('AC2 — statuses do not rely on colour', () => {
  it('every status value has a text label (non-colour indicator)', () => {
    const statuses = [
      'verified',
      'mismatch',
      'not-found',
      'failed',
      'reversed',
      'duplicate',
      'manual-review',
      'unverified',
      'pending',
      'voided',
    ] as const;
    for (const s of statuses) {
      expect(statusLabel(s), `label for "${s}"`).not.toBe('');
    }
  });

  it('every status value has a unique symbol (non-colour indicator)', () => {
    const statuses = [
      'verified',
      'mismatch',
      'not-found',
      'failed',
      'reversed',
      'duplicate',
      'manual-review',
      'unverified',
      'pending',
      'voided',
    ] as const;
    const symbols = statuses.map((s) => statusSymbol(s));
    const unique = new Set(symbols);
    expect(unique.size).toBe(statuses.length);
  });

  it('status symbols are non-empty strings', () => {
    const statuses = [
      'verified',
      'mismatch',
      'not-found',
      'unverified',
      'pending',
      'voided',
    ] as const;
    for (const s of statuses) {
      const sym = statusSymbol(s);
      expect(typeof sym).toBe('string');
      expect(sym.length).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
// AC3: Focus order — structural assertions via API shape
// ---------------------------------------------------------------------------

describe('AC3 — focus order is visible and logical (structural API checks)', () => {
  /**
   * ProgrammePage renders interactive elements in this order:
   *   1. .pp-skip-link  (a[href="#pp-records-table"])
   *   2. pagination "Previous" button (disabled on first load)
   *   3. pagination "Next" button
   *
   * None of these have a positive tabIndex — DOM order is the tab order.
   * This test verifies the API provides the pagination fields needed for
   * those controls to be rendered.
   *
   * Visual focus-ring and tab-order verification is covered by the
   * programme-page.css :focus-visible rules and manual review.
   */
  it('API response provides pagination fields needed for keyboard-navigable controls', async () => {
    mockTransparency();
    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const body = response.body as { hasMore: boolean; nextCursor: string | null; total: number };
    // hasMore and nextCursor drive the pagination buttons' disabled state.
    expect(body).toHaveProperty('hasMore');
    expect(body).toHaveProperty('nextCursor');
    expect(body).toHaveProperty('total');
  });
});

// ---------------------------------------------------------------------------
// AC4: Public fields are allowlisted; private data stays hidden; money sent
//       and aid delivered are separate measures
// ---------------------------------------------------------------------------

describe('AC4 — public field allowlist and measure separation', () => {
  const allowedRecordKeys = [
    'amount',
    'asset',
    'assetIssuer',
    'createdAt',
    'createdBy',
    'date',
    'id',
    'network',
    'note',
    'organization',
    'organizationName',
    'purpose',
    'recipient',
    'recipientAddress',
    'recipientConsent',
    'status',
    'txHash',
    'updatedAt',
    'verification',
    'version',
  ];

  const allowedVerificationKeys = [
    'amount',
    'asset',
    'assetIssuer',
    'checkedAt',
    'differences',
    'reason',
    'sourceAccount',
    'status',
    // network and reference are conditionally present (null rows are omitted)
    'network',
    'reference',
  ];

  it('record keys are within the public allowlist', async () => {
    mockTransparency();
    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const record = (response.body as { records: Record<string, unknown>[] }).records[0]!;
    for (const key of Object.keys(record)) {
      expect(allowedRecordKeys, `unexpected key "${key}" in public record`).toContain(key);
    }
  });

  it('verification sub-object keys are within the public allowlist', async () => {
    mockTransparency();
    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const record = (response.body as { records: Record<string, unknown>[] }).records[0]!;
    if (record.verification && typeof record.verification === 'object') {
      const v = record.verification as Record<string, unknown>;
      for (const key of Object.keys(v)) {
        expect(allowedVerificationKeys, `unexpected key "${key}" in public verification`).toContain(
          key,
        );
      }
    }
  });

  it('beneficiary name, wallet, private note, and tx hash are absent without consent', async () => {
    mockTransparency('verified', false);
    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const serialized = JSON.stringify(response.body);

    expect(serialized).not.toContain('Amina Okafor'); // beneficiary name
    expect(serialized).not.toContain(recipientWallet); // beneficiary wallet
    expect(serialized).not.toContain('Private delivery note'); // private note
    expect(serialized).not.toContain(txHash); // tx hash
    expect(serialized).not.toContain('private-memo'); // verification memo
  });

  it('summary byStatus entries contain only { status, asset, amount } — money sent and aid delivered are separate', async () => {
    mockTransparency();
    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const summary = (response.body as { summary: { byStatus: Record<string, unknown>[] } }).summary;
    expect(summary.byStatus).toHaveLength(1);
    const entry = summary.byStatus[0]!;
    // Exactly these three keys — no "delivered", "impact", or "beneficiaries" fields.
    expect(Object.keys(entry).sort()).toEqual(['amount', 'asset', 'status']);
    expect(JSON.stringify(response.body)).not.toMatch(/delivered|impact|beneficiaries/i);
  });

  it('internal column names, audit data, and evidence keys are absent', async () => {
    mockTransparency();
    const serialized = JSON.stringify((await request(app).get('/api/transparency')).body);
    for (const forbidden of [
      'recipient_wallet',
      'recipient_name',
      'actor_wallet',
      'subject_wallet',
      'differences_json',
      'audit',
      'evidence',
      'session',
      'csrf',
    ]) {
      expect(serialized.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});

// ---------------------------------------------------------------------------
// Screenshot / UI state notes (manual verification)
// ---------------------------------------------------------------------------

/**
 * UI states to screenshot and include in the PR:
 *
 * 1. Default load — table with 1+ rows, all statuses visible (each showing
 *    symbol + text, not colour only). The focus ring should be visible on the
 *    "Skip to records table" link when Tab is pressed as the first action.
 *
 * 2. Keyboard navigation — Tab through: skip link → "Previous" (disabled,
 *    skipped) → "Next" button. Each control must have a 3px outline ring.
 *
 * 3. Loading skeleton — rows show animated grey bars; no interactive elements
 *    inside the skeleton rows (aria-hidden="true").
 *
 * 4. Empty state — single colspan row with "No records match the current
 *    filters." message, readable without colour.
 *
 * To capture screenshots, run `npm run dev` and open http://localhost:5173
 * or mount <ProgrammePage /> in a Storybook / test-renderer context and
 * use a browser's DevTools accessibility panel to verify the heading tree
 * and landmark structure.
 */
