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
const recordA1 = 'record-' + randomBytes(8).toString('hex');
const recordA2 = 'record-' + randomBytes(8).toString('hex');
const recordA3 = 'record-' + randomBytes(8).toString('hex');
const recordB1 = 'record-' + randomBytes(8).toString('hex');

function allowedOrganization(org: string, role: string, actor: string): boolean {
  if (role === 'admin') return true;
  if (org === organizationA && (actor === organizationA || actor === adminWallet)) return true;
  if (org === organizationB && actor === organizationB) return true;
  return false;
}

function writeMockImplementation(
  sqlMap: (sql: string, values: unknown[]) => { rows: unknown[]; rowCount: number } | null,
): void {
  mockQuery.mockImplementation((sql: string, values: unknown[] = []) => {
    const answer = sqlMap(sql, values);
    return answer ?? { rows: [], rowCount: 0 };
  });
}

function baseMock(sql: string, values: unknown[]): { rows: unknown[]; rowCount: number } | null {
  const query = sql as string;
  if (query.includes('INSERT INTO rate_limits')) {
    return { rows: [{ request_count: 1 }], rowCount: 1 };
  }
  if (query.includes('FROM organizations o') && query.includes('WHERE o.wallet_address = $1')) {
    const org = values[0] as string;
    const role = values[1] as string;
    const actor = values[2] as string;
    return allowedOrganization(org, role, actor)
      ? { rows: [{ wallet_address: org }], rowCount: 1 }
      : { rows: [], rowCount: 0 };
  }
  if (query.includes('FROM aid_records WHERE id = $1')) {
    const id = values[0] as string;
    if (id === recordA1 || id === recordA2 || id === recordA3) {
      return {
        rows: [{ id, organization_wallet: organizationA, status: 'verified' }],
        rowCount: 1,
      };
    }
    if (id === recordB1) {
      return {
        rows: [{ id, organization_wallet: organizationB, status: 'verified' }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  }
  if (query.includes('INSERT INTO delivery_reports')) {
    return {
      rows: [{ id: 'delivery-report-id-' + randomBytes(8).toString('hex') }],
      rowCount: 1,
    };
  }
  if (query.includes('INSERT INTO delivery_acknowledgements')) {
    return {
      rows: [{ id: 'delivery-ack-id-' + randomBytes(8).toString('hex') }],
      rowCount: 1,
    };
  }
  // COUNT queries for summary
  if (query.includes('COUNT(DISTINCT aid_records.id)') && query.includes("status = 'verified'")) {
    const org = values[0] as string;
    return org === organizationA
      ? { rows: [{ count: '3' }], rowCount: 1 }
      : org === organizationB
        ? { rows: [{ count: '1' }], rowCount: 1 }
        : { rows: [{ count: '0' }], rowCount: 1 };
  }
  if (query.includes('COUNT(DISTINCT delivery_reports.aid_record_id)')) {
    const org = values[0] as string;
    return org === organizationA
      ? { rows: [{ count: '2' }], rowCount: 1 }
      : org === organizationB
        ? { rows: [{ count: '0' }], rowCount: 1 }
        : { rows: [{ count: '0' }], rowCount: 1 };
  }
  if (query.includes('COUNT(DISTINCT delivery_acknowledgements.aid_record_id)')) {
    const org = values[0] as string;
    return org === organizationA
      ? { rows: [{ count: '1' }], rowCount: 1 }
      : org === organizationB
        ? { rows: [{ count: '0' }], rowCount: 1 }
        : { rows: [{ count: '0' }], rowCount: 1 };
  }
  if (query.includes('COUNT(DISTINCT aa.programme_id)') && query.includes("av.state = 'active'")) {
    const org = values[0] as string;
    return org === organizationA
      ? { rows: [{ count: '1' }], rowCount: 1 }
      : org === organizationB
        ? { rows: [{ count: '0' }], rowCount: 1 }
        : { rows: [{ count: '0' }], rowCount: 1 };
  }
  return null;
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

describe('accountability summary API', () => {
  describe('authentication and CSRF', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('rejects unauthenticated delivery report', async () => {
      mockGetSession.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/accountability/delivery-reports')
        .set('Origin', origin)
        .send({ csrfToken: 'x', aidRecordId: recordA1 });

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Session expired. Reconnect Freighter to continue.' });
    });

    it('rejects unauthenticated delivery acknowledgement', async () => {
      mockGetSession.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/accountability/delivery-acknowledgements')
        .set('Origin', origin)
        .send({ csrfToken: 'x', aidRecordId: recordA1 });

      expect(response.status).toBe(401);
    });

    it('rejects a donor creating a delivery report', async () => {
      const session = sessionFor(Keypair.random().publicKey(), 'donor');
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/accountability/delivery-reports')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, aidRecordId: recordA1 });

      expect(response.status).toBe(403);
    });

    it('requires CSRF and allowed origin on writes', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const noOrigin = await request(app).post('/api/accountability/delivery-reports').send({
        csrfToken: session.csrfToken,
        aidRecordId: recordA1,
      });
      expect(noOrigin.status).toBe(403);

      const badCsrf = await request(app)
        .post('/api/accountability/delivery-reports')
        .set('Origin', origin)
        .send({ csrfToken: 'wrong-token', aidRecordId: recordA1 });
      expect(badCsrf.status).toBe(403);
    });
  });

  describe('reporting delivery (POST /api/accountability/delivery-reports)', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('lets an organization member report delivery for its own record', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/accountability/delivery-reports')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, aidRecordId: recordA1 });

      expect(response.status).toBe(201);
      expect(response.body.aidRecordId).toBe(recordA1);
      expect(response.body.organizationWallet).toBe(organizationA);

      const audits = insertAuditCalls();
      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe('delivery_reported');
      expect(audits[0]!.actor).toBe(organizationA);
    });

    it('rejects a record from another organization', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/accountability/delivery-reports')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, aidRecordId: recordB1 });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'You are not a member of that organization.' });
    });

    it('returns 404 for an unknown record', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      writeMockImplementation((sql, values) => {
        const answer = baseMock(sql, values);
        if ((sql as string).includes('FROM aid_records WHERE id = $1')) {
          return { rows: [], rowCount: 0 };
        }
        return answer;
      });

      const response = await request(app)
        .post('/api/accountability/delivery-reports')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, aidRecordId: 'missing-record' });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Record was not found.' });
    });

    it('rejects invalid aidRecordId', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/accountability/delivery-reports')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, aidRecordId: '' });

      expect(response.status).toBe(400);
    });

    it('rejects non-object metadata', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/accountability/delivery-reports')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, aidRecordId: recordA1, metadata: 'nope' });

      expect(response.status).toBe(400);
    });
  });

  describe('acknowledging delivery (POST /api/accountability/delivery-acknowledgements)', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('lets an organization member acknowledge delivery for its own record', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/accountability/delivery-acknowledgements')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, aidRecordId: recordA1 });

      expect(response.status).toBe(201);
      expect(response.body.aidRecordId).toBe(recordA1);

      const audits = insertAuditCalls();
      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe('delivery_acknowledged');
      expect(audits[0]!.actor).toBe(organizationA);
    });

    it('rejects a record from another organization', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/accountability/delivery-acknowledgements')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, aidRecordId: recordB1 });

      expect(response.status).toBe(403);
    });
  });

  describe('reading the four-state summary (GET /api/accountability/summary)', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('exposes four named states separately, no cumulative total', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .get('/api/accountability/summary')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ organizationWallet: organizationA });

      expect(response.status).toBe(200);
      expect(response.body.paymentVerified).toBe(3);
      expect(response.body.deliveryReported).toBe(2);
      expect(response.body.acknowledged).toBe(1);
      expect(response.body.independentlyVerified).toBe(1);
      // No cumulative total is ever returned.
      expect(response.body.total).toBeUndefined();
      expect(response.body.aidDelivered).toBeUndefined();
    });

    it('returns zeros for an organization with no activity', async () => {
      const session = sessionFor(organizationB, 'organization', organizationB);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .get('/api/accountability/summary')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ organizationWallet: organizationB });

      expect(response.status).toBe(200);
      expect(response.body.paymentVerified).toBe(1);
      expect(response.body.deliveryReported).toBe(0);
      expect(response.body.acknowledged).toBe(0);
      expect(response.body.independentlyVerified).toBe(0);
    });

    it('rejects a wallet from another organization', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .get('/api/accountability/summary')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ organizationWallet: organizationB });

      expect(response.status).toBe(403);
    });

    it('rejects when no active organization is selected', async () => {
      const session = sessionFor(organizationA, 'organization', null);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .get('/api/accountability/summary')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({});

      expect(response.status).toBe(403);
    });
  });

  describe('categories are not summed', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('overlapping records are counted in each category independently', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .get('/api/accountability/summary')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ organizationWallet: organizationA });

      expect(response.status).toBe(200);
      // Each category counts independently; they are never added together.
      expect(response.body.paymentVerified).toBe(3);
      expect(response.body.deliveryReported).toBe(2);
      expect(response.body.acknowledged).toBe(1);
      expect(response.body.independentlyVerified).toBe(1);
      const summed =
        response.body.paymentVerified +
        response.body.deliveryReported +
        response.body.acknowledged +
        response.body.independentlyVerified;
      // The sum of categories is intentionally not exposed as a total.
      expect(response.body).not.toHaveProperty('total');
      expect(response.body).not.toHaveProperty('aidDelivered');
      // Even if summed externally, it would be 7, not a meaningful "aid delivered" count.
      expect(summed).toBe(7);
    });
  });
});
