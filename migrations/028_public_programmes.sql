-- Public programme publication marker.
-- A programme is publicly visible only when is_public is true.
ALTER TABLE programmes
  ADD COLUMN is_public BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN published_at TIMESTAMPTZ,
  ADD COLUMN public_summary TEXT NOT NULL DEFAULT '';
