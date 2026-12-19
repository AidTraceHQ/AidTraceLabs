import '../server/environment.js';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Pool, type PoolClient, type PoolConfig } from 'pg';

const migrationDirectory = fileURLToPath(new URL('../migrations/', import.meta.url));

const MIGRATION_SETUP_DOCS =
  'the "Migrations and administrator seed" section of docs/deployment.md';

export class MigrationTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationTargetError';
  }
}

type DatabaseTarget = { host: string; port: number; database: string };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

// The host, port and database pg would connect to; never the credentials. A Client resolves
// its connection parameters in the constructor and does not connect until connect() is called.
function databaseTarget(variable: string, connectionString: string): DatabaseTarget {
  let parameters: Client;
  try {
    parameters = new Client({ connectionString });
  } catch {
    // The parser error can echo part of the input, so report only the variable name.
    throw new MigrationTargetError(`${variable} is not a valid PostgreSQL connection string.`);
  }

  let host = parameters.host.toLowerCase().replace(/\.$/, '');
  if (LOOPBACK_HOSTS.has(host)) {
    host = 'localhost';
  }
  // Neon serves the pooled and direct endpoints of one branch as
  // ep-<id>-pooler.<region>.neon.tech and ep-<id>.<region>.neon.tech.
  if (host.endsWith('.neon.tech')) {
    host = host.replace(/^([^.]+)-pooler\./, '$1.');
  }
  return { host, port: parameters.port, database: parameters.database ?? '' };
}

export function assertSameMigrationTarget(migrationUrl: string, runtimeUrl: string): void {
  const migration = databaseTarget('DATABASE_URL_UNPOOLED', migrationUrl);
  const runtime = databaseTarget('DATABASE_URL', runtimeUrl);
  const differences = [
    migration.host !== runtime.host && 'host',
    migration.port !== runtime.port && 'port',
    migration.database !== runtime.database && 'database name',
  ].filter((difference): difference is string => Boolean(difference));
  if (differences.length === 0) return;

  throw new MigrationTargetError(
    'DATABASE_URL_UNPOOLED and DATABASE_URL point at different databases ' +
      `(different ${differences.join(', ')}). Migrations would change a database the API does ` +
      'not use. Point both at the same database: DATABASE_URL_UNPOOLED with the ' +
      'aidtrace_migration login and DATABASE_URL with the aidtrace_runtime login. The pooled ' +
      `and direct endpoints of the same Neon branch are accepted. See ${MIGRATION_SETUP_DOCS}.`,
  );
}

export function resolveMigrationUrl(environment: NodeJS.ProcessEnv = process.env): string {
  const migrationUrl = environment.DATABASE_URL_UNPOOLED;
  const runtimeUrl = environment.DATABASE_URL;
  if (migrationUrl && runtimeUrl) {
    assertSameMigrationTarget(migrationUrl, runtimeUrl);
  }
  const url = migrationUrl || runtimeUrl;
  if (!url) {
    throw new Error('DATABASE_URL or DATABASE_URL_UNPOOLED is required to run migrations.');
  }
  return url;
}

// Raised by the role guard in migrations/005_audit_events_append_only.sql. Applied migrations
// are checksummed and must not be edited, so the explanation is added here instead.
export const MIGRATION_ROLE_GUARD_MESSAGE = 'Run this migration as aidtrace_migration.';

export class MigrationRoleError extends Error {
  constructor(
    readonly version: string,
    options?: ErrorOptions,
  ) {
    super(
      `Migration ${version} must be applied by the aidtrace_migration role, but the migration ` +
        'connection uses a different role. Migrations connect with DATABASE_URL_UNPOOLED ' +
        '(DATABASE_URL is used only when DATABASE_URL_UNPOOLED is unset); set ' +
        'DATABASE_URL_UNPOOLED to the aidtrace_migration login. Do not give the runtime role ' +
        `migration privileges. See ${MIGRATION_SETUP_DOCS}.`,
      options,
    );
    this.name = 'MigrationRoleError';
  }
}

function isMigrationRoleGuardError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === 'P0001' &&
    error.message === MIGRATION_ROLE_GUARD_MESSAGE
  );
}

// Bounds a migration that would otherwise wait on a lock or a stalled connection forever.
// Mirrors the runtime (server/db.ts) and seed (scripts/seed-admin.ts) pools.
export const MIGRATION_TIMEOUT_MS = 10_000;

type MigrationPoolFactory = (config: PoolConfig) => Pool;

export function createMigrationPool(
  databaseUrl: string,
  createPool: MigrationPoolFactory = (config) => new Pool(config),
): Pool {
  return createPool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: MIGRATION_TIMEOUT_MS,
    query_timeout: MIGRATION_TIMEOUT_MS,
    statement_timeout: MIGRATION_TIMEOUT_MS,
  });
}

export function migrationChecksum(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

export class MigrationChecksumError extends Error {
  constructor(
    readonly version: string,
    message: string,
  ) {
    super(message);
    this.name = 'MigrationChecksumError';
  }
}

export type MigrationOptions = {
  migrationDirectory?: string;
  baselineChecksums?: boolean;
};

async function withTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

type DuplicateHash = {
  id: string;
  network: string;
  tx_hash: string;
  duplicate_count: string;
};

export class DuplicateTransactionHashesError extends Error {
  constructor(readonly duplicates: DuplicateHash[]) {
    super('Resolve the reported duplicate aid records before applying the unique-hash migration.');
    this.name = 'DuplicateTransactionHashesError';
  }
}

export async function applyUniqueNetworkTxHashMigration(
  client: Pick<import('pg').PoolClient, 'query'>,
) {
  const duplicates = await client.query<DuplicateHash>(`
    SELECT id, network, tx_hash, duplicate_count
    FROM (
      SELECT id, network, tx_hash,
             COUNT(*) OVER (PARTITION BY network, LOWER(tx_hash)) AS duplicate_count
      FROM aid_records
      WHERE tx_hash IS NOT NULL AND BTRIM(tx_hash) <> ''
    ) duplicate_records
    WHERE duplicate_count > 1
    ORDER BY network, LOWER(tx_hash), id
  `);
  if (duplicates.rowCount) {
    throw new DuplicateTransactionHashesError(duplicates.rows);
  }
  await client.query(
    await readFile(join(migrationDirectory, '002_unique_network_tx_hash.sql'), 'utf8'),
  );
}

export async function runMigrations(pool: Pool, options: MigrationOptions = {}): Promise<string[]> {
  const directory = options.migrationDirectory ?? migrationDirectory;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      checksum TEXT
    )
  `);
  await pool.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT');

  const files = (await readdir(directory))
    .filter((file) => /^\d{3}_[a-z0-9_]+\.sql$/.test(file))
    .sort();

  const appliedRows = await pool.query<{ version: string; checksum: string | null }>(
    'SELECT version, checksum FROM schema_migrations',
  );
  const applied = new Map(appliedRows.rows.map((row) => [row.version, row.checksum]));

  const pending: { version: string; sql: string; checksum: string }[] = [];
  const baselines: { version: string; checksum: string }[] = [];
  for (const file of files) {
    const version = file.slice(0, file.length - '.sql'.length);
    const sql = await readFile(join(directory, file), 'utf8');
    const checksum = migrationChecksum(sql);
    if (!applied.has(version)) {
      pending.push({ version, sql, checksum });
      continue;
    }

    const stored = applied.get(version);
    if (stored === null) {
      if (!options.baselineChecksums) {
        throw new MigrationChecksumError(
          version,
          `Migration ${version} has no recorded checksum. Review the file, then run ` +
            '`npm run db:migrate -- --baseline-checksums` to record reviewed baselines.',
        );
      }
      baselines.push({ version, checksum });
      continue;
    }
    if (stored !== checksum) {
      throw new MigrationChecksumError(
        version,
        `Migration ${version} changed after it was applied. ` +
          `Expected checksum ${stored}, found ${checksum}. ` +
          'Restore the file or add a new migration instead of editing it.',
      );
    }
  }

  // Verify every applied checksum before writing baselines or applying anything, so a
  // mismatch fails closed without partially migrating the database.
  for (const baseline of baselines) {
    await pool.query('UPDATE schema_migrations SET checksum = $2 WHERE version = $1', [
      baseline.version,
      baseline.checksum,
    ]);
    console.log(`Recorded reviewed baseline checksum for migration ${baseline.version}.`);
  }

  const appliedNow: string[] = [];
  for (const migration of pending) {
    try {
      await withTransaction(pool, async (client) => {
        if (migration.version === '002_unique_network_tx_hash') {
          await applyUniqueNetworkTxHashMigration(client);
        } else {
          await client.query(migration.sql);
        }
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [
          migration.version,
          migration.checksum,
        ]);
      });
    } catch (error) {
      if (error instanceof DuplicateTransactionHashesError) {
        console.error(
          'Migration 002 aborted: duplicate network/transaction hashes require resolution:',
        );
        console.error(JSON.stringify(error.duplicates, null, 2));
      }
      if (isMigrationRoleGuardError(error)) {
        throw new MigrationRoleError(migration.version, { cause: error });
      }
      throw error;
    }
    console.log(`Applied migration ${migration.version}.`);
    appliedNow.push(migration.version);
  }
  return appliedNow;
}

export async function migrate(options: MigrationOptions = {}): Promise<string[]> {
  const pool = createMigrationPool(resolveMigrationUrl());
  try {
    return await runMigrations(pool, options);
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  migrate({ baselineChecksums: process.argv.includes('--baseline-checksums') }).catch((error) => {
    console.error('Database migration failed:', error);
    process.exitCode = 1;
  });
}
