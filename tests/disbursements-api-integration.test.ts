import { createHash, randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn() };
});

import { getSession } from '../server/auth.js';
const mockGetSession = vi.mocked(getSession) as unknown as ReturnType<typeof vi.fn>;

const origin = 'http://localhost:5173';

function sessionFor(address: string, role: string, activeOrganization: string | null) {
  const csrfToken = 'int-csrf-' + randomBytes(8).toString('hex');
  return {
    session: {
      sessionHash: 'int-session-' + randomBytes(8).toString('hex'),
      address,
      network: 'testnet',
      role,
      activeOrganization,
      csrfTokenHash: createHash('sha256').update(csrfToken).digest('hex'),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
    csrfToken,
  };
}

const organizationA = Keypair.random().publicKey();
const organizationB = Keypair.random().publicKey();
const adminWallet = Keypair.random().publicKey();
const donorWallet = Keypair.random().publicKey();
const programmeA = 'integration-programme-' + randomBytes(8).toString('hex');
const programmeB = 'integration-programme-' + randomBytes(8).toString('hex');
const recordA1 = 'integration-record-' + randomBytes(8).toString('hex');
const recordA2 = 'integration-record-' + randomBytes(8).toString('hex');
const recordB1 = 'integration-record-' + randomBytes(8).toString('hex');

const testWallets = [organizationA, organizationB, adminWallet, donorWallet];

beforeAll(async () => {
  await migrate();
  for (const wallet of testWallets) {
    await pool.query('INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT DO NOTHING', [
      wallet,
    ]);
  }
  await pool.query(
    `INSERT INTO wallet_roles (wallet_address, role, updated_by)
     VALUES ($1, 'organization', $1), ($2, 'organization', $2), ($3, 'admin', $3), ($4, 'donor', $4)
     ON CONFLICT (wallet_address) DO UPDATE SET role = EXCLUDED.role, updated_by = EXCLUDED.updated_by`,
    [organizationA, organizationB, adminWallet, donorWallet],
  );
  await pool.query(
    `INSERT INTO organizations (wallet_address, display_name, normalized_name)
     VALUES ($1, 'Organization A', 'org-a-integration-' || $5),
            ($2, 'Organization B', 'org-b-integration-' || $5)`,
    [organizationA, organizationB, randomBytes(4).toString('hex')],
  );
  await pool.query(
    `INSERT INTO organization_memberships (organization_wallet, member_wallet)
     VALUES ($1, $1), ($1, $2), ($2, $2)`,
    [organizationA, organizationB],
  );
  await pool.query(
    `INSERT INTO programmes (id, organization_wallet, name)
     VALUES ($1, $2, 'Programme A'), ($3, $4, 'Programme B')`,
    [programmeA, organizationA, programmeB, organizationB],
  );
  await pool.query(
    `INSERT INTO aid_records
       (id, organization_wallet, recipient_name, recipient_wallet, purpose, amount_stroops,
        asset_code, asset_issuer, network, tx_hash, disbursement_date, note, recipient_consent,
        version)
     VALUES
       ($1, $2, 'Recipient A1', $3, 'Blankets', 12500000, 'USDC', $4, 'testnet', null, '2026-12-01',
        'note', false, 1),
       ($5, $2, 'Recipient A2', $6, 'Blankets', 6250000, 'USDC', $4, 'testnet', null, '2026-12-01',
        'note', false, 1),
       ($7, $8, 'Recipient B1', $9, 'Blankets', 12500000, 'USDC', $4, 'testnet', null, '2026-12-01',
        'note', false, 1)`,
    [
      recordA1,
      organizationA,
      Keypair.random().publicKey(),
      organizationA,
      recordA2,
      Keypair.random().publicKey(),
      recordB1,
      organizationB,
      Keypair.random().publicKey(),
      organizationA,
    ],
  );
  await pool.query(
    `INSERT INTO sessions (session_hash, wallet_address, network, csrf_token_hash, expires_at)
     VALUES ($1, $2, 'testnet', $3, NOW() + INTERVAL '7 days'),
            ($4, $5, 'testnet', $6, NOW() + INTERVAL '7 days'),
            ($7, $8, 'testnet', $9, NOW() + INTERVAL '7 days')`,
    [
      'int-session-hash-a',
      organizationA,
      createHash('sha256').update('csrf-a').digest('hex'),
      'int-session-hash-b',
      organizationB,
      createHash('sha256').update('csrf-b').digest('hex'),
      'int-session-hash-admin',
      adminWallet,
      createHash('sha256').update('csrf-admin').digest('hex'),
    ],
  );
});

afterAll(async () => {
  const wallets = testWallets;
  try {
    await pool.query('DELETE FROM disbursement_batch_records WHERE batch_id LIKE $1', [
      'integration-batch-%',
    ]);
    await pool.query('DELETE FROM disbursement_batches WHERE id LIKE $1', ['integration-batch-%']);
    await pool.query('DELETE FROM programmes WHERE id LIKE $1', ['integration-programme-%']);
    await pool.query('DELETE FROM aid_records WHERE id LIKE $1', ['integration-record-%']);
    await pool.query(
      `DELETE FROM organizations WHERE wallet_address = ANY($1) AND normalized_name LIKE $2`,
      [wallets, '%-integration-%'],
    );
    await pool.query('DELETE FROM sessions WHERE session_hash LIKE $1', ['int-session-%']);
    await pool.query(
      `DELETE FROM wallet_roles WHERE wallet_address = ANY($1) AND updated_by = ANY($1)`,
      [wallets],
    );
    await pool.query('DELETE FROM users WHERE wallet_address = ANY($1)', [wallets]);
    await pool.query(
      `DELETE FROM audit_events WHERE actor_wallet = ANY($1) OR subject_wallet = ANY($1)`,
      [wallets],
    );
  } finally {
    await pool.end();
  }
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('disbursement batch API (integration)', () => {
  it('rejects unauthenticated batch creation', async () => {
    mockGetSession.mockResolvedValue(null);

    const response = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .send({
        csrfToken: 'x',
        organizationWallet: organizationA,
        programmeId: programmeA,
        reference: 'ref',
        batchDate: '2026-12-01',
        network: 'testnet',
      });

    expect(response.status).toBe(401);
  });

  it('rejects a donor creating a batch', async () => {
    const session = sessionFor(donorWallet, 'donor', null);
    mockGetSession.mockResolvedValue(session);

    const response = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationA,
        programmeId: programmeA,
        reference: 'ref',
        batchDate: '2026-12-01',
        network: 'testnet',
      });

    expect(response.status).toBe(403);
  });

  it('lets an organization member create a draft batch for its own programme', async () => {
    const session = sessionFor(organizationA, 'organization', organizationA);
    mockGetSession.mockResolvedValue(session);

    const response = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationA,
        programmeId: programmeA,
        reference: 'Integration batch 2026-12',
        batchDate: '2026-12-01',
        network: 'testnet',
      });

    expect(response.status).toBe(201);
    expect(response.body.batch.state).toBe('draft');
    expect(response.body.batch.organizationWallet).toBe(organizationA);
    expect(response.body.batch.programmeId).toBe(programmeA);

    const batchId = response.body.batch.id;
    const audits = await pool.query<{ action: string; actor_wallet: string; created_at: Date }>(
      `SELECT action, actor_wallet, created_at FROM audit_events
       WHERE action = 'disbursement_batch_created' AND actor_wallet = $1
       ORDER BY created_at DESC`,
      [organizationA],
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0].actor_wallet).toBe(organizationA);
    expect(audits.rows[0].created_at).toBeInstanceOf(Date);
    const metadata = await pool.query<{ metadata_json: string }>(
      `SELECT metadata_json FROM audit_events WHERE actor_wallet = $1 AND action = 'disbursement_batch_created'`,
      [organizationA],
    );
    expect(JSON.parse(metadata.rows[0]!.metadata_json).batchId).toBe(batchId);
    await pool.query(
      `DELETE FROM audit_events WHERE actor_wallet = $1 AND action = 'disbursement_batch_created'`,
      [organizationA],
    );
  });

  it('refuses creating a batch for another organization', async () => {
    const session = sessionFor(organizationA, 'organization', organizationA);
    mockGetSession.mockResolvedValue(session);

    const response = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationB,
        programmeId: programmeB,
        reference: 'ref',
        batchDate: '2026-12-01',
        network: 'testnet',
      });

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: 'You are not a member of that organization.' });
  });

  it('rejects an invalid allocation: programme not owned by the organization', async () => {
    const session = sessionFor(organizationA, 'organization', organizationA);
    mockGetSession.mockResolvedValue(session);

    const response = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationA,
        programmeId: programmeB,
        reference: 'ref',
        batchDate: '2026-12-01',
        network: 'testnet',
      });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'Programme was not found.' });
  });

  it('lets an admin create a batch for any organization', async () => {
    const session = sessionFor(adminWallet, 'admin', null);
    mockGetSession.mockResolvedValue(session);

    const response = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationB,
        programmeId: programmeB,
        reference: 'Admin cross-org batch',
        batchDate: '2026-12-02',
        network: 'mainnet',
      });

    expect(response.status).toBe(201);
    expect(response.body.batch.organizationWallet).toBe(organizationB);
    expect(response.body.batch.network).toBe('mainnet');
  });

  it('attaches a record that shares the batch organization and network', async () => {
    const session = sessionFor(organizationA, 'organization', organizationA);
    mockGetSession.mockResolvedValue(session);

    const created = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationA,
        programmeId: programmeA,
        reference: 'Attachable batch',
        batchDate: '2026-12-01',
        network: 'testnet',
      });
    const batchId = created.body.batch.id;

    const response = await request(app)
      .post(`/api/disbursement-batches/${batchId}/records/${recordA1}`)
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({ csrfToken: session.csrfToken });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ batchId, recordId: recordA1 });

    const link = await pool.query<{ aid_record_id: string }>(
      `SELECT aid_record_id FROM disbursement_batch_records WHERE batch_id = $1 AND aid_record_id = $2`,
      [batchId, recordA1],
    );
    expect(link.rows).toHaveLength(1);

    const audits = await pool.query<{ action: string; actor_wallet: string }>(
      `SELECT action, actor_wallet FROM audit_events
       WHERE action = 'disbursement_batch_record_attached' AND actor_wallet = $1`,
      [organizationA],
    );
    expect(audits.rows).toHaveLength(1);
  });

  it('rejects attaching a record from another organization', async () => {
    const session = sessionFor(organizationA, 'organization', organizationA);
    mockGetSession.mockResolvedValue(session);

    const created = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationA,
        programmeId: programmeA,
        reference: 'Cross-org attach batch',
        batchDate: '2026-12-01',
        network: 'testnet',
      });
    const batchId = created.body.batch.id;

    const response = await request(app)
      .post(`/api/disbursement-batches/${batchId}/records/${recordB1}`)
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({ csrfToken: session.csrfToken });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'Record was not found.' });
  });

  it('rejects attaching a record on the wrong network', async () => {
    const session = sessionFor(organizationA, 'organization', organizationA);
    mockGetSession.mockResolvedValue(session);

    const created = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationA,
        programmeId: programmeA,
        reference: 'Mainnet batch',
        batchDate: '2026-12-01',
        network: 'mainnet',
      });
    const batchId = created.body.batch.id;

    const response = await request(app)
      .post(`/api/disbursement-batches/${batchId}/records/${recordA1}`)
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({ csrfToken: session.csrfToken });

    expect(response.status).toBe(404);
  });

  it.each([
    ['open', 'draft'],
    ['reconciled', 'open'],
    ['cancelled', 'open'],
  ])('transitions %s from %s with an audit event', async (toState, fromState) => {
    const session = sessionFor(organizationA, 'organization', organizationA);
    mockGetSession.mockResolvedValue(session);

    const created = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationA,
        programmeId: programmeA,
        reference: 'Transition batch ' + fromState,
        batchDate: '2026-12-01',
        network: 'testnet',
      });
    const batchId = created.body.batch.id;

    const response = await request(app)
      .patch(`/api/disbursement-batches/${batchId}/state`)
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({ csrfToken: session.csrfToken, state: toState });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ batchId, fromState, toState });

    const audits = await pool.query<{ action: string; actor_wallet: string; created_at: Date }>(
      `SELECT action, actor_wallet, created_at FROM audit_events
       WHERE actor_wallet = $1 AND summary LIKE $2
       ORDER BY created_at DESC`,
      [organizationA, '%' + batchId + '%'],
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0].actor_wallet).toBe(organizationA);
    expect(audits.rows[0].created_at).toBeInstanceOf(Date);
  });

  it('refuses disallowed transitions and unknown batches', async () => {
    const session = sessionFor(organizationA, 'organization', organizationA);
    mockGetSession.mockResolvedValue(session);

    const created = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationA,
        programmeId: programmeA,
        reference: 'Invalid transition batch',
        batchDate: '2026-12-01',
        network: 'testnet',
      });
    const batchId = created.body.batch.id;

    const bad = await request(app)
      .patch(`/api/disbursement-batches/${batchId}/state`)
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({ csrfToken: session.csrfToken, state: 'cancelled' });
    expect(bad.status).toBe(409);

    const unknown = await request(app)
      .patch('/api/disbursement-batches/integration-unknown/state')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({ csrfToken: session.csrfToken, state: 'open' });
    expect(unknown.status).toBe(404);
  });

  it('returns a batch with linked records and totals', async () => {
    const session = sessionFor(organizationA, 'organization', organizationA);
    mockGetSession.mockResolvedValue(session);

    const created = await request(app)
      .post('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationA,
        programmeId: programmeA,
        reference: 'Detail batch',
        batchDate: '2026-12-01',
        network: 'testnet',
      });
    const batchId = created.body.batch.id;

    const response = await request(app)
      .post(`/api/disbursement-batches/${batchId}/records/${recordA2}`)
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({ csrfToken: session.csrfToken });

    expect(response.status).toBe(201);

    const getResponse = await request(app)
      .get(`/api/disbursement-batches/${batchId}`)
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({ csrfToken: 'irrelevant-on-reads' });

    expect(getResponse.status).toBe(200);
    expect(getResponse.body.batch.id).toBe(batchId);
    expect(getResponse.body.records).toHaveLength(1);
    expect(getResponse.body.totals).toEqual([
      { assetCode: 'USDC', assetIssuer: null, recordCount: 1, totalAmountStroops: '6250000' },
    ]);
  });

  it('lists batches scoped to the active organization', async () => {
    const sessionA = sessionFor(organizationA, 'organization', organizationA);
    mockGetSession.mockResolvedValue(sessionA);

    const responseA = await request(app)
      .get('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({ csrfToken: 'irrelevant-on-reads' });

    expect(responseA.status).toBe(200);
    expect(
      responseA.body.batches.every(
        (b: { organizationWallet: string }) => b.organizationWallet === organizationA,
      ),
    ).toBe(true);

    const sessionB = sessionFor(organizationB, 'organization', organizationB);
    mockGetSession.mockResolvedValue(sessionB);

    const responseB = await request(app)
      .get('/api/disbursement-batches')
      .set('Origin', origin)
      .set('Cookie', 'aidtrace_session=integration')
      .send({ csrfToken: 'irrelevant-on-reads' });

    expect(responseB.status).toBe(200);
    expect(
      responseB.body.batches.every(
        (b: { organizationWallet: string }) => b.organizationWallet === organizationB,
      ),
    ).toBe(true);
  });
});
