-- Programme publication control. An organization publishes a frozen, allowlisted snapshot of a
-- programme and can later withdraw it. Each publish or withdraw appends one event; events are
-- never changed or deleted, so the publication history stays readable after a withdrawal.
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

CREATE TABLE programme_publication_events (
  id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL,
  organization_wallet TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  action TEXT NOT NULL CHECK (action IN ('published', 'withdrawn')),
  public_snapshot_json JSONB,
  reason TEXT CHECK (reason IS NULL OR char_length(btrim(reason)) BETWEEN 1 AND 1000),
  actor_wallet TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (programme_id, version),
  FOREIGN KEY (programme_id, organization_wallet)
    REFERENCES programmes (id, organization_wallet) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CHECK (
    (action = 'published' AND public_snapshot_json IS NOT NULL)
    OR (action = 'withdrawn' AND public_snapshot_json IS NULL AND reason IS NOT NULL)
  )
);

CREATE INDEX programme_publication_events_programme_idx
  ON programme_publication_events (programme_id, version DESC);

CREATE FUNCTION programme_publication_events_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Programme publication events are append-only.'
    USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER programme_publication_events_append_only
BEFORE UPDATE OR DELETE ON programme_publication_events
FOR EACH ROW EXECUTE FUNCTION programme_publication_events_append_only();

REVOKE ALL PRIVILEGES ON TABLE programme_publication_events FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE programme_publication_events FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE programme_publication_events TO aidtrace_runtime;
