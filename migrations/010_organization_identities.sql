-- Add organization identity support
-- Organizations can now have multiple owner wallets while maintaining identity and audit capability

ALTER TABLE organizations
ADD COLUMN id TEXT UNIQUE NOT NULL DEFAULT (gen_random_uuid()::text),
ADD COLUMN owner_wallet TEXT NOT NULL DEFAULT wallet_address REFERENCES users(wallet_address);

-- Create index on owner for efficient lookups
CREATE INDEX organizations_owner_idx ON organizations (owner_wallet);

-- Index on wallet_address for legacy compatibility lookups
CREATE INDEX organizations_wallet_address_idx ON organizations (wallet_address);

-- Update aid_records to reference organization by ID for stronger consistency
-- This column is optional to allow gradual migration
ALTER TABLE aid_records
ADD COLUMN organization_id TEXT REFERENCES organizations(id);

-- Index for efficient lookups by organization_id
CREATE INDEX aid_records_organization_id_idx ON aid_records (organization_id, created_at DESC, id DESC);

-- Update audit_events to track organization changes
ALTER TABLE audit_events
ADD COLUMN organization_id TEXT REFERENCES organizations(id);

CREATE INDEX audit_events_organization_created_idx ON audit_events (organization_id, created_at DESC, id DESC);
