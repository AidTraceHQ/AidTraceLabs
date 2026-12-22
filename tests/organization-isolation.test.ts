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
 *          private-data gates and write ownership compare the record's organization
 *          against the session's server-resolved activeOrganization, never against
 *          client-supplied request data.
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

/** Stub getSession to return an authenticated organization-role session.
 * `activeOrg` defaults to the wallet itself; pass a different wallet (or null) to
 * simulate a session whose active organization selection differs. */
function sessionAs(orgWallet: string, activeOrg: string | null = orgWallet) {
  vi.mocked(getSession).mockResolvedValue({
    session: {
      sessionHash: 'hash',
      address: orgWallet,
      network: 'testnet',
      role: 'organization',
      activeOrganization: activeOrg,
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
      activeOrganization: null,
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
 * The session's activeOrganization controls the private-data gate — no DB
 * membership query is issued by records.ts on main's architecture.
 */
function mockTransparencyQuery(ownerWallet: string, consent: boolean) {
  vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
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
 */
function mockRecordDetailQuery(ownerWallet: string, consent: boolean) {
  vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
    if (typeof sql === 'string' && sql.includes('UPDATE sessions SET last_seen_at')) {
      return { rows: [], rowCount: 0 };
    }
    if (typeof sql === 'string' && sql.includes('FROM sessions s')) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [makeRecordRow(ownerWallet, consent)], rowCount: 1 };
  }) as never);
}

/** Mock pool.query to simulate a write-path query (PUT / void). */
function mockWriteQuery(ownerWallet: string, rowCount: number) {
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
    return { rows: [makeRecordRow(ownerWallet, false)], rowCount };
  }) as never);
}

// ---------------------------------------------------------------------------
// AC1 + AC2 — List (GET /api/transparency): private data scoped to own tenant
// ---------------------------------------------------------------------------

describe('GET /api/transparency — tenant-scoped private data', () => {
  it('shows full private record to the owning org (Org-A session, Org-A record)', async () => {
    sessionAs(orgAWallet);
    mockTransparencyQuery(orgAWallet, false);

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
    mockTransparencyQuery(orgAWallet, false);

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
    mockTransparencyQuery(orgAWallet, false);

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
    mockTransparencyQuery(orgAWallet, true);

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const record = (response.body as { records: Record<string, unknown>[] }).records[0]!;
    // With consent, public projection includes recipient name and wallet
    expect(record.recipient).toBe('Amina Okafor');
    expect(record.recipientAddress).toBe(recipientWallet);
  });

  it('redacts private fields when consent is false for cross-tenant Org-B request', async () => {
    sessionAs(orgBWallet);
    mockTransparencyQuery(orgAWallet, false);

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const record = (response.body as { records: Record<string, unknown>[] }).records[0]!;
    expect(record.recipientAddress).toBe('');
    expect(record.txHash).toBe('');
  });

  it('shows full private data to owning org even when consent is false', async () => {
    sessionAs(orgAWallet);
    mockTransparencyQuery(orgAWallet, false);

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
    mockRecordDetailQuery(orgAWallet, false);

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
    mockRecordDetailQuery(orgAWallet, false);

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
    mockRecordDetailQuery(orgAWallet, false);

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
    mockWriteQuery(orgAWallet, 1);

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
    mockWriteQuery(orgAWallet, 0);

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
    mockWriteQuery(orgAWallet, 1);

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
    mockWriteQuery(orgAWallet, 0);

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
// AC4 — Server-side enforcement gates use the session's activeOrganization
// ---------------------------------------------------------------------------

describe('Server-side membership enforcement', () => {
  it('the private-data gate follows the session activeOrganization, and issues no membership query', async () => {
    const spy = vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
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

    // Same organization-role wallet, but its active selection is Org B: the Org-A
    // record must be served through the redacted public projection.
    sessionAs(orgAWallet, orgBWallet);
    const crossTenant = await request(app).get('/api/transparency');
    expect(crossTenant.status).toBe(200);
    const redacted = (crossTenant.body as { records: Record<string, unknown>[] }).records[0]!;
    expect(redacted.recipient).toMatch(/^Beneficiary-/);
    expect(redacted.recipientAddress).toBe('');

    // With the active selection pointing at Org A, the same record is unredacted.
    sessionAs(orgAWallet, orgAWallet);
    const ownTenant = await request(app).get('/api/transparency');
    expect(ownTenant.status).toBe(200);
    const privateView = (ownTenant.body as { records: Record<string, unknown>[] }).records[0]!;
    expect(privateView.recipientAddress).toBe(recipientWallet);
    expect(privateView.note).toBe('Private delivery note');

    // The gate resolved from the session alone: no membership SQL was issued.
    const membershipQueries = spy.mock.calls.filter(
      ([sql]) => typeof sql === 'string' && sql.includes('SELECT EXISTS'),
    );
    expect(membershipQueries).toHaveLength(0);
  });

  it('the cross-tenant 403 on PUT comes from the activeOrganization mismatch, not a membership query', async () => {
    const spy = vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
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

    // Org-B session (active organization Org B) attempts to edit an Org-A record.
    sessionAs(orgBWallet);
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
    const membershipQueries = spy.mock.calls.filter(
      ([sql]) => typeof sql === 'string' && sql.includes('SELECT EXISTS'),
    );
    expect(membershipQueries).toHaveLength(0);
  });
});
