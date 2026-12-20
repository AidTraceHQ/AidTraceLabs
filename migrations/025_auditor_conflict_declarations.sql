-- Auditor conflict-of-interest declarations: a required declaration exists
-- before evidence access. Changes are retained; each state change appends an
-- audit event with actor and time.
CREATE TABLE IF NOT EXISTS auditor_conflict_declarations (
  id UUID PRIMARY KEY,
  assignment_id UUID NOT NULL REFERENCES auditor_assignments(id),
  declared BOOLEAN NOT NULL,
  reason TEXT,
  declared_by TEXT NOT NULL,
  declared_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  state TEXT NOT NULL DEFAULT 'declared'
);

CREATE TABLE IF NOT EXISTS auditor_conflict_declaration_events (
  declaration_id UUID NOT NULL REFERENCES auditor_conflict_declarations(id),
  seq INT NOT NULL,
  state TEXT NOT NULL,
  actor TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (declaration_id, seq)
);

-- Undeclared assignments cannot enter review.
CREATE OR REPLACE FUNCTION require_conflict_declaration(p_assignment UUID)
RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM auditor_conflict_declarations
    WHERE assignment_id = p_assignment AND declared = TRUE
  );
$$ LANGUAGE SQL STABLE;
