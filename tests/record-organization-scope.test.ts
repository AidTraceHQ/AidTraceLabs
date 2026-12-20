import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { getSession } from '../server/auth.js';
import { pool } from '../server/db.js';
import { runMigrations } from '../scripts/migrate.js';

const orgAWallet = 'G' + 'A'.repeat(55);
const orgBWallet = 'G' + 'B'.repeat(55);
const memberWallet = 'G' + 'M'.repeat(55);
const recipientWallet = 'G' + 'R'.repeat(55);
const csrfToken = 'record-org-scope-csrf-token';
const csrfTokenHash = createHash('sha256').update(csrfToken).digest('hex');

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(getSession).mockResolvedValue(null);
});

function sessionFor(wallet: string, activeOrganization: string | null) {
  vi.mocked(getSession).mockResolvedValue({
    session: {
      sessionHash: 'session-hash',
      address: wallet,
      network: 'testnet',
      role: 'organization',
      activeOrganization,
      csrfTokenHash,
      expiresAt: new Date(Date.now() + 60_000),
    },
    token: 'session-token',
    csrfToken,
  } as never);
}

function makeRecordRow(ownerWallet: string, orgId: string, consent = false) {
  return {
    id: 'rec-' + ownerWallet.slice(1, 5),
    recipient_name: 'Private Beneficiary',
    recipient_wallet: recipientWallet,
    purpose: 'Medical supplies',
    amount_stroops: '250000000',
    asset_code: 'XLM',
    asset_issuer: null,
    network: 'testnet',
    tx_hash: 'a'.repeat(64),
    disbursement_date: '2026-02-01',
    note: 'Private note',
    organization_wallet: ownerWallet,
    organization_id: orgId,
    organization_name: 'Org ' + ownerWallet.slice(1, 5),
    created_at: new Date('2026-02-01T00:00:00Z'),
    updated_at: null,
    status: 'unverified',
    created_by: ownerWallet,
    recipient_consent: consent,
    void_reason: null,
    voided_at: null,
    version: 1,
    verification_status: null,
    verification_checked_at: null,
    verification_differences: null,
    verification_reason: null,
    verification_ledger: null,
    verification_transaction_created_at: null,
    verification_source_account: null,
    verification_destination: null,
    verification_amount_stroops: null,
    verification_asset_code: null,
    verification_asset_issuer: null,
    verification_link: null,
    verification_memo: null,
    verification_memo_type: null,
    verification_network: null,
    verification_reference: null,
  };
}

describe('record organization scope (unit)', () => {
  it('exposes organizationId and private fields only to active members of that organization', async () => {
    const orgAId = 'org_' + 'a'.repeat(64);
    vi.spyOn(pool, 'query').mockResolvedValueOnce({
      rowCount: 1,
      rows: [makeRecordRow(orgAWallet, orgAId, false)],
    } as never);

    sessionFor(memberWallet, orgAWallet);
    const res = await request(app).get('/api/records/rec-AAAA');
    expect(res.status).toBe(200);
    expect(res.body.record.organization).toBe(orgAWallet);
    expect(res.body.record.organizationId).toBe(orgAId);
    expect(res.body.record.recipient).toBe('Private Beneficiary');
    expect(res.body.record.recipientAddress).toBe(recipientWallet);
  });

  it('redacts private fields when the session activeOrganization belongs to another tenant', async () => {
    const orgBId = 'org_' + 'b'.repeat(64);
    vi.spyOn(pool, 'query').mockResolvedValueOnce({
      rowCount: 1,
      rows: [makeRecordRow(orgBWallet, orgBId, false)],
    } as never);

    sessionFor(memberWallet, orgAWallet);
    const res = await request(app).get('/api/records/rec-BBBB');
    expect(res.status).toBe(200);
    expect(res.body.record.recipient).toMatch(/^Beneficiary-/);
    expect(res.body.record.recipientAddress).toBe('');
    expect(res.body.record.note).toBe('');
  });

  it('denies cross-tenant PUT and void when activeOrganization does not match the record owner', async () => {
    const orgBId = 'org_' + 'b'.repeat(64);
    vi.spyOn(pool, 'query').mockResolvedValue({
      rowCount: 1,
      rows: [makeRecordRow(orgBWallet, orgBId, false)],
    } as never);

    sessionFor(memberWallet, orgAWallet);
    const putRes = await request(app)
      .put('/api/records/rec-BBBB')
      .set('Origin', 'http://localhost:5173')
      .send({
        csrfToken,
        recipient: 'Updated',
        recipientAddress: recipientWallet,
        purpose: 'Medical supplies',
        amount: '25',
        asset: 'XLM',
        network: 'testnet',
        date: '2026-02-01',
        txHash: '',
        note: '',
        recipientConsent: false,
      });
    expect(putRes.status).toBe(403);

    const voidRes = await request(app)
      .post('/api/records/rec-BBBB/void')
      .set('Origin', 'http://localhost:5173')
      .send({ csrfToken, reason: 'Duplicate entry' });
    expect(voidRes.status).toBe(403);
  });

  it('denies writes when activeOrganization is null', async () => {
    const orgAId = 'org_' + 'a'.repeat(64);
    vi.spyOn(pool, 'query').mockResolvedValue({
      rowCount: 1,
      rows: [makeRecordRow(orgAWallet, orgAId, false)],
    } as never);

    sessionFor(memberWallet, null);
    const res = await request(app)
      .post('/api/records/rec-AAAA/void')
      .set('Origin', 'http://localhost:5173')
      .send({ csrfToken, reason: 'Duplicate entry' });
    expect(res.status).toBe(403);
  });
});

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('record organization_id migration and backfill (PostgreSQL)', () => {
  const schema = 'aidtrace_org_id_test_' + randomBytes(6).toString('hex');
  const orgWallet = Keypair.random().publicKey();
  const recipient = Keypair.random().publicKey();
  let owner: Pool;
  let maintenance: Pool;

  beforeAll(async () => {
    const unpooled = process.env.TEST_DATABASE_URL_UNPOOLED || process.env.TEST_DATABASE_URL!;
    maintenance = new Pool({ connectionString: unpooled });
    await maintenance.query(`CREATE SCHEMA "${schema}"`);
    owner = new Pool({
      connectionString: unpooled,
      options: `-c search_path="${schema}"`,
    });
    await runMigrations(owner);
  });

  afterAll(async () => {
    await owner?.end();
    if (maintenance) {
      await maintenance.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await maintenance.end();
    }
  });

  it('deterministically maps legacy and new aid_records rows to organization_id without data loss', async () => {
    await owner.query(
      `INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT (wallet_address) DO NOTHING`,
      [orgWallet],
    );
    await owner.query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, 'Test Org', $2)`,
      [orgWallet, 'test-org-' + schema.slice(-6)],
    );
    const recordId = 'rec-' + randomBytes(8).toString('hex');
    await owner.query(
      `INSERT INTO aid_records (
         id, organization_wallet, recipient_name, recipient_wallet, purpose,
         amount_stroops, asset_code, network, disbursement_date, status, created_by
       ) VALUES ($1, $2, 'Recipient', $3, 'Clean water', 50000000, 'XLM', 'testnet', '2026-02-01', 'unverified', $2)`,
      [recordId, orgWallet, recipient],
    );

    const orgRow = await owner.query<{ organization_id: string }>(
      `SELECT organization_id FROM organizations WHERE wallet_address = $1`,
      [orgWallet],
    );
    const recRow = await owner.query<{ organization_id: string }>(
      `SELECT organization_id FROM aid_records WHERE id = $1`,
      [recordId],
    );

    const expectedOrgId = 'org_' + createHash('sha256').update(orgWallet, 'utf8').digest('hex');
    expect(orgRow.rows[0]?.organization_id).toBe(expectedOrgId);
    expect(recRow.rows[0]?.organization_id).toBe(expectedOrgId);
  });

  it('fails with diagnostics when an aid_records row cannot be mapped to an organization', async () => {
    const missingOrgWallet = Keypair.random().publicKey();
    await expect(
      owner.query(
        `INSERT INTO aid_records (
           id, organization_wallet, recipient_name, recipient_wallet, purpose,
           amount_stroops, asset_code, network, disbursement_date, status, created_by
         ) VALUES ($1, $2, 'Recipient', $3, 'Clean water', 50000000, 'XLM', 'testnet', '2026-02-01', 'unverified', $4)`,
        ['rec-unmapped-' + randomBytes(4).toString('hex'), missingOrgWallet, recipient, orgWallet],
      ),
    ).rejects.toThrow(/Cannot map aid record .* has no matching organization/);

    const migrationSql = await readFile(
      path.resolve('migrations/012_record_organization_id.sql'),
      'utf8',
    );
    expect(migrationSql).toContain('Cannot backfill aid_records.organization_id');
  });
});
