/**
 * Tests for GET /api/_ready and the checkReadiness helper (issue #344).
 *
 * Covers:
 *   - Current schema  → 200 { ok: true, version }
 *   - Outdated schema → 503 { ok: false, status: 'schema_outdated', version }
 *   - Empty/missing schema_migrations table → 503 { ok: false, status: 'schema_missing' }
 *   - Database connection failure → 503 { ok: false, status: 'db_unavailable' }
 *   - Liveness (_healthcheck) works independently of readiness
 *   - Response never contains connection strings or credentials
 *   - Cache-Control: no-store on both 200 and 503
 */

import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import { app } from '../server/app.js';
import { checkReadiness, pool, REQUIRED_SCHEMA_VERSION } from '../server/db.js';

// ---------------------------------------------------------------------------
// Unit tests – inject a fake pool, no real database needed
// ---------------------------------------------------------------------------

describe('checkReadiness – unit (injected pool)', () => {
  it('returns ready=true when the latest version equals REQUIRED_SCHEMA_VERSION', async () => {
    const fakePool = {
      query: vi.fn().mockResolvedValue({ rows: [{ version: REQUIRED_SCHEMA_VERSION }] }),
    };
    const result = await checkReadiness(fakePool);
    expect(result.ready).toBe(true);
    if (result.ready) {
      expect(result.version).toBe(REQUIRED_SCHEMA_VERSION);
    }
  });

  it('returns ready=true when the latest version is lexicographically greater', async () => {
    // A later migration (higher zero-padded prefix) must still satisfy readiness.
    const laterVersion = REQUIRED_SCHEMA_VERSION.replace(/^\d+/, (n) =>
      String(Number(n) + 1).padStart(3, '0'),
    );
    const fakePool = {
      query: vi.fn().mockResolvedValue({ rows: [{ version: laterVersion }] }),
    };
    const result = await checkReadiness(fakePool);
    expect(result.ready).toBe(true);
  });

  it('returns schema_outdated when the latest version is older than required', async () => {
    const olderVersion = '001_initial_schema';
    const fakePool = {
      query: vi.fn().mockResolvedValue({ rows: [{ version: olderVersion }] }),
    };
    const result = await checkReadiness(fakePool);
    expect(result.ready).toBe(false);
    if (!result.ready) {
      expect(result.status).toBe('schema_outdated');
      expect(result.version).toBe(olderVersion);
    }
  });

  it('returns schema_missing when schema_migrations is empty', async () => {
    const fakePool = {
      query: vi.fn().mockResolvedValue({ rows: [] }),
    };
    const result = await checkReadiness(fakePool);
    expect(result.ready).toBe(false);
    if (!result.ready) {
      expect(result.status).toBe('schema_missing');
      expect(result.version).toBeNull();
    }
  });

  it('returns db_unavailable when the pool query throws', async () => {
    const fakePool = {
      query: vi.fn().mockRejectedValue(new Error('connection refused')),
    };
    const result = await checkReadiness(fakePool);
    expect(result.ready).toBe(false);
    if (!result.ready) {
      expect(result.status).toBe('db_unavailable');
      expect(result.version).toBeNull();
    }
  });

  it('never leaks connection string details through the result', async () => {
    const dbUrl = process.env.DATABASE_URL ?? 'postgresql://user:password@host:5432/dbname';
    const fakePool = {
      query: vi.fn().mockRejectedValue(new Error('connect to ' + dbUrl + ' failed')),
    };
    const result = await checkReadiness(fakePool);
    // The result object is serialisable and must not contain the URL
    expect(JSON.stringify(result)).not.toContain(dbUrl);
    expect(JSON.stringify(result)).not.toContain('password');
  });
});

// ---------------------------------------------------------------------------
// HTTP contract tests – mock the pool.query on the app-level pool
// ---------------------------------------------------------------------------

describe('GET /api/_ready – HTTP contract (mocked pool)', () => {
  afterAll(() => vi.restoreAllMocks());

  it('returns 200 { ok: true, version } with Cache-Control: no-store when ready', async () => {
    vi.spyOn(pool, 'query').mockResolvedValueOnce({
      rows: [{ version: REQUIRED_SCHEMA_VERSION }],
      rowCount: 1,
    } as never);

    const response = await request(app).get('/api/_ready');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, version: REQUIRED_SCHEMA_VERSION });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('returns 503 { ok: false, status: schema_outdated } when schema is behind', async () => {
    vi.spyOn(pool, 'query').mockResolvedValueOnce({
      rows: [{ version: '001_initial_schema' }],
      rowCount: 1,
    } as never);

    const response = await request(app).get('/api/_ready');

    expect(response.status).toBe(503);
    expect(response.body.ok).toBe(false);
    expect(response.body.status).toBe('schema_outdated');
    expect(typeof response.body.version).toBe('string');
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('returns 503 { ok: false, status: schema_missing } when no migrations recorded', async () => {
    vi.spyOn(pool, 'query').mockResolvedValueOnce({
      rows: [],
      rowCount: 0,
    } as never);

    const response = await request(app).get('/api/_ready');

    expect(response.status).toBe(503);
    expect(response.body.ok).toBe(false);
    expect(response.body.status).toBe('schema_missing');
    expect(response.body.version).toBeNull();
  });

  it('returns 503 { ok: false, status: db_unavailable } when the database throws', async () => {
    vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const response = await request(app).get('/api/_ready');

    expect(response.status).toBe(503);
    expect(response.body.ok).toBe(false);
    expect(response.body.status).toBe('db_unavailable');
    expect(response.body.version).toBeNull();
  });

  it('does not expose DATABASE_URL contents in the 503 body', async () => {
    const dbUrl = process.env.DATABASE_URL ?? 'postgresql://user:secret@host/db';
    vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error('connect to ' + dbUrl + ' failed'));

    const response = await request(app).get('/api/_ready');

    expect(response.status).toBe(503);
    expect(JSON.stringify(response.body)).not.toContain('secret');
    expect(JSON.stringify(response.body)).not.toContain(dbUrl);
  });

  it('_healthcheck returns 200 regardless of database state', async () => {
    // Even when _ready would return 503, _healthcheck must succeed because it
    // is a process-only liveness probe that does not touch the database.
    vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error('db down'));

    const liveness = await request(app).get('/api/_healthcheck');
    expect(liveness.status).toBe(200);
    expect(liveness.body.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Integration tests – require TEST_DATABASE_URL
// ---------------------------------------------------------------------------

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('GET /api/_ready – database-backed integration', () => {
  beforeAll(async () => {
    await migrate();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('returns 200 when migrations are fully applied', async () => {
    const response = await request(app).get('/api/_ready');

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(typeof response.body.version).toBe('string');
    expect(response.body.version.length).toBeGreaterThan(0);
    // version must be at least REQUIRED_SCHEMA_VERSION
    expect(response.body.version >= REQUIRED_SCHEMA_VERSION).toBe(true);
  });

  it('returns 200 from a disposable pool on the same database', async () => {
    // Verifies that checkReadiness works correctly with an injected pool,
    // not just the singleton — guards against accidental pool coupling.
    const disposable = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 1,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000,
    });
    try {
      const result = await checkReadiness(disposable);
      expect(result.ready).toBe(true);
    } finally {
      await disposable.end();
    }
  });

  it('returns 503 schema_outdated when a disposable DB has an older schema', async () => {
    // Create a temporary table that mimics schema_migrations but only
    // contains an old version — simulates a not-yet-migrated deployment.
    const disposable = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 1,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000,
    });
    const tempTable = `schema_migrations_test_${Date.now()}`;
    try {
      // Build a fake pool that queries our temp table instead
      await disposable.query(
        `CREATE TEMP TABLE ${tempTable} (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT)`,
      );
      await disposable.query(
        `INSERT INTO ${tempTable} (version) VALUES ('001_initial_schema')`,
      );
      // Inject a pool whose query re-routes to the temp table
      const fakePool = {
        query: () =>
          disposable.query<{ version: string }>(
            `SELECT version FROM ${tempTable} ORDER BY version DESC LIMIT 1`,
          ),
      };
      const result = await checkReadiness(fakePool);
      expect(result.ready).toBe(false);
      if (!result.ready) {
        expect(result.status).toBe('schema_outdated');
        expect(result.version).toBe('001_initial_schema');
      }
    } finally {
      await disposable.end();
    }
  });

  it('_healthcheck remains 200 regardless of migration state', async () => {
    // Liveness must succeed even during schema problems. We verify it
    // independently by simply calling the endpoint after migrations ran.
    const liveness = await request(app).get('/api/_healthcheck');
    expect(liveness.status).toBe(200);
    expect(liveness.body).toEqual({ ok: true, service: 'aidtrace-wallet-api' });
  });
});
