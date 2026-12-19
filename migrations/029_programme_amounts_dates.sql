ALTER TABLE programmes
  ADD COLUMN start_date DATE,
  ADD COLUMN end_date DATE,
  ADD COLUMN committed_amount BIGINT NOT NULL DEFAULT 0 CHECK (committed_amount >= 0),
  ADD COLUMN approved_amount BIGINT NOT NULL DEFAULT 0 CHECK (approved_amount >= 0),
  ADD COLUMN allocated_amount BIGINT NOT NULL DEFAULT 0 CHECK (allocated_amount >= 0),
  ADD COLUMN disbursed_amount BIGINT NOT NULL DEFAULT 0 CHECK (disbursed_amount >= 0),
  ADD COLUMN version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1);

-- Append-only history of every state change to a programme.
-- Committed, approved, allocated, and disbursed amounts stay separate in every version.
CREATE TABLE programme_versions (
  id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES programmes(id),
  version BIGINT NOT NULL CHECK (version >= 1),
  actor_wallet TEXT NOT NULL REFERENCES users(wallet_address),
  amended_at TIMESTAMPTZ NOT NULL,
  changed_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT NOT NULL CHECK (BTRIM(reason) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX programme_versions_programme_idx
  ON programme_versions (programme_id, version);
CREATE INDEX programme_versions_actor_created_idx
  ON programme_versions (actor_wallet, created_at DESC, id DESC);
