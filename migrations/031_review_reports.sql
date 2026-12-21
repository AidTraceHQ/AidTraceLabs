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

ALTER TABLE auditor_assignments
  ADD CONSTRAINT auditor_assignments_id_reviewer_unique UNIQUE (id, reviewer_wallet);

CREATE TABLE review_reports (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL,
  author_wallet TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, author_wallet),
  FOREIGN KEY (assignment_id, author_wallet)
    REFERENCES auditor_assignments (id, reviewer_wallet)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE FUNCTION review_reports_require_active_assignment() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM auditor_assignment_versions version
      WHERE version.assignment_id = NEW.assignment_id
        AND version.version = (
          SELECT MAX(latest.version)
            FROM auditor_assignment_versions latest
            WHERE latest.assignment_id = NEW.assignment_id
        )
        AND version.state = 'active'
  ) THEN
    RAISE EXCEPTION 'Only an actively assigned reviewer can author a report.'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER review_reports_require_active_assignment
BEFORE INSERT ON review_reports
FOR EACH ROW EXECUTE FUNCTION review_reports_require_active_assignment();

CREATE FUNCTION review_reports_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Review report authorship is immutable.'
    USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER review_reports_append_only
BEFORE UPDATE OR DELETE ON review_reports
FOR EACH ROW EXECUTE FUNCTION review_reports_append_only();

CREATE TABLE review_report_versions (
  report_id TEXT NOT NULL,
  author_wallet TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  state TEXT NOT NULL CHECK (state IN ('submitted', 'corrected')),
  body TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 20000),
  correction_reason TEXT CHECK (
    correction_reason IS NULL OR char_length(btrim(correction_reason)) BETWEEN 1 AND 1000
  ),
  changed_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (report_id, version),
  FOREIGN KEY (report_id, author_wallet)
    REFERENCES review_reports (id, author_wallet)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CHECK (
    (version = 1 AND state = 'submitted' AND correction_reason IS NULL)
    OR (version > 1 AND state = 'corrected' AND correction_reason IS NOT NULL)
  )
);

CREATE FUNCTION review_report_versions_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  report_author TEXT;
  previous_version INTEGER;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Review report versions are append-only.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('review-report:' || NEW.report_id));

  SELECT author_wallet INTO report_author
    FROM review_reports
    WHERE id = NEW.report_id;

  IF report_author IS NULL OR NEW.changed_by <> report_author THEN
    RAISE EXCEPTION 'Only the report author can submit or correct a report.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT MAX(version) INTO previous_version
    FROM review_report_versions
    WHERE report_id = NEW.report_id;

  IF NEW.version <> COALESCE(previous_version, 0) + 1 THEN
    RAISE EXCEPTION 'Review report versions must be appended sequentially.'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$$;

CREATE FUNCTION review_report_versions_audit_insert() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO audit_events (
    id, action, actor_wallet, subject_wallet, summary, metadata_json
  ) VALUES (
    md5('review-report:' || NEW.report_id || ':' || NEW.version::text),
    'review_report_version_added',
    NEW.changed_by,
    NEW.author_wallet,
    'Added version ' || NEW.version::text || ' to a private review report.',
    jsonb_build_object('reportId', NEW.report_id, 'version', NEW.version, 'state', NEW.state)
  );
  RETURN NEW;
END
$$;

CREATE TRIGGER review_report_versions_append_only
BEFORE INSERT OR UPDATE OR DELETE ON review_report_versions
FOR EACH ROW EXECUTE FUNCTION review_report_versions_append_only();

CREATE TRIGGER review_report_versions_audit_insert
AFTER INSERT ON review_report_versions
FOR EACH ROW EXECUTE FUNCTION review_report_versions_audit_insert();

CREATE INDEX review_reports_assignment_idx ON review_reports (assignment_id, created_at DESC);
CREATE INDEX review_report_versions_author_idx
  ON review_report_versions (author_wallet, created_at DESC);

ALTER TABLE review_reports OWNER TO aidtrace_migration;
ALTER TABLE review_report_versions OWNER TO aidtrace_migration;

REVOKE ALL PRIVILEGES ON TABLE review_reports FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE review_reports FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE review_reports TO aidtrace_runtime;

REVOKE ALL PRIVILEGES ON TABLE review_report_versions FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE review_report_versions FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE review_report_versions TO aidtrace_runtime;
