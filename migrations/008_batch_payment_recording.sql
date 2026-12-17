-- Batch payment recording (issue: batch endpoints make reported payments traceable to
-- approved programmes and budget lines). Storage only: nothing here broadcasts or
-- executes a payment. Verification status is never derived from these tables; it stays
-- owned by verification_results, so a transaction hash alone can never read as verified.

CREATE TABLE disbursement_batches (
  id TEXT PRIMARY KEY,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
  label TEXT NOT NULL,
  allocation TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  created_by TEXT NOT NULL REFERENCES users(wallet_address),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  CHECK ((status = 'open' AND closed_at IS NULL) OR (status = 'closed' AND closed_at IS NOT NULL))
);
CREATE INDEX disbursement_batches_org_created_idx
  ON disbursement_batches (organization_wallet, created_at DESC, id DESC);

CREATE TABLE batch_records (
  batch_id TEXT NOT NULL REFERENCES disbursement_batches(id),
  record_id TEXT NOT NULL REFERENCES aid_records(id),
  attached_by TEXT NOT NULL REFERENCES users(wallet_address),
  attached_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (batch_id, record_id)
);
CREATE INDEX batch_records_record_idx ON batch_records (record_id);
