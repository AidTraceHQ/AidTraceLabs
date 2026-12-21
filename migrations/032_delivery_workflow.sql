-- Delivery reporting and acknowledgement workflow (issue: four-state summary).
--
-- Delivery reported and delivery acknowledged are two distinct, separately counted
-- states. They are tracked independently of payment verification and independent
-- verification, and are never summed into a cumulative "aid delivered" total.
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

-- Records when a delivery was reported for an aid record.
CREATE TABLE delivery_reports (
  id TEXT PRIMARY KEY,
  aid_record_id TEXT NOT NULL REFERENCES aid_records(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  reported_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX delivery_reports_record_idx ON delivery_reports (aid_record_id, reported_at DESC, id DESC);
CREATE INDEX delivery_reports_organization_idx ON delivery_reports (organization_wallet, reported_at DESC, id DESC);

-- Records when a delivery was acknowledged by a beneficiary.
CREATE TABLE delivery_acknowledgements (
  id TEXT PRIMARY KEY,
  aid_record_id TEXT NOT NULL REFERENCES aid_records(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  acknowledged_by TEXT NOT NULL REFERENCES users(wallet_address) ON UPDATE RESTRICT ON DELETE RESTRICT,
  acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX delivery_acknowledgements_record_idx ON delivery_acknowledgements (aid_record_id, acknowledged_at DESC, id DESC);
CREATE INDEX delivery_acknowledgements_organization_idx ON delivery_acknowledgements (organization_wallet, acknowledged_at DESC, id DESC);

-- Append-only: delivery reports and acknowledgements are never modified after creation.
CREATE FUNCTION delivery_reports_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Delivery reports are append-only.' USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER delivery_reports_append_only
BEFORE UPDATE OR DELETE ON delivery_reports
FOR EACH ROW EXECUTE FUNCTION delivery_reports_append_only();

CREATE FUNCTION delivery_acknowledgements_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Delivery acknowledgements are append-only.' USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER delivery_acknowledgements_append_only
BEFORE UPDATE OR DELETE ON delivery_acknowledgements
FOR EACH ROW EXECUTE FUNCTION delivery_acknowledgements_append_only();

REVOKE ALL PRIVILEGES ON TABLE delivery_reports FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE delivery_reports FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE delivery_reports TO aidtrace_runtime;

REVOKE ALL PRIVILEGES ON TABLE delivery_acknowledgements FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE delivery_acknowledgements FROM aidtrace_runtime;
GRANT SELECT, INSERT ON TABLE delivery_acknowledgements TO aidtrace_runtime;