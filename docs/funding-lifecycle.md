# Funding lifecycle and budget controls

This page describes what AidTrace records about a funding commitment as it moves through its stages, which budget controls exist, and what is deliberately absent. It is written from `server/funding-commitment-history.ts` (stage amounts and the append-only amendment history), `migrations/001_initial_schema.sql` and `migrations/018_disbursement_batches.sql` (stored amounts and batch totals), and the route list in [API routes](api.md). Shipped product behavior for individual payments is covered separately in [payment verification](payment-verification.md) and the [payment recording boundary](payment-recording.md).

## The four stages are defined separately

A funding commitment carries one amount per stage. Each stage records a different statement by the organization, and no stage is derived from another or from any aid record:

| Stage        | Amount field      | What the amount states                                                           | What the amount is not                                                   |
| ------------ | ----------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Commitment   | `committedAmount` | The total the organization states it has committed to the programme.             | Not a verified ceiling, and not a sum of anything AidTrace stores.       |
| Approval     | `approvedAmount`  | The portion the organization states has been approved for spending.              | Not a decision AidTrace makes or checks.                                 |
| Allocation   | `allocatedAmount` | The portion the organization states has been allocated to planned disbursements. | Not a link to any aid record or batch.                                   |
| Disbursement | `disbursedAmount` | The running total the organization states has been disbursed.                    | Not a total AidTrace computes from aid records or verification statuses. |

Every stage amount is an independent, non-negative safe integer, including zero. The stages are maintained by people: AidTrace never compares one stage amount with another, never sums aid records into a stage amount, and reports no figure for any stage.

## Amount fields and amendment inputs

The implemented fields are exactly `committedAmount`, `approvedAmount`, `allocatedAmount`, and `disbursedAmount`. Values outside the non-negative safe-integer range, fractional values, and negative values are rejected, as are amendments naming any other field.

A commitment history starts from one initial amendment, which must provide all four amounts together with an actor, a timestamp, and a reason. Every later amendment provides the same actor, timestamp, and reason plus the amount fields it changes; at least one amount field must be present. A blank actor, a blank reason, or a timestamp that is not a valid date is rejected.

## Corrections are append-only

A commitment history is an ordered list of amendments. The first amendment is version `1`, and each appended amendment takes the next version number; the current amounts are derived by replaying the list in order. Appending returns a new history: the earlier history, and every amendment already in it, stays exactly as it was, and both the history and its amendments are frozen against later mutation.

An amendment that changes nothing is rejected, including one whose new value for a field equals the field's current value. A wrong amount is therefore corrected by appending a new amendment with a reason, never by editing an earlier version. There is no delete and no rewrite; the mistaken entry remains visible in the history alongside its correction.

The module's tests exercise this shape with synthetic amounts. A history created with `1,000 / 800 / 500 / 200` is amended by appending `approvedAmount: 900`, then `allocatedAmount: 700` and `disbursedAmount: 300`, which yields current amounts of `1,000 / 900 / 700 / 300` at version `3`. Appending `committedAmount: 950` as a correction leaves the first three amendments byte-for-byte unchanged and yields `950` as the current committed amount.

## Budget controls that exist today

- **Stage amounts are bounded inputs.** Each amount must be a non-negative safe integer; fractional, negative, and non-numeric values are rejected when a history is created or amended.
- **Amendments must be real changes.** An amendment with no changed field, or with a value equal to the current one, is rejected, as is an amendment whose initial version omits any of the four amount fields.
- **History cannot be rewritten.** Versions are sequential, amendments are appended, and replaying validates that each stored amendment matches its position and changed at least one recorded value.
- **Stored record amounts are exact.** An aid record's `amount_stroops` is a positive `BIGINT` in integer stroops; decimal input is accepted only up to seven decimal places and is stored exactly, with no floating-point rounding, and verification compares stroops exactly.
- **Batch totals are exact sums of stored records.** The `disbursement_batch_totals` view counts linked records and sums their stroop amounts per asset code and issuer; the totals are computed, never stored, and are never combined across batch states.
- **Audit access is append-only.** The runtime database role holds `SELECT` and `INSERT` on audit events and no `UPDATE` or `DELETE`, so recorded accountability events cannot be rewritten through the application role.
- **Record edits are concurrency-controlled.** Each record carries a `version` that rises on every edit or void; an edit sent with a stale `expectedVersion` is rejected with `409` instead of overwriting a newer change. Voiding requires a reason, actor, and time together.

## Budget controls that do not exist

- **No cross-stage rule.** Nothing enforces that approval stays within commitment, that allocation stays within approval, or that disbursement stays within allocation. The module accepts a history in which a later stage exceeds an earlier one, because each stage is an independent statement. Keeping the stages consistent is the organization's responsibility, and AidTrace draws no over-commitment or overspend conclusion from any stage amounts.
- **No remaining-budget check.** Creating or editing an aid record is never compared with any commitment amount. No record is rejected for exceeding a budget, and no route blocks a payment reference for that reason.
- **No stage amount is derived from records.** Nothing sums aid records, verification statuses, or batch totals into `committedAmount`, `approvedAmount`, `allocatedAmount`, or `disbursedAmount`, and nothing reconciles a stage amount against them.
- **No persistence or route for commitments.** The funding history lives in `server/funding-commitment-history.ts` as pure, deterministic functions. No table stores a commitment, no HTTP route reads or writes one, and no API response returns a stage amount. The routes that exist are listed in [API routes](api.md).
- **No financial policy.** AidTrace states no rule about when an approval may exceed a commitment or how stages must relate. Any such policy belongs to the organizations and is out of scope here.

## AidTrace records and verifies payments; it never executes them

Payments are made outside AidTrace with a Stellar wallet. AidTrace records payment references and checks them afterward against the selected network's Horizon endpoint; it never signs, submits, holds, transfers, or releases funds. Recording, amending, verifying, and voiding only store or check accountability information, and voiding a record does not reverse any payment. A `verified` record means one successful Stellar transaction contained a payment matching the recorded wallets, amount, asset, and issuer; it says nothing about the funding stages above.

Because of that boundary, a stage amount is a stated figure, not evidence. Only the per-record payment checks described in [payment verification](payment-verification.md) are evidence-backed, so a stage amount must never be presented as a verified total, and `disbursedAmount` must never be presented as proof that payments happened. See also the [payment recording boundary](payment-recording.md).

## Data and example conventions

Every amount shown on this page is synthetic. Real wallet addresses, transaction hashes, secrets, and beneficiary data never appear in this documentation, and no example here should be read as a committed, approved, allocated, or disbursed value of any real programme.

See also [payment verification](payment-verification.md), the [payment recording boundary](payment-recording.md), [API routes](api.md), [backend design](backend-design.md), and [security](security.md).
