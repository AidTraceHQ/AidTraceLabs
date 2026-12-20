-- Delivery records are stored separately from payment records. Payment status
-- and delivery state are independent columns. Beneficiary personal data stays
-- off-chain (only a pseudonymous identifier is stored) and delivery evidence is
-- private by default; evidence_hash proves integrity, not truth.
CREATE TABLE IF NOT EXISTS delivery_records (
  id UUID PRIMARY KEY,
  programme_id UUID NOT NULL REFERENCES programmes(id),
  beneficiary_pseudonym TEXT NOT NULL,
  payment_id UUID REFERENCES aid_records(id),
  payment_status TEXT NOT NULL DEFAULT 'unverified',
  delivery_state TEXT NOT NULL DEFAULT 'reported',
  evidence_hash TEXT,
  evidence_private BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (programme_id, beneficiary_pseudonym, id)
);

-- The public projection deliberately excludes beneficiary_pseudonym and
-- evidence columns; only non-personal delivery state is exposed.
CREATE OR REPLACE VIEW public_delivery_records AS
SELECT id, programme_id, payment_id, payment_status, delivery_state, created_at
FROM delivery_records;
