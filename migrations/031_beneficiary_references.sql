-- Pseudonymous beneficiary references (issue: beneficiary references).
--
-- A beneficiary reference is a pseudonymous public identifier for a beneficiary
-- (wallet or name) that accountability tools can cite without exposing raw
-- identifiers. The reference is an HMAC digest of the beneficiary identifier
-- scoped to one organization, so the same beneficiary receives a different
-- reference in every organization and the reference cannot be reversed to the
-- raw identifier without the pseudonym secret.
--
-- The table stores the raw beneficiary wallet OFF-CHAIN and PRIVATE. Only the
-- pseudonymous `reference` is safe to expose publicly. No personal data is
-- written to Stellar; this module writes only to the database. References are
-- strictly separate from payment verification, delivery reporting,
-- acknowledgement, and independent verification; creating or reading a
-- reference never modifies aid_records, verification_results, or any
-- verification/delivery state.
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

-- Public pseudonymous identifier for a beneficiary within one organization.
-- beneficiary_wallet is private; reference is public and irreversible.
CREATE TABLE beneficiary_references (
  id TEXT PRIMARY KEY,
  organization_wallet TEXT NOT NULL
    REFERENCES organizations(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  beneficiary_wallet TEXT NOT NULL
    REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  reference TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_wallet, beneficiary_wallet)
);
CREATE INDEX beneficiary_references_organization_idx
  ON beneficiary_references (organization_wallet, created_at DESC, id DESC);
CREATE INDEX beneficiary_references_reference_idx
  ON beneficiary_references (reference);
CREATE INDEX beneficiary_references_beneficiary_idx
  ON beneficiary_references (beneficiary_wallet, created_at DESC, id DESC);

REVOKE ALL PRIVILEGES ON TABLE beneficiary_references FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE beneficiary_references FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE beneficiary_references TO aidtrace_runtime;