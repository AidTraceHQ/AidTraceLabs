import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';

const published = {
  id: 'prog-public',
  name: 'Food parcels',
  public_summary: 'Emergency food support for flood-affected households.',
  is_public: true,
  published_at: '2026-12-01T10:00:00.000Z',
  organization_name: 'Relief Org',
};

const privateProgramme = { ...published, id: 'prog-private', is_public: false, published_at: null };

const extraInternalRow = {
  ...published,
  id: 'prog-leaky',
  organization_wallet: 'GORG123',
  recipient_wallet: 'GRECIPIENT999',
  beneficiary_id: 'beneficiary-42',
  evidence_file_key: 'evidence/receipt-42.pdf',
  internal_note: 'do not expose',
  reviewer_wallet: 'GREVIEWER',
};

function mockProgramme(row: Record<string, unknown> | null, moneySentRows: unknown[] = []) {
  return vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
    if (sql.includes('FROM programmes p')) {
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM disbursement_batch_records')) {
      return { rows: moneySentRows, rowCount: moneySentRows.length };
    }
    throw new Error('Unexpected SQL: ' + sql.slice(0, 120));
  }) as never);
}

describe('GET /api/public/programmes/:id', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns only allowlisted public fields for a published programme', async () => {
    mockProgramme(extraInternalRow, [
      {
        network: 'testnet',
        asset_code: 'USDC',
        asset_issuer: null,
        amount: '25',
        payment_count: 2,
      },
    ]);

    const response = await request(app).get('/api/public/programmes/prog-leaky');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');

    const body = response.body as { programme: Record<string, unknown> };
    expect(Object.keys(body)).toEqual(['programme']);
    expect(Object.keys(body.programme).sort()).toEqual(
      [
        'aidDelivered',
        'id',
        'moneySent',
        'name',
        'organizationName',
        'publishedAt',
        'summary',
      ].sort(),
    );
    expect(body.programme).toEqual({
      id: 'prog-leaky',
      name: 'Food parcels',
      organizationName: 'Relief Org',
      summary: 'Emergency food support for flood-affected households.',
      publishedAt: '2026-12-01T10:00:00.000Z',
      moneySent: [
        { network: 'testnet', asset: 'USDC', assetIssuer: null, amount: '25', paymentCount: 2 },
      ],
      aidDelivered: null,
    });

    const serialized = JSON.stringify(body);
    for (const forbidden of [
      'organization_wallet',
      'recipient_wallet',
      'beneficiary',
      'evidence',
      'internal_note',
      'reviewer',
      'GORG123',
      'GRECIPIENT999',
      'beneficiary-42',
      'receipt-42.pdf',
    ]) {
      expect(serialized.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });

  it('returns 404 for private and missing programmes', async () => {
    mockProgramme(privateProgramme);
    const privateResponse = await request(app).get('/api/public/programmes/prog-private');
    expect(privateResponse.status).toBe(404);
    expect(privateResponse.body).toEqual({ error: 'Programme not found.' });

    vi.restoreAllMocks();
    mockProgramme(null);
    const missing = await request(app).get('/api/public/programmes/does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'Programme not found.' });
  });

  it('does not expose internal fields even when the database row contains them', async () => {
    mockProgramme(extraInternalRow, []);
    const response = await request(app).get('/api/public/programmes/prog-leaky');
    const programme = (response.body as { programme: Record<string, unknown> }).programme;
    for (const key of Object.keys(programme)) {
      expect([
        'id',
        'name',
        'organizationName',
        'summary',
        'publishedAt',
        'moneySent',
        'aidDelivered',
      ]).toContain(key);
    }
    expect(programme).not.toHaveProperty('organization_wallet');
    expect(programme).not.toHaveProperty('beneficiary_id');
    expect(programme).not.toHaveProperty('evidence_file_key');
  });

  it('allows anonymous access', async () => {
    mockProgramme(published, []);
    const response = await request(app).get('/api/public/programmes/prog-public');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      programme: { id: 'prog-public', aidDelivered: null },
    });
  });
});
