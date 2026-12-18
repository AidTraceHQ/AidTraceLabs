-- Disputes challenge a recorded claim without changing it (issue #284). A dispute points at
-- the aid record it challenges, keeps the reason it was opened with, and tracks its own state.
-- The original record is never deleted or overwritten, and no state is set automatically.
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

CREATE TABLE disputes (
  id TEXT PRIMARY KEY,
  aid_record_id TEXT NOT NULL REFERENCES aid_records(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  claim_type TEXT NOT NULL CHECK (claim_type IN ('payment', 'delivery', 'evidence')),
  opened_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 2000),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'under-review', 'resolved', 'dismissed')),
  state_note TEXT CHECK (state_note IS NULL OR char_length(btrim(state_note)) BETWEEN 1 AND 2000),
  state_changed_by TEXT REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  state_changed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (state = 'open' AND state_changed_by IS NULL AND state_changed_at IS NULL)
    OR (state <> 'open' AND state_changed_by IS NOT NULL AND state_changed_at IS NOT NULL)
  )
);
CREATE INDEX disputes_record_created_idx ON disputes (aid_record_id, created_at DESC, id DESC);
CREATE INDEX disputes_state_created_idx ON disputes (state, created_at DESC, id DESC);

-- Only the state fields may change after a dispute is opened. The reference, the claim type,
-- the opening actor, the reason and the creation time stay as they were, and a dispute is
-- never deleted.
CREATE FUNCTION disputes_protect_original() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Disputes cannot be deleted.' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.aid_record_id IS DISTINCT FROM OLD.aid_record_id
    OR NEW.claim_type IS DISTINCT FROM OLD.claim_type
    OR NEW.opened_by IS DISTINCT FROM OLD.opened_by
    OR NEW.reason IS DISTINCT FROM OLD.reason
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'The original dispute cannot be changed.' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER disputes_protect_original
BEFORE UPDATE OR DELETE ON disputes
FOR EACH ROW EXECUTE FUNCTION disputes_protect_original();

REVOKE ALL PRIVILEGES ON TABLE disputes FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE disputes FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE disputes TO aidtrace_runtime;
GRANT UPDATE (state, state_note, state_changed_by, state_changed_at, updated_at)
  ON TABLE disputes TO aidtrace_runtime;
