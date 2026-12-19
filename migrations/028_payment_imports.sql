-- Atomic payment CSV imports, keyed by organization and client retry key (issue #403).
DO $$
BEGIN
  IF current_user <> 'aidtrace_migration' THEN
    RAISE EXCEPTION 'Run this migration as aidtrace_migration.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aidtrace_runtime') THEN
    RAISE EXCEPTION 'Required PostgreSQL role aidtrace_runtime does not exist.';
  END IF;
END
$$;

CREATE TABLE payment_imports (
  id TEXT PRIMARY KEY,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
  idempotency_key TEXT NOT NULL CHECK (BTRIM(idempotency_key) <> ''),
  request_hash TEXT NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count > 0),
  record_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  result_json JSONB NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(wallet_address),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_wallet, idempotency_key)
);

CREATE INDEX payment_imports_organization_created_idx
  ON payment_imports (organization_wallet, created_at DESC, id DESC);

ALTER TABLE payment_imports OWNER TO aidtrace_migration;

REVOKE ALL PRIVILEGES ON TABLE payment_imports FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE payment_imports FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE payment_imports TO aidtrace_runtime;
