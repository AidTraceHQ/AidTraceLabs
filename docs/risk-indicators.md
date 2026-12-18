# Explainable accountability risk indicators

AidTrace's risk indicators are deterministic prompts to help a person decide which records to
review. They are not findings, and do not prove fraud, delivery, recipient control, or intent.
Regular instalments, a data-entry error, a scheduled payment, or a delayed verification can produce
the same patterns.

The rules described here are implemented by `evaluateRiskIndicators` in
[`server/risk-indicators.ts`](../server/risk-indicators.ts). This helper currently has no API route
or automatic enforcement workflow. This document describes the helper's behavior, not an API
response.

## Inputs and output

Evaluation takes a list of records, an explicit evaluation time, and optional rule configuration.
Each record supplies an ID, organization and recipient wallets, amount in stroops as a decimal
string, asset code and optional issuer, network, `YYYY-MM-DD` disbursement date, status, and ISO 8601
creation time. The rules exclude `voided` records.

By default, the rules use these thresholds:

| Rule | Inputs and trigger | Default threshold and window | Important limitations |
| --- | --- | --- | --- |
| `unverified-past-grace` | Record status is `unverified`, `pending`, or `not-found`; compare `createdAt` with the evaluation time. | More than 7 elapsed 24-hour days. The age is floored to whole days, and must be strictly greater than 7. No rolling lookback window; age is measured at evaluation time. | Does not establish why verification is incomplete. Invalid creation timestamps are skipped. |
| `verification-mismatch` | Record status is `mismatch`. | No additional count threshold or time window. | Uses the supplied status; it does not independently inspect a transaction. A mismatch can result from a data-entry difference. |
| `repeated-identical-disbursement` | Group records by organization, network, asset code and issuer, recipient wallet, and exact amount string; count records whose disbursement dates fit within the window. | At least 3 records spanning no more than 30 days, inclusive of the first and last date. | The rule does not require successful verification. Regular instalments may produce this pattern. Dates are compared with each other, not against the evaluation date. |
| `recipient-concentration` | Within each organization, network, asset code, and issuer group, compare each recipient's sum of amounts with the group's total. | At least 5 records in the group and a recipient share of at least 8,000 basis points (80%). No time window. | Uses amounts in stroops as recorded. Invalid amount strings count as zero. A single programme partner can account for most of a group's payments. |
| `future-dated-disbursement` | Compare the record's disbursement date with the UTC calendar date of the evaluation time. | Date must be later than the evaluation date. No count threshold or lookback window. | Same-day and earlier dates do not trigger this rule. A scheduled payment or typing error can explain a future date. |

Configuration can override the default values. Valid ranges are 0–3,650 grace days, 2–1,000 repeat
records, 1–3,650 repeat-window days, 1–10,000 concentration basis points, and 2–100,000 minimum
concentration records. Invalid evaluation times or out-of-range configuration values throw a
`RangeError`.

Each result identifies the rule, organization, sorted record IDs, a neutral explanation, the
compared values, the supplied evaluation time, and a notice that it is only a prompt for human
review. Results are returned in a stable order. No results means only that none of these rules
matched the supplied records and configuration; it is not evidence that records are correct.

## Examples matching the rule tests

The fixtures below use synthetic records and the evaluation time `2026-06-30T12:00:00Z`, as in
[`tests/risk-indicators.test.ts`](../tests/risk-indicators.test.ts).

- **Unverified past grace:** A `pending` record created at `2026-06-01T00:00:00Z` is 29 days old
  and triggers the default 7-day rule. A `pending` record created at `2026-06-23T12:00:00Z` is
  exactly 7 days old and does not trigger; at `2026-06-22T11:59:59Z`, its age is 8 whole days and
  it does.
- **Verification mismatch:** A record with status `mismatch` triggers; a `verified` record does not.
- **Repeated identical disbursement:** Three records for the same recipient, asset, and amount
  (`50000000` stroops), dated June 1, June 15, and July 1, trigger with `count: 3`,
  `windowDays: 30`, and `minimumCount: 3`. The July 1 record is also future-dated relative to the
  evaluation date, so this fixture can produce a separate `future-dated-disbursement` indicator.
  Two matching records, records outside the window, or a different amount or asset do not satisfy
  the repeat rule.
- **Recipient concentration:** Four records of `10000000` stroops each and one same-asset record
  of `400000000` stroops produce a recipient share of `9090` basis points and trigger the 80%
  threshold. Four records do not meet the minimum. With four small records and a fifth record of
  `160000000` stroops, the share is exactly 80% and triggers; `159999999` stroops is below the
  threshold and does not.
- **Future-dated disbursement:** A July 1 date evaluated on June 30 triggers with `daysAhead: 1`.
  A June 30 or June 29 date does not.

These are examples of rule matching, not judgements about the records or the people and
organizations associated with them. A human reviewer must consider context and other evidence;
the indicators themselves do not establish fraud, delivery, or intent.
