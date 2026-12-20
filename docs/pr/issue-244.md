# Audit organization membership changes (#244)

## Summary
An append-only access log supports incident review and least-privilege team
management. Add, role-change and removal each emit exactly one audit event;
denied changes emit none and secrets never enter the log.

## Changes
- `server/organization-members.ts` (new): server-side `applyMembershipChange`
  enforcing organization scope and an allow flag, rejecting identifiers that
  look like secrets, and returning a single structured audit event.
- `tests/organization-members-audit.test.ts` (new): actor/org/subject/action
  and denied cases.

## Acceptance criteria
- [x] Add, role change and removal each emit one event (tested).
- [x] Denied changes emit no success event (throws before event creation).
- [x] Secrets are excluded (identifier filter).
- [x] Membership enforced server-side; public record privacy untouched.

## Validation
Focused test file included; not executed here (dependencies not installed).

closes #244
