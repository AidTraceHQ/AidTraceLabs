# Payment verification and reconciliation states

This page documents how AidTrace validates payment fields, assigns verification states, prevents
duplicate transaction references, separates payment checks from delivery, and calculates
reconciliation totals. It is grounded in `server/stellar-verification.ts`, `server/records.ts`,
`server/reverification.ts`, `migrations/002_unique_network_tx_hash.sql`,
`migrations/018_disbursement_batches.sql`, `migrations/027_disputes.sql`, and
`migrations/031_verification_outcomes.sql`.

For operator troubleshooting and Horizon limits, see [Payment verification](payment-verification.md)
and [Payment recording boundary](payment-recording.md). For public response redaction, see
[Public API](public-api.md).

## Boundaries

- **AidTrace does not execute payments.** It never signs, submits, holds, transfers, or releases
  funds. Payments happen outside AidTrace in a Stellar wallet; AidTrace records references and
  reads Horizon afterward.
- **A transaction hash alone never produces `verified`.** Looking up a hash only identifies a
  transaction on the selected network. `verified` requires a successful transaction and one single
  payment-like operation matching every required field below.
- **Payment verification is not delivery.** `verified` means Horizon reported a matching payment
  operation on the selected network at `checkedAt`. It does not establish beneficiary identity,
  wallet control, beneficiary consent, physical delivery of goods or services, intended fund usage,
  or real-world impact.
- Batch-linked verification and explicit verification outcomes are implemented. The duplicate
  network/hash uniqueness constraint remains in place; a `duplicate` outcome is not inferred by
  relaxing that constraint.

All examples on this page use synthetic data.

## Required transaction fields

When an organization creates (`POST /api/records`) or updates (`PUT /api/records/:id`) a record,
`validateRecord` in `server/records.ts` validates the payment metadata, and `checkTransaction` in
`server/stellar-verification.ts` compares the persisted fields against Horizon on the selected
network.

| Field              | Validation / storage rule                                                                | Horizon comparison rule                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `network`          | Required: `testnet` or `mainnet`.                                                        | Selects the Horizon endpoint (`HORIZON_TESTNET_URL` or `HORIZON_MAINNET_URL`). A hash on one network never verifies a record on the other.            |
| `txHash`           | Optional at creation; if supplied, must be 64 hexadecimal characters (stored lowercase). | Looked up at `/transactions/:txHash` and `/transactions/:txHash/operations`. Empty hash produces `manual-review`; invalid format returns `400` on write. |
| `organization`     | Derived from the session's active organization wallet (valid Stellar Ed25519 key).       | Matched against operation `from`, `funder`, or `source_account`, falling back to transaction `source_account`.                                        |
| `recipientAddress` | Required valid Stellar Ed25519 public key.                                               | Matched against operation `to` or `destination` (or `account` for `create_account`).                                                                  |
| `amount`           | Positive decimal with at most 7 decimal places, up to `9223372036854775807` stroops.     | Exact integer stroop equality (`10^7` stroops per unit). Uses `starting_balance` for `create_account` and `destination_amount` for strict-send paths. |
| `asset`            | 1 to 12 uppercase ASCII letters or digits (`XLM` for native payments).                   | Case-insensitive code match. Native operations and `create_account` are normalized to `XLM`.                                                          |
| `assetIssuer`      | Must be empty/omitted for `XLM`; required valid Stellar public key for non-`XLM`.        | Must match the operation asset issuer for non-`XLM` assets. Missing issuer on a credit asset always fails matching.                                   |

Only four Horizon operation types are treated as payment-like: `payment`, `create_account`,
`path_payment_strict_receive`, and `path_payment_strict_send`. All five payment fields
(organization source, recipient destination, exact stroop amount, asset code, and asset issuer when
non-native) must match on **one single operation**.

If a transaction includes a memo (`text`, `id`, `hash`, or `return`), AidTrace captures it
(NUL-stripped, truncated to 128 characters) as read-only evidence (`verification.memo`,
`verification.memoType`). Memos never influence verification matching.

### Why a transaction hash alone is insufficient

1. **Missing or invalid target fields fail closed.** Calling `checkTransaction` with an empty hash
   or any missing/invalid required field (`network`, `txHash`, `organizationWallet`,
   `recipientWallet`, positive `amountStroops`, or `assetCode`) returns `manual-review` immediately
   before contacting Horizon (`incompletePaymentReason` in `server/stellar-verification.ts`).
2. **Failed or non-payment transactions are distinct.** If Horizon returns `successful: false`,
   the outcome is `failed`; if the transaction contains only non-payment operations (for example
   `manage_data`, claimable balances, or contract calls), the result is `mismatch`.
3. **Partial or split matches produce `mismatch`.** Even a one-stroop difference, wrong issuer,
   wrong sender, wrong destination, or fields matching across two separate operations in the same
   transaction produces `mismatch`, never `verified`.

## Verification statuses

A record's `status` reflects its latest stored verification check, except that a `voided` record
always stays `voided`. Every check appends a new row to `verification_results` with `status`,
`network`, `reference`, `checked_at`, and diagnostic details without overwriting history or
incrementing `record.version`.

| Status       | Meaning                                                                                                                                                        | Cached / retried behavior                                                                                         |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `verified`   | Transaction succeeded on the selected network and one payment-like operation matched all required fields.                                                      | Cached for 1 hour on `POST /api/records/:id/verify`; eligible for scheduled re-checks after 24 hours.             |
| `mismatch`   | Transaction succeeded but did not contain a single matching payment operation.                                                                                | Cached for 1 hour; `differences` explains what failed and best-matching operation evidence is stored.             |
| `not-found`  | Horizon returned HTTP `404` for `txHash` on the selected network.                                                                                              | Not cached; manual `POST /api/records/:id/verify` and scheduled `npm run records:reverify` retry immediately.     |
| `failed`     | Horizon found the transaction and explicitly reported `successful: false`.                                                                                   | Not cached; distinguish from a successful transaction with mismatched payment details.                            |
| `reversed`   | A payment was explicitly classified as reversed; a hash lookup alone cannot infer a later reversal.                                                          | Requires review of the relevant payment evidence.                                                                 |
| `duplicate`  | A payment reference was explicitly classified as duplicated.                                                                                                | Existing `(network, tx_hash)` uniqueness still rejects a second record with the same reference.                   |
| `manual-review` | Required payment details are missing or invalid, so no Horizon lookup is made.                                                                              | Complete the payment details before requesting verification; a hash alone never verifies.                         |
| `unverified` | Legacy stored result, or an external reference that is recorded without Stellar verification.                                                                | Kept readable for compatibility; new incomplete Stellar payments use `manual-review`.                            |
| `pending`    | Check has not finished yet, or Horizon was unreachable, misconfigured, timed out (>10s), oversized (>1 MiB), or exceeded the 4,000-operation pagination bound. | Not cached; `pending` is an indeterminate operational state, not proof that the payment failed.                   |
| `voided`     | Record was voided with a reason (at least 5 characters) via `POST /api/records/:id/void`.                                                                      | Permanent terminal record status; does not delete the row or reverse any payment. Skipped by scheduled re-checks. |

### Duplicate payment references

- **Implemented today (`migrations/002_unique_network_tx_hash.sql`, `server/records.ts`):**
  `aid_records` enforces `UNIQUE (network, tx_hash)` over lowercase non-null hashes. Creating or
  editing a record with a hash already stored on the same network fails with HTTP `409` and
  `{ "error": "A record already exists for this network and transaction hash." }`. The error never
  reveals the existing record's ID, organization, or beneficiary. The same hash on a different
  network (`testnet` vs. `mainnet`) is permitted by the composite constraint because networks are
  verified independently.
- The `duplicate` status is an explicit outcome, but duplicate references are still rejected with
  HTTP `409`; this migration does not relax the uniqueness constraint or create duplicate records.

## Separating payment verification from delivery

| Question                                                                   | Answered by payment verification? | Source of truth in AidTrace                                                                                                    |
| -------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Did Horizon report a matching payment operation on the selected network?   | Yes (`verified` at `checkedAt`)   | `verification_results` from `server/stellar-verification.ts`                                                                   |
| Was the record later invalidated by the organization or an admin?          | Yes (`voided` + `voidReason`)     | `aid_records.voided_at` / `POST /api/records/:id/void`                                                                         |
| Was a payment, delivery, or evidence claim challenged?                     | Separate workflow                 | `disputes` table (`claim_type`: `payment`, `delivery`, `evidence`, `migrations/027_disputes.sql`); never mutates `aid_records` |
| Did the intended person control the recipient wallet or receive aid goods? | No                                | Not established by on-chain transaction matching                                                                               |

A `verified` total or record status must never be labeled as "aid delivered" or "beneficiary
impact".

## Reconciliation totals

### Implemented today: filtered transparency summary (`GET /api/transparency`)

`GET /api/transparency` computes `summary.byStatus` in `server/records.ts` using the exact same
filter `WHERE` clause (`network`, `status`, `organization`, `asset`, `from`, `to`, `q`) as `total`
and `records`, independent of `limit` and `cursor`:

- Amounts are aggregated in PostgreSQL with `SUM(r.amount_stroops)` (exact integer stroops, no
  floating-point arithmetic) and formatted back to decimal strings via `stroopsToAmount`.
- Rows are grouped strictly by `(status, asset)` and ordered by `status, asset`. Different assets
  are never summed together.
- `verified` amounts, unresolved states (`mismatch`, `not-found`, `failed`, `reversed`, `duplicate`,
  `manual-review`, `pending`, `unverified`), and `voided` amounts stay separated so reviewers never
  mistake recorded or unresolved figures for verified transfers.
- All amounts in `summary.byStatus` are **money recorded as sent**, not aid delivered.

Example `summary` payload matching `GET /api/transparency`:

```json
{
  "byStatus": [
    { "status": "mismatch", "asset": "USDC", "amount": "10.5" },
    { "status": "pending", "asset": "XLM", "amount": "5" },
    { "status": "verified", "asset": "USDC", "amount": "25" },
    { "status": "verified", "asset": "XLM", "amount": "12.25" },
    { "status": "voided", "asset": "USDC", "amount": "3" }
  ]
}
```

### Implemented schema view: disbursement batch totals (`migrations/018_disbursement_batches.sql`)

The database schema defines `disbursement_batches` (`draft`, `open`, `reconciled`, `cancelled`),
`disbursement_batch_records` (enforcing that an aid record can link to at most one batch and must
match the batch's `organization_wallet` and `network`), and the `disbursement_batch_totals` view.
That view sums `amount_stroops` per `(batch_id, organization_wallet, programme_id, network,
asset_code, asset_issuer)` in exact integer stroops.

### Planned (`#259` — not yet implemented on `main`)

A dedicated batch reconciliation service and API (`#259`) that breaks each batch down into
authorized recorded, verified, and unresolved exact-unit totals is not yet implemented on `main`.
Contributors implementing `#257`, `#258`, or `#259` must reuse `checkTransaction` in
`server/stellar-verification.ts`, preserve the `(network, tx_hash)` uniqueness constraint, keep
totals scoped to exact units per asset, and keep payment reconciliation separate from delivery.

See also [Payment verification](payment-verification.md),
[Payment recording boundary](payment-recording.md), [Public API](public-api.md),
[API routes](api.md), [Architecture](architecture.md), and [Security](security.md).
