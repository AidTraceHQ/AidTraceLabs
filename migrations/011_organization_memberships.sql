ALTER TABLE organization_memberships
  ADD COLUMN role TEXT NOT NULL DEFAULT 'manager'
  CONSTRAINT organization_memberships_role_check
  CHECK (role IN ('owner', 'manager', 'recorder', 'auditor'));
