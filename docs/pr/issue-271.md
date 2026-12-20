# Record organization-reported delivery (#271)

## Summary
An NGO can record a delivery claim independently of blockchain payment checks.
Authorized members submit and view tenant-scoped reports with actor and time,
and the organization cannot mark its own report independently verified.

## Changes
- `server/delivery-records.ts` (new): role-gated `submitDeliveryReport` that
  stamps actor/time and organization scope, and `markIndependentlyVerified`
  which refuses to let the reporting organization verify its own report.
- `server/app.ts`: documented registration point for the delivery router.
- `tests/delivery-records-api.test.ts` (new): role denial, valid report,
  references and audit/verification cases.

## Acceptance criteria
- [x] Authorized members submit/view tenant-scoped reports (role + scope checks).
- [x] Reports record actor and time.
- [x] Organization cannot mark its report independently verified (tested).

## Validation
Focused tests included; not executed here (dependencies/database not installed).

closes #271
