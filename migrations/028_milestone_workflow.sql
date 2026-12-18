-- Milestone workflow: planned, reported and reviewed deliverables are separate, reviewable facts.
-- A milestone keeps its current state for fast reads, but every state change and every funding
-- amendment is appended to a history table that the runtime role can only read and insert into.
-- Reported completion is a claim by the organization; only an independent reviewer moves a
-- milestone to `verified`. Funding amounts (committed, approved, allocated, disbursed) are stored
-- as separate columns on each amendment, never collapsed into a single figure, and are distinct
-- from the on-chain payments recorded in `aid_records`.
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

CREATE TABLE milestones (
  id TEXT PRIMARY KEY,
  organization_wallet TEXT NOT NULL
    REFERENCES organizations(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  asset_code TEXT NOT NULL CHECK (asset_code ~ '^[A-Za-z0-9]{1,12}$'),
  state TEXT NOT NULL DEFAULT 'planned' CHECK (
    state IN ('planned', 'in-progress', 'reported', 'under-review', 'verified', 'rejected', 'cancelled')
  ),
  created_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX milestones_organization_created_idx
  ON milestones (organization_wallet, created_at DESC, id DESC);

CREATE TABLE milestone_state_changes (
  id TEXT PRIMARY KEY,
  milestone_id TEXT NOT NULL REFERENCES milestones(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  from_state TEXT CHECK (
    from_state IS NULL
    OR from_state IN ('planned', 'in-progress', 'reported', 'under-review', 'verified', 'rejected', 'cancelled')
  ),
  to_state TEXT NOT NULL CHECK (
    to_state IN ('planned', 'in-progress', 'reported', 'under-review', 'verified', 'rejected', 'cancelled')
  ),
  actor_wallet TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  actor_capacity TEXT NOT NULL CHECK (actor_capacity IN ('organization', 'reviewer')),
  note TEXT CHECK (note IS NULL OR char_length(btrim(note)) BETWEEN 1 AND 1000),
  changed_at TIMESTAMPTZ NOT NULL,
  UNIQUE (milestone_id, sequence),
  CHECK (from_state IS DISTINCT FROM to_state),
  CHECK ((sequence = 1) = (from_state IS NULL))
);

CREATE TABLE milestone_funding_amendments (
  id TEXT PRIMARY KEY,
  milestone_id TEXT NOT NULL REFERENCES milestones(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version >= 1),
  actor_wallet TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  committed_stroops BIGINT CHECK (committed_stroops >= 0),
  approved_stroops BIGINT CHECK (approved_stroops >= 0),
  allocated_stroops BIGINT CHECK (allocated_stroops >= 0),
  disbursed_stroops BIGINT CHECK (disbursed_stroops >= 0),
  amended_at TIMESTAMPTZ NOT NULL,
  UNIQUE (milestone_id, version),
  -- The first version records every stage; later versions record only the stages they change.
  CHECK (
    version > 1
    OR (committed_stroops IS NOT NULL AND approved_stroops IS NOT NULL
        AND allocated_stroops IS NOT NULL AND disbursed_stroops IS NOT NULL)
  ),
  CHECK (num_nonnulls(committed_stroops, approved_stroops, allocated_stroops, disbursed_stroops) >= 1)
);

REVOKE ALL PRIVILEGES ON TABLE milestones FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE milestones FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE milestones TO aidtrace_runtime;
GRANT UPDATE (state, updated_at) ON TABLE milestones TO aidtrace_runtime;

REVOKE ALL PRIVILEGES ON TABLE milestone_state_changes FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE milestone_state_changes FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE milestone_state_changes TO aidtrace_runtime;

REVOKE ALL PRIVILEGES ON TABLE milestone_funding_amendments FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE milestone_funding_amendments FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE milestone_funding_amendments TO aidtrace_runtime;
