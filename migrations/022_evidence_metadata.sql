-- Private evidence metadata only. The digest proves byte integrity, not truth,
-- authenticity, or the correctness of any related payment or delivery claim.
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

CREATE TABLE evidence_metadata (
  id TEXT PRIMARY KEY,
  aid_record_id TEXT NOT NULL REFERENCES aid_records(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  private_object_key TEXT NOT NULL CHECK (
    BTRIM(private_object_key) <> ''
    AND private_object_key !~* '^https?://'
  ),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  submitted_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX evidence_metadata_record_created_idx
  ON evidence_metadata (aid_record_id, created_at DESC, id DESC);

ALTER TABLE evidence_metadata OWNER TO aidtrace_migration;

REVOKE ALL PRIVILEGES ON TABLE evidence_metadata FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE evidence_metadata FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE evidence_metadata TO aidtrace_runtime;
