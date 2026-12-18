-- Funding commitment schema
-- Records promises separately from disbursements to maintain distinct funding stages

CREATE TABLE funding_commitments (
  id TEXT PRIMARY KEY,
  donor_wallet TEXT NOT NULL REFERENCES users(wallet_address),
  implementer_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
  amount_stroops BIGINT NOT NULL CHECK (amount_stroops > 0),
  asset_code TEXT NOT NULL,
  asset_issuer TEXT,
  purpose TEXT NOT NULL,
  commitment_date DATE NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('committed', 'approved', 'allocated', 'disbursed')),
  created_by TEXT NOT NULL REFERENCES users(wallet_address),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX funding_commitments_donor_idx ON funding_commitments (donor_wallet, created_at DESC, id DESC);
CREATE INDEX funding_commitments_implementer_idx ON funding_commitments (implementer_wallet, created_at DESC, id DESC);
CREATE INDEX funding_commitments_state_idx ON funding_commitments (state, created_at DESC, id DESC);
CREATE INDEX funding_commitments_created_idx ON funding_commitments (created_at DESC, id DESC);

-- History tracking: each state change creates an audit entry
CREATE TABLE funding_commitment_history (
  id TEXT PRIMARY KEY,
  commitment_id TEXT NOT NULL REFERENCES funding_commitments(id),
  previous_state TEXT,
  new_state TEXT NOT NULL CHECK (new_state IN ('committed', 'approved', 'allocated', 'disbursed')),
  changed_by TEXT NOT NULL REFERENCES users(wallet_address),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX funding_commitment_history_commitment_idx ON funding_commitment_history (commitment_id, changed_at DESC, id DESC);
CREATE INDEX funding_commitment_history_state_idx ON funding_commitment_history (new_state, changed_at DESC, id DESC);
