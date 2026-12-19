import { createHash, randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeIdentifier, Pool, type PoolConfig } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createMigrationPool,
  MigrationChecksumError,
  migrationChecksum,
  MIGRATION_ROLE_GUARD_MESSAGE,
  MIGRATION_TIMEOUT_MS,
  MigrationRoleError,
  MigrationTargetError,
  resolveMigrationUrl,
  runMigrations,
} from '../scripts/migrate.js';

const ROLE_GUARDED_VERSION = '005_audit_events_append_only';
const roleGuardedMigration = fileURLToPath(
  new URL(`../migrations/${ROLE_GUARDED_VERSION}.sql`, import.meta.url),
);

function expectPositiveInteger(value: unknown): void {
  expect(Number.isInteger(value)).toBe(true);
  expect(value as number).toBeGreaterThan(0);
}

describe('migration pool timeouts', () => {
  it('uses a finite positive timeout constant', () => {
    expectPositiveInteger(MIGRATION_TIMEOUT_MS);
  });

  it('passes connection, query, and statement timeouts to the pool factory', () => {
    let captured: PoolConfig | undefined;
    const factory = vi.fn((config: PoolConfig): Pool => {
      captured = config;
      return { end: vi.fn() } as unknown as Pool;
    });

    createMigrationPool('postgresql://localhost:5432/aidtrace_test', factory);

    expect(factory).toHaveBeenCalledTimes(1);
    expect(captured).toBeDefined();
    expect(captured!.connectionString).toBe('postgresql://localhost:5432/aidtrace_test');
    expectPositiveInteger(captured!.connectionTimeoutMillis);
    expectPositiveInteger(captured!.query_timeout);
    expectPositiveInteger(captured!.statement_timeout);
  });
});

function targetError(environment: NodeJS.ProcessEnv): Error {
  try {
    resolveMigrationUrl(environment);
  } catch (error) {
    expect(error).toBeInstanceOf(MigrationTargetError);
    return error as Error;
  }
  throw new Error('Expected resolveMigrationUrl to reject the migration target.');
}

function expectNoConnectionDetails(message: string, ...connectionStrings: string[]): void {
  for (const connectionString of connectionStrings) {
    const url = new URL(connectionString);
    expect(message).not.toContain(connectionString);
    expect(message).not.toContain(decodeURIComponent(url.password));
    expect(message).not.toContain(url.hostname);
  }
}

describe('migration target validation', () => {
  const neonDirect =
    'postgresql://aidtrace_migration:migration-secret@ep-quiet-sun-a1b2c3.us-east-2.aws.neon.tech/aidtrace?sslmode=verify-full';
  const neonPooled =
    'postgresql://aidtrace_runtime:runtime-secret@ep-quiet-sun-a1b2c3-pooler.us-east-2.aws.neon.tech/aidtrace?sslmode=verify-full';
  const otherNeonBranch =
    'postgresql://aidtrace_runtime:runtime-secret@ep-misty-moon-d4e5f6-pooler.us-east-2.aws.neon.tech/aidtrace?sslmode=verify-full';

  it('accepts the direct and pooled endpoints of the same Neon branch', () => {
    expect(
      resolveMigrationUrl({ DATABASE_URL_UNPOOLED: neonDirect, DATABASE_URL: neonPooled }),
    ).toBe(neonDirect);
  });

  it('accepts localhost and 127.0.0.1 for the same local database', () => {
    const migrationUrl =
      'postgresql://aidtrace_migration:migration-secret@localhost:5432/aidtrace_test';
    expect(
      resolveMigrationUrl({
        DATABASE_URL_UNPOOLED: migrationUrl,
        DATABASE_URL: 'postgresql://aidtrace_runtime:runtime-secret@127.0.0.1:5432/aidtrace_test',
      }),
    ).toBe(migrationUrl);
  });

  it('rejects a different Neon branch without printing connection details', () => {
    const error = targetError({ DATABASE_URL_UNPOOLED: neonDirect, DATABASE_URL: otherNeonBranch });

    expect(error.message).toMatch(/point at different databases \(different host\)/);
    expect(error.message).toContain('DATABASE_URL_UNPOOLED');
    expect(error.message).toContain('docs/deployment.md');
    expectNoConnectionDetails(error.message, neonDirect, otherNeonBranch);
  });

  it('rejects a different database name or port on the same host', () => {
    const migrationUrl =
      'postgresql://aidtrace_migration:migration-secret@db.internal:5432/aidtrace';

    const database = targetError({
      DATABASE_URL_UNPOOLED: migrationUrl,
      DATABASE_URL: 'postgresql://aidtrace_runtime:runtime-secret@db.internal:5432/aidtrace_dev',
    });
    expect(database.message).toMatch(/\(different database name\)/);

    const port = targetError({
      DATABASE_URL_UNPOOLED: migrationUrl,
      DATABASE_URL: 'postgresql://aidtrace_runtime:runtime-secret@db.internal:6543/aidtrace',
    });
    expect(port.message).toMatch(/\(different port\)/);
    expectNoConnectionDetails(port.message, migrationUrl);
  });

  it('treats a missing database name as the login name, as pg does', () => {
    targetError({
      DATABASE_URL_UNPOOLED: 'postgresql://aidtrace_migration:migration-secret@db.internal',
      DATABASE_URL: 'postgresql://aidtrace_runtime:runtime-secret@db.internal',
    });
  });

  it('reports an unparsable URL by variable name only', () => {
    const broken = 'postgresql://aidtrace_migration:migration-secret@[db.internal/aidtrace';
    const error = targetError({
      DATABASE_URL_UNPOOLED: broken,
      DATABASE_URL: 'postgresql://aidtrace_runtime:runtime-secret@db.internal/aidtrace',
    });

    expect(error.message).toBe(
      'DATABASE_URL_UNPOOLED is not a valid PostgreSQL connection string.',
    );
  });

  it('uses whichever URL is configured when only one is set', () => {
    expect(resolveMigrationUrl({ DATABASE_URL_UNPOOLED: neonDirect })).toBe(neonDirect);
    expect(resolveMigrationUrl({ DATABASE_URL: neonPooled })).toBe(neonPooled);
    expect(() => resolveMigrationUrl({})).toThrow(
      'DATABASE_URL or DATABASE_URL_UNPOOLED is required to run migrations.',
    );
  });
});

describe('migration role guard', () => {
  it('matches the RAISE message in migration 005', async () => {
    const sql = await readFile(roleGuardedMigration, 'utf8');
    expect(sql).toContain(`RAISE EXCEPTION '${MIGRATION_ROLE_GUARD_MESSAGE}';`);
  });

  async function runWithMigrationError(migrationError: Error) {
    const directory = await mkdtemp(join(tmpdir(), 'aidtrace-migrations-'));
    await copyFile(roleGuardedMigration, join(directory, `${ROLE_GUARDED_VERSION}.sql`));
    const statements: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        statements.push(sql);
        if (sql !== 'BEGIN' && sql !== 'ROLLBACK') throw migrationError;
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      connect: vi.fn(async () => client),
    } as unknown as Pool;
    try {
      const error = await runMigrations(pool, { migrationDirectory: directory }).catch(
        (thrown: unknown) => thrown,
      );
      return { error, statements, client };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  it('explains the required login when the role guard rejects the connection', async () => {
    const guardError = Object.assign(new Error(MIGRATION_ROLE_GUARD_MESSAGE), { code: 'P0001' });

    const { error, statements, client } = await runWithMigrationError(guardError);

    expect(error).toBeInstanceOf(MigrationRoleError);
    const roleError = error as MigrationRoleError;
    expect(roleError.version).toBe(ROLE_GUARDED_VERSION);
    expect(roleError.cause).toBe(guardError);
    expect(roleError.message).toContain('aidtrace_migration');
    expect(roleError.message).toContain('DATABASE_URL_UNPOOLED');
    expect(roleError.message).toContain('docs/deployment.md');
    expect(roleError.message).not.toMatch(/postgres(ql)?:\/\//);
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(statements.some((sql) => sql.includes('INSERT INTO schema_migrations'))).toBe(false);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('passes other migration errors through unchanged', async () => {
    const otherError = Object.assign(
      new Error('Required PostgreSQL role aidtrace_runtime does not exist.'),
      { code: 'P0001' },
    );

    const { error } = await runWithMigrationError(otherError);

    expect(error).toBe(otherError);
  });
});

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('migration checksums', () => {
  const schema = 'aidtrace_migration_test_' + randomBytes(6).toString('hex');
  const connectionString = process.env.TEST_DATABASE_URL_UNPOOLED;
  let pool: Pool;
  let maintenance: Pool;

  beforeAll(async () => {
    maintenance = new Pool({ connectionString });
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({
      connectionString,
      options: `-c search_path=${schema}`,
      max: 1,
    });
  });

  afterAll(async () => {
    await pool?.end();
    await maintenance.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance.end();
  });

  async function withMigrationDirectory<T>(
    files: Record<string, string>,
    run: (directory: string) => Promise<T>,
  ): Promise<T> {
    const directory = await mkdtemp(join(tmpdir(), 'aidtrace-migrations-'));
    try {
      for (const [name, sql] of Object.entries(files)) {
        await writeFile(join(directory, name), sql, 'utf8');
      }
      return await run(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async function storedChecksum(version: string): Promise<string | null> {
    const result = await pool.query<{ checksum: string | null }>(
      'SELECT checksum FROM schema_migrations WHERE version = $1',
      [version],
    );
    return result.rows[0]?.checksum ?? null;
  }

  it('stores the SHA-256 checksum for a newly applied migration', async () => {
    const version = '911_checksum_probe';
    const file = version + '.sql';
    const sql = 'CREATE TABLE checksum_probe_911 (id INT);\n';

    await withMigrationDirectory({ [file]: sql }, async (directory) => {
      expect(await runMigrations(pool, { migrationDirectory: directory })).toEqual([version]);
      const contents = await readFile(join(directory, file), 'utf8');
      expect(await storedChecksum(version)).toBe(
        createHash('sha256').update(contents, 'utf8').digest('hex'),
      );
      expect(await storedChecksum(version)).toBe(migrationChecksum(contents));
    });
  });

  it('fails closed when an already-checksummed migration file changes', async () => {
    const version = '921_checksum_probe';
    const file = version + '.sql';
    const original = 'CREATE TABLE checksum_probe_921 (id INT);\n';
    const modified = 'CREATE TABLE checksum_probe_921 (id INT, changed TEXT);\n';
    const laterVersion = '922_checksum_probe_later';

    await withMigrationDirectory({ [file]: original }, async (directory) => {
      expect(await runMigrations(pool, { migrationDirectory: directory })).toEqual([version]);

      await writeFile(join(directory, file), modified, 'utf8');
      await writeFile(
        join(directory, laterVersion + '.sql'),
        'CREATE TABLE checksum_probe_later_922 (id INT);\n',
        'utf8',
      );

      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const error = await runMigrations(pool, { migrationDirectory: directory }).catch(
          (thrown: unknown) => thrown,
        );
        expect(error).toBeInstanceOf(MigrationChecksumError);
        expect((error as Error).message).toMatch(/changed after it was applied/);
        expect((error as Error).message).not.toContain('CREATE TABLE');
        const logged = [...log.mock.calls, ...errorLog.mock.calls].flat().join(' ');
        expect(logged).not.toContain('CREATE TABLE');
        expect(logged).not.toContain('changed TEXT');
      } finally {
        log.mockRestore();
        errorLog.mockRestore();
      }

      const later = await pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [
        laterVersion,
      ]);
      expect(later.rowCount).toBe(0);
      const marker = await pool.query<{ reg: string | null }>(
        "SELECT to_regclass('checksum_probe_later_922') AS reg",
      );
      expect(marker.rows[0].reg).toBeNull();
    });
  });

  it('is a no-op when migrations are unchanged', async () => {
    const version = '931_checksum_probe';
    const file = version + '.sql';

    await withMigrationDirectory(
      { [file]: 'CREATE TABLE checksum_probe_931 (id INT);\n' },
      async (directory) => {
        expect(await runMigrations(pool, { migrationDirectory: directory })).toEqual([version]);
        expect(await runMigrations(pool, { migrationDirectory: directory })).toEqual([]);
      },
    );
  });

  it('requires an explicit reviewed baseline for a null checksum', async () => {
    const version = '941_checksum_probe';
    const file = version + '.sql';
    const sql = 'CREATE TABLE checksum_probe_941 (id INT);\n';

    await withMigrationDirectory({ [file]: sql }, async (directory) => {
      expect(await runMigrations(pool, { migrationDirectory: directory })).toEqual([version]);
      await pool.query('UPDATE schema_migrations SET checksum = NULL WHERE version = $1', [
        version,
      ]);

      await expect(runMigrations(pool, { migrationDirectory: directory })).rejects.toThrow(
        /--baseline-checksums/,
      );
      expect(
        await runMigrations(pool, { migrationDirectory: directory, baselineChecksums: true }),
      ).toEqual([]);
      expect(await storedChecksum(version)).toBe(migrationChecksum(sql));
    });
  });
});

integration('migration role guard against PostgreSQL', () => {
  const schema = 'aidtrace_migration_role_test_' + randomBytes(6).toString('hex');
  let maintenance: Pool;
  let runtime: Pool;

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: process.env.TEST_DATABASE_URL_UNPOOLED });
    runtime = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    const role = await runtime.query<{ current_user: string }>('SELECT current_user');
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    await maintenance.query(
      `GRANT USAGE, CREATE ON SCHEMA ${schema} TO ${escapeIdentifier(role.rows[0].current_user)}`,
    );
  });

  afterAll(async () => {
    await runtime?.end();
    await maintenance.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance.end();
  });

  it('rejects migration 005 over the runtime login and explains the required role', async () => {
    const role = await runtime.query<{ current_user: string }>('SELECT current_user');
    expect(role.rows[0].current_user, 'TEST_DATABASE_URL must use the runtime login').not.toBe(
      'aidtrace_migration',
    );

    const directory = await mkdtemp(join(tmpdir(), 'aidtrace-migrations-'));
    try {
      await copyFile(roleGuardedMigration, join(directory, `${ROLE_GUARDED_VERSION}.sql`));
      const error = await runMigrations(runtime, { migrationDirectory: directory }).catch(
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(MigrationRoleError);
      expect((error as Error).message).toContain('DATABASE_URL_UNPOOLED');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    const recorded = await runtime.query('SELECT 1 FROM schema_migrations WHERE version = $1', [
      ROLE_GUARDED_VERSION,
    ]);
    expect(recorded.rowCount).toBe(0);
  });
});
