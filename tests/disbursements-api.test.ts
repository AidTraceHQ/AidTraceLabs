import { createHash, randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn() };
});

vi.mock('../server/db.js', () => {
  const query = vi.fn();
  const client = { query };
  return {
    pool: { query },
    withTransaction: vi.fn(async (work: (client: { query: typeof query }) => Promise<unknown>) =>
      work(client),
    ),
  };
});

import { getSession } from '../server/auth.js';
import { pool, withTransaction } from '../server/db.js';

const mockGetSession = vi.mocked(getSession) as unknown as ReturnType<typeof vi.fn>;
const mockQuery = vi.mocked(pool.query) as unknown as ReturnType<typeof vi.fn>;
const mockWithTransaction = vi.mocked(withTransaction) as unknown as ReturnType<typeof vi.fn>;

type SessionResult = Awaited<ReturnType<typeof getSession>>;
type SessionNonNull = NonNullable<SessionResult>;

const origin = 'http://localhost:5173';

function sessionFor(
  address: string,
  role: SessionNonNull['session']['role'],
  activeOrganization: string | null = null,
): { session: SessionNonNull['session']; token: string; csrfToken: string } {
  const csrfToken = 'csrf-token-' + randomBytes(8).toString('hex');
  return {
    session: {
      sessionHash: 'session-' + randomBytes(8).toString('hex'),
      address,
      network: 'testnet',
      role,
      activeOrganization,
      csrfTokenHash: createHash('sha256').update(csrfToken).digest('hex'),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
    token: 'token-' + randomBytes(8).toString('hex'),
    csrfToken,
  };
}

const organizationA = Keypair.random().publicKey();
const organizationB = Keypair.random().publicKey();
const adminWallet = Keypair.random().publicKey();
const programA = 'programme-' + randomBytes(8).toString('hex');
const programB = 'programme-' + randomBytes(8).toString('hex');
const recordA1 = 'record-' + randomBytes(8).toString('hex');
const recordB1 = 'record-' + randomBytes(8).toString('hex');
const batchA = 'batch-' + randomBytes(8).toString('hex');

function batchRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: batchA,
    organization_wallet: organizationA,
    programme_id: programA,
    reference: 'ref-2026-12-01',
    batch_date: '2026-12-01',
    network: 'testnet',
    state: 'draft',
    created_at: new Date('2026-12-01T10:00:00Z'),
    ...overrides,
  };
}

function writeMockImplementation(
  sqlMap: (sql: string, values: unknown[]) => { rows: unknown[]; rowCount: number } | null,
): void {
  mockQuery.mockImplementation((sql: string, values: unknown[] = []) => {
    const answer = sqlMap(sql, values);
    return answer ?? { rows: [], rowCount: 0 };
  });
}

function insertAuditCalls(): { action: string; actor: string | null; summary: string }[] {
  return mockQuery.mock.calls
    .filter(
      ([sql]) => typeof sql === 'string' && (sql as string).includes('INSERT INTO audit_events'),
    )
    .map(([, values]) => ({
      action: values[1] as string,
      actor: values[2] as string | null,
      summary: values[5] as string,
    }));
}

function auditMetadata(): Record<string, unknown>[] {
  return mockQuery.mock.calls
    .filter(
      ([sql]) => typeof sql === 'string' && (sql as string).includes('INSERT INTO audit_events'),
    )
    .map(([, values]) => JSON.parse(values[6] as string));
}

beforeEach(() => {
  vi.useRealTimers();
  mockGetSession.mockClear();
  mockQuery.mockClear();
  mockWithTransaction.mockClear();
  mockQuery.mockImplementation((sql: string) => {
    if ((sql as string).includes('INSERT INTO rate_limits')) {
      return { rows: [{ request_count: 1 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('disbursement batch API', () => {
  describe('authentication and role matrix', () => {
    it('rejects unauthenticated batch creation', async () => {
      mockGetSession.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/disbursement-batches')
        .set('Origin', origin)
        .send({
          csrfToken: 'x',
          organizationWallet: organizationA,
          programmeId: programA,
          reference: 'ref',
          batchDate: '2026-12-01',
          network: 'testnet',
        });

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Session expired. Reconnect Freighter to continue.' });
    });

    it('rejects wallets without organization access from creating batches', async () => {
      const session = sessionFor(Keypair.random().publicKey(), 'donor');
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/disbursement-batches')
        .set('Origin', origin)
        .send({
          csrfToken: session.csrfToken,
          organizationWallet: organizationA,
          programmeId: programA,
          reference: 'ref',
          batchDate: '2026-12-01',
          network: 'testnet',
        });

      expect(response.status).toBe(403);
    });

    it('requires CSRF and allowed origin on writes', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const noOrigin = await request(app).post('/api/disbursement-batches').send({
        csrfToken: session.csrfToken,
        organizationWallet: organizationA,
        programmeId: programA,
        reference: 'ref',
        batchDate: '2026-12-01',
        network: 'testnet',
      });
      expect(noOrigin.status).toBe(403);

      const badCsrf = await request(app)
        .post('/api/disbursement-batches')
        .set('Origin', origin)
        .send({
          csrfToken: 'wrong-token',
          organizationWallet: organizationA,
          programmeId: programA,
          reference: 'ref',
          batchDate: '2026-12-01',
          network: 'testnet',
        });
      expect(badCsrf.status).toBe(403);
    });
  });

  describe('batch creation', () => {
    beforeEach(() => {
      writeMockImplementation((sql, values) => {
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return values[0] === organizationA
            ? { rows: [{ wallet_address: organizationA }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (
          (sql as string).includes(
            'SELECT id FROM programmes WHERE id = $1 AND organization_wallet = $2',
          )
        ) {
          return values[0] === programA && values[1] === organizationA
            ? { rows: [{ id: programA }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if ((sql as string).includes('INSERT INTO disbursement_batches')) {
          return {
            rows: [
              batchRow({
                id: values[0],
                organization_wallet: values[1],
                programme_id: values[2],
                reference: values[3],
                batch_date: values[4],
                network: values[5],
              }),
            ],
            rowCount: 1,
          };
        }
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });
    });

    it('lets an organization member create a draft batch for its own programme', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/disbursement-batches')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=token')
        .send({
          csrfToken: session.csrfToken,
          organizationWallet: organizationA,
          programmeId: programA,
          reference: 'Winter blankets 2026',
          batchDate: '2026-12-01',
          network: 'testnet',
        });

      expect(response.status).toBe(201);
      expect(response.body.batch).toMatchObject({
        id: expect.any(String),
        organizationWallet: organizationA,
        programmeId: programA,
        reference: 'Winter blankets 2026',
        batchDate: '2026-12-01',
        network: 'testnet',
        state: 'draft',
      });
      const audits = insertAuditCalls();
      expect(audits).toHaveLength(1);
      expect(audits[0].action).toBe('disbursement_batch_created');
      expect(audits[0].actor).toBe(organizationA);
      expect(audits[0].summary).toContain('Created disbursement batch');
      const metadata = auditMetadata();
      expect(metadata[0].occurredAt).toEqual(expect.any(String));
    });

    it('lets an admin create a batch for any organization', async () => {
      const session = sessionFor(adminWallet, 'admin', null);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string, values: unknown[]) => {
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return { rows: [{ wallet_address: values[0] }], rowCount: 1 };
        }
        if (
          (sql as string).includes(
            'SELECT id FROM programmes WHERE id = $1 AND organization_wallet = $2',
          )
        ) {
          return values[0] === programB && values[1] === organizationB
            ? { rows: [{ id: programB }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if ((sql as string).includes('INSERT INTO disbursement_batches')) {
          return {
            rows: [
              batchRow({
                id: values[0],
                organization_wallet: values[1],
                programme_id: values[2],
                network: values[5],
              }),
            ],
            rowCount: 1,
          };
        }
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .post('/api/disbursement-batches')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=token')
        .send({
          csrfToken: session.csrfToken,
          organizationWallet: organizationB,
          programmeId: programB,
          reference: 'cross-org ref',
          batchDate: '2026-12-02',
          network: 'mainnet',
        });

      expect(response.status).toBe(201);
      expect(response.body.batch.organizationWallet).toBe(organizationB);
      expect(response.body.batch.network).toBe('mainnet');
    });

    it('refuses an organization member creating a batch for another organization', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string, values: unknown[]) => {
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return values[0] === organizationB
            ? { rows: [], rowCount: 0 }
            : { rows: [{ wallet_address: organizationA }], rowCount: 1 };
        }
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .post('/api/disbursement-batches')
        .set('Origin', origin)
        .send({
          csrfToken: session.csrfToken,
          organizationWallet: organizationB,
          programmeId: programB,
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
        .send({
          csrfToken: session.csrfToken,
          organizationWallet: organizationA,
          programmeId: programB,
          reference: 'ref',
          batchDate: '2026-12-01',
          network: 'testnet',
        });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Programme was not found.' });
    });

    it.each([
      ['reference', { reference: '' }],
      ['reference', { reference: '   ' }],
      ['date', { batchDate: '2026-13-01' }],
      ['date', { batchDate: 'not-a-date' }],
      ['network', { network: 'futurenet' }],
      ['programme', { programmeId: '' }],
    ])('rejects invalid %s', async (_field, overrides) => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/disbursement-batches')
        .set('Origin', origin)
        .send({
          csrfToken: session.csrfToken,
          organizationWallet: organizationA,
          programmeId: programA,
          reference: 'ref',
          batchDate: '2026-12-01',
          network: 'testnet',
          ...overrides,
        });

      expect(response.status).toBe(400);
    });
  });

  describe('record attachment', () => {
    beforeEach(() => {
      writeMockImplementation((sql, values) => {
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return values[0] === organizationA
            ? { rows: [{ wallet_address: organizationA }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (
          (sql as string).includes('FROM disbursement_batches b') &&
          (sql as string).includes('WHERE b.id = $1')
        ) {
          return values[0] === batchA
            ? { rows: [batchRow()], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if ((sql as string).includes('aid_records') && (sql as string).includes('WHERE id = $1')) {
          return values[0] === recordA1 && values[1] === organizationA && values[2] === 'testnet'
            ? { rows: [{ id: recordA1 }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if ((sql as string).includes('INSERT INTO disbursement_batch_records')) {
          return { rows: [{ aid_record_id: values[1] }], rowCount: 1 };
        }
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });
    });

    it('attaches a record that shares the batch organization and network', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post(`/api/disbursement-batches/${batchA}/records/${recordA1}`)
        .set('Origin', origin)
        .send({ csrfToken: session.csrfToken });

      expect(response.status).toBe(201);
      expect(response.body).toEqual({ batchId: batchA, recordId: recordA1 });
      const audits = insertAuditCalls();
      expect(audits).toHaveLength(1);
      expect(audits[0].action).toBe('disbursement_batch_record_attached');
      expect(audits[0].actor).toBe(organizationA);
    });

    it('rejects attaching a record from another organization', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string, values: unknown[]) => {
        if ((sql as string).includes('aid_records') && (sql as string).includes('WHERE id = $1')) {
          return values[0] === recordB1 && values[1] === organizationB && values[2] === 'testnet'
            ? { rows: [{ id: recordB1 }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (
          (sql as string).includes('FROM disbursement_batches b') &&
          (sql as string).includes('WHERE b.id = $1')
        ) {
          return { rows: [batchRow({ organization_wallet: organizationA })], rowCount: 1 };
        }
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return values[0] === organizationA
            ? { rows: [{ wallet_address: organizationA }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .post(`/api/disbursement-batches/${batchA}/records/${recordB1}`)
        .set('Origin', origin)
        .send({ csrfToken: session.csrfToken });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Record was not found.' });
    });

    it('rejects attaching a record on the wrong network', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string, values: unknown[]) => {
        if ((sql as string).includes('aid_records') && (sql as string).includes('WHERE id = $1')) {
          return values[2] === 'testnet'
            ? { rows: [{ id: recordA1 }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (
          (sql as string).includes('FROM disbursement_batches b') &&
          (sql as string).includes('WHERE b.id = $1')
        ) {
          return { rows: [batchRow({ network: 'mainnet' })], rowCount: 1 };
        }
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return { rows: [{ wallet_address: organizationA }], rowCount: 1 };
        }
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .post(`/api/disbursement-batches/${batchA}/records/${recordA1}`)
        .set('Origin', origin)
        .send({ csrfToken: session.csrfToken });

      expect(response.status).toBe(404);
    });

    it('rejects attaching a record already linked to a batch', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string, _values: unknown[]) => {
        if ((sql as string).includes('INSERT INTO disbursement_batch_records')) {
          const error = new Error('duplicate key') as Error & { code?: string };
          error.code = '23505';
          throw error;
        }
        if (
          (sql as string).includes('FROM disbursement_batches b') &&
          (sql as string).includes('WHERE b.id = $1')
        ) {
          return { rows: [batchRow()], rowCount: 1 };
        }
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return { rows: [{ wallet_address: organizationA }], rowCount: 1 };
        }
        if ((sql as string).includes('aid_records') && (sql as string).includes('WHERE id = $1')) {
          return { rows: [{ id: recordA1 }], rowCount: 1 };
        }
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .post(`/api/disbursement-batches/${batchA}/records/${recordA1}`)
        .set('Origin', origin)
        .send({ csrfToken: session.csrfToken });

      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: 'Record is already linked to a batch.' });
    });

    it('never calls Horizon or submits a payment when attaching records', async () => {
      const fetchMock = vi.fn(() => {
        throw new Error('No outbound requests are allowed from batch recording.');
      });
      vi.stubGlobal('fetch', fetchMock);
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post(`/api/disbursement-batches/${batchA}/records/${recordA1}`)
        .set('Origin', origin)
        .send({ csrfToken: session.csrfToken });

      expect(response.status).toBe(201);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('batch state changes', () => {
    beforeEach(() => {
      writeMockImplementation((sql, values) => {
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return values[0] === organizationA
            ? { rows: [{ wallet_address: organizationA }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (
          (sql as string).includes('FROM disbursement_batches b') &&
          (sql as string).includes('WHERE b.id = $1')
        ) {
          return {
            rows: [batchRow({ state: values.length > 1 ? (values[1] as string) : 'draft' })],
            rowCount: 1,
          };
        }
        if (
          (sql as string).includes('UPDATE disbursement_batches') &&
          (sql as string).includes('SET state = $2')
        ) {
          return { rows: [batchRow({ state: values[1] })], rowCount: 1 };
        }
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });
    });

    it.each([
      ['open', 'draft'],
      ['reconciled', 'open'],
      ['cancelled', 'open'],
      ['draft', 'cancelled'],
    ])('transitions %s from %s and audits the actor and time', async (toState, fromState) => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string, _values: unknown[]) => {
        if (
          (sql as string).includes('FROM disbursement_batches') &&
          ((sql as string).includes('WHERE b.id = $1') || (sql as string).includes('WHERE id = $1'))
        ) {
          return { rows: [batchRow({ state: fromState })], rowCount: 1 };
        }
        if (
          (sql as string).includes('UPDATE disbursement_batches') &&
          (sql as string).includes('SET state = $2')
        ) {
          return { rows: [batchRow({ state: toState })], rowCount: 1 };
        }
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return { rows: [{ wallet_address: organizationA }], rowCount: 1 };
        }
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .patch(`/api/disbursement-batches/${batchA}/state`)
        .set('Origin', origin)
        .send({ csrfToken: session.csrfToken, state: toState });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ batchId: batchA, fromState, toState });
      const audits = insertAuditCalls();
      expect(audits).toHaveLength(1);
      expect(audits[0].actor).toBe(organizationA);
      expect(audits[0].summary).toContain(batchA);
      const metadata = auditMetadata();
      expect(metadata[0]).toMatchObject({ fromState, toState, occurredAt: expect.any(String) });
    });

    it('refuses transitions the state machine does not allow', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string) => {
        if (
          (sql as string).includes('FROM disbursement_batches') &&
          ((sql as string).includes('WHERE b.id = $1') || (sql as string).includes('WHERE id = $1'))
        ) {
          return { rows: [batchRow({ state: 'draft' })], rowCount: 1 };
        }
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return { rows: [{ wallet_address: organizationA }], rowCount: 1 };
        }
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .patch(`/api/disbursement-batches/${batchA}/state`)
        .set('Origin', origin)
        .send({ csrfToken: session.csrfToken, state: 'cancelled' });

      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: 'A batch that is draft cannot be cancelled.' });
    });

    it('returns 404 for an unknown batch', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string) => {
        if ((sql as string).includes('INSERT INTO rate_limits')) {
          return { rows: [{ request_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .patch(`/api/disbursement-batches/unknown-batch/state`)
        .set('Origin', origin)
        .send({ csrfToken: session.csrfToken, state: 'open' });

      expect(response.status).toBe(404);
    });
  });

  describe('batch reads', () => {
    it('lists batches scoped to the active organization', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      writeMockImplementation((sql, values) => {
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return values[0] === organizationA
            ? { rows: [{ wallet_address: organizationA }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if ((sql as string).includes('FROM disbursement_batches b')) {
          return { rows: [batchRow()], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .get('/api/disbursement-batches')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=token')
        .send({ csrfToken: 'irrelevant-on-reads' });

      expect(response.status).toBe(200);
      expect(response.body.batches).toHaveLength(1);
      expect(response.body.batches[0].organizationWallet).toBe(organizationA);
      expect(response.body.hasMore).toBe(false);
    });

    it('returns one batch with its linked records and totals', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      writeMockImplementation((sql, values) => {
        if (
          (sql as string).includes('FROM organizations o') &&
          (sql as string).includes('WHERE o.wallet_address = $1')
        ) {
          return values[0] === organizationA
            ? { rows: [{ wallet_address: organizationA }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (
          (sql as string).includes('FROM disbursement_batches b') &&
          (sql as string).includes('WHERE b.id = $1')
        ) {
          return { rows: [batchRow()], rowCount: 1 };
        }
        if ((sql as string).includes('FROM disbursement_batch_records link')) {
          return {
            rows: [
              {
                aid_record_id: recordA1,
                organization_wallet: organizationA,
                network: 'testnet',
                linked_at: new Date(),
              },
            ],
            rowCount: 1,
          };
        }
        if ((sql as string).includes('FROM disbursement_batch_totals')) {
          return {
            rows: [
              {
                asset_code: 'USDC',
                asset_issuer: null,
                record_count: 1,
                total_amount_stroops: '12500000',
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .get(`/api/disbursement-batches/${batchA}`)
        .set('Origin', origin)
        .send({ csrfToken: 'irrelevant-on-reads' });

      expect(response.status).toBe(200);
      expect(response.body.batch.id).toBe(batchA);
      expect(response.body.records).toHaveLength(1);
      expect(response.body.totals).toEqual([
        { assetCode: 'USDC', assetIssuer: null, recordCount: 1, totalAmountStroops: '12500000' },
      ]);
    });

    it("denies listing another organization's batches without admin", async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .get('/api/disbursement-batches?organization=' + encodeURIComponent(organizationB))
        .set('Origin', origin)
        .send({ csrfToken: 'irrelevant-on-reads' });

      expect(response.status).toBe(403);
    });
  });
});
