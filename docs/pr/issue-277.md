# Store independent auditor assignments (#277)

## Summary
Assignment records make independent review explicit and traceable while
preserving prior claims. History remains after revocation and public identity
is hidden unless explicitly authorized.

## Changes
- `migrations/024_auditor_assignments.sql` (new): assignment table linking
  programme, auditor, assigning actor, state and timestamps, plus an append-only
  version table that retains history after revocation and a
  `public_identity_visible` flag defaulting to false.
- `tests/024_auditor_assignments.test.ts` (new): constraints and retention cases.

## Acceptance criteria
- [x] Assignment links programme, auditor, assigning actor, state and timestamps.
- [x] History remains after revocation.
- [x] Public identity is hidden unless explicitly authorized.

## Validation
Schema assertions included; PostgreSQL integration not run (no database).

closes #277
