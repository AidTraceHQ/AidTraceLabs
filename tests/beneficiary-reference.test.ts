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
const beneficiaryA = Keypair.random().publicKey();

function allowedOrganization(org: string, role: string, actor: string): boolean {
  if (role === 'admin') return true;
  if (org === organizationA && (actor === organizationA || actor === adminWallet)) return true;
  if (org === organizationB && actor === organizationB) return true;
  return false;
}

// Tracks references created by the mock so the same organization yields a stable
// reference across calls (mirroring the deterministic server-side derive).
const referencesByOrganization = new Map<string, string>();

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
  if (
    query.includes('FROM beneficiary_references WHERE organization_wallet = $1 AND reference = $2')
  ) {
    const org = values[0] as string;
    const stored = referencesByOrganization.get(org);
    return stored
      ? {
          rows: [
            {
              id: 'ref-id',
              organization_wallet: org,
              reference: stored,
              created_at: new Date('2026-12-01T10:00:00Z'),
            },
          ],
          rowCount: 1,
        }
      : { rows: [], rowCount: 0 };
  }
  if (query.includes('INSERT INTO beneficiary_references')) {
    const org = values[1] as string;
    let reference = referencesByOrganization.get(org);
    if (!reference) {
      reference = 'ref-stable-' + randomBytes(16).toString('hex').slice(0, 24);
      referencesByOrganization.set(org, reference);
    }
    return {
      rows: [
        {
          id: 'ref-id-' + randomBytes(8).toString('hex'),
          organization_wallet: org,
          beneficiary_wallet: values[2],
          reference,
          created_at: new Date('2026-12-01T10:00:00Z'),
        },
      ],
      rowCount: 1,
    };
  }
  if (query.includes('FROM beneficiary_references WHERE reference = $1')) {
    const ref = values[0] as string;
    return ref.startsWith('ref-') && ref.length >= 10
      ? {
          rows: [
            {
              id: 'ref-id',
              organization_wallet: organizationA,
              beneficiary_wallet: beneficiaryA,
              reference: ref,
              created_at: new Date('2026-12-01T10:00:00Z'),
            },
          ],
          rowCount: 1,
        }
      : { rows: [], rowCount: 0 };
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
  referencesByOrganization.clear();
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

describe('beneficiary reference API', () => {
  describe('authentication and CSRF', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('rejects unauthenticated reference creation', async () => {
      mockGetSession.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .send({ csrfToken: 'x', beneficiaryWallet: beneficiaryA });

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Session expired. Reconnect Freighter to continue.' });
    });

    it('rejects a donor creating a reference', async () => {
      const session = sessionFor(Keypair.random().publicKey(), 'donor');
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, beneficiaryWallet: beneficiaryA });

      expect(response.status).toBe(403);
    });

    it('requires CSRF and allowed origin on writes', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const noOrigin = await request(app).post('/api/beneficiary-references').send({
        csrfToken: session.csrfToken,
        beneficiaryWallet: beneficiaryA,
      });
      expect(noOrigin.status).toBe(403);

      const badCsrf = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .send({ csrfToken: 'wrong-token', beneficiaryWallet: beneficiaryA });
      expect(badCsrf.status).toBe(403);
    });
  });

  describe('creating a reference (POST /api/beneficiary-references)', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('lets an organization member create a reference for a beneficiary', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, beneficiaryWallet: beneficiaryA });

      expect(response.status).toBe(201);
      expect(response.body.reference).toMatch(/^ref-/);
      expect(response.body.reference.length).toBeGreaterThan(0);
      expect(response.body.createdAt).toBeDefined();
    });

    it('is stable: the same beneficiary in the same organization yields the same reference', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const first = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, beneficiaryWallet: beneficiaryA });
      expect(first.status).toBe(201);

      const second = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, beneficiaryWallet: beneficiaryA });
      expect(second.status).toBe(201);
      expect(second.body.reference).toBe(first.body.reference);
    });

    it('is organization-scoped: the same beneficiary yields different references across organizations', async () => {
      const sessionA = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(sessionA);
      const refA = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: sessionA.csrfToken,
          beneficiaryWallet: beneficiaryA,
          organizationWallet: organizationA,
        });
      expect(refA.status).toBe(201);

      const sessionB = sessionFor(organizationB, 'organization', organizationB);
      mockGetSession.mockResolvedValue(sessionB);
      const refB = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: sessionB.csrfToken,
          beneficiaryWallet: beneficiaryA,
          organizationWallet: organizationB,
        });
      expect(refB.status).toBe(201);
      expect(refB.body.reference).not.toBe(refA.body.reference);
    });

    it('audits the actor', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, beneficiaryWallet: beneficiaryA });

      const audits = insertAuditCalls();
      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe('beneficiary_reference_created');
      expect(audits[0]!.actor).toBe(organizationA);
    });

    it('rejects an invalid beneficiary wallet', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, beneficiaryWallet: 'not-a-wallet' });

      expect(response.status).toBe(400);
    });

    it('rejects a wallet from another organization', async () => {
      const session = sessionFor(organizationB, 'organization', organizationB);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: session.csrfToken,
          beneficiaryWallet: beneficiaryA,
          organizationWallet: organizationA,
        });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'You are not a member of that organization.' });
    });

    it('rejects when no active organization is selected', async () => {
      const session = sessionFor(organizationA, 'organization', null);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, beneficiaryWallet: beneficiaryA });

      expect(response.status).toBe(403);
    });
  });

  describe('reading a reference (GET /api/beneficiary-references/:reference)', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('returns only the public reference and creation time (redacted)', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .get('/api/beneficiary-references/ref-abcdef1234567890abcdef12')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: 'ignored-on-reads' });

      expect(response.status).toBe(200);
      expect(response.body.reference).toBe('ref-abcdef1234567890abcdef12');
      expect(response.body.createdAt).toBeDefined();
      // The private beneficiary wallet is never exposed.
      expect(response.body.beneficiaryWallet).toBeUndefined();
      expect(response.body.beneficiary_wallet).toBeUndefined();
    });

    it('returns 404 for an unknown reference', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string) => {
        if ((sql as string).includes('FROM beneficiary_references WHERE reference = $1')) {
          return { rows: [], rowCount: 0 };
        }
        return baseMock(sql, []) ?? { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .get('/api/beneficiary-references/does-not-exist')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: 'ignored-on-reads' });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Beneficiary reference was not found.' });
    });
  });

  describe('separation from payment and delivery workflows', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('does not modify aid_records or verification_results when creating a reference', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      await request(app)
        .post('/api/beneficiary-references')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, beneficiaryWallet: beneficiaryA });

      const touchedOtherTables = mockQuery.mock.calls.some(([sql]) => {
        if (typeof sql !== 'string') return false;
        return /\b(?:UPDATE|DELETE|INSERT)\b[^;]*\b(?:aid_records|verification_results|disbursement_batches)\b/i.test(
          sql,
        );
      });
      expect(touchedOtherTables).toBe(false);
    });
  });
});
