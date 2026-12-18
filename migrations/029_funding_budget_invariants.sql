-- Budget invariants for milestone funding (see server/funding-commitment-history.ts).
-- Each funding stage stays a separate figure, but is capped by the stage before it once a new
-- version is applied: approved <= committed, allocated <= approved, disbursed <= allocated.
-- Versions must also be appended in order, so a correction is always a new, later version.
DO $$
BEGIN
  IF current_user <> 'aidtrace_migration' THEN
    RAISE EXCEPTION 'Run this migration as aidtrace_migration.';
  END IF;
END
$$;

CREATE FUNCTION milestone_funding_enforce_budget() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  latest_version INTEGER;
  committed BIGINT;
  approved BIGINT;
  allocated BIGINT;
  disbursed BIGINT;
BEGIN
  -- Serialize amendments to one milestone so each insert sees the versions before it.
  PERFORM 1 FROM milestones WHERE id = NEW.milestone_id FOR UPDATE;

  SELECT COALESCE(MAX(version), 0) INTO latest_version
  FROM milestone_funding_amendments
  WHERE milestone_id = NEW.milestone_id;
  IF NEW.version <> latest_version + 1 THEN
    RAISE EXCEPTION 'Funding version % must follow version %.', NEW.version, latest_version
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT
    (SELECT a.committed_stroops FROM milestone_funding_amendments a
      WHERE a.milestone_id = NEW.milestone_id AND a.committed_stroops IS NOT NULL
      ORDER BY a.version DESC LIMIT 1),
    (SELECT a.approved_stroops FROM milestone_funding_amendments a
      WHERE a.milestone_id = NEW.milestone_id AND a.approved_stroops IS NOT NULL
      ORDER BY a.version DESC LIMIT 1),
    (SELECT a.allocated_stroops FROM milestone_funding_amendments a
      WHERE a.milestone_id = NEW.milestone_id AND a.allocated_stroops IS NOT NULL
      ORDER BY a.version DESC LIMIT 1),
    (SELECT a.disbursed_stroops FROM milestone_funding_amendments a
      WHERE a.milestone_id = NEW.milestone_id AND a.disbursed_stroops IS NOT NULL
      ORDER BY a.version DESC LIMIT 1)
  INTO committed, approved, allocated, disbursed;

  committed := COALESCE(NEW.committed_stroops, committed);
  approved := COALESCE(NEW.approved_stroops, approved);
  allocated := COALESCE(NEW.allocated_stroops, allocated);
  disbursed := COALESCE(NEW.disbursed_stroops, disbursed);

  IF approved > committed THEN
    RAISE EXCEPTION 'Approved amount exceeds the committed amount.' USING ERRCODE = 'check_violation';
  END IF;
  IF allocated > approved THEN
    RAISE EXCEPTION 'Allocated amount exceeds the approved budget.' USING ERRCODE = 'check_violation';
  END IF;
  IF disbursed > allocated THEN
    RAISE EXCEPTION 'Disbursed amount exceeds the allocated amount.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER milestone_funding_enforce_budget
BEFORE INSERT ON milestone_funding_amendments
FOR EACH ROW EXECUTE FUNCTION milestone_funding_enforce_budget();
