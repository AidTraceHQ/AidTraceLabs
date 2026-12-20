import { readFileSync } from 'node:fs';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

type Json = Record<string, unknown>;

const document = readFileSync(new URL('../docs/public-api.md', import.meta.url), 'utf8');
const example = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(document)![1]!) as {
  records: Json[];
} & Json;

const wallet = 'G' + 'A'.repeat(55);

function exampleRow() {
  return {
    id: '0123456789abcdef0123456789abcdef',
    recipient_name: 'Synthetic Recipient',
    recipient_wallet: 'G' + 'C'.repeat(55),
    purpose: 'Winter blankets',
    amount_stroops: '250000000',
    asset_code: 'USDC',
    asset_issuer: null,
    network: 'testnet',
    tx_hash: 'f'.repeat(64),
    disbursement_date: '2026-12-01',
    note: 'private note',
    organization_wallet: wallet,
    organization_name: 'Example Relief Org',
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: null,
    status: 'verified',
    created_by: wallet,
    recipient_consent: false,
    void_reason: null,
    voided_at: null,
    version: 1,
    verification_status: 'verified',
    verification_checked_at: '2026-12-01T11:00:00.000Z',
    verification_differences: [],
    verification_reason: null,
    verification_ledger: 4242,
    verification_transaction_created_at: '2026-12-01T10:30:00.000Z',
    verification_source_account: wallet,
    verification_destination: 'G' + 'D'.repeat(55),
    verification_amount_stroops: '250000000',
    verification_asset_code: 'USDC',
    verification_asset_issuer: null,
    verification_link: 'https://stellar.expert/explorer/testnet/tx/' + 'f'.repeat(64),
    verification_memo: 'private memo',
    verification_memo_type: 'text',
    verification_network: 'testnet',
    verification_reference: 'f'.repeat(64),
  };
}

function mockQueries() {
  return vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
    if (sql.includes('SELECT ARRAY(')) {
      return { rows: [{ organizations: [wallet], assets: ['USDC'] }], rowCount: 1 };
    }
    if (sql.includes('COUNT(*)')) return { rows: [{ total: 1 }], rowCount: 1 };
    if (sql.includes('GROUP BY r.status')) {
      return {
        rows: [{ status: 'verified', asset_code: 'USDC', amount_stroops: '250000000' }],
        rowCount: 1,
      };
    }
    return { rows: [exampleRow()], rowCount: 1 };
  }) as never);
}

const keys = (value: unknown) => Object.keys(value as Json).sort();

describe('public API documentation examples', () => {
  afterEach(() => vi.restoreAllMocks());

  it('lists the same fields as the real GET /api/transparency response', async () => {
    mockQueries();
    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const body = response.body as { records: Json[] } & Json;

    expect(keys(body)).toEqual(keys(example));
    expect(keys(body.facets)).toEqual(keys(example.facets));
    expect(keys((body.summary as { byStatus: Json[] }).byStatus[0])).toEqual(
      keys((example.summary as { byStatus: Json[] }).byStatus[0]),
    );
    expect(keys(body.records[0])).toEqual(keys(example.records[0]));
    expect(keys(body.records[0]!.verification)).toEqual(keys(example.records[0]!.verification));
  });

  it('shows the same public values the route returns for a record without consent', async () => {
    mockQueries();
    const response = await request(app).get('/api/transparency');
    const record = (response.body as { records: Json[] }).records[0]!;
    const documented = example.records[0]!;

    expect(record.recipient).toMatch(/^Beneficiary-[0-9a-f]{12}$/);
    expect(documented.recipient).toMatch(/^Beneficiary-[0-9a-f]{12}$/);
    for (const field of ['recipientAddress', 'txHash', 'note']) {
      expect(record[field]).toBe('');
      expect(documented[field]).toBe('');
    }
    expect(record.amount).toBe(documented.amount);
  });

  it('documents the same single-record shape as GET /api/records/:id', async () => {
    mockQueries();
    const response = await request(app).get('/api/records/0123456789abcdef0123456789abcdef');
    expect(response.status).toBe(200);
    const body = response.body as { record: Json };
    expect(keys(body.record)).toEqual(keys(example.records[0]));
  });

  it('documents the status codes the routes return', async () => {
    mockQueries();
    expect((await request(app).get('/api/transparency?limit=0')).status).toBe(400);
    expect((await request(app).get('/api/transparency?network=other')).status).toBe(400);
    expect((await request(app).get('/api/transparency?cursor=not-a-cursor')).status).toBe(400);
    expect((await request(app).get('/api/transparency?from=2026-12-02&to=2026-12-01')).status).toBe(
      400,
    );
    for (const code of ['200', '400', '404', '429', '503']) {
      expect(document).toContain('| `' + code + '`');
    }
  });
});
