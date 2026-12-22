-- Migration 030 follows 018, which creates programmes.
-- This minimal commitments table is a fallback until the commitments migration from PR #455 / issue #314 is merged.
-- Commitment amounts and amendment history remain in issue #314's tables.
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

CREATE TABLE IF NOT EXISTS funding_commitments (
  id TEXT PRIMARY KEY,
  implementer_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
  state TEXT NOT NULL CHECK (state IN ('committed', 'approved', 'allocated', 'disbursed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS funding_commitments_id_implementer_uidx
  ON funding_commitments (id, implementer_wallet);

ALTER TABLE programmes
  ADD COLUMN objective TEXT,
  ADD COLUMN status TEXT NOT NULL DEFAULT 'draft',
  ADD COLUMN start_date DATE,
  ADD COLUMN end_date DATE,
  ADD COLUMN commitment_id TEXT;

ALTER TABLE programmes
  ADD CONSTRAINT programmes_status_check
    CHECK (status IN ('draft', 'active', 'suspended', 'completed', 'cancelled')),
  ADD CONSTRAINT programmes_objective_check
    CHECK (objective IS NULL OR BTRIM(objective) <> ''),
  ADD CONSTRAINT programmes_date_range_check
    CHECK (start_date IS NULL OR end_date IS NULL OR end_date >= start_date),
  ADD CONSTRAINT programmes_required_fields_check
    CHECK (
      status = 'draft'
      OR (objective IS NOT NULL AND start_date IS NOT NULL AND end_date IS NOT NULL AND commitment_id IS NOT NULL)
    ),
  ADD CONSTRAINT programmes_commitment_organization_fk
    FOREIGN KEY (commitment_id, organization_wallet)
    REFERENCES funding_commitments (id, implementer_wallet);

CREATE FUNCTION programmes_authorize_commitment() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  commitment_state TEXT;
BEGIN
  IF NEW.commitment_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT state INTO commitment_state
  FROM funding_commitments
  WHERE id = NEW.commitment_id;

  IF FOUND THEN
    -- Commitment states allowed for programme linkage are defined here.
    IF commitment_state NOT IN ('approved', 'allocated', 'disbursed') THEN
      RAISE EXCEPTION 'Programme commitment must be approved, allocated, or disbursed.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER programmes_authorize_commitment
BEFORE INSERT OR UPDATE OF commitment_id ON programmes
FOR EACH ROW EXECUTE FUNCTION programmes_authorize_commitment();

CREATE TABLE programme_history (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  programme_id TEXT NOT NULL REFERENCES programmes(id),
  previous_name TEXT,
  previous_objective TEXT,
  previous_status TEXT,
  previous_start_date DATE,
  previous_end_date DATE,
  previous_commitment_id TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE FUNCTION programmes_record_history() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO programme_history (
    programme_id,
    previous_name,
    previous_objective,
    previous_status,
    previous_start_date,
    previous_end_date,
    previous_commitment_id
  ) VALUES (
    OLD.id,
    OLD.name,
    OLD.objective,
    OLD.status,
    OLD.start_date,
    OLD.end_date,
    OLD.commitment_id
  );
  RETURN NEW;
END
$$;

CREATE TRIGGER programmes_record_history
AFTER UPDATE ON programmes
FOR EACH ROW
WHEN (
  OLD.name IS DISTINCT FROM NEW.name
  OR OLD.objective IS DISTINCT FROM NEW.objective
  OR OLD.status IS DISTINCT FROM NEW.status
  OR OLD.start_date IS DISTINCT FROM NEW.start_date
  OR OLD.end_date IS DISTINCT FROM NEW.end_date
  OR OLD.commitment_id IS DISTINCT FROM NEW.commitment_id
)
EXECUTE FUNCTION programmes_record_history();

CREATE FUNCTION programme_history_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Programme history is append-only.' USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER programme_history_append_only
BEFORE UPDATE OR DELETE ON programme_history
FOR EACH ROW EXECUTE FUNCTION programme_history_append_only();

GRANT SELECT ON TABLE funding_commitments TO aidtrace_runtime;

REVOKE ALL PRIVILEGES ON TABLE programme_history FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE programme_history FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE programme_history TO aidtrace_runtime;
