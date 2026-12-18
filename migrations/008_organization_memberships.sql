CREATE TABLE organization_memberships (
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address) ON DELETE CASCADE,
  member_wallet TEXT NOT NULL REFERENCES users(wallet_address) ON DELETE CASCADE,
  granted_by TEXT NOT NULL REFERENCES users(wallet_address),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_wallet, member_wallet)
);
CREATE INDEX organization_memberships_member_idx
  ON organization_memberships (member_wallet, organization_wallet);

ALTER TABLE sessions
  ADD COLUMN active_organization_wallet TEXT
  REFERENCES organizations(wallet_address) ON DELETE SET NULL;
