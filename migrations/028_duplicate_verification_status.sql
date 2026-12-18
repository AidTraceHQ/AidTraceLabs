-- Explicit `duplicate` outcome for a transaction reference that another active record already
-- claims on the same network, so one transaction is never counted as several payments.
-- The (network, tx_hash) unique constraint from 002 is unchanged; this status is the verifier's
-- second guard and the outcome it reports.
ALTER TABLE aid_records DROP CONSTRAINT IF EXISTS aid_records_status_check;
ALTER TABLE aid_records
  ADD CONSTRAINT aid_records_status_check
  CHECK (status IN ('verified', 'mismatch', 'not-found', 'unverified', 'pending', 'duplicate', 'voided'));

ALTER TABLE verification_results DROP CONSTRAINT IF EXISTS verification_results_status_check;
ALTER TABLE verification_results
  ADD CONSTRAINT verification_results_status_check
  CHECK (status IN ('verified', 'mismatch', 'not-found', 'unverified', 'pending', 'duplicate'));
