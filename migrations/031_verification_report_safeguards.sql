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

CREATE FUNCTION verification_reports_require_reviewer_author() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.submitted_by IS DISTINCT FROM NEW.reviewer_wallet THEN
    RAISE EXCEPTION 'Only the assigned reviewer can author a verification report.'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER verification_reports_require_reviewer_author
BEFORE INSERT ON verification_reports
FOR EACH ROW EXECUTE FUNCTION verification_reports_require_reviewer_author();

CREATE FUNCTION verification_report_versions_append_sequential() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  report_reviewer TEXT;
  report_submitter TEXT;
  previous_version INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('verification-report:' || NEW.report_id));

  SELECT reviewer_wallet, submitted_by
    INTO report_reviewer, report_submitter
    FROM verification_reports
    WHERE id = NEW.report_id;

  IF NEW.changed_by IS DISTINCT FROM report_reviewer
    OR NEW.changed_by IS DISTINCT FROM report_submitter THEN
    RAISE EXCEPTION 'Only the report author can submit or correct a verification report.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT MAX(version)
    INTO previous_version
    FROM verification_report_versions
    WHERE report_id = NEW.report_id;

  IF NEW.version <> COALESCE(previous_version, 0) + 1 THEN
    RAISE EXCEPTION 'Verification report versions must be appended sequentially.'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$$;

CREATE FUNCTION verification_report_versions_audit_insert() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO audit_events (
    id, action, actor_wallet, subject_wallet, summary, metadata_json
  ) VALUES (
    md5('verification-report:' || NEW.report_id || ':' || NEW.version::text),
    'verification_report_version_added',
    NEW.changed_by,
    NEW.changed_by,
    'Added a version to an independent verification report.',
    jsonb_build_object('reportId', NEW.report_id, 'version', NEW.version, 'state', NEW.state)
  );
  RETURN NEW;
END
$$;

CREATE TRIGGER verification_report_versions_append_sequential
BEFORE INSERT ON verification_report_versions
FOR EACH ROW EXECUTE FUNCTION verification_report_versions_append_sequential();

CREATE TRIGGER verification_report_versions_audit_insert
AFTER INSERT ON verification_report_versions
FOR EACH ROW EXECUTE FUNCTION verification_report_versions_audit_insert();
