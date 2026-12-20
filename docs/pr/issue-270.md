# Store delivery records separately from payments (#270)

## Summary
Separate delivery records prevent payment totals being mistaken for reported
assistance. Payment status and delivery state are independent, evidence is
private by default, and beneficiary personal data stays off-chain.

## Changes
- `migrations/023_delivery_records.sql` (new): `delivery_records` table with
  separate `payment_status` and `delivery_state`, a pseudonymous beneficiary
  reference, private evidence flag and integrity hash; a `public_delivery_records`
  view that excludes personal and evidence columns.
- `tests/023_delivery_records.test.ts` (new): asserts relationships, separate
  status fields and the privacy-preserving projection.

## Acceptance criteria
- [x] Delivery references programme and pseudonymous beneficiary.
- [x] Payment status is separate from delivery state.
- [x] Personal data is excluded from public-facing rows.

## Validation
Schema assertions via Vitest included; PostgreSQL integration not run here
(no database available). `npm run check` not run (dependencies not installed).

closes #270
