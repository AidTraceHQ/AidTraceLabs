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

CREATE TABLE auditor_assignments (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL REFERENCES aid_records(id) ON DELETE CASCADE,
  auditor_wallet TEXT NOT NULL REFERENCES users(wallet_address),
  assigned_by TEXT NOT NULL REFERENCES users(wallet_address),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  declared_at TIMESTAMPTZ,
  conflict_declared BOOLEAN NOT NULL DEFAULT FALSE,
  conflict_summary TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  CHECK (conflict_declared = FALSE OR (conflict_declared = TRUE AND conflict_summary IS NOT NULL AND conflict_summary <> ''))
);
CREATE INDEX auditor_assignments_record_idx ON auditor_assignments (record_id);
CREATE INDEX auditor_assignments_auditor_idx ON auditor_assignments (auditor_wallet);
CREATE INDEX auditor_assignments_assigned_idx ON auditor_assignments (assigned_at DESC);

ALTER TABLE auditor_assignments OWNER TO aidtrace_migration;
REVOKE ALL PRIVILEGES ON TABLE auditor_assignments FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE auditor_assignments FROM aidtrace_runtime;
GRANT SELECT, INSERT, UPDATE ON TABLE auditor_assignments TO aidtrace_runtime;

CREATE TABLE auditor_assignment_versions (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES auditor_assignments(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  conflict_declared BOOLEAN NOT NULL,
  conflict_summary TEXT,
  changed_by TEXT NOT NULL REFERENCES users(wallet_address),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX auditor_assignment_versions_assignment_idx ON auditor_assignment_versions (assignment_id, version);

ALTER TABLE auditor_assignment_versions OWNER TO aidtrace_migration;
REVOKE ALL PRIVILEGES ON TABLE auditor_assignment_versions FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE auditor_assignment_versions FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE auditor_assignment_versions TO aidtrace_runtime;
