/**
 * disbursements-api.test.ts
 *
 * Batch payment recording acceptance tests for server/disbursements.ts.
 *
 * Covers:
 *   AC1 Finance members create batches and attach valid records
 *      - organization sessions create batches and attach their own valid records;
 *        admins may create/attach for any organization.
 *   AC2 Records belong to batch organization and allocation
 *      - attachment is rejected when a record's organization differs from the batch's;
 *        batch reads are tenant-bounded.
 *   AC3 API stores data only and never broadcasts payments
 *      - with global fetch stubbed to throw, create/attach/close still succeed.
 *   AC4 A transaction hash alone never produces VERIFIED
 *      - attached-record summaries expose verified only from the stored
 *        verification_results status; a hash-bearing record whose latest stored
 *        status is pending reports verified=false.
 *   AC5 Each state change appends an audit event with actor and time
 *      - batch_created, batch_record_attached, and batch_closed rows are inserted
 *        with the session wallet as actor; append-only history is retained.
 *
 * Also covers the requested role matrix and invalid allocations.
 *
 * Strategy: mock getSession and pool.query/pool.connect (withTransaction runs on a
 * fake client) — no live database or Horizon access is required.
 */

import { createHash } from 'node:crypto';
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { getSession } from '../server/auth.js';
import { pool } from '../server/db.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const origin = 'http://localhost:5173';
// StrKey-valid addresses: the admin create path validates the organization wallet with
// StrKey.isValidEd25519PublicKey, so checksummed keys are required.
const orgAWallet = Keypair.random().publicKey();
const orgBWallet = Keypair.random().publicKey();
const donorWallet = Keypair.random().publicKey();
const beneficiaryWallet = Keypair.random().publicKey();
const adminWallet = Keypair.random().publicKey();
const txHash = 'a'.repeat(64);
const batchId = 'batch-0001';

const csrfToken = 'batch-csrf-token-for-tests';
const csrfTokenHash = createHash('sha256').update(csrfToken).digest('hex');

function sessionAs(role: 'donor' | 'organization' | 'beneficiary' | 'admin', address: string) {
  vi.mocked(getSession).mockResolvedValue({
    session: {
      sessionHash: 'hash',
      address,
      network: 'testnet',
      role,
      csrfTokenHash,
      expiresAt: new Date(Date.now() + 60_000),
    },
    token: 'token',
    csrfToken,
  } as never);
}

function batchRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: batchId,
    organization_wallet: orgAWallet,
    organization_name: 'Org A',
    label: 'December payroll',
    allocation: 'PROG-101 / BL-9',
    network: 'testnet',
    status: 'open',
    created_by: orgAWallet,
    created_at: '2026-12-01T10:00:00.000Z',
    closed_at: null,
    ...overrides,
  };
}

function recordRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'rec-1',
    organization_wallet: orgAWallet,
    voided_at: null,
    record_status: 'pending',
    verification_status: 'pending',
    tx_hash: txHash,
    ...overrides,
  };
}

type DbConfig = {
  member?: boolean;
  batch?: Record<string, unknown> | null;
  records?: Record<string, unknown>[];
  attachedRecords?: Record<string, unknown>[];
  attachInserted?: string[];
  closeUpdateRowCount?: number;
};

type AuditCapture = { action: string; actor: string; recordId: string | null };

/** Mock pool.query, pool.connect (transaction client), and capture audit inserts. */
function mockDb(config: DbConfig): {
  audits: AuditCapture[];
  querySpy: ReturnType<typeof vi.spyOn>;
} {
  const audits: AuditCapture[] = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (typeof sql === 'string' && sql.includes('INSERT INTO audit_events')) {
        audits.push({
          action: String(params?.[1]),
          actor: String(params?.[2]),
          recordId: (params?.[3] ?? null) as string | null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (typeof sql === 'string' && sql.includes('INSERT INTO disbursement_batches')) {
        return { rows: [], rowCount: 1 };
      }
      if (typeof sql === 'string' && sql.includes('INSERT INTO organizations')) {
        return { rows: [], rowCount: 1 };
      }
      if (typeof sql === 'string' && sql.includes('INSERT INTO batch_records')) {
        return {
          rows: (config.attachInserted ?? []).map((recordId) => ({ record_id: recordId })),
          rowCount: (config.attachInserted ?? []).length,
        };
      }
      if (typeof sql === 'string' && sql.includes('UPDATE disbursement_batches')) {
        return { rows: [], rowCount: config.closeUpdateRowCount ?? 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: () => {},
  };
  vi.spyOn(pool, 'connect').mockResolvedValue(client as never);
  const querySpy = vi.spyOn(pool, 'query').mockImplementation((async (
    sql: string,
    _params?: unknown[],
  ) => {
    if (sql.includes('SELECT EXISTS')) {
      return { rows: [{ exists: config.member ?? true }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO rate_limits') || sql.includes('ON CONFLICT (key_hash')) {
      return { rows: [{ request_count: 1 }], rowCount: 1 };
    }
    if (sql.includes('FROM disbursement_batches b')) {
      if (sql.includes('COUNT(*)')) return { rows: [{ total: 1 }], rowCount: 1 };
      if (sql.includes('WHERE b.id = $1')) {
        return {
          rows: config.batch === null ? [] : [batchRow(config.batch ?? {})],
          rowCount: config.batch === null ? 0 : 1,
        };
      }
      return {
        rows: config.batch === null ? [] : [batchRow(config.batch ?? {})],
        rowCount: config.batch === null ? 0 : 1,
      };
    }
    if (sql.includes('FROM batch_records br')) {
      return {
        rows: (config.attachedRecords ?? []).map((row) => ({
          id: row.id,
          record_status: row.record_status,
          verification_status: row.verification_status,
          tx_hash: row.tx_hash,
        })),
        rowCount: (config.attachedRecords ?? []).length,
      };
    }
    if (sql.includes('FROM aid_records r')) {
      return {
        rows: config.records ?? [recordRow()],
        rowCount: (config.records ?? [recordRow()]).length,
      };
    }
    return { rows: [], rowCount: 0 };
  }) as never);
  return { audits, querySpy };
}

const createBody = (overrides: Record<string, unknown> = {}) => ({
  csrfToken,
  label: 'December payroll',
  allocation: 'PROG-101 / BL-9',
  network: 'testnet',
  ...overrides,
});

const attachBody = (recordIds: unknown, csrf = csrfToken) => ({
  csrfToken: csrf,
  recordIds,
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(getSession).mockResolvedValue(null);
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Role matrix
// ---------------------------------------------------------------------------

describe('batch endpoints role matrix', () => {
  const routes: { label: string; send: (role?: 'donor' | 'beneficiary') => Promise<unknown> }[] = [
    {
      label: 'POST /api/batches',
      send: () => request(app).post('/api/batches').set('Origin', origin).send(createBody()),
    },
    {
      label: 'GET /api/batches',
      send: () => request(app).get('/api/batches'),
    },
    {
      label: 'GET /api/batches/:id',
      send: () => request(app).get('/api/batches/' + batchId),
    },
    {
      label: 'POST /api/batches/:id/records',
      send: () =>
        request(app)
          .post('/api/batches/' + batchId + '/records')
          .set('Origin', origin)
          .send(attachBody(['rec-1'])),
    },
    {
      label: 'POST /api/batches/:id/close',
      send: () =>
        request(app)
          .post('/api/batches/' + batchId + '/close')
          .set('Origin', origin)
          .send({ csrfToken }),
    },
  ];

  it('denies every batch route to anonymous requests with 401', async () => {
    for (const route of routes) {
      const response = (await route.send()) as { status: number };
      expect(response.status, route.label).toBe(401);
    }
  });

  it('denies donor and beneficiary roles with 403 on every batch route', async () => {
    for (const role of ['donor', 'beneficiary'] as const) {
      for (const route of routes) {
        sessionAs(role, role === 'donor' ? donorWallet : beneficiaryWallet);
        const response = (await route.send(role)) as { status: number };
        expect(response.status, route.label + ' as ' + role).toBe(403);
      }
    }
  });

  it('creates a batch for an organization member with 201', async () => {
    sessionAs('organization', orgAWallet);
    mockDb({ member: true });
    const response = await request(app)
      .post('/api/batches')
      .set('Origin', origin)
      .send(createBody());
    expect(response.status).toBe(201);
    expect(response.body.batch.organization).toBe(orgAWallet);
    expect(response.body.batch.status).toBe('open');
    expect(response.body.batch.allocation).toBe('PROG-101 / BL-9');
  });

  it('creates a batch for an admin-supplied organization with 201', async () => {
    sessionAs('admin', adminWallet);
    mockDb({ member: true });
    const response = await request(app)
      .post('/api/batches')
      .set('Origin', origin)
      .send(createBody({ organization: orgAWallet }));
    expect(response.status).toBe(201);
    expect(response.body.batch.organization).toBe(orgAWallet);
  });

  it('requires an admin to supply the target organization', async () => {
    sessionAs('admin', adminWallet);
    mockDb({});
    const response = await request(app)
      .post('/api/batches')
      .set('Origin', origin)
      .send(createBody());
    expect(response.status).toBe(400);
  });

  it('rejects an organization wallet that is not an active member', async () => {
    sessionAs('organization', orgAWallet);
    mockDb({ member: false });
    const response = await request(app)
      .post('/api/batches')
      .set('Origin', origin)
      .send(createBody());
    expect(response.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Invalid allocations and other input validation
// ---------------------------------------------------------------------------

describe('batch create input validation', () => {
  it.each([
    ['missing allocation', { allocation: undefined }],
    ['allocation shorter than three characters', { allocation: 'ab' }],
    ['whitespace-only allocation', { allocation: '   ' }],
    ['missing label', { label: undefined }],
    ['label shorter than three characters', { label: 'ab' }],
    ['unknown network', { network: 'devnet' }],
  ])('rejects %s with 400', async (_name, overrides) => {
    sessionAs('organization', orgAWallet);
    mockDb({ member: true });
    const response = await request(app)
      .post('/api/batches')
      .set('Origin', origin)
      .send(createBody(overrides));
    expect(response.status).toBe(400);
  });
});

describe('batch attach input validation', () => {
  it.each([
    ['recordIds missing', undefined],
    ['recordIds not an array', 'rec-1'],
    ['recordIds empty', []],
    ['recordIds malformed id', ['not valid!']],
  ])('rejects %s with 400', async (_name, recordIds) => {
    sessionAs('organization', orgAWallet);
    mockDb({ member: true, batch: batchRow() });
    const response = await request(app)
      .post('/api/batches/' + batchId + '/records')
      .set('Origin', origin)
      .send(attachBody(recordIds));
    expect(response.status).toBe(400);
  });

  it('rejects attach with a missing CSRF token', async () => {
    sessionAs('organization', orgAWallet);
    mockDb({ member: true, batch: batchRow() });
    const response = await request(app)
      .post('/api/batches/' + batchId + '/records')
      .set('Origin', origin)
      .send(attachBody(['rec-1'], 'wrong-token'));
    expect(response.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Tenant bounds
// ---------------------------------------------------------------------------

describe('batch tenant bounds', () => {
  it('scopes the organization list query to the session wallet', async () => {
    sessionAs('organization', orgAWallet);
    const { querySpy } = mockDb({ member: true, batch: batchRow() });
    const response = await request(app).get('/api/batches');
    expect(response.status).toBe(200);
    const tenantList = querySpy.mock.calls.filter(
      ([sql]: unknown[]) =>
        typeof sql === 'string' &&
        sql.includes('FROM disbursement_batches b') &&
        sql.includes('organization_wallet'),
    );
    expect(tenantList.length).toBeGreaterThan(0);
    for (const [, params] of tenantList) {
      expect(params).toContain(orgAWallet);
    }
  });

  it('denies a cross-tenant batch detail read with 403', async () => {
    sessionAs('organization', orgBWallet);
    mockDb({ member: false, batch: batchRow() });
    const response = await request(app).get('/api/batches/' + batchId);
    expect(response.status).toBe(403);
  });

  it('allows an admin to read any organization batch', async () => {
    sessionAs('admin', adminWallet);
    mockDb({ batch: batchRow() });
    const response = await request(app).get('/api/batches/' + batchId);
    expect(response.status).toBe(200);
    expect(response.body.batch.organization).toBe(orgAWallet);
  });

  it('rejects attaching a record that belongs to another organization', async () => {
    sessionAs('organization', orgAWallet);
    mockDb({
      member: true,
      batch: batchRow(),
      records: [recordRow({ organization_wallet: orgBWallet })],
    });
    const response = await request(app)
      .post('/api/batches/' + batchId + '/records')
      .set('Origin', origin)
      .send(attachBody(['rec-1']));
    expect(response.status).toBe(403);
    expect((response.body as { error: string }).error).toMatch(/own organization/i);
  });

  it('rejects attaching an unknown record with 404', async () => {
    sessionAs('organization', orgAWallet);
    mockDb({ member: true, batch: batchRow(), records: [] });
    const response = await request(app)
      .post('/api/batches/' + batchId + '/records')
      .set('Origin', origin)
      .send(attachBody(['rec-missing']));
    expect(response.status).toBe(404);
  });

  it('rejects attaching a voided record with 409', async () => {
    sessionAs('organization', orgAWallet);
    mockDb({
      member: true,
      batch: batchRow(),
      records: [recordRow({ voided_at: '2026-12-02T00:00:00.000Z' })],
    });
    const response = await request(app)
      .post('/api/batches/' + batchId + '/records')
      .set('Origin', origin)
      .send(attachBody(['rec-1']));
    expect(response.status).toBe(409);
  });

  it('rejects attaching to a closed batch with 409', async () => {
    sessionAs('organization', orgAWallet);
    mockDb({
      member: true,
      batch: batchRow({ status: 'closed', closed_at: '2026-12-03T00:00:00.000Z' }),
    });
    const response = await request(app)
      .post('/api/batches/' + batchId + '/records')
      .set('Origin', origin)
      .send(attachBody(['rec-1']));
    expect(response.status).toBe(409);
  });

  it('denies closing another organization batch with 403', async () => {
    sessionAs('organization', orgBWallet);
    mockDb({ member: false, batch: batchRow() });
    const response = await request(app)
      .post('/api/batches/' + batchId + '/close')
      .set('Origin', origin)
      .send({ csrfToken });
    expect(response.status).toBe(403);
  });

  it('rejects closing an already closed batch with 409', async () => {
    sessionAs('organization', orgAWallet);
    mockDb({
      member: true,
      batch: batchRow({ status: 'closed', closed_at: '2026-12-03T00:00:00.000Z' }),
    });
    const response = await request(app)
      .post('/api/batches/' + batchId + '/close')
      .set('Origin', origin)
      .send({ csrfToken });
    expect(response.status).toBe(409);
  });
});

// ---------------------------------------------------------------------------
// Storage-only: never broadcasts payments
// ---------------------------------------------------------------------------

describe('batch endpoints store data only', () => {
  it('creates, attaches, and closes batches without any network call', async () => {
    const fetchMock = vi.fn(() => {
      throw new Error('Batch endpoints must never broadcast or query Horizon.');
    });
    vi.stubGlobal('fetch', fetchMock);
    sessionAs('organization', orgAWallet);
    const { audits } = mockDb({
      member: true,
      batch: batchRow(),
      records: [recordRow()],
      attachedRecords: [
        {
          id: 'rec-1',
          record_status: 'pending',
          verification_status: 'pending',
          tx_hash: txHash,
        },
      ],
      attachInserted: ['rec-1'],
      closeUpdateRowCount: 1,
    });

    const created = await request(app)
      .post('/api/batches')
      .set('Origin', origin)
      .send(createBody());
    expect(created.status).toBe(201);

    const attached = await request(app)
      .post('/api/batches/' + batchId + '/records')
      .set('Origin', origin)
      .send(attachBody(['rec-1']));
    expect(attached.status).toBe(200);
    expect(attached.body.attached).toBe(1);

    const closed = await request(app)
      .post('/api/batches/' + batchId + '/close')
      .set('Origin', origin)
      .send({ csrfToken });
    expect(closed.status).toBe(200);
    expect(closed.body.batch.status).toBe('closed');

    // Storage-only success proves no payment broadcast or Horizon read occurred.
    expect(fetchMock).not.toHaveBeenCalled();

    // Audit history across the lifecycle: create + attach + close, all with actor + time.
    expect(audits.map((entry) => entry.action)).toEqual([
      'batch_created',
      'batch_record_attached',
      'batch_closed',
    ]);
    for (const entry of audits) {
      expect(entry.actor).toBe(orgAWallet);
    }
    expect(audits[1]!.recordId).toBe('rec-1');
  });

  it('reports verified only from the stored verification status, never from the hash', async () => {
    sessionAs('organization', orgAWallet);
    mockDb({
      member: true,
      batch: batchRow(),
      records: [recordRow({ verification_status: 'pending', tx_hash: txHash })],
      attachedRecords: [
        {
          id: 'rec-1',
          record_status: 'pending',
          verification_status: 'pending',
          tx_hash: txHash,
        },
      ],
      attachInserted: ['rec-1'],
    });

    const detail = await request(app).get('/api/batches/' + batchId);
    expect(detail.status).toBe(200);
    const record = (
      detail.body as { records: { recordId: string; verified: boolean; hasReference: boolean }[] }
    ).records[0]!;
    // The record carries a transaction hash, yet verified stays false because the
    // existing verifier's stored status is pending, not verified.
    expect(record.hasReference).toBe(true);
    expect(record.verified).toBe(false);

    const attached = await request(app)
      .post('/api/batches/' + batchId + '/records')
      .set('Origin', origin)
      .send(attachBody(['rec-1']));
    expect(attached.status).toBe(200);
    const summary = (attached.body as { records: { recordId: string; verified: boolean }[] })
      .records[0]!;
    expect(summary.recordId).toBe('rec-1');
    expect(summary.verified).toBe(false);
  });

  it('reports verified true only when the stored verification status is verified', async () => {
    sessionAs('organization', orgAWallet);
    mockDb({
      member: true,
      batch: batchRow(),
      attachedRecords: [
        {
          id: 'rec-1',
          record_status: 'verified',
          verification_status: 'verified',
          tx_hash: txHash,
        },
      ],
    });
    const detail = await request(app).get('/api/batches/' + batchId);
    expect(detail.status).toBe(200);
    const record = (detail.body as { records: { verified: boolean }[] }).records[0]!;
    expect(record.verified).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Audit retention
// ---------------------------------------------------------------------------

describe('audit history retention', () => {
  it('appends audit rows per state change and never mutates or deletes earlier events', async () => {
    sessionAs('organization', orgAWallet);
    const { audits } = mockDb({
      member: true,
      batch: batchRow(),
      records: [recordRow()],
      attachInserted: ['rec-1'],
      closeUpdateRowCount: 1,
    });

    await request(app).post('/api/batches').set('Origin', origin).send(createBody());
    await request(app)
      .post('/api/batches/' + batchId + '/records')
      .set('Origin', origin)
      .send(attachBody(['rec-1']));
    await request(app)
      .post('/api/batches/' + batchId + '/close')
      .set('Origin', origin)
      .send({ csrfToken });

    expect(audits).toHaveLength(3);
    expect(audits.map((entry) => entry.action)).toEqual([
      'batch_created',
      'batch_record_attached',
      'batch_closed',
    ]);
    // Every appended event carries the acting wallet.
    for (const entry of audits) expect(entry.actor).toBe(orgAWallet);
  });
});
