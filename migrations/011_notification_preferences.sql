-- Migration 011: Per-membership in-app notification category preferences.
-- Stores boolean preferences strictly scoped to (organization_wallet, member_wallet).
-- Changing preferences never rewrites existing notifications or audit_events rows.

CREATE TABLE notification_preferences (
  organization_wallet TEXT NOT NULL,
  member_wallet TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('verification', 'records', 'disputes', 'membership')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_wallet, member_wallet, category),
  FOREIGN KEY (organization_wallet, member_wallet)
    REFERENCES organization_memberships (organization_wallet, member_wallet)
    ON DELETE CASCADE
);

CREATE INDEX notification_preferences_member_idx
  ON notification_preferences (member_wallet, organization_wallet);
