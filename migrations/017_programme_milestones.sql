-- Programme milestones: funding-stage commitments are tracked separately from the
-- payments recorded in aid_records. A milestone belongs to exactly one programme;
-- committed, approved, allocated, and disbursed amounts are separate columns.
-- Amount corrections append to milestone_amount_history instead of overwriting.
-- No foreign key uses ON DELETE CASCADE, so deleting a programme or milestone
-- cannot cascade away history; PostgreSQL's default referential behavior blocks
-- deletion while referencing rows exist.

CREATE TABLE programmes (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE programmes OWNER TO aidtrace_migration;
REVOKE ALL PRIVILEGES ON TABLE programmes FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE programmes FROM aidtrace_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE programmes TO aidtrace_runtime;

CREATE TABLE milestones (
  id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES programmes(id) ON DELETE RESTRICT,
  description TEXT NOT NULL,
  due_date DATE NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('proposed', 'committed', 'approved', 'allocated', 'disbursed', 'completed')),
  committed_amount_stroops BIGINT NOT NULL DEFAULT 0 CHECK (committed_amount_stroops >= 0),
  approved_amount_stroops BIGINT NOT NULL DEFAULT 0 CHECK (approved_amount_stroops >= 0),
  allocated_amount_stroops BIGINT NOT NULL DEFAULT 0 CHECK (allocated_amount_stroops >= 0),
  disbursed_amount_stroops BIGINT NOT NULL DEFAULT 0 CHECK (disbursed_amount_stroops >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE milestones OWNER TO aidtrace_migration;
REVOKE ALL PRIVILEGES ON TABLE milestones FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE milestones FROM aidtrace_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE milestones TO aidtrace_runtime;

CREATE INDEX milestones_programme_state_idx ON milestones (programme_id, state);
CREATE INDEX milestones_due_date_idx ON milestones (due_date);

-- Append-only ledger of amount facts per milestone. Corrections insert a new row
-- rather than updating an existing one, so the funding history is preserved.
CREATE TABLE milestone_amount_history (
  id TEXT PRIMARY KEY,
  milestone_id TEXT NOT NULL REFERENCES milestones(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('committed', 'approved', 'allocated', 'disbursed')),
  amount_stroops BIGINT NOT NULL CHECK (amount_stroops >= 0),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  recorded_by TEXT NOT NULL REFERENCES users(wallet_address)
);

ALTER TABLE milestone_amount_history OWNER TO aidtrace_migration;
REVOKE ALL PRIVILEGES ON TABLE milestone_amount_history FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE milestone_amount_history FROM aidtrace_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE milestone_amount_history TO aidtrace_runtime;

CREATE INDEX milestone_amount_history_milestone_kind_idx ON milestone_amount_history (milestone_id, kind);
