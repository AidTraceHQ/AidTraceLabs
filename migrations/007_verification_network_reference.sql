-- Persist the network and transaction reference each verification result was checked against
-- (issue #320). Nullable: results written before this migration keep NULL and stay readable.
ALTER TABLE verification_results ADD COLUMN IF NOT EXISTS network TEXT;
ALTER TABLE verification_results ADD COLUMN IF NOT EXISTS reference TEXT;

ALTER TABLE verification_results DROP CONSTRAINT IF EXISTS verification_results_network_check;
ALTER TABLE verification_results
  ADD CONSTRAINT verification_results_network_check
  CHECK (network IS NULL OR network IN ('testnet', 'mainnet'));
