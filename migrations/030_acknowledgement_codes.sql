-- Single-use acknowledgement codes for beneficiary-reported receipt (issue #405).
-- A code is redeemed exactly once. The raw code is never stored: only its sha256
-- digest is kept, so a database read cannot recover a live code.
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

CREATE TABLE acknowledgement_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL CHECK (BTRIM(code_hash) <> ''),
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
  recipient_wallet TEXT NOT NULL REFERENCES users(wallet_address),
  aid_record_id TEXT REFERENCES aid_records(id),
  expires_at TIMESTAMPTZ NOT NULL,
  redeemed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (redeemed_at IS NULL OR redeemed_at <= expires_at)
);

CREATE INDEX acknowledgement_codes_code_hash_idx ON acknowledgement_codes (code_hash);
CREATE INDEX acknowledgement_codes_recipient_idx
  ON acknowledgement_codes (recipient_wallet, redeemed_at);
CREATE INDEX acknowledgement_codes_expiry_idx
  ON acknowledgement_codes (expires_at) WHERE redeemed_at IS NULL;

ALTER TABLE acknowledgement_codes OWNER TO aidtrace_migration;

REVOKE ALL PRIVILEGES ON TABLE acknowledgement_codes FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE acknowledgement_codes FROM aidtrace_runtime;
GRANT SELECT, INSERT, UPDATE ON TABLE acknowledgement_codes TO aidtrace_runtime;
