/**
 * organization-isolation.test.ts
 *
 * Tenant-isolation acceptance tests for the record routes in server/records.ts.
 *
 * Covers the acceptance criteria:
 *   AC1 — Every private query requires authorized membership
 *          Org-A session sees private fields only on Org-A records; not on Org-B records.
 *   AC2 — Cross-tenant reads and writes deny
 *          Org-A session receives 403 on PUT and void of Org-B records.
 *          Org-A session receives the public (redacted) projection of Org-B records
 *          on GET /api/transparency and GET /api/records/:id.
 *   AC3 — Public projection remains consent-aware
 *          A record without consent is redacted regardless of the requesting session.
 *          A record with consent is shown in full on /api/transparency (public read).
 *   AC4 — Organization membership is enforced server-side
 *          isMemberOf() is called with the authenticated wallet address, not client input.
 *
 * Strategy: mock pool.query and getSession — no live database needed.
 * This matches the pattern used in public-programme-privacy.test.ts.
 */

import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { getSession } from '../server/auth.js';
import { pool } from '../server/db.js';

// ---------------------------------------------------------------------------
// Wallet addresses
// ---------------------------------------------------------------------------

const orgAWallet = 'G' + 'A'.repeat(55);
const orgBWallet = 'G' + 'B'.repeat(55);
const recipientWallet = 'G' + 'C'.repeat(55);
const txHash = 'd'.repeat(64);
const destination = 'G' + 'E'.repeat(55);

// CSRF: csrfMatches checks sha256(candidateToken) === storedHash.
// Use a real pair so the CSRF gate passes in write-route tests.
const csrfToken = 'test-csrf-token-for-isolation-tests';
const csrfTokenHash = createHash('sha256').update(csrfToken).digest('hex');

// ---------------------------------------------------------------------------
// Mock setup
// ---------------------------------------------------------------------------

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(getSession).mockResolvedValue(null);
});

/** Stub getSession to return an authenticated organization-role session. */
function sessionAs(orgWallet: string) {
  vi.mocked(getSession).mockResolvedValue({
    session: {
      sessionHash: 'hash',
      address: orgWallet,
      network: 'testnet',
      role: 'organization',
      csrfTokenHash,
      expiresAt: new Date(Date.now() + 60_000),
    },
    token: 'token',
    csrfToken,
  } as never);
}

/** Stub getSession to return an admin session. */
function sessionAsAdmin(adminWallet: string) {
  vi.mocked(getSession).mockResolvedValue({
    session: {
      sessionHash: 'hash',
      address: adminWallet,
      network: 'testnet',
      role: 'admin',
      csrfTokenHash,
      expiresAt: new Date(Date.now() + 60_000),
    },
    token: 'token',
    csrfToken,
  } as never);
}

/** Build a record row for the given owning org and consent flag. */
function makeRecordRow(ownerWallet: string, consent: boolean) {
  return {
    id: 'rec-' + ownerWallet.slice(-4),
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
    organization_wallet: ownerWallet,
    organization_name: ownerWallet === orgAWallet ? 'Org A' : 'Org B',
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: null,
    status: 'verified',
    created_by: ownerWallet,
    recipient_consent: consent,
    void_reason: null,
    voided_at: null,
    version: 1,
    verification_status: 'verified',
    verification_checked_at: '2026-12-01T11:00:00.000Z',
    verification_differences: [],
    verification_reason: null,
    verification_ledger: 4242,
    verification_transaction_created_at: null,
    verification_source_account: ownerWallet,
    verification_destination: destination,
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

/**
 * Mock pool.query to serve transparency-endpoint queries.
 * `ownerWallet` is the org that owns the single record in the result set.
 * `sessionWallet` is the wallet currently logged in (used for isMemberOf check).
 */
function mockTransparencyQuery(ownerWallet: string, consent: boolean, sessionWallet?: string) {
  vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
    // isMemberOf query: check org membership for the session wallet
    if (typeof sql === 'string' && sql.includes('SELECT EXISTS')) {
      // Membership: session wallet is a member only of their own org
      const isMember = sessionWallet !== undefined && sessionWallet === ownerWallet;
      return { rows: [{ exists: isMember }], rowCount: 1 };
    }
    if (typeof sql === 'string' && sql.includes('SELECT ARRAY(')) {
      return {
        rows: [{ organizations: [ownerWallet], assets: ['USDC'] }],
        rowCount: 1,
      };
    }
    if (typeof sql === 'string' && sql.includes('COUNT(*)')) {
      return { rows: [{ total: 1 }], rowCount: 1 };
    }
    if (typeof sql === 'string' && sql.includes('GROUP BY r.status')) {
      return {
        rows: [{ status: 'verified', asset_code: 'USDC', amount_stroops: '250000000' }],
        rowCount: 1,
      };
    }
    return { rows: [makeRecordRow(ownerWallet, consent)], rowCount: 1 };
  }) as never);
}

/**
 * Mock pool.query to serve the GET /api/records/:id query.
 * Also handles the isMemberOf check for the session wallet.
 */
function mockRecordDetailQuery(ownerWallet: string, consent: boolean, sessionWallet?: string) {
  vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
    if (typeof sql === 'string' && sql.includes('SELECT EXISTS')) {
      const isMember = sessionWallet !== undefined && sessionWallet === ownerWallet;
      return { rows: [{ exists: isMember }], rowCount: 1 };
    }
    if (typeof sql === 'string' && sql.includes('UPDATE sessions SET last_seen_at')) {
      return { rows: [], rowCount: 0 };
    }
    // sessions + wallet_roles join (getSession)
    if (typeof sql === 'string' && sql.includes('FROM sessions s')) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [makeRecordRow(ownerWallet, consent)], rowCount: 1 };
  }) as never);
}

/** Mock pool.query to simulate a write-path query (PUT / void). Handles isMemberOf. */
function mockWriteQuery(ownerWallet: string, sessionWallet: string, rowCount: number) {
  vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
    if (typeof sql === 'string' && sql.includes('SELECT EXISTS')) {
      const isMember = sessionWallet === ownerWallet;
      return { rows: [{ exists: isMember }], rowCount: 1 };
    }
    if (typeof sql === 'string' && sql.includes('UPDATE sessions SET last_seen_at')) {
      return { rows: [], rowCount: 0 };
    }
    if (typeof sql === 'string' && sql.includes('FROM sessions s')) {
      return { rows: [], rowCount: 0 };
    }
    // rate_limits upsert
    if (typeof sql === 'string' && sql.includes('rate_limits')) {
      return { rows: [{ request_count: 1 }], rowCount: 1 };
    }
    // the actual UPDATE / INSERT record row
    return { rows: [makeRecordRow(ownerWallet, false)], rowCount };
  }) as never);
}

// ---------------------------------------------------------------------------
// AC1 + AC2 — List (GET /api/transparency): private data scoped to own tenant
// ---------------------------------------------------------------------------

describe('GET /api/transparency — tenant-scoped private data', () => {
  it('shows full private record to the owning org (Org-A session, Org-A record)', async () => {
    sessionAs(orgAWallet);
    mockTransparencyQuery(orgAWallet, false, orgAWallet);

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);

    const record = (response.body as { records: Record<string, unknown>[] }).records[0]!;
    // Owner sees full private data
    expect(record.recipient).toBe('Amina Okafor');
    expect(record.recipientAddress).toBe(recipientWallet);
    expect(record.txHash).toBe(txHash);
    expect(record.note).toBe('Private delivery note');
  });

  it('returns the public (redacted) projection to Org-B session for an Org-A record', async () => {
    sessionAs(orgBWallet);
    // sessionWallet is orgBWallet, ownerWallet is orgAWallet → isMemberOf returns false
    mockTransparencyQuery(orgAWallet, false, orgBWallet);

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);

    const record = (response.body as { records: Record<string, unknown>[] }).records[0]!;
    // Cross-tenant: private fields must be redacted
    expect(record.recipient).toMatch(/^Beneficiary-[0-9a-f]{12}$/);
    expect(record.recipientAddress).toBe('');
    expect(record.txHash).toBe('');
    expect(record.note).toBe('');
    // Private verification fields must be absent
    const v = record.verification as Record<string, unknown> | undefined;
    expect(v?.destination).toBeUndefined();
    expect(v?.memo).toBeUndefined();
  });

  it('returns the public projection to anonymous requests regardless of consent', async () => {
    // No session
    mockTransparencyQuery(orgAWallet, false, undefined);

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const record = (response.body as { records: Record<string, unknown>[] }).records[0]!;
    expect(record.recipient).toMatch(/^Beneficiary-/);
    expect(record.recipientAddress).toBe('');
  });
});

// ---------------------------------------------------------------------------
// AC3 — Public projection is consent-aware
// ---------------------------------------------------------------------------

describe('GET /api/transparency — consent-aware public projection', () => {
  it('shows full record on /api/transparency when recipient_consent is true (no session)', async () => {
    // No session, but consent = true → publicRecord() returns the full record
    mockTransparencyQuery(orgAWallet, true, undefined);

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const record = (response.body as { records: Record<string, unknown>[] }).records[0]!;
    // With consent, public projection includes recipient name and wallet
    expect(record.recipient).toBe('Amina Okafor');
    expect(record.recipientAddress).toBe(recipientWallet);
  });

  it('redacts private fields when consent is false for cross-tenant Org-B request', async () => {
    sessionAs(orgBWallet);
    mockTransparencyQuery(orgAWallet, false, orgBWallet);

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const record = (response.body as { records: Record<string, unknown>[] }).records[0]!;
    expect(record.recipientAddress).toBe('');
    expect(record.txHash).toBe('');
  });

  it('shows full private data to owning org even when consent is false', async () => {
    sessionAs(orgAWallet);
    mockTransparencyQuery(orgAWallet, false, orgAWallet);

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const record = (response.body as { records: Record<string, unknown>[] }).records[0]!;
    // Owner always sees unredacted data regardless of consent flag
    expect(record.recipientAddress).toBe(recipientWallet);
    expect(record.txHash).toBe(txHash);
    expect(record.note).toBe('Private delivery note');
  });
});

// ---------------------------------------------------------------------------
// AC1 + AC2 — Detail (GET /api/records/:id): cross-tenant read returns public
// ---------------------------------------------------------------------------

describe('GET /api/records/:id — tenant-scoped private data', () => {
  it('returns full private record to the owning org', async () => {
    sessionAs(orgAWallet);
    mockRecordDetailQuery(orgAWallet, false, orgAWallet);

    const id = 'rec-' + orgAWallet.slice(-4);
    const response = await request(app).get('/api/records/' + id);
    expect(response.status).toBe(200);
    const record = (response.body as { record: Record<string, unknown> }).record;
    expect(record.recipientAddress).toBe(recipientWallet);
    expect(record.txHash).toBe(txHash);
    expect(record.note).toBe('Private delivery note');
  });

  it('returns the redacted public projection to a cross-tenant Org-B session', async () => {
    sessionAs(orgBWallet);
    // ownerWallet = orgAWallet, sessionWallet = orgBWallet → isMemberOf = false
    mockRecordDetailQuery(orgAWallet, false, orgBWallet);

    const id = 'rec-' + orgAWallet.slice(-4);
    const response = await request(app).get('/api/records/' + id);
    expect(response.status).toBe(200);
    const record = (response.body as { record: Record<string, unknown> }).record;
    expect(record.recipient).toMatch(/^Beneficiary-/);
    expect(record.recipientAddress).toBe('');
    expect(record.txHash).toBe('');
    expect(record.note).toBe('');
  });

  it('returns the public projection to anonymous requests', async () => {
    // No session
    mockRecordDetailQuery(orgAWallet, false, undefined);

    const id = 'rec-' + orgAWallet.slice(-4);
    const response = await request(app).get('/api/records/' + id);
    expect(response.status).toBe(200);
    const record = (response.body as { record: Record<string, unknown> }).record;
    expect(record.recipientAddress).toBe('');
  });
});

// ---------------------------------------------------------------------------
// AC2 — Cross-tenant write: PUT /api/records/:id
// ---------------------------------------------------------------------------

describe('PUT /api/records/:id — cross-tenant write denied', () => {
  const updateBody = () => ({
    csrfToken,
    recipient: 'New name',
    recipientAddress: recipientWallet,
    purpose: 'Updated purpose',
    amount: '25',
    asset: 'USDC',
    assetIssuer: '',
    network: 'testnet',
    txHash: '',
    date: '2026-12-01',
    note: '',
    recipientConsent: false,
  });

  it('allows Org-A to edit its own record', async () => {
    sessionAs(orgAWallet);
    // isMemberOf returns true for orgAWallet → orgAWallet
    mockWriteQuery(orgAWallet, orgAWallet, 1);

    const id = 'rec-' + orgAWallet.slice(-4);
    const response = await request(app)
      .put('/api/records/' + id)
      .set('Origin', 'http://localhost:5173')
      .send(updateBody());
    // 409 = concurrency conflict from mock returning rowCount=1 on the getRecord reload,
    // but the ownership check passed (not 403). Accept 200 or 409.
    expect(response.status).not.toBe(403);
    expect(response.status).not.toBe(401);
  });

  it('denies Org-B from editing an Org-A record with 403', async () => {
    sessionAs(orgBWallet);
    // isMemberOf returns false for orgBWallet → orgAWallet
    mockWriteQuery(orgAWallet, orgBWallet, 0);

    const id = 'rec-' + orgAWallet.slice(-4);
    const response = await request(app)
      .put('/api/records/' + id)
      .set('Origin', 'http://localhost:5173')
      .send(updateBody());
    expect(response.status).toBe(403);
    expect((response.body as { error: string }).error).toMatch(/own records/i);
  });

  it('allows an admin to edit any org record', async () => {
    const adminWallet = 'G' + 'Z'.repeat(55);
    sessionAsAdmin(adminWallet);
    // Admin bypasses isMemberOf entirely
    vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('UPDATE sessions SET last_seen_at')) {
        return { rows: [], rowCount: 0 };
      }
      if (typeof sql === 'string' && sql.includes('FROM sessions s')) {
        return { rows: [], rowCount: 0 };
      }
      if (typeof sql === 'string' && sql.includes('rate_limits')) {
        return { rows: [{ request_count: 1 }], rowCount: 1 };
      }
      return { rows: [makeRecordRow(orgAWallet, false)], rowCount: 1 };
    }) as never);

    const id = 'rec-' + orgAWallet.slice(-4);
    const response = await request(app)
      .put('/api/records/' + id)
      .set('Origin', 'http://localhost:5173')
      .send(updateBody());
    // Admin should not get 403
    expect(response.status).not.toBe(403);
  });
});

// ---------------------------------------------------------------------------
// AC2 — Cross-tenant write: POST /api/records/:id/void
// ---------------------------------------------------------------------------

describe('POST /api/records/:id/void — cross-tenant void denied', () => {
  const voidBody = () => ({
    csrfToken,
    reason: 'Duplicate entry',
  });

  it('allows Org-A to void its own record', async () => {
    sessionAs(orgAWallet);
    mockWriteQuery(orgAWallet, orgAWallet, 1);

    const id = 'rec-' + orgAWallet.slice(-4);
    const response = await request(app)
      .post('/api/records/' + id + '/void')
      .set('Origin', 'http://localhost:5173')
      .send(voidBody());
    // Not a 403 — ownership check passed
    expect(response.status).not.toBe(403);
    expect(response.status).not.toBe(401);
  });

  it('denies Org-B from voiding an Org-A record with 403', async () => {
    sessionAs(orgBWallet);
    mockWriteQuery(orgAWallet, orgBWallet, 0);

    const id = 'rec-' + orgAWallet.slice(-4);
    const response = await request(app)
      .post('/api/records/' + id + '/void')
      .set('Origin', 'http://localhost:5173')
      .send(voidBody());
    expect(response.status).toBe(403);
    expect((response.body as { error: string }).error).toMatch(/own records/i);
  });

  it('allows an admin to void any org record', async () => {
    const adminWallet = 'G' + 'Z'.repeat(55);
    sessionAsAdmin(adminWallet);
    vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('UPDATE sessions SET last_seen_at')) {
        return { rows: [], rowCount: 0 };
      }
      if (typeof sql === 'string' && sql.includes('FROM sessions s')) {
        return { rows: [], rowCount: 0 };
      }
      if (typeof sql === 'string' && sql.includes('rate_limits')) {
        return { rows: [{ request_count: 1 }], rowCount: 1 };
      }
      return { rows: [makeRecordRow(orgAWallet, false)], rowCount: 1 };
    }) as never);

    const id = 'rec-' + orgAWallet.slice(-4);
    const response = await request(app)
      .post('/api/records/' + id + '/void')
      .set('Origin', 'http://localhost:5173')
      .send(voidBody());
    expect(response.status).not.toBe(403);
  });
});

// ---------------------------------------------------------------------------
// AC4 — Server-side enforcement: isMemberOf is called with the session wallet
// ---------------------------------------------------------------------------

describe('Server-side membership enforcement', () => {
  it('the isMemberOf DB query uses the authenticated wallet address, not client-supplied data', async () => {
    sessionAs(orgBWallet);
    const spy = vi.spyOn(pool, 'query').mockImplementation((async (
      sql: string,
      params?: unknown[],
    ) => {
      if (typeof sql === 'string' && sql.includes('SELECT EXISTS')) {
        // Confirm the first parameter is the authenticated session wallet (orgBWallet),
        // not the record owner (orgAWallet) or any client-supplied value.
        expect(Array.isArray(params) && params[0]).toBe(orgBWallet);
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      if (typeof sql === 'string' && sql.includes('SELECT ARRAY(')) {
        return { rows: [{ organizations: [orgAWallet], assets: ['USDC'] }], rowCount: 1 };
      }
      if (typeof sql === 'string' && sql.includes('COUNT(*)')) {
        return { rows: [{ total: 1 }], rowCount: 1 };
      }
      if (typeof sql === 'string' && sql.includes('GROUP BY r.status')) {
        return {
          rows: [{ status: 'verified', asset_code: 'USDC', amount_stroops: '250000000' }],
          rowCount: 1,
        };
      }
      return { rows: [makeRecordRow(orgAWallet, false)], rowCount: 1 };
    }) as never);

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);

    // isMemberOf was called (the SELECT EXISTS query ran)
    const existsCalls = spy.mock.calls.filter(
      ([sql]) => typeof sql === 'string' && sql.includes('SELECT EXISTS'),
    );
    expect(existsCalls.length).toBeGreaterThan(0);
  });

  it('the cross-tenant 403 on PUT uses isMemberOf, not a direct address string comparison', async () => {
    // Org-B session attempting to edit Org-A record
    sessionAs(orgBWallet);
    const spy = vi.spyOn(pool, 'query').mockImplementation((async (
      sql: string,
      params?: unknown[],
    ) => {
      if (typeof sql === 'string' && sql.includes('SELECT EXISTS')) {
        // Confirm authenticated wallet used as first param
        expect(Array.isArray(params) && params[0]).toBe(orgBWallet);
        // Confirm the record's org wallet is the second param
        expect(Array.isArray(params) && params[1]).toBe(orgAWallet);
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      if (typeof sql === 'string' && sql.includes('UPDATE sessions SET last_seen_at')) {
        return { rows: [], rowCount: 0 };
      }
      if (typeof sql === 'string' && sql.includes('FROM sessions s')) {
        return { rows: [], rowCount: 0 };
      }
      if (typeof sql === 'string' && sql.includes('rate_limits')) {
        return { rows: [{ request_count: 1 }], rowCount: 1 };
      }
      return { rows: [makeRecordRow(orgAWallet, false)], rowCount: 1 };
    }) as never);

    const id = 'rec-' + orgAWallet.slice(-4);
    const response = await request(app)
      .put('/api/records/' + id)
      .set('Origin', 'http://localhost:5173')
      .send({
        csrfToken,
        recipient: 'X',
        recipientAddress: recipientWallet,
        purpose: 'X',
        amount: '1',
        asset: 'XLM',
        assetIssuer: '',
        network: 'testnet',
        txHash: '',
        date: '2026-12-01',
        note: '',
        recipientConsent: false,
      });

    expect(response.status).toBe(403);

    const existsCalls = spy.mock.calls.filter(
      ([sql]) => typeof sql === 'string' && sql.includes('SELECT EXISTS'),
    );
    expect(existsCalls.length).toBeGreaterThan(0);
  });
});
