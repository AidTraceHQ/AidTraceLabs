-- Budget allocation schema (issue #325).
--
-- Funding stages kept as separate, reviewable facts:
--   programmes          — a named programme owned by an organisation
--   programme_budgets   — an approved budget version for a programme (append-only)
--   budget_allocations  — exact positive amounts assigned from an approved budget version
--
-- Committed, approved, allocated, and disbursed amounts are never merged into a single
-- column.  Corrections to an allocation append a new row; the history is never deleted.

-- ---------------------------------------------------------------------------
-- programmes
-- A programme is a named initiative owned by one organisation.  Programmes
-- carry no monetary amounts themselves; budgets and allocations do.
-- ---------------------------------------------------------------------------
CREATE TABLE programmes (
  id              TEXT        PRIMARY KEY,
  organization_wallet TEXT    NOT NULL REFERENCES organizations(wallet_address),
  name            TEXT        NOT NULL,
  description     TEXT        NOT NULL DEFAULT '',
  network         TEXT        NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  status          TEXT        NOT NULL DEFAULT 'active'
                              CHECK (status IN ('active', 'closed', 'suspended')),
  created_by      TEXT        NOT NULL REFERENCES users(wallet_address),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ,
  CONSTRAINT programmes_name_not_blank CHECK (BTRIM(name) <> '')
);

CREATE INDEX programmes_org_created_idx
  ON programmes (organization_wallet, created_at DESC, id DESC);

CREATE INDEX programmes_network_status_idx
  ON programmes (network, status, created_at DESC, id DESC);

-- ---------------------------------------------------------------------------
-- programme_budgets
-- Each row is an approved budget version for a programme.  New approvals
-- append a row; existing rows are never updated.  The committed amount is
-- the total funds approved for the programme at that version.
-- ---------------------------------------------------------------------------
CREATE TABLE programme_budgets (
  id              TEXT        PRIMARY KEY,
  programme_id    TEXT        NOT NULL REFERENCES programmes(id),
  version         INTEGER     NOT NULL CHECK (version >= 1),
  asset_code      TEXT        NOT NULL,
  asset_issuer    TEXT,
  -- committed_stroops: total funds approved at this budget version.
  -- Stored as NUMERIC(20,0) so PostgreSQL never loses precision on values
  -- that exceed BIGINT range after arithmetic; CHECK enforces positivity.
  committed_stroops NUMERIC(20,0) NOT NULL
                              CHECK (committed_stroops > 0),
  approved_by     TEXT        NOT NULL REFERENCES users(wallet_address),
  approved_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note            TEXT        NOT NULL DEFAULT '',
  CONSTRAINT programme_budgets_version_unique UNIQUE (programme_id, version),
  CONSTRAINT programme_budgets_issuer_required
    CHECK (asset_code = 'XLM' OR asset_issuer IS NOT NULL)
);

CREATE INDEX programme_budgets_programme_version_idx
  ON programme_budgets (programme_id, version DESC);

-- ---------------------------------------------------------------------------
-- budget_allocations
-- Each row assigns an exact positive amount from one approved budget version
-- to a named purpose (e.g. a geographic area, activity, or cost category).
-- Corrections are appended as new rows; the full history is retained.
-- ---------------------------------------------------------------------------
CREATE TABLE budget_allocations (
  id              TEXT        PRIMARY KEY,
  budget_id       TEXT        NOT NULL REFERENCES programme_budgets(id),
  purpose         TEXT        NOT NULL,
  -- allocated_stroops: exact positive amount assigned for this purpose.
  -- NUMERIC(20,0) mirrors committed_stroops for consistent precision.
  allocated_stroops NUMERIC(20,0) NOT NULL
                              CHECK (allocated_stroops > 0),
  -- corrects_id: when this row corrects a previous allocation, it references
  -- the row being superseded.  NULL for original allocations.
  corrects_id     TEXT        REFERENCES budget_allocations(id),
  allocated_by    TEXT        NOT NULL REFERENCES users(wallet_address),
  allocated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note            TEXT        NOT NULL DEFAULT '',
  CONSTRAINT budget_allocations_purpose_not_blank CHECK (BTRIM(purpose) <> '')
);

CREATE INDEX budget_allocations_budget_allocated_idx
  ON budget_allocations (budget_id, allocated_at DESC, id DESC);

CREATE INDEX budget_allocations_corrects_idx
  ON budget_allocations (corrects_id)
  WHERE corrects_id IS NOT NULL;
