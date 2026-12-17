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

CREATE TABLE record_corrections (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL REFERENCES aid_records(id) ON DELETE CASCADE,
  correction_number INTEGER NOT NULL,
  corrected_by TEXT NOT NULL REFERENCES users(wallet_address),
  corrected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reason TEXT NOT NULL,
  previous_values_json JSONB NOT NULL,
  new_values_json JSONB NOT NULL,
  fields_changed TEXT[] NOT NULL,
  CHECK (correction_number >= 1)
);
CREATE INDEX record_corrections_record_idx ON record_corrections (record_id, correction_number);
CREATE INDEX record_corrections_corrected_by_idx ON record_corrections (corrected_by);

ALTER TABLE record_corrections OWNER TO aidtrace_migration;
REVOKE ALL PRIVILEGES ON TABLE record_corrections FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE record_corrections FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE record_corrections TO aidtrace_runtime;
