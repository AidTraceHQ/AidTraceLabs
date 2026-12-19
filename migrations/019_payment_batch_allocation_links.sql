-- Payment batch and allocation links reuse AidTrace's existing aid_records model
-- instead of creating parallel payment records. Links are nullable so legacy
-- records remain valid. A link requires the batch/allocation to belong to the
-- same organization as the aid record, enforced server-side by a trigger since
-- PostgreSQL CHECK constraints cannot reference other tables. No foreign key uses
-- ON DELETE CASCADE, so links cannot cascade away history. AidTrace verifies
-- payments against Horizon but never executes or releases funds; a transaction
-- hash alone never produces VERIFIED.

CREATE TABLE payment_batches (
  id TEXT PRIMARY KEY,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address) ON DELETE RESTRICT,
  display_name TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX payment_batches_organization_idx ON payment_batches (organization_wallet);

CREATE TABLE allocations (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES payment_batches(id) ON DELETE RESTRICT,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address) ON DELETE RESTRICT,
  amount_stroops BIGINT NOT NULL CHECK (amount_stroops > 0),
  asset_code TEXT NOT NULL,
  asset_issuer TEXT,
  network TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX allocations_batch_idx ON allocations (batch_id);
CREATE INDEX allocations_organization_idx ON allocations (organization_wallet);

ALTER TABLE aid_records
  ADD COLUMN batch_id TEXT REFERENCES payment_batches(id) ON DELETE RESTRICT,
  ADD COLUMN allocation_id TEXT REFERENCES allocations(id) ON DELETE RESTRICT;

CREATE OR REPLACE FUNCTION assert_payment_link_same_organization()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.allocation_id IS NOT NULL THEN
    PERFORM 1
    FROM allocations a
    WHERE a.id = NEW.allocation_id
      AND a.organization_wallet = NEW.organization_wallet;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Allocation does not belong to the same organization as the aid record.'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.batch_id IS NOT NULL THEN
    PERFORM 1
    FROM payment_batches b
    WHERE b.id = NEW.batch_id
      AND b.organization_wallet = NEW.organization_wallet;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Batch does not belong to the same organization as the aid record.'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER aid_records_payment_link_same_org
  BEFORE INSERT OR UPDATE OF batch_id, allocation_id, organization_wallet ON aid_records
  FOR EACH ROW EXECUTE FUNCTION assert_payment_link_same_organization();
