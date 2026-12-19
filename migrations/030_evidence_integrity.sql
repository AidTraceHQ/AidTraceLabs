-- Evidence integrity checks (issue: evidence integrity before review).
--
-- Evidence (downloaded payment or receipt bytes) is stored OFF-CHAIN and PRIVATE.
-- Only a SHA-256 digest and its size are recorded here, so beneficiary personal
-- data never lands in the database. A hash proves the bytes are unchanged since
-- they were hashed; it does NOT prove the payment is truthful or verified.
--
-- evidence_digests is immutable: the original hash is never overwritten, so a
-- mismatch can never replace it. evidence_integrity_checks is append-only: every
-- download-and-hash attempt adds a new row recording the checker and time, with
-- the computed hash and a match/mismatch result. The two workflows are separate
-- from payment verification (verification_results), delivery reporting,
-- acknowledgement, and independent verification; evidence integrity only proves
-- byte integrity and does not modify any of them.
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

-- The canonical digest of an evidence item's bytes. Recorded once by an
-- organization member or admin for an aid record they can access. Hash and size
-- are immutable (see append-only trigger below).
CREATE TABLE evidence_digests (
  id TEXT PRIMARY KEY,
  aid_record_id TEXT NOT NULL
    REFERENCES aid_records(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  organization_wallet TEXT NOT NULL
    REFERENCES organizations(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  network TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  evidence_hash TEXT NOT NULL
    CHECK (evidence_hash ~ '^[0-9a-f]{64}$'),
  evidence_size BIGINT NOT NULL CHECK (evidence_size > 0),
  storage_reference TEXT NOT NULL
    CHECK (BTRIM(storage_reference) <> ''),
  recorded_by TEXT NOT NULL
    REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX evidence_digests_record_idx
  ON evidence_digests (aid_record_id, recorded_at DESC, id DESC);
CREATE INDEX evidence_digests_organization_idx
  ON evidence_digests (organization_wallet, recorded_at DESC, id DESC);

-- Append-only results of downloading and hashing evidence bytes. Each row is one
-- integrity check and references the digest it ran against. The stored
-- evidence_hash is never changed by a check.
CREATE TABLE evidence_integrity_checks (
  id TEXT PRIMARY KEY,
  evidence_id TEXT NOT NULL
    REFERENCES evidence_digests(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  checker_wallet TEXT NOT NULL
    REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  computed_hash TEXT NOT NULL
    CHECK (computed_hash ~ '^[0-9a-f]{64}$'),
  computed_size BIGINT NOT NULL CHECK (computed_size > 0),
  result TEXT NOT NULL CHECK (result IN ('match', 'mismatch')),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX evidence_integrity_checks_evidence_idx
  ON evidence_integrity_checks (evidence_id, checked_at DESC, id DESC);
CREATE INDEX evidence_integrity_checks_checker_idx
  ON evidence_integrity_checks (checker_wallet, checked_at DESC, id DESC);

CREATE FUNCTION evidence_digests_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Evidence digests are immutable; record a new digest instead.'
    USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER evidence_digests_append_only
BEFORE UPDATE OR DELETE ON evidence_digests
FOR EACH ROW EXECUTE FUNCTION evidence_digests_append_only();

CREATE FUNCTION evidence_integrity_checks_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Evidence integrity checks are append-only.'
    USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER evidence_integrity_checks_append_only
BEFORE UPDATE OR DELETE ON evidence_integrity_checks
FOR EACH ROW EXECUTE FUNCTION evidence_integrity_checks_append_only();

REVOKE ALL PRIVILEGES ON TABLE evidence_digests FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE evidence_digests FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE evidence_digests TO aidtrace_runtime;

REVOKE ALL PRIVILEGES ON TABLE evidence_integrity_checks FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE evidence_integrity_checks FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE evidence_integrity_checks TO aidtrace_runtime;