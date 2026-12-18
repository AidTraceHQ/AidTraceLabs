# Payment verification

This page describes what AidTrace's payment verification does, which outcomes it can produce, and what to do about each one. It is written from `server/stellar-verification.ts` (the Horizon check), `server/records.ts` (record storage, results, history) and `server/reverification.ts` (scheduled re-checks).

## What verification is, and is not

- **AidTrace does not execute payments.** It never signs, submits, holds, or releases funds. A payment is made outside AidTrace with a Stellar wallet. AidTrace only records the details and checks them afterward.
- **Verification is not delivery.** `VERIFIED` means a successful Stellar transaction contains a payment that matches the recorded details. It does not prove who controlled the recipient wallet, that the beneficiary received or used the aid, or that goods or services were delivered.
- **One transaction is one payment.** A transaction reference (network and hash) can belong to only one active record. A reused reference is reported as `duplicate` and never becomes `verified`.
- **A transaction hash alone never produces `VERIFIED`.** A hash only tells AidTrace which transaction to look up. The status is `verified` only when that transaction exists on the selected network, succeeded, and one payment operation in it matches the recorded organization wallet, recipient wallet, amount, asset, and issuer.
- Verification reads the selected network's Horizon endpoint (testnet or mainnet). A hash is looked up only on the network chosen for the record; a testnet payment never verifies a mainnet record, or the reverse.

## What is compared

A record is checked against the operations of the transaction named by its hash. AidTrace considers these operation types as payment-like: `payment`, `create_account`, `path_payment_strict_receive`, and `path_payment_strict_send`.

For `verified`, a **single** operation must match all of the following:

| Recorded field      | Compared with                                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organization wallet | The operation source (`from`/`funder`/operation `source_account`), falling back to the transaction source account.                                       |
| Recipient wallet    | The operation destination (`to`/`destination`, or the new account for `create_account`).                                                                 |
| Amount              | Exact match in stroops (7 decimal places). For `create_account` it is the starting balance; for `path_payment_strict_send` it is the destination amount. |
| Asset code          | Case-insensitive match. `create_account` and native payments are `XLM`.                                                                                  |
| Asset issuer        | Must match for any non-`XLM` asset. `XLM` has no issuer.                                                                                                 |

Matching is all-or-nothing on one operation. Fields matching across different operations in the same transaction do not count.

## Outcomes

A record's status is the status of its latest check, except that a voided record always shows `voided`. The check statuses are `verified`, `mismatch`, `not-found`, `unverified`, `pending`, and `duplicate`.

### `verified`

**Meaning:** The transaction was found on the selected network, Horizon reports it successful, and one payment operation matches every recorded field.

**What to do:** Nothing. Results are cached for one hour; AidTrace re-checks stale results automatically (see [Re-checks and history](#re-checks-and-history)).

### `mismatch`

**Meaning:** The transaction exists but does not match the record. The result lists differences, which can include:

- `Transaction is marked unsuccessful on Stellar.`
- `No payment operation was found in this transaction.`
- `Destination differs from the recorded beneficiary.`
- `Amount differs from the recorded amount.`
- `Asset differs from the recorded asset.` or `Asset issuer differs from the recorded issuer.`
- `Payment source differs from the organization wallet.`
- `No single payment operation matches all recorded fields.` (each field matched somewhere, but not on one operation)
- `A non-native recorded asset requires an issuer.`

The result also shows the closest operation (highest number of matching fields) as evidence.

**What to do:** Compare the differences with the transaction in the linked Stellar explorer. If the record is wrong, edit it (corrected details trigger a new check). If the wrong hash was entered, edit the record with the right hash. If the payment itself was made incorrectly, retrying will not change the result; void the record with a reason and create a new one for the correct payment. Mismatches are cached for one hour, so a manual re-check inside that window returns the stored result.

### `not-found`

**Meaning:** Horizon returned 404 for the hash on the selected network.

**What to do:** Check that the hash is correct and that the record's network (testnet or mainnet) is the one the payment was made on. If the transaction was only just submitted, wait for it to be confirmed and request verification again. `not-found` is not cached, so a re-check runs immediately.

### `unverified`

**Meaning:** The record has no transaction hash, so there is nothing to check. Hashes are optional when a record is created.

**What to do:** Edit the record and add the 64-character hexadecimal transaction hash once the payment exists. Saving the edit starts a new check.

### `pending`

**Meaning:** A check could not be completed, or has not run yet. A new or edited record with a hash starts as `pending` until its first check finishes. A check also ends as `pending` when:

- Horizon is not configured correctly (`Horizon is not configured correctly.`), is unreachable, or times out after 10 seconds.
- Horizon returns an error or an unreadable or oversized response for the transaction or its operations.
- Horizon does not confirm that the transaction succeeded.
- Operation pagination is incomplete, or the transaction has more operations than the verification limit.

**What to do:** `pending` is not a failure of the payment. Request verification again after a short wait; scheduled re-checks also pick it up. If it persists, ask the operator to check the Horizon configuration (`HORIZON_TESTNET_URL`, `HORIZON_MAINNET_URL`). For transactions over the operation limit, AidTrace cannot verify them, so keep supporting evidence outside AidTrace.

### `duplicate`

**Meaning:** Another active (not voided) record already holds the same transaction reference, that is, the same network and hash. One transaction cannot be counted as several payments, so the check stops before Horizon is read and the record is never `verified`. The result's reason and only difference is `This transaction reference is already recorded for another payment on the selected network.` It does not say which record or organization holds the reference.

Two layers produce this outcome:

- The database constraint `UNIQUE (network, tx_hash)` (migration 002) stays in place. Creating or editing a record onto a reference that another record already holds, voided or not, is rejected with `409`, `"code": "duplicate_reference"` and `"status": "duplicate"`, and nothing is saved.
- The verifier also asks, before every check, whether another active record holds the reference. This protects databases where the constraint is missing, and it is required by every caller of `checkTransaction` (record create, edit, manual verify and scheduled re-checks).

The same hash on testnet and on mainnet is two different references. Each record is checked only on its own network and neither is a duplicate of the other.

**What to do:** Check the hash. If the payment belongs to the other record, this record is a second entry for the same payment: void it with a reason. If this record is the right one, void the other record or correct its hash; the next check then runs normally. `duplicate` is not cached, so a re-check runs immediately. If the lookup itself fails, the result is `pending`, not `verified`.

### `voided`

**Meaning:** The record was voided with a reason by its organization or an admin. Voiding does not delete it and does not reverse any payment. Later checks keep the record `voided` while still storing the result in history.

**What to do:** Create a new record if a replacement is needed. Voided records are skipped by scheduled re-checks.

## Retrying

- **Manual:** `POST /api/records/:id/verify` (any signed-in user, with CSRF). It is limited to 30 requests per minute per wallet and returns the stored record if a `verified` or `mismatch` result is less than one hour old.
- **Scheduled:** `npm run records:reverify` re-checks non-voided records with a hash whose latest check is more than 24 hours old, up to 50 records and two minutes per run. `pending` and `not-found` results are therefore retried on that schedule even if nobody clicks anything.
- **After edits:** Editing a record records a new `pending`/`unverified` entry and re-runs the check immediately.
- **Reconciliation:** `POST /api/records/:id/reconcile` (see [Reconciliation](#reconciliation)).

## Reconciliation

Reconciliation lets the record's organization (or an admin) confirm a payment from its own statement or wallet history. It is implemented in `server/disbursement-verification.ts` and reuses the Horizon check above; it does not execute, release or retry payments.

1. **Schema.** The request must carry the selected `network`, the `txHash`, and the complete payment details: `recipientAddress`, `amount`, `asset`, and `assetIssuer` for non-`XLM` assets. Unknown fields, non-object bodies and over-long fields are rejected before parsing. A hash on its own is rejected with `400`.
2. **Rate limits.** The database-backed limiter allows 10 requests per wallet per minute, counted before validation so malformed floods use the same budget, and 5 authorized, well-formed requests per record per minute, counted before the comparison with the record. Wallet keys are HMAC pseudonyms keyed by `PSEUDONYM_SECRET`, so the stored limiter keys cannot be matched to a wallet by hashing known addresses.
3. **Comparison with the record.** The submitted network, hash, recipient, amount, asset and issuer must equal the record's. Any difference returns `409` listing the differing field names. A reference is never looked up on a network other than the record's.
4. **Check.** Only then does AidTrace run the verifier. As a second guard, a `verified` result stands only when its evidence names the same network, reference, source, destination, amount, asset and issuer; otherwise it is stored as `mismatch` with the difference `Verification evidence did not cover every payment detail; a transaction reference alone cannot verify a payment.`
5. **Storage and audit.** The result is added to the record's history and audited as `record_reconciliation_checked` with only the status, network and ledger as metadata. A `verified` or `mismatch` result under an hour old is reused (`cached: true`) without a new result or audit event.

A rejected request (`400`, `401`, `403`, `404`, `409` or `429`) stores no verification result, changes no record status, writes no audit event and makes no Horizon request.

## Batch reconciliation summaries

`GET /api/batches/:id/reconciliation` (implemented in `server/reconciliation.ts`) totals the records linked to one disbursement batch. It reads the statuses the verifier stored and never runs, changes or replaces a check.

- **Scope.** Only records linked to the batch through `disbursement_batch_records`, for the batch's own organization and network, are counted. An optional `asset` (with `assetIssuer` for non-`XLM` assets) narrows the scope. Filters and totals are built from one shared scope, so a filtered summary is exactly the matching entry of the unfiltered one.
- **Per asset.** Totals are kept per asset code and issuer. Different assets, including the same code from different issuers, are never added together.
- **Exact units.** Amounts are summed as integers in stroops and returned as `amountStroops` strings, with `amount` as the decimal form. Sums stay exact beyond the largest single Stellar amount.
- **Categories.** `verified` counts records whose status is `verified` and that carry a transaction reference. `unresolved` counts `mismatch`, `not-found`, `unverified`, `pending` and `duplicate`, with a total for each. A `verified` status without a reference, or an unknown status, counts as unresolved. `recorded` is verified plus unresolved. `voided` records are reported separately and are not part of `recorded`.
- **Not delivery.** The totals describe payments recorded and checked. A verified amount is not proof that aid was delivered or used, and the summary reports no delivery figure (`deliveryReported: false`).
- **Access.** The batch's organization (as the session's active organization) and admins can read a summary. Anyone else gets the same `404` as for a missing batch.

### In the app

The **Batch Reconciliation** tab (`src/disbursements/ReconciliationPanel.tsx`) is shown to admins and to wallets with an active organization. Enter a batch ID to see one card per asset with separate **Recorded**, **Verified on-chain** and **Unresolved** rows, a row for each unresolved status that has records, and a **Voided, not in recorded** row. A card that has unresolved records says how many need review in text, not only in colour. Amounts are shown from the server's exact values with no rounding.

The panel has idle, loading, empty and error states. Loading, loaded and empty results are announced through a polite live region, errors use an alert with a **Try again** button, and the results area is marked busy while loading. The panel shows no delivery count and repeats that verified payments are not proof of delivery. It only displays stored results; it never runs a check or moves funds.

Screenshots: [mixed statuses](screenshots/reconciliation-mixed-statuses.png), [dark mode](screenshots/reconciliation-mixed-statuses-dark.png), [idle](screenshots/reconciliation-idle.png), [loading](screenshots/reconciliation-loading.png), [empty](screenshots/reconciliation-empty.png), [error](screenshots/reconciliation-error.png).

## Re-checks and history

Every check is stored as a row in the record's verification history; earlier results are not overwritten. The record shows its latest result: status, check time, differences, reason, ledger, transaction time, matched source, destination, amount, asset, issuer, and a Stellar explorer link. Verification checks do not change the record's `version`.

## Limits and data notes

- **Network:** testnet or mainnet only, using that network's Horizon. Horizon base URLs must be HTTPS (plain HTTP only for `localhost`/`127.0.0.1`) with no credentials, query string, or fragment.
- **Payment types:** only the four operation types above are considered. Other operations (for example claimable balances, liquidity pools, or contract calls) are not recognised as payments, and a transaction with only those is `mismatch` with "No payment operation was found".
- **Multiple payments:** a transaction may contain several payments; verification succeeds if any one of them matches.
- **Amounts:** up to 7 decimal places, positive, and no larger than the maximum Stellar amount. Anything else is rejected when the record is saved.
- **Assets:** codes are 1 to 12 letters or digits. Non-`XLM` assets need an issuer address; `XLM` must not have one.
- **Hash format:** 64 hexadecimal characters, stored lowercase. A hash can belong to only one record per network; a reused reference is reported as `duplicate`.
- **Operation limit:** up to 20 pages of 200 operations (4,000) are read; larger transactions end as `pending`.
- **Response size and time:** each Horizon response is limited to 1 MiB and 10 seconds.
- **Memos:** a memo (`text`, `id`, `hash`, `return`) is stored as evidence, truncated to 128 characters with NUL characters removed. It is **never** used for matching and does not change the outcome.
- **Privacy:** public views without recipient consent withhold the hash, wallet, and details such as destination, ledger, explorer link and memo. The status is still shown.
- **Point in time:** a result reflects what Horizon reported when it was checked. It is not a guarantee about later events.

See also [architecture](architecture.md), [API routes](api.md), and [security](security.md).
