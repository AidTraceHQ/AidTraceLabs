import type { QueryResult, QueryResultRow } from 'pg';

export type Queryable = {
  query<Row extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<Row>>;
};

// Every migration the running code depends on. tests/startup.test.ts asserts this list matches
// the files in migrations/, so adding a migration without listing it here fails the test suite.
export const REQUIRED_MIGRATIONS: readonly string[] = [
  '001_initial_schema',
  '002_unique_network_tx_hash',
  '003_scheduled_reverification_claims',
  '003_verification_memo',
  '003_wallet_roles_updated_index',
  '004_record_version',
  '005_audit_events_append_only',
  '005_record_pagination_indexes',
  '006_schema_migration_checksums',
  '007_verification_network_reference',
  '008_organization_memberships',
  '018_disbursement_batches',
  '027_disputes',
];

export class MissingMigrationsError extends Error {
  constructor(readonly missing: string[]) {
    super(
      `Required database migrations are not applied: ${missing.join(', ')}. ` +
        'Run `npm run db:migrate` with the migration credentials, then restart the API. ' +
        'The API does not apply migrations automatically.',
    );
    this.name = 'MissingMigrationsError';
  }
}

const UNDEFINED_TABLE = '42P01';

export async function findMissingMigrations(
  db: Queryable,
  required: readonly string[] = REQUIRED_MIGRATIONS,
): Promise<string[]> {
  let applied: Set<string>;
  try {
    const result = await db.query<{ version: string }>('SELECT version FROM schema_migrations');
    applied = new Set(result.rows.map((row) => row.version));
  } catch (error) {
    // A database that was never migrated has no schema_migrations table: everything is missing.
    if ((error as { code?: string } | null)?.code !== UNDEFINED_TABLE) throw error;
    applied = new Set();
  }
  return required.filter((version) => !applied.has(version));
}

/** Throws MissingMigrationsError naming every unapplied migration. Never applies migrations. */
export async function assertRequiredMigrationsApplied(
  db: Queryable,
  required: readonly string[] = REQUIRED_MIGRATIONS,
): Promise<void> {
  const missing = await findMissingMigrations(db, required);
  if (missing.length > 0) throw new MissingMigrationsError(missing);
}
