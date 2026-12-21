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
  programme_id TEXT NOT NULL
    REFERENCES programmes(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version >= 1),
  state TEXT NOT NULL CHECK (state IN ('published', 'withdrawn')),
  selected_version INTEGER NOT NULL CHECK (selected_version >= 1),
  changed_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (programme_id, version)
);

CREATE INDEX programme_publication_events_latest_idx
  ON programme_publication_events (programme_id, version DESC);

CREATE FUNCTION programme_publication_events_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  previous_version INTEGER;
  previous_state TEXT;
  previous_selected_version INTEGER;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Programme publication history is append-only.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('programme-publication:' || NEW.programme_id));

  SELECT version, state, selected_version
    INTO previous_version, previous_state, previous_selected_version
    FROM programme_publication_events
    WHERE programme_id = NEW.programme_id
    ORDER BY version DESC
    LIMIT 1;

  IF previous_version IS NULL THEN
    IF NEW.version <> 1 OR NEW.state <> 'published' THEN
      RAISE EXCEPTION 'A programme must be explicitly published before it can be withdrawn.'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.version <> previous_version + 1 OR NEW.state = previous_state THEN
      RAISE EXCEPTION 'Programme publication events must be sequential state changes.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.state = 'withdrawn' AND NEW.selected_version <> previous_selected_version THEN
      RAISE EXCEPTION 'Withdrawal must reference the published programme version.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER programme_publication_events_append_only
BEFORE INSERT OR UPDATE OR DELETE ON programme_publication_events
FOR EACH ROW EXECUTE FUNCTION programme_publication_events_append_only();

ALTER TABLE programme_publication_events OWNER TO aidtrace_migration;

REVOKE ALL PRIVILEGES ON TABLE programme_publication_events FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE programme_publication_events FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE programme_publication_events TO aidtrace_runtime;
GRANT SELECT ON TABLE programmes, disbursement_batches, disbursement_batch_records
  TO aidtrace_runtime;
