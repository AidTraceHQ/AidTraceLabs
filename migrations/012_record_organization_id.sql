ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS organization_id TEXT;

UPDATE organizations
SET organization_id = 'org_' || encode(sha256(convert_to(wallet_address, 'UTF8')), 'hex')
WHERE organization_id IS NULL;

ALTER TABLE organizations
  ALTER COLUMN organization_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'organizations_organization_id_key'
  ) THEN
    ALTER TABLE organizations
      ADD CONSTRAINT organizations_organization_id_key UNIQUE (organization_id);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION set_organization_id_default()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.organization_id IS NULL THEN
    NEW.organization_id := 'org_' || encode(sha256(convert_to(NEW.wallet_address, 'UTF8')), 'hex');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS organizations_set_organization_id ON organizations;
CREATE TRIGGER organizations_set_organization_id
BEFORE INSERT ON organizations
FOR EACH ROW
EXECUTE FUNCTION set_organization_id_default();

ALTER TABLE aid_records
  ADD COLUMN IF NOT EXISTS organization_id TEXT;

UPDATE aid_records r
SET organization_id = o.organization_id
FROM organizations o
WHERE r.organization_wallet = o.wallet_address
  AND r.organization_id IS NULL;

DO $$
DECLARE
  unmapped_count BIGINT;
  sample_ids TEXT;
BEGIN
  SELECT COUNT(*)
  INTO unmapped_count
  FROM aid_records
  WHERE organization_id IS NULL;

  IF unmapped_count > 0 THEN
    SELECT STRING_AGG(id, ', ')
    INTO sample_ids
    FROM (
      SELECT id
      FROM aid_records
      WHERE organization_id IS NULL
      ORDER BY created_at ASC, id ASC
      LIMIT 5
    ) s;

    RAISE EXCEPTION
      'Cannot backfill aid_records.organization_id: % unmapped row(s) found (sample IDs: %)',
      unmapped_count,
      COALESCE(sample_ids, 'none');
  END IF;
END $$;

ALTER TABLE aid_records
  ALTER COLUMN organization_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'aid_records_organization_id_fkey'
  ) THEN
    ALTER TABLE aid_records
      ADD CONSTRAINT aid_records_organization_id_fkey
      FOREIGN KEY (organization_id) REFERENCES organizations(organization_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS aid_records_organization_id_created_idx
  ON aid_records (organization_id, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION sync_aid_record_organization_id()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  resolved_org_id TEXT;
BEGIN
  IF NEW.organization_id IS NULL OR (TG_OP = 'UPDATE' AND NEW.organization_wallet IS DISTINCT FROM OLD.organization_wallet) THEN
    SELECT o.organization_id
    INTO resolved_org_id
    FROM organizations o
    WHERE o.wallet_address = NEW.organization_wallet;

    -- Derive deterministic organization_id when no organization matches so
    -- PostgreSQL's foreign key constraint raises SQLSTATE 23503 instead of 23502.
    IF resolved_org_id IS NOT NULL THEN
      NEW.organization_id := resolved_org_id;
    ELSIF NEW.organization_wallet IS NOT NULL THEN
      NEW.organization_id := 'org_' || encode(sha256(convert_to(NEW.organization_wallet, 'UTF8')), 'hex');
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS aid_records_sync_organization_id ON aid_records;
CREATE TRIGGER aid_records_sync_organization_id
BEFORE INSERT OR UPDATE OF organization_wallet ON aid_records
FOR EACH ROW
EXECUTE FUNCTION sync_aid_record_organization_id();
