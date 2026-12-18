-- Durable audit trail of repeated-mismatch flags raised within a programme (issue #351).
-- A flag is raised when at least three distinct aid records whose latest verification
-- status is MISMATCH fall within the same 30-day rolling window for one organisation.
-- Repeated verification checks on the same record do not increase the count because only
-- the latest result per record is considered.

CREATE TABLE programme_mismatch_flags (
  id              TEXT PRIMARY KEY,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
  -- Inclusive start and end of the 30-day window that triggered this flag.
  window_start    TIMESTAMPTZ NOT NULL,
  window_end      TIMESTAMPTZ NOT NULL,
  -- Number of distinct records with a latest MISMATCH result inside the window.
  mismatch_count  INTEGER NOT NULL CHECK (mismatch_count >= 3),
  -- Opaque list of the contributing record ids (no beneficiary data).
  record_ids      TEXT[] NOT NULL,
  flagged_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Optional: a later review can mark the flag as resolved with a reason.
  resolved_at     TIMESTAMPTZ,
  resolved_by     TEXT REFERENCES users(wallet_address),
  resolution_note TEXT,
  CHECK (
    (resolved_at IS NULL AND resolved_by IS NULL AND resolution_note IS NULL)
    OR
    (resolved_at IS NOT NULL AND resolved_by IS NOT NULL)
  )
);

-- Latest-flag-per-org lookup (dashboard summary).
CREATE INDEX programme_mismatch_flags_org_flagged_idx
  ON programme_mismatch_flags (organization_wallet, flagged_at DESC, id DESC);

-- Open (unresolved) flags only — used by the active-flag check.
CREATE INDEX programme_mismatch_flags_open_idx
  ON programme_mismatch_flags (organization_wallet, flagged_at DESC)
  WHERE resolved_at IS NULL;
