# Notify members when review work is assigned (#348)

## Summary
Members need a durable way to find assigned review work without sensitive
programme details in an inbox. Activation of an auditor assignment now creates
one scoped in-app notification with a safe, fixed label.

## Changes
- `server/assignment-notifications.ts` (new): `notifyOnActivation` emits one
  `review_assigned` notification, is idempotent on retry, ignores revoked or
  conflicted assignments, and enforces organization scope. No viewing keys or
  programme details are included.
- `tests/assignment-notifications.test.ts` (new): activation, retry,
  revocation, conflict and recipient-isolation cases.

## Note on file layout
The issue suggested `[NEW] server/auditor-assignments.ts`, but that module
already exists in this repository. The notification concern was added as a
separate `server/assignment-notifications.ts` to avoid overwriting it.

## Acceptance criteria
- [x] One notification on activation; retries do not duplicate (tested).
- [x] Revoked/conflicted assignments are not actionable.
- [x] Content uses a safe fixed label; reads/writes are org-scoped.

## Validation
Focused tests included; not executed here (dependencies not installed).

closes #348
