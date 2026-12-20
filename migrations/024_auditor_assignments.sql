-- Independent auditor assignments: append-only versions retain history after
-- revocation. Public identity is hidden unless explicitly authorized.
CREATE TABLE IF NOT EXISTS auditor_assignments (
  id UUID PRIMARY KEY,
  programme_id UUID NOT NULL REFERENCES programmes(id),
  auditor_wallet TEXT NOT NULL,
  assigning_actor TEXT NOT NULL,
  state TEXT NOT NULL,
  public_identity_visible BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auditor_assignment_versions (
  assignment_id UUID NOT NULL REFERENCES auditor_assignments(id),
  version INT NOT NULL,
  state TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (assignment_id, version)
);
