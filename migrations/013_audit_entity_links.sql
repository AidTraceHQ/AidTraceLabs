-- Audit entity links (issue #313).
--
-- Entity references let reviewers trace changes to organizations, budgets,
-- payments, and reports. Each organization gets a private, auditable space
-- without requiring shared wallets. The wallet-wide role table and the
-- wallet-keyed organizations table are extended, not replaced.
--
-- Rules enforced here:
--   * Rows identify an entity type and a stable entity id. The allowlist
--     deliberately contains only organization-scoped entities; no
--     beneficiary identifiers may ever be referenced.
--   * Legacy rows stay valid: the new columns are nullable and every new
--     constraint accepts NULL.
--   * Runtime audit access stays append-only: a row-level guard rejects
--     UPDATE and DELETE outright, in addition to the existing grants.

ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS entity_type TEXT;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS entity_id TEXT;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS organization_wallet TEXT
  REFERENCES organizations(wallet_address);

-- entity_type and entity_id must appear together or not at all.
ALTER TABLE audit_events DROP CONSTRAINT IF EXISTS audit_events_entity_pair_check;
ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_entity_pair_check
  CHECK ((entity_type IS NULL) = (entity_id IS NULL));

-- Only organization-scoped 2.0 entities are linkable.
ALTER TABLE audit_events DROP CONSTRAINT IF EXISTS audit_events_entity_type_check;
ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_entity_type_check
  CHECK (entity_type IS NULL OR entity_type IN (
    'programme',
    'programme_budget',
    'budget_allocation',
    'aid_record',
    'organization',
    'report'
  ));

-- Stable ids are opaque record identifiers; the public pseudonym namespace is
-- never a valid entity id.
ALTER TABLE audit_events DROP CONSTRAINT IF EXISTS audit_events_entity_id_scope_check;
ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_entity_id_scope_check
  CHECK (entity_id IS NULL OR entity_id NOT LIKE 'Beneficiary-%');

CREATE INDEX IF NOT EXISTS audit_events_entity_created_idx
  ON audit_events (entity_type, entity_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS audit_events_organization_created_idx
  ON audit_events (organization_wallet, created_at DESC, id DESC)
  WHERE organization_wallet IS NOT NULL;

-- ---------------------------------------------------------------------------
-- organization_members
-- Server-side membership: which wallets may act inside an organization's
-- private audit space. The organization wallet itself is implicitly a member;
-- explicit self-membership rows are rejected below.
-- ---------------------------------------------------------------------------
CREATE TABLE organization_members (
  wallet_address      TEXT        NOT NULL REFERENCES users(wallet_address),
  organization_wallet TEXT        NOT NULL REFERENCES organizations(wallet_address),
  role                TEXT        NOT NULL DEFAULT 'member'
                                  CHECK (role IN ('member', 'admin')),
  added_by            TEXT        NOT NULL REFERENCES users(wallet_address),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (wallet_address, organization_wallet),
  CONSTRAINT organization_members_not_self CHECK (wallet_address <> organization_wallet)
);

CREATE INDEX organization_members_org_idx
  ON organization_members (organization_wallet, wallet_address);

-- ---------------------------------------------------------------------------
-- Append-only guard for audit_events. Grants already restrict the runtime
-- role to SELECT and INSERT; this guard makes the append-only contract hold
-- for any role, including the migration role itself.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION audit_events_append_only_guard()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only: % is not permitted', TG_OP;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_events_append_only ON audit_events;
CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only_guard();

-- Mirror the ownership and grant posture of migration 005 for the new table.
-- Grants are applied only when both roles exist, so this migration also runs
-- in schema-isolated test databases that never created those roles.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aidtrace_migration')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aidtrace_runtime') THEN
    EXECUTE 'ALTER TABLE organization_members OWNER TO aidtrace_migration';
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE organization_members FROM PUBLIC';
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE organization_members FROM aidtrace_runtime';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE organization_members TO aidtrace_runtime';
    EXECUTE 'ALTER TABLE audit_events OWNER TO aidtrace_migration';
  END IF;
END
$$;
