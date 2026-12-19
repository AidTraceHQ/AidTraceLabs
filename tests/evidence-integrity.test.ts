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
const recordB1 = 'record-' + randomBytes(8).toString('hex');
const evidenceId = 'evidence-' + randomBytes(8).toString('hex');

const originalHash = 'a'.repeat(64);
const modifiedHash = 'b'.repeat(64);

function digestRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: evidenceId,
    aid_record_id: recordA1,
    organization_wallet: organizationA,
    network: 'testnet',
    evidence_hash: originalHash,
    evidence_size: '1024',
    storage_reference: 's3-private-bucket/evidence/abc123',
    recorded_by: organizationA,
    recorded_at: new Date('2026-12-01T10:00:00Z'),
    metadata_json: {},
    ...overrides,
  };
}

function checkRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'check-' + randomBytes(8).toString('hex'),
    evidence_id: evidenceId,
    checker_wallet: organizationA,
    checked_at: new Date('2026-12-02T10:00:00Z'),
    computed_hash: modifiedHash,
    computed_size: '2048',
    result: 'mismatch',
    metadata_json: {},
    ...overrides,
  };
}

function allowedOrganization(org: string, role: string, actor: string): boolean {
  if (role === 'admin') return true;
  if (org === organizationA && (actor === organizationA || actor === adminWallet)) return true;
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
    if (id === recordA1) {
      return {
        rows: [{ id: recordA1, organization_wallet: organizationA, network: 'testnet' }],
        rowCount: 1,
      };
    }
    if (id === recordB1) {
      return {
        rows: [{ id: recordB1, organization_wallet: organizationB, network: 'testnet' }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  }
  if (query.includes('INSERT INTO evidence_digests')) {
    return {
      rows: [
        digestRow({
          id: values[0],
          aid_record_id: values[1],
          organization_wallet: values[2],
          network: values[3],
          evidence_hash: values[4],
          evidence_size: String(values[5]),
          storage_reference: values[6],
          recorded_by: values[7],
          metadata_json: JSON.parse(values[8] as string),
        }),
      ],
      rowCount: 1,
    };
  }
  // getDigest: SELECT from evidence_digests filtered by id.
  if (
    query.includes('FROM evidence_digests') &&
    query.includes('WHERE id = $1') &&
    !query.includes('INSERT')
  ) {
    const id = values[0] as string;
    return id === evidenceId
      ? {
          rows: [digestRow({ id, evidence_hash: originalHash, evidence_size: '1024' })],
          rowCount: 1,
        }
      : { rows: [], rowCount: 0 };
  }
  // getLatestCheck: SELECT from evidence_integrity_checks ordered by time desc.
  if (
    query.includes('FROM evidence_integrity_checks') &&
    query.includes('ORDER BY checked_at DESC') &&
    !query.includes('INSERT')
  ) {
    return { rows: [checkRow({ evidence_id: values[0] })], rowCount: 1 };
  }
  if (query.includes('INSERT INTO evidence_integrity_checks')) {
    return {
      rows: [
        checkRow({
          id: values[0],
          evidence_id: values[1],
          checker_wallet: values[2],
          computed_hash: values[3],
          computed_size: String(values[4]),
          result: values[5],
          metadata_json: JSON.parse(values[6] as string),
        }),
      ],
      rowCount: 1,
    };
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

function mutatesEvidenceDigest(): boolean {
  return mockQuery.mock.calls.some(([sql]) => {
    if (typeof sql !== 'string') return false;
    return /\b(?:UPDATE|DELETE)\s+(?:ONLY\s+)?evidence_digests\b/i.test(sql);
  });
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

describe('evidence integrity API', () => {
  describe('authentication and CSRF', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('rejects unauthenticated digest registration', async () => {
      mockGetSession.mockResolvedValue(null);

      const response = await request(app).post('/api/evidence').set('Origin', origin).send({
        csrfToken: 'x',
        aidRecordId: recordA1,
        evidenceHash: originalHash,
        evidenceSize: 1024,
        storageReference: 's3-private/evidence/abc123',
      });

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Session expired. Reconnect Freighter to continue.' });
    });

    it('rejects a donor registering a digest', async () => {
      const session = sessionFor(Keypair.random().publicKey(), 'donor');
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/evidence')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: session.csrfToken,
          aidRecordId: recordA1,
          evidenceHash: originalHash,
          evidenceSize: 1024,
          storageReference: 's3-private/evidence/abc123',
        });

      expect(response.status).toBe(403);
    });

    it('requires CSRF and allowed origin on writes', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const noOrigin = await request(app).post('/api/evidence').send({
        csrfToken: session.csrfToken,
        aidRecordId: recordA1,
        evidenceHash: originalHash,
        evidenceSize: 1024,
        storageReference: 's3-private/evidence/abc123',
      });
      expect(noOrigin.status).toBe(403);

      const badCsrf = await request(app).post('/api/evidence').set('Origin', origin).send({
        csrfToken: 'wrong-token',
        aidRecordId: recordA1,
        evidenceHash: originalHash,
        evidenceSize: 1024,
        storageReference: 's3-private/evidence/abc123',
      });
      expect(badCsrf.status).toBe(403);
    });
  });

  describe('registering a digest (POST /api/evidence)', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('lets an organization member register a digest and audits it', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/evidence')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: session.csrfToken,
          aidRecordId: recordA1,
          evidenceHash: originalHash,
          evidenceSize: 1024,
          storageReference: 's3-private/evidence/abc123',
          metadata: { source: 'downloaded-invoice' },
        });

      expect(response.status).toBe(201);
      expect(response.body.digest.evidenceHash).toBe(originalHash);
      expect(response.body.digest.evidenceSize).toBe(1024);
      expect(response.body.digest.storageReference).toBe('s3-private/evidence/abc123');
      expect(response.body.digest.organizationWallet).toBe(organizationA);
      expect(response.body.digest.aidRecordId).toBe(recordA1);
      expect(response.body.digest.metadata).toEqual({ source: 'downloaded-invoice' });

      const audits = insertAuditCalls();
      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe('evidence_registered');
      expect(audits[0]!.actor).toBe(organizationA);
    });

    it('accepts an uppercase hex hash by normalizing it to lowercase', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/evidence')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: session.csrfToken,
          aidRecordId: recordA1,
          evidenceHash: originalHash.toUpperCase(),
          evidenceSize: 1024,
          storageReference: 's3-private/evidence/abc123',
        });

      expect(response.status).toBe(201);
      expect(response.body.digest.evidenceHash).toBe(originalHash);
    });

    it('rejects a wallet from another organization', async () => {
      const session = sessionFor(organizationB, 'organization', organizationB);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/evidence')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: session.csrfToken,
          aidRecordId: recordA1,
          evidenceHash: originalHash,
          evidenceSize: 1024,
          storageReference: 's3-private/evidence/abc123',
        });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'You are not a member of that organization.' });
    });

    it('returns 404 when the aid record does not exist', async () => {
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
        .post('/api/evidence')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: session.csrfToken,
          aidRecordId: 'missing-record',
          evidenceHash: originalHash,
          evidenceSize: 1024,
          storageReference: 's3-private/evidence/abc123',
        });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Record was not found.' });
    });

    it.each([
      ['missing hash', { aidRecordId: recordA1, evidenceSize: 1024, storageReference: 'ref' }],
      [
        'malformed hash',
        { aidRecordId: recordA1, evidenceHash: 'xyz', evidenceSize: 1024, storageReference: 'ref' },
      ],
      [
        'zero size',
        {
          aidRecordId: recordA1,
          evidenceHash: originalHash,
          evidenceSize: 0,
          storageReference: 'ref',
        },
      ],
      [
        'negative size',
        {
          aidRecordId: recordA1,
          evidenceHash: originalHash,
          evidenceSize: -5,
          storageReference: 'ref',
        },
      ],
      [
        'empty storage reference',
        {
          aidRecordId: recordA1,
          evidenceHash: originalHash,
          evidenceSize: 1024,
          storageReference: '   ',
        },
      ],
      [
        'non-object metadata',
        {
          aidRecordId: recordA1,
          evidenceHash: originalHash,
          evidenceSize: 1024,
          storageReference: 'ref',
          metadata: 'nope',
        },
      ],
    ])('rejects %s', async (_label, partial) => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post('/api/evidence')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, ...partial });

      expect(response.status).toBe(400);
    });
  });

  describe('reading a digest (GET /api/evidence/:evidenceId)', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('returns the digest and a null latest check to a member', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      // No prior check: override the latest-check query to return empty.
      mockQuery.mockImplementation((sql: string, values: unknown[] = []) => {
        if (
          (sql as string).includes('FROM evidence_integrity_checks') &&
          (sql as string).includes('ORDER BY checked_at DESC') &&
          !(sql as string).includes('INSERT')
        ) {
          return { rows: [], rowCount: 0 };
        }
        return baseMock(sql, values) ?? { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .get(`/api/evidence/${evidenceId}`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: 'ignored-on-reads' });

      expect(response.status).toBe(200);
      expect(response.body.digest.id).toBe(evidenceId);
      expect(response.body.digest.evidenceHash).toBe(originalHash);
      expect(response.body.latestCheck).toBeNull();
    });

    it('returns the latest check after a verification', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .get(`/api/evidence/${evidenceId}`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: 'ignored-on-reads' });

      expect(response.status).toBe(200);
      expect(response.body.latestCheck).not.toBeNull();
      expect(response.body.latestCheck.result).toBe('mismatch');
    });

    it('rejects a wallet from another organization', async () => {
      const session = sessionFor(organizationB, 'organization', organizationB);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .get(`/api/evidence/${evidenceId}`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: 'ignored-on-reads' });

      expect(response.status).toBe(403);
    });

    it('returns 404 for an unknown evidence id', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string, values: unknown[] = []) => {
        if (
          (sql as string).includes('FROM evidence_digests') &&
          (sql as string).includes('WHERE id = $1') &&
          !(sql as string).includes('INSERT')
        ) {
          return { rows: [], rowCount: 0 };
        }
        return baseMock(sql, values) ?? { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .get(`/api/evidence/${evidenceId}`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: 'ignored-on-reads' });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Evidence was not found.' });
    });
  });

  describe('verifying integrity (POST /api/evidence/:evidenceId/verify)', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('records a match when downloaded bytes match the stored digest', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post(`/api/evidence/${evidenceId}/verify`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: session.csrfToken,
          computedHash: originalHash,
          computedSize: 1024,
        });

      expect(response.status).toBe(201);
      expect(response.body.check.result).toBe('match');
      expect(response.body.check.computedHash).toBe(originalHash);
      expect(response.body.evidenceHash).toBe(originalHash);
      expect(response.body.evidenceSize).toBe(1024);

      const audits = insertAuditCalls();
      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe('evidence_integrity_checked');
      expect(audits[0]!.actor).toBe(organizationA);
    });

    it('records a mismatch and never replaces the original hash', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post(`/api/evidence/${evidenceId}/verify`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: session.csrfToken,
          computedHash: modifiedHash,
          computedSize: 2048,
        });

      expect(response.status).toBe(201);
      expect(response.body.check.result).toBe('mismatch');
      // The stored original hash is echoed unchanged.
      expect(response.body.evidenceHash).toBe(originalHash);
      expect(response.body.evidenceSize).toBe(1024);
      // No UPDATE/DELETE against evidence_digests: the original hash is immutable.
      expect(mutatesEvidenceDigest()).toBe(false);
      // The check row was appended with the computed (mismatched) values.
      const checkInsert = mockQuery.mock.calls.find(
        ([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO evidence_integrity_checks'),
      );
      expect(checkInsert).toBeDefined();
      expect(checkInsert![1]).toEqual([
        expect.any(String),
        evidenceId,
        organizationA,
        modifiedHash,
        2048,
        'mismatch',
        expect.any(String),
      ]);
    });

    it('treats a size mismatch as a mismatch even when the hash matches', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post(`/api/evidence/${evidenceId}/verify`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: session.csrfToken,
          computedHash: originalHash,
          computedSize: 999999,
        });

      expect(response.status).toBe(201);
      expect(response.body.check.result).toBe('mismatch');
      expect(response.body.evidenceSize).toBe(1024);
      expect(mutatesEvidenceDigest()).toBe(false);
    });

    it('normalizes an uppercase computed hash before comparing', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post(`/api/evidence/${evidenceId}/verify`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({
          csrfToken: session.csrfToken,
          computedHash: originalHash.toUpperCase(),
          computedSize: 1024,
        });

      expect(response.status).toBe(201);
      expect(response.body.check.result).toBe('match');
    });

    it('rejects a wallet from another organization', async () => {
      const session = sessionFor(organizationB, 'organization', organizationB);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post(`/api/evidence/${evidenceId}/verify`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, computedHash: originalHash, computedSize: 1024 });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'You are not a member of that organization.' });
    });

    it('returns 404 for an unknown evidence id', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);
      mockQuery.mockImplementation((sql: string, values: unknown[] = []) => {
        if (
          (sql as string).includes('FROM evidence_digests') &&
          (sql as string).includes('WHERE id = $1') &&
          !(sql as string).includes('INSERT')
        ) {
          return { rows: [], rowCount: 0 };
        }
        return baseMock(sql, values) ?? { rows: [], rowCount: 0 };
      });

      const response = await request(app)
        .post('/api/evidence/does-not-exist/verify')
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, computedHash: originalHash, computedSize: 1024 });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Evidence was not found.' });
    });

    it.each([
      ['missing hash', { computedSize: 1024 }],
      ['malformed hash', { computedHash: 'xyz', computedSize: 1024 }],
      ['zero size', { computedHash: originalHash, computedSize: 0 }],
      ['negative size', { computedHash: originalHash, computedSize: -1 }],
    ])('rejects %s', async (_label, partial) => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post(`/api/evidence/${evidenceId}/verify`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, ...partial });

      expect(response.status).toBe(400);
    });

    it('requires CSRF on verify', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      const response = await request(app)
        .post(`/api/evidence/${evidenceId}/verify`)
        .set('Origin', origin)
        .send({ computedHash: originalHash, computedSize: 1024 });

      expect(response.status).toBe(403);
    });
  });

  describe('separation from payment and delivery workflows', () => {
    beforeEach(() => {
      writeMockImplementation(baseMock);
    });

    it('does not modify aid_records or verification_results during a verify', async () => {
      const session = sessionFor(organizationA, 'organization', organizationA);
      mockGetSession.mockResolvedValue(session);

      await request(app)
        .post(`/api/evidence/${evidenceId}/verify`)
        .set('Origin', origin)
        .set('Cookie', 'aidtrace_session=integration')
        .send({ csrfToken: session.csrfToken, computedHash: modifiedHash, computedSize: 2048 });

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
