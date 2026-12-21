import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { getSession } from '../server/auth.js';
import { pool } from '../server/db.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

const organizationWallet = 'G' + 'A'.repeat(55);
const otherWallet = 'G' + 'B'.repeat(55);
const recipientWallet = 'G' + 'C'.repeat(55);
const recipientName = 'Amina Okafor';
const privateNote = 'Delivered to the clinic on Tuesday';
const txHash = 'f'.repeat(64);
const destination = 'G' + 'D'.repeat(55);

// Fields the public projection is allowed to return for a record without recipient consent.
const publicRecordFields = [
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

const publicVerificationFields = [
  'amount',
  'asset',
  'assetIssuer',
  'checkedAt',
  'differences',
  'reason',
  'sourceAccount',
  'status',
];

function recordRow(consent: boolean) {
  return {
    id: 'record-1',
    recipient_name: recipientName,
    recipient_wallet: recipientWallet,
    purpose: 'Winter blankets',
    amount_stroops: '250000000',
    asset_code: 'USDC',
    asset_issuer: null,
    network: 'testnet',
    tx_hash: txHash,
    disbursement_date: '2026-12-01',
    note: privateNote,
    organization_wallet: organizationWallet,
    organization_name: 'Relief Org',
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: null,
    status: 'verified',
    created_by: organizationWallet,
    recipient_consent: consent,
    void_reason: null,
    voided_at: null,
    version: 1,
    verification_status: 'verified',
    verification_checked_at: '2026-12-01T11:00:00.000Z',
    verification_differences: [],
    verification_reason: null,
    verification_ledger: 4242,
    verification_transaction_created_at: '2026-12-01T10:30:00.000Z',
    verification_source_account: organizationWallet,
    verification_destination: destination,
    verification_amount_stroops: '250000000',
    verification_asset_code: 'USDC',
    verification_asset_issuer: null,
    verification_link: 'https://stellar.expert/explorer/testnet/tx/' + txHash,
    verification_memo: 'private-memo',
    verification_memo_type: 'text',
  };
}

function mockTransparencyQueries(consent: boolean, published = true) {
  return vi.spyOn(pool, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
    // The test fixture includes only the owning organization as a member.
    if (sql.includes('SELECT EXISTS')) {
      const member = params?.[0] === organizationWallet && params?.[1] === organizationWallet;
      return { rows: [{ exists: member }], rowCount: 1 };
    }
    if (!published && sql.includes('programme_publication_events')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT ARRAY(')) {
      return {
        rows: [{ organizations: [organizationWallet], assets: ['USDC'] }],
        rowCount: 1,
      };
    }
    if (sql.includes('COUNT(*)')) return { rows: [{ total: 1 }], rowCount: 1 };
    if (sql.includes('GROUP BY r.status')) {
      return {
        rows: [{ status: 'verified', asset_code: 'USDC', amount_stroops: '250000000' }],
        rowCount: 1,
      };
    }
    return { rows: [recordRow(consent)], rowCount: 1 };
  }) as never);
}

function sessionAs(role: 'donor' | 'organization' | 'beneficiary' | 'admin', address: string) {
  vi.mocked(getSession).mockResolvedValue({
    session: {
      sessionHash: 'hash',
      address,
      network: 'testnet',
      role,
      activeOrganization: role === 'organization' ? address : null,
      csrfTokenHash: 'csrf',
      expiresAt: new Date(Date.now() + 60_000),
    },
    csrfToken: 'csrf',
  } as never);
}

async function publicBody() {
  const response = await request(app).get('/api/transparency');
  expect(response.status).toBe(200);
  return response.body as { records: Record<string, unknown>[] } & Record<string, unknown>;
}

describe('public transparency privacy allowlist', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(getSession).mockResolvedValue(null);
  });

  it('keeps names, wallets, notes, and transaction details out of a record without consent', async () => {
    mockTransparencyQueries(false);
    const body = await publicBody();
    const serialized = JSON.stringify(body);

    expect(body.records).toHaveLength(1);
    expect(serialized).not.toContain(recipientName);
    expect(serialized).not.toContain(recipientWallet);
    expect(serialized).not.toContain(privateNote);
    expect(serialized).not.toContain(txHash);
    expect(serialized).not.toContain(destination);
    expect(serialized).not.toContain('private-memo');

    const record = body.records[0]!;
    expect(record.recipient).toMatch(/^Beneficiary-[0-9a-f]{12}$/);
    expect(record.recipientAddress).toBe('');
    expect(record.txHash).toBe('');
    expect(record.note).toBe('');
  });

  it('keeps unpublished programme records out of public list and detail responses', async () => {
    mockTransparencyQueries(false, false);

    const list = await request(app).get('/api/transparency');
    expect(list.status).toBe(200);
    expect(list.body.records).toEqual([]);
    expect(list.body.total).toBe(0);

    const detail = await request(app).get('/api/records/record-1');
    expect(detail.status).toBe(404);
    expect(detail.body).toEqual({ error: 'Record not found.' });
  });

  it('preserves private record access for the owning organization', async () => {
    mockTransparencyQueries(false, false);
    sessionAs('organization', organizationWallet);

    const response = await request(app).get('/api/records/record-1');
    expect(response.status).toBe(200);
    expect((response.body as { record: Record<string, unknown> }).record.recipientAddress).toBe(
      recipientWallet,
    );
  });

  it('returns only allowlisted fields on a public record and its verification', async () => {
    mockTransparencyQueries(false);
    const body = await publicBody();
    const record = body.records[0]!;

    expect(Object.keys(record).filter((key) => record[key] !== undefined)).toEqual(
      expect.arrayContaining(['id', 'amount', 'asset', 'status', 'purpose', 'organization']),
    );
    for (const key of Object.keys(record)) {
      expect(publicRecordFields).toContain(key);
    }

    const verification = record.verification as Record<string, unknown>;
    for (const key of Object.keys(verification)) {
      expect(publicVerificationFields).toContain(key);
    }
    for (const hidden of ['destination', 'link', 'ledger', 'memo', 'memoType', 'createdAt']) {
      expect(verification).not.toHaveProperty(hidden);
    }
  });

  it('does not expose audit data, evidence keys, or internal column names', async () => {
    mockTransparencyQueries(false);
    const serialized = JSON.stringify(await publicBody());

    for (const forbidden of [
      'audit',
      'evidence',
      'actor_wallet',
      'subject_wallet',
      'recipient_wallet',
      'recipient_name',
      'differences_json',
      'session',
      'csrf',
    ]) {
      expect(serialized.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });

  it('returns the same public shape to anonymous and authenticated non-owner requests', async () => {
    mockTransparencyQueries(false);
    const anonymous = await publicBody();

    for (const role of ['donor', 'beneficiary'] as const) {
      sessionAs(role, otherWallet);
      expect(await publicBody()).toEqual(anonymous);
    }

    sessionAs('organization', otherWallet);
    expect(await publicBody()).toEqual(anonymous);
  });

  it('keeps money sent and aid delivered as separate measures', async () => {
    mockTransparencyQueries(false);
    const body = await publicBody();
    const summary = body.summary as { byStatus: Record<string, unknown>[] };

    expect(summary.byStatus).toEqual([{ status: 'verified', asset: 'USDC', amount: '25' }]);
    for (const entry of summary.byStatus) {
      expect(Object.keys(entry).sort()).toEqual(['amount', 'asset', 'status']);
    }
    expect(JSON.stringify(body)).not.toMatch(/delivered|impact|beneficiaries reached/i);
  });

  it('shows details only to the owning organization or an admin, never to the public', async () => {
    mockTransparencyQueries(false);
    sessionAs('organization', organizationWallet);
    const owner = await publicBody();
    expect(owner.records[0]!.recipientAddress).toBe(recipientWallet);

    sessionAs('admin', otherWallet);
    const admin = await publicBody();
    expect(admin.records[0]!.recipientAddress).toBe(recipientWallet);

    vi.mocked(getSession).mockResolvedValue(null);
    const anonymous = await publicBody();
    expect(anonymous.records[0]!.recipientAddress).toBe('');
  });
});
