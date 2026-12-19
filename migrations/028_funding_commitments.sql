CREATE TABLE funding_commitments (
  id TEXT PRIMARY KEY,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
  committed_amount BIGINT NOT NULL CHECK (committed_amount >= 0),
  approved_amount BIGINT NOT NULL CHECK (approved_amount >= 0),
  allocated_amount BIGINT NOT NULL CHECK (allocated_amount >= 0),
  disbursed_amount BIGINT NOT NULL CHECK (disbursed_amount >= 0),
  version BIGINT NOT NULL CHECK (version >= 1),
  created_by TEXT NOT NULL REFERENCES users(wallet_address),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX funding_commitments_organization_created_idx
  ON funding_commitments (organization_wallet, created_at DESC, id DESC);

-- Append-only history of every state change to a funding commitment.
-- committed, approved, allocated, and disbursed amounts stay separate in every version.
CREATE TABLE funding_commitment_versions (
  id TEXT PRIMARY KEY,
  commitment_id TEXT NOT NULL REFERENCES funding_commitments(id),
  version BIGINT NOT NULL CHECK (version >= 1),
  actor_wallet TEXT NOT NULL REFERENCES users(wallet_address),
  amended_at TIMESTAMPTZ NOT NULL,
  changed_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT NOT NULL CHECK (BTRIM(reason) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX funding_commitment_versions_commitment_idx
  ON funding_commitment_versions (commitment_id, version);
CREATE INDEX funding_commitment_versions_actor_created_idx
  ON funding_commitment_versions (actor_wallet, created_at DESC, id DESC);
