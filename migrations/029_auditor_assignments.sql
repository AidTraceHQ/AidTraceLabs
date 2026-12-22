-- Independent reviewer assignments scoped to one programme (issue #278).
-- An assignment row names the programme, its organization and the reviewer, and never changes.
-- Every state change is a new numbered version, so earlier states stay readable. Neither table
-- accepts UPDATE or DELETE, and the application role may only read and append.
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
  programme_id TEXT NOT NULL,
  organization_wallet TEXT NOT NULL,
  reviewer_wallet TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  requested_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (programme_id, organization_wallet)
    REFERENCES programmes (id, organization_wallet)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CHECK (reviewer_wallet <> organization_wallet),
  CHECK (reviewer_wallet <> requested_by)
);
CREATE INDEX auditor_assignments_programme_created_idx
  ON auditor_assignments (programme_id, created_at DESC, id DESC);
CREATE INDEX auditor_assignments_reviewer_created_idx
  ON auditor_assignments (reviewer_wallet, created_at DESC, id DESC);
CREATE INDEX auditor_assignments_programme_reviewer_idx
  ON auditor_assignments (programme_id, reviewer_wallet);

-- Version 1 is always the request; later versions record acceptance, a decline or a revocation.
CREATE TABLE auditor_assignment_versions (
  assignment_id TEXT NOT NULL
    REFERENCES auditor_assignments(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version >= 1),
  state TEXT NOT NULL CHECK (state IN ('requested', 'active', 'declined', 'revoked')),
  changed_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  note TEXT CHECK (note IS NULL OR char_length(btrim(note)) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (assignment_id, version),
  CHECK ((version = 1) = (state = 'requested'))
);

CREATE FUNCTION auditor_assignments_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Auditor assignment history is append-only.' USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER auditor_assignments_append_only
BEFORE UPDATE OR DELETE ON auditor_assignments
FOR EACH ROW EXECUTE FUNCTION auditor_assignments_append_only();

CREATE TRIGGER auditor_assignment_versions_append_only
BEFORE UPDATE OR DELETE ON auditor_assignment_versions
FOR EACH ROW EXECUTE FUNCTION auditor_assignments_append_only();

REVOKE ALL PRIVILEGES ON TABLE auditor_assignments FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE auditor_assignments FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE auditor_assignments TO aidtrace_runtime;

REVOKE ALL PRIVILEGES ON TABLE auditor_assignment_versions FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE auditor_assignment_versions FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE auditor_assignment_versions TO aidtrace_runtime;
