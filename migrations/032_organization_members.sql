-- Organization-scoped membership. Separate from the global wallet_roles table, which is
-- intentionally left untouched: membership grants rights only inside one organization.
CREATE TABLE organization_members (
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address) ON DELETE CASCADE,
  member_wallet TEXT NOT NULL REFERENCES users(wallet_address),
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'viewer')),
  added_by TEXT NOT NULL REFERENCES users(wallet_address),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_wallet, member_wallet),
  CHECK (member_wallet <> organization_wallet)
);
CREATE INDEX organization_members_member_idx ON organization_members (member_wallet);
