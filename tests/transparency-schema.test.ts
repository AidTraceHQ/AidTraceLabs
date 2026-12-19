import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateTestDatabaseEnvironment } from './database-safety.js';

const migrationDirectory = fileURLToPath(new URL('../migrations/', import.meta.url));
const migrationFile = '003_verification_memo.sql';
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!testDatabaseUrl);
const safeEnvironment = {
  TEST_DATABASE_URL: 'postgresql://test:test@localhost:5432/aidtrace_test',
  TEST_DATABASE_URL_UNPOOLED: 'postgresql://test:test@127.0.0.1:5432/aidtrace_test',
  TEST_DATABASE_BRANCH: 'test',
  DATABASE_URL: 'postgresql://runtime:runtime@127.0.0.1:5432/aidtrace_runtime',
  PRODUCTION_DATABASE_HOST: 'production.example',
};

function schemaName(): string {
  return `transparency_${randomUUID().replaceAll('-', '')}`;
}

async function runMigrations(client: PoolClient, schema: string, includeMemo: boolean) {
  await client.query(`SET search_path TO "${schema}"`);
  await client.query(`CREATE TABLE schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  const files = (await readdir(migrationDirectory))
    .filter((file) => /^\d{3}_[a-z0-9_]+\.sql$/.test(file))
    .sort();

  for (const file of files) {
    if (!includeMemo && file === migrationFile) continue;
    await client.query(await readFile(join(migrationDirectory, file), 'utf8'));
    await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file.slice(0, -4)]);
  }
}

describe('test database target safety', () => {
  it('allows only a dedicated local test database', () => {
    expect(() => validateTestDatabaseEnvironment(safeEnvironment)).not.toThrow();
    expect(() =>
      validateTestDatabaseEnvironment({
        ...safeEnvironment,
        TEST_DATABASE_URL: 'postgresql://test:test@db.example/aidtrace_test',
        TEST_DATABASE_URL_UNPOOLED: 'postgresql://test:test@db.example/aidtrace_test',
      }),
    ).toThrow(/local TEST_DATABASE_URL/);
    expect(() =>
      validateTestDatabaseEnvironment({
        ...safeEnvironment,
        PRODUCTION_DATABASE_HOST: 'localhost',
      }),
    ).toThrow(/production database/);
    expect(() =>
      validateTestDatabaseEnvironment({
        ...safeEnvironment,
        TEST_DATABASE_URL: 'postgresql://runtime:runtime@localhost:5432/aidtrace_runtime',
        TEST_DATABASE_URL_UNPOOLED: 'postgresql://runtime:runtime@127.0.0.1:5432/aidtrace_runtime',
      }),
    ).toThrow(/application DATABASE_URL/);
    expect(() =>
      validateTestDatabaseEnvironment({
        ...safeEnvironment,
        TEST_DATABASE_URL_UNPOOLED: 'postgresql://test:test@localhost:5432/aidtrace_runtime',
      }),
    ).toThrow(/same database/);
    expect(() =>
      validateTestDatabaseEnvironment({ ...safeEnvironment, TEST_DATABASE_BRANCH: 'production' }),
    ).toThrow(/TEST_DATABASE_BRANCH/);
  });
});

integration('transparency schema migrations', () => {
  let databasePool: Pool;
  let freshSchema: string;
  let legacySchema: string;
  let routePool: typeof import('../server/db.js').pool | undefined;
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    validateTestDatabaseEnvironment(process.env);
    databasePool = new Pool({ connectionString: testDatabaseUrl });
    freshSchema = schemaName();
    legacySchema = schemaName();
    await databasePool.query(`CREATE SCHEMA "${freshSchema}"`);
    await databasePool.query(`CREATE SCHEMA "${legacySchema}"`);
    const client = await databasePool.connect();
    try {
      await runMigrations(client, freshSchema, true);
      await runMigrations(client, legacySchema, false);
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await routePool?.end();
    if (originalDatabaseUrl) process.env.DATABASE_URL = originalDatabaseUrl;
    if (databasePool) {
      await databasePool.query(`DROP SCHEMA IF EXISTS "${freshSchema}" CASCADE`);
      await databasePool.query(`DROP SCHEMA IF EXISTS "${legacySchema}" CASCADE`);
      await databasePool.end();
    }
  });

  it('applies memo columns on a fresh migration', async () => {
    const migration = await databasePool.query(
      'SELECT 1 FROM "' + freshSchema + '".schema_migrations WHERE version = $1',
      [migrationFile.slice(0, -4)],
    );
    const result = await databasePool.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'verification_results'
         AND column_name IN ('memo', 'memo_type')
       ORDER BY column_name`,
      [freshSchema],
    );
    expect(migration.rowCount).toBe(1);
    expect(result.rows).toEqual([
      { column_name: 'memo', data_type: 'text' },
      { column_name: 'memo_type', data_type: 'text' },
    ]);
  });

  it('upgrades a legacy schema and serves transparency after migration', async () => {
    const existing = await databasePool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'verification_results'
         AND column_name IN ('memo', 'memo_type')`,
      [legacySchema],
    );
    expect(existing.rows).toEqual([]);

    const client = await databasePool.connect();
    try {
      await client.query(`SET search_path TO "${legacySchema}"`);
      await client.query(await readFile(join(migrationDirectory, migrationFile), 'utf8'));
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [
        migrationFile.slice(0, -4),
      ]);
    } finally {
      client.release();
    }

    const upgraded = await databasePool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'verification_results'
         AND column_name IN ('memo', 'memo_type')`,
      [legacySchema],
    );
    expect(upgraded.rows.map((row) => row.column_name).sort()).toEqual(['memo', 'memo_type']);
    const migration = await databasePool.query(
      'SELECT 1 FROM "' + legacySchema + '".schema_migrations WHERE version = $1',
      [migrationFile.slice(0, -4)],
    );
    expect(migration.rowCount).toBe(1);

    const routeUrl = new URL(testDatabaseUrl!);
    routeUrl.searchParams.set('options', `-c search_path=${legacySchema},public`);
    process.env.DATABASE_URL = routeUrl.toString();
    const database = await import('../server/db.js');
    routePool = database.pool;
    const { app } = await import('../server/app.js');

    const response = await request(app).get('/api/transparency');
    expect(response.status).toBe(200);
  });
});
