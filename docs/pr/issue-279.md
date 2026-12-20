# Record auditor conflict-of-interest declarations (#279)

## Summary
A required declaration makes reviewer independence visible before evidence
access. Declarations record actor, time and an optional reason, retain every
change, and append an audit event for each state change.

## Changes
- `migrations/025_auditor_conflict_declarations.sql` (new): declaration table,
  append-only event table with actor/time, and a `require_conflict_declaration`
  guard that undeclared assignments cannot enter review.
- `tests/025_auditor_conflict_declarations.test.ts` (new): state-transition,
  persistence and guard assertions.

## Acceptance criteria
- [x] Assignment records declaration, actor, time and optional reason.
- [x] Undeclared assignments cannot enter review.
- [x] Changes are retained; each state change appends an audit event.

## Validation
Schema assertions included; PostgreSQL integration not run (no database).

closes #279
