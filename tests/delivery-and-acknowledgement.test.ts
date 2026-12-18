import { readFileSync } from 'node:fs';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

const document = readFileSync(
  new URL('../docs/delivery-and-acknowledgement.md', import.meta.url),
  'utf8',
);
// Prettier wraps prose, so phrase assertions run against whitespace-collapsed text.
const flat = document.replace(/\s+/g, ' ');
const batches = readFileSync(
  new URL('../migrations/018_disbursement_batches.sql', import.meta.url),
  'utf8',
);
const recordStatuses = new Set([
  'verified',
  'mismatch',
  'not-found',
  'unverified',
  'pending',
  'voided',
]);

function migrationBatchStates(): string[] {
  const check = /CHECK \(state IN \(([^)]+)\)\)/.exec(batches);
  if (!check) throw new Error('Migration 018 does not constrain the batch state.');
  return [...check[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!);
}

function documentedBatchStates(): string[] {
  const section = /## The four batch states[\s\S]*?(?=\n## )/.exec(document)?.[0];
  if (!section) throw new Error('The delivery document has no batch state section.');
  return [...section.matchAll(/\| `([a-z-]+)`/g)].map((match) => match[1]!);
}

function mockQueries() {
  return vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
    if (sql.includes('SELECT ARRAY(')) {
      return { rows: [{ organizations: [], assets: [] }], rowCount: 1 };
    }
    if (sql.includes('COUNT(*)')) return { rows: [{ total: 1 }], rowCount: 1 };
    if (sql.includes('GROUP BY r.status')) {
      return {
        rows: [
          { status: 'verified', asset_code: 'USDC', amount_stroops: '250000000' },
          { status: 'pending', asset_code: 'USDC', amount_stroops: '100000000' },
        ],
        rowCount: 2,
      };
    }
    return { rows: [], rowCount: 0 };
  }) as never);
}

describe('delivery and acknowledgement documentation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('defines exactly the four batch states the schema allows, each on its own row', () => {
    const schemaStates = migrationBatchStates().sort();
    expect(schemaStates).toEqual(['cancelled', 'draft', 'open', 'reconciled']);
    expect(documentedBatchStates().sort()).toEqual(schemaStates);
  });

  it('prohibits summing the states or statuses into a delivery figure', () => {
    expect(flat).toContain('Do not sum them');
    expect(flat).toContain('never be added across states');
    expect(flat).toContain('reports no delivery figure');
    expect(flat).toContain('never sums record statuses or batch states');
  });

  it('keeps the batch totals view free of any state column', () => {
    const view = batches.slice(batches.indexOf('CREATE VIEW disbursement_batch_totals'));
    expect(view).toContain('GROUP BY');
    expect(view).toContain('asset_code');
    expect(/state/i.test(view)).toBe(false);
  });

  it('distinguishes reported details from independently verified payment checks', () => {
    expect(flat).toContain('**Reported**');
    expect(flat).toContain('**Independently verified**');
    expect(flat).toContain('no independent delivery check');
    expect(flat).toContain('never a delivery result');
  });

  it('describes consent as an organization-entered flag with no stored acknowledgement', () => {
    expect(flat).toContain('entered by the organization');
    expect(flat).toContain('keeps no evidence that consent was given');
    expect(flat).toContain('Consent is not gathered from the beneficiary');
    expect(flat).toContain('wallet-signed acknowledgement');
  });

  it('explains one-time challenge behaviour without any sample secret', () => {
    expect(flat).toContain('no beneficiary acknowledgement code');
    expect(flat).toContain('single-use');
    expect(flat).toContain('five-minute expiry');
    expect(flat).toContain('no sample code, token, or secret value');
    expect(document).not.toMatch(/S[A-Z2-7]{55}/);
    expect(document).not.toMatch(/[0-9a-f]{32,}/i);
    expect(document).not.toMatch(/secret\s*=/i);
  });

  it('documents delivery disputes as recorded disagreement only', () => {
    expect(flat).toContain('`payment`, `delivery`, or `evidence`');
    expect(flat).toContain('nothing resolves it automatically');
    expect(flat).toContain('schema only');
  });

  it('reports no delivery figure from the transparency route', async () => {
    mockQueries();
    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
    const body = response.body as {
      summary: { byStatus: { status: string; asset: string; amount: string }[] };
    };
    expect(body.summary.byStatus.map((row) => row.status).sort()).toEqual(['pending', 'verified']);
    for (const row of body.summary.byStatus) expect(recordStatuses.has(row.status)).toBe(true);
    expect(JSON.stringify(body).toLowerCase()).not.toContain('deliver');
  });

  it('rejects a delivery status filter because no delivery status exists', async () => {
    mockQueries();
    const response = await request(app).get('/api/transparency?status=delivered');
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'Invalid status filter.' });
  });
});
