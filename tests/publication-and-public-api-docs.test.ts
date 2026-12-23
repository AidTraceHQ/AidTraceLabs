import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { getSession } from '../server/auth.js';
import { pool } from '../server/db.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

type Json = Record<string, unknown>;

const docPath = fileURLToPath(new URL('../docs/publication-and-public-api.md', import.meta.url));
const doc = readFileSync(docPath, 'utf8');
const example = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(doc)![1]!) as {
  records: Json[];
} & Json;

const orgWallet = 'G' + 'A'.repeat(55);
const otherWallet = 'G' + 'B'.repeat(55);
const recipientWallet = 'G' + 'C'.repeat(55);
const recipientName = 'Amina Okafor';
const txHash = 'f'.repeat(64);
const privateNote = 'Delivered to clinic';

function sampleRow(consent = false) {
  return {
    id: '0123456789abcdef0123456789abcdef',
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
    organization_wallet: orgWallet,
    organization_name: 'Example Relief Org',
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: null,
    status: 'verified',
    created_by: orgWallet,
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
    verification_source_account: orgWallet,
    verification_destination: 'G' + 'D'.repeat(55),
    verification_amount_stroops: '250000000',
    verification_asset_code: 'USDC',
    verification_asset_issuer: null,
    verification_link: 'https://stellar.expert/explorer/testnet/tx/' + txHash,
    verification_memo: 'private-memo',
    verification_memo_type: 'text',
    verification_network: 'testnet',
    verification_reference: txHash,
  };
}

function mockQueries(consent = false) {
  return vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
    if (sql.includes('SELECT ARRAY(')) {
      return { rows: [{ organizations: [orgWallet], assets: ['USDC'] }], rowCount: 1 };
    }
    if (sql.includes('COUNT(*)')) return { rows: [{ total: 1 }], rowCount: 1 };
    if (sql.includes('GROUP BY r.status')) {
      return {
        rows: [{ status: 'verified', asset_code: 'USDC', amount_stroops: '250000000' }],
        rowCount: 1,
      };
    }
    return { rows: [sampleRow(consent)], rowCount: 1 };
  }) as never);
}

const keys = (value: unknown) => Object.keys(value as Json).sort();

describe('publication and public API privacy documentation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(getSession).mockResolvedValue(null);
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

  it('documents planned publication approval scope separately from live main behavior', () => {
    expect(doc).toMatch(/#289/);
    expect(doc).toMatch(/#291.*#292.*#296/);
    expect(doc).toMatch(/not yet implemented on `main`/i);
    expect(doc).toMatch(/Beneficiary-/);
    expect(doc).toMatch(/Cache-Control: no-store/);
  });

  it('matches GET /api/transparency and GET /api/records/:id whitelisted public response shapes', async () => {
    mockQueries(false);
    const listResponse = await request(app).get('/api/transparency');
    expect(listResponse.status).toBe(200);
    expect(listResponse.headers['cache-control']).toBe('no-store');

    const body = listResponse.body as { records: Json[] } & Json;
    expect(keys(body)).toEqual(keys(example));
    expect(keys(body.records[0])).toEqual(keys(example.records[0]));
    expect(keys(body.records[0]!.verification)).toEqual(keys(example.records[0]!.verification));

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(recipientName);
    expect(serialized).not.toContain(recipientWallet);
    expect(serialized).not.toContain(txHash);
    expect(serialized).not.toContain(privateNote);
    expect(serialized).not.toContain('private-memo');

    const singleResponse = await request(app).get('/api/records/0123456789abcdef0123456789abcdef');
    expect(singleResponse.status).toBe(200);
    expect(keys((singleResponse.body as { record: Json }).record)).toEqual(
      keys(example.records[0]),
    );
  });

  it('enforces denied and boundary cases for non-owners and unsupported publication status filters', async () => {
    mockQueries(false);

    // Denied case: authenticated non-owner still receives redacted public projection.
    vi.mocked(getSession).mockResolvedValue({
      session: {
        sessionHash: 'hash',
        address: otherWallet,
        network: 'testnet',
        role: 'donor',
        activeOrganization: null,
        csrfTokenHash: 'csrf',
        expiresAt: new Date(Date.now() + 60_000),
      },
      csrfToken: 'csrf',
    } as never);

    const donorResponse = await request(app).get('/api/transparency');
    expect(donorResponse.status).toBe(200);
    const record = (donorResponse.body as { records: Json[] }).records[0]!;
    expect(record.recipient).toMatch(/^Beneficiary-[0-9a-f]{12}$/);
    expect(record.recipientAddress).toBe('');
    expect(record.txHash).toBe('');
    expect(record.note).toBe('');

    // Boundary case: planned publication statuses (#291/#292/#296) are not valid filters on main.
    for (const unsupportedStatus of ['draft', 'unpublished']) {
      const invalid = await request(app).get(`/api/transparency?status=${unsupportedStatus}`);
      expect(invalid.status).toBe(400);
      expect(invalid.body).toEqual({ error: 'Invalid status filter.' });
    }
  });
});
