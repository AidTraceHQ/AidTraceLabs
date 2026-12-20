# Flag disbursements over an approved programme budget (#349)

## Summary
Reviewers need a documented trigger to prioritize over-budget disbursements
without unsupported accusations or blocking payments. This adds an explainable
indicator comparing recorded disbursements to the approved budget for the same
programme and currency.

## Changes
- `server/risk-disbursement-over-budget.ts` (new): scoped evaluation that
  triggers only strictly above the approved amount, reports exact measured
  values and overage, preserves prior evaluations (pure, append-friendly) and
  uses RISK_INDICATOR_NOTICE.
- `tests/risk-disbursement-over-budget.test.ts` (new): exact boundary,
  overage with decimal amounts, currency isolation and authorization cases.

## Acceptance criteria
- [x] Trigger only when disbursements exceed the approved budget for the same
      programme/currency (tested with decimal amounts).
- [x] Preserves evaluations; explains measured values; never labels fraud.
- [x] Reads/writes are organization-scoped.

## Validation
Focused tests included; not executed here (dependencies not installed).

closes #349
