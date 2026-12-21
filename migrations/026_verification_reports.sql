-- Independent verification reports, versioned and append-only (issue #283).
-- A report records an independent reviewer's findings for an organization's programme,
-- separately from the delivery claim and never overwriting it. Reports reference an
-- active auditor assignment and a programme; corrections append new numbered versions
-- instead of changing earlier ones. Report states describe review outcomes and never
-- label an organization fraudulent.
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

CREATE TABLE verification_reports (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL,
  programme_id TEXT NOT NULL REFERENCES programmes(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  reviewer_wallet TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  submitted_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (reviewer_wallet <> organization_wallet)
);

CREATE INDEX verification_reports_programme_created_idx
  ON verification_reports (programme_id, created_at DESC, id DESC);
CREATE INDEX verification_reports_reviewer_created_idx
  ON verification_reports (reviewer_wallet, created_at DESC, id DESC);
CREATE INDEX verification_reports_assignment_idx
  ON verification_reports (assignment_id);

-- The header row is the immutable identity of a report. Nothing about it may change
-- after creation; every correction is a new numbered version.
CREATE FUNCTION verification_reports_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Verification report identity is append-only.' USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER verification_reports_append_only
BEFORE UPDATE OR DELETE ON verification_reports
FOR EACH ROW EXECUTE FUNCTION verification_reports_append_only();

-- A report may only reference an assignment that is active for this reviewer,
-- programme and organization. The assignment table is introduced by migration 029
-- (applied after this one), so PL/pgSQL defers resolution of its references until
-- the function is first executed, by which time the table exists.
CREATE FUNCTION verify_active_assignment() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM auditor_assignments AS a
    JOIN auditor_assignment_versions AS v ON v.assignment_id = a.id
    WHERE a.id = NEW.assignment_id
      AND a.reviewer_wallet = NEW.reviewer_wallet
      AND a.programme_id = NEW.programme_id
      AND a.organization_wallet = NEW.organization_wallet
      AND v.version = (
        SELECT MAX(version)
        FROM auditor_assignment_versions
        WHERE assignment_id = a.id
      )
      AND v.state = 'active'
  ) THEN
    RAISE EXCEPTION 'Report references an inactive or unknown assignment.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER verify_active_assignment
BEFORE INSERT ON verification_reports
FOR EACH ROW EXECUTE FUNCTION verify_active_assignment();

-- Every submission or correction appends a new numbered version; earlier versions
-- are never changed or removed. Version 1 is always the initial submission.
CREATE TABLE verification_report_versions (
  report_id TEXT NOT NULL REFERENCES verification_reports(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version >= 1),
  state TEXT NOT NULL CHECK (
    state IN ('submitted', 'under-review', 'accepted', 'rejected')
  ),
  changed_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  note TEXT CHECK (note IS NULL OR char_length(btrim(note)) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (report_id, version),
  CHECK ((version = 1) = (state = 'submitted'))
);

CREATE INDEX verification_report_versions_report_created_idx
  ON verification_report_versions (report_id, version DESC, created_at DESC);

CREATE FUNCTION verification_report_versions_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Verification report versions are append-only.' USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER verification_report_versions_append_only
BEFORE UPDATE OR DELETE ON verification_report_versions
FOR EACH ROW EXECUTE FUNCTION verification_report_versions_append_only();

REVOKE ALL PRIVILEGES ON TABLE verification_reports FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE verification_reports FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE verification_reports TO aidtrace_runtime;

REVOKE ALL PRIVILEGES ON TABLE verification_report_versions FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE verification_report_versions FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE verification_report_versions TO aidtrace_runtime;
