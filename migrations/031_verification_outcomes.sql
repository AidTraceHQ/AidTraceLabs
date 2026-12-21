-- Add explicit verification outcomes while keeping every status written by earlier versions
-- readable. Existing rows are not rewritten.
ALTER TABLE aid_records DROP CONSTRAINT IF EXISTS aid_records_status_check;
ALTER TABLE aid_records
  ADD CONSTRAINT aid_records_status_check
  CHECK (status IN (
    'verified', 'mismatch', 'not-found', 'failed', 'reversed', 'duplicate',
    'manual-review', 'pending', 'unverified', 'voided'
  ));

ALTER TABLE verification_results DROP CONSTRAINT IF EXISTS verification_results_status_check;
ALTER TABLE verification_results
  ADD CONSTRAINT verification_results_status_check
  CHECK (status IN (
    'verified', 'mismatch', 'not-found', 'failed', 'reversed', 'duplicate',
    'manual-review', 'pending', 'unverified'
  ));
