import './environment.js';
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';

// The latest migration version this build of the application was written against.
// Update this constant whenever a new migration is added so the readiness check
// rejects any deployment that has not yet applied the required schema changes.
export const REQUIRED_SCHEMA_VERSION = '007_verification_network_reference';

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error('DATABASE_URL is required.');
}

// Vercel Functions run on Fluid compute: many short-lived instances share the same database, so
// each instance keeps a small pool and releases idle clients quickly instead of holding them open.
const serverless = Boolean(process.env.VERCEL);

// statement_timeout and query_timeout bound individual statements, but not a client that ran BEGIN
// and then stalled between statements. PostgreSQL ends such a session after this much idle time
// inside a transaction, releasing its row locks; the next statement on that client fails instead
// of hanging. Only time spent idle inside an open transaction counts, not statement run time.
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 30_000;

export const pool = new Pool({
  connectionString,
  max: serverless ? 3 : 10,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: serverless ? 5_000 : 30_000,
  allowExitOnIdle: serverless,
  query_timeout: 20_000,
  statement_timeout: 15_000,
  idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
});

pool.on('error', (err) => {
  console.error(`Idle pool client error: ${err.message}`);
});

export function query<Row extends QueryResultRow = QueryResultRow>(
  text: string,
  values?: unknown[],
): Promise<QueryResult<Row>> {
  return pool.query<Row>(text, values);
}

/** Runs `work` in one transaction on the shared pool, or on `database` when one is passed. */
export async function withTransaction<T>(
  work: (client: PoolClient) => Promise<T>,
  database: Pool = pool,
): Promise<T> {
  const client = await database.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      // The server may already have ended the session (for example after
      // idle_in_transaction_session_timeout). Keep the original error and discard the client
      // instead of returning a dead connection to the pool.
      broken = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

// ---------------------------------------------------------------------------
// Schema-aware readiness check
// ---------------------------------------------------------------------------

export type ReadinessStatus =
  | { ready: true; version: string }
  | { ready: false; status: 'schema_outdated' | 'schema_missing' | 'db_unavailable'; version: string | null };

/**
 * Reports whether the application is ready to serve traffic.
 *
 * Ready means two things simultaneously:
 *   1. The database is reachable (a cheap query succeeds within the pool's
 *      statement_timeout).
 *   2. The latest applied migration version recorded in schema_migrations
 *      is at least REQUIRED_SCHEMA_VERSION (string comparison on the
 *      zero-padded numeric prefix keeps ordering correct).
 *
 * The response intentionally exposes only the latest applied migration
 * identifier — no connection strings, hostnames, passwords, or row data.
 *
 * Accepts an optional pool parameter so tests can inject a disposable pool
 * pointed at a temporary database without touching the global singleton.
 */
export async function checkReadiness(
  dbPool: Pick<Pool, 'query'> = pool,
): Promise<ReadinessStatus> {
  let latestVersion: string | null = null;

  try {
    const result = await dbPool.query<{ version: string }>(
      `SELECT version
       FROM schema_migrations
       ORDER BY version DESC
       LIMIT 1`,
    );
    latestVersion = result.rows[0]?.version ?? null;
  } catch {
    return { ready: false, status: 'db_unavailable', version: null };
  }

  if (latestVersion === null) {
    return { ready: false, status: 'schema_missing', version: null };
  }

  if (latestVersion < REQUIRED_SCHEMA_VERSION) {
    return { ready: false, status: 'schema_outdated', version: latestVersion };
  }

  return { ready: true, version: latestVersion };
}
