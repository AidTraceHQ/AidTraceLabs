# Payment verification

This page describes what AidTrace's payment verification does, which outcomes it can produce, and what to do about each one. It is written from `server/stellar-verification.ts` (the Horizon check), `server/records.ts` (record storage, results, history) and `server/reverification.ts` (scheduled re-checks).

## What verification is, and is not

- **AidTrace does not execute payments.** It never signs, submits, holds, or releases funds. A payment is made outside AidTrace with a Stellar wallet. AidTrace only records the details and checks them afterward.
- **Verification is not delivery.** `VERIFIED` means a successful Stellar transaction contains a payment that matches the recorded details. It does not prove who controlled the recipient wallet, that the beneficiary received or used the aid, or that goods or services were delivered.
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

A record's status is the status of its latest check, except that a voided record always shows `voided`. Current check outcomes are `pending`, `verified`, `mismatch`, `not-found`, `failed`, `reversed`, `duplicate`, and `manual-review`. The legacy `unverified` value remains readable for checks and records written before this change.

### `verified`

**Meaning:** The transaction was found on the selected network, Horizon reports it successful, and one payment operation matches every recorded field.

**What to do:** Nothing. Results are cached for one hour; AidTrace re-checks stale results automatically (see [Re-checks and history](#re-checks-and-history)).

### `mismatch`

**Meaning:** The transaction exists and succeeded, but does not match the record. The result lists differences, which can include:

- `No payment operation was found in this transaction.`
- `Destination differs from the recorded beneficiary.`
- `Amount differs from the recorded amount.`
- `Asset differs from the recorded asset.` or `Asset issuer differs from the recorded issuer.`
- `Payment source differs from the organization wallet.`
- `No single payment operation matches all recorded fields.` (each field matched somewhere, but not on one operation)
- `A non-native recorded asset requires an issuer.`

The result also shows the closest operation (highest number of matching fields) as evidence.

**What to do:** Compare the differences with the transaction in the linked Stellar explorer. If the record is wrong, edit it (corrected details trigger a new check). If the wrong hash was entered, edit the record with the right hash. If the payment itself was made incorrectly, retrying will not change the result; void the record with a reason and create a new one for the correct payment. Mismatches are cached for one hour, so a manual re-check inside that window returns the stored result.

### `failed`

**Meaning:** Horizon found the transaction and explicitly reported `successful: false`. This is distinct from a successful transaction whose payment details mismatch.

**What to do:** Confirm the transaction outcome in the Stellar explorer and record any replacement payment separately. AidTrace does not retry, execute, or release payments.

### `reversed`

**Meaning:** A payment was explicitly classified as reversed. Horizon lookup of a transaction hash alone cannot establish that a later transaction reversed an earlier payment.

**What to do:** Confirm the reversal using the relevant payment evidence and review it manually.

### `duplicate`

**Meaning:** A payment reference was explicitly classified as a duplicate. The existing network/hash uniqueness rule still rejects duplicate record references; this status does not authorize or create a second record.

**What to do:** Review the existing record and verify whether the reference was reused in error.

### `manual-review`

**Meaning:** The payment cannot be checked automatically because required details (including a transaction hash) are missing or invalid. No Horizon lookup is made for an incomplete payment.

**What to do:** Complete and validate the payment details, then request verification. A hash alone never produces `verified`.

### `not-found`

**Meaning:** Horizon returned 404 for the hash on the selected network.

**What to do:** Check that the hash is correct and that the record's network (testnet or mainnet) is the one the payment was made on. If the transaction was only just submitted, wait for it to be confirmed and request verification again. `not-found` is not cached, so a re-check runs immediately.

### Legacy `unverified`

**Meaning:** A historical record or non-Stellar reference has not been verified. New incomplete Stellar payments use `manual-review`.

**What to do:** For a Stellar payment, add the complete details and 64-character hexadecimal transaction hash before requesting verification.

### `pending`

**Meaning:** A check could not be completed, or has not run yet. A new or edited record with a hash starts as `pending` until its first check finishes. A check also ends as `pending` when:

- Horizon is not configured correctly (`Horizon is not configured correctly.`), is unreachable, or times out after 10 seconds.
- Horizon returns an error or an unreadable or oversized response for the transaction or its operations.
- Horizon does not confirm that the transaction succeeded.
- Operation pagination is incomplete, or the transaction has more operations than the verification limit.

**What to do:** `pending` is not a failure of the payment. Request verification again after a short wait; scheduled re-checks also pick it up. If it persists, ask the operator to check the Horizon configuration (`HORIZON_TESTNET_URL`, `HORIZON_MAINNET_URL`). For transactions over the operation limit, AidTrace cannot verify them, so keep supporting evidence outside AidTrace.

### `voided`

**Meaning:** The record was voided with a reason by its organization or an admin. Voiding does not delete it and does not reverse any payment. Later checks keep the record `voided` while still storing the result in history.

**What to do:** Create a new record if a replacement is needed. Voided records are skipped by scheduled re-checks.

## Retrying

- **Manual:** `POST /api/records/:id/verify` (any signed-in user, with CSRF). It is limited to 30 requests per minute per wallet and returns the stored record if a `verified` or `mismatch` result is less than one hour old.
- **Scheduled:** `npm run records:reverify` re-checks non-voided records with a hash whose latest check is more than 24 hours old, up to 50 records and two minutes per run. `pending` and `not-found` results are therefore retried on that schedule even if nobody clicks anything.
- **After edits:** Editing a record records a new `pending`/`manual-review` entry and re-runs the check immediately.

## Re-checks and history

Every check is stored as a row in the record's verification history; earlier results are not overwritten. The record shows its latest result: status, check time, differences, reason, ledger, transaction time, matched source, destination, amount, asset, issuer, and a Stellar explorer link. Verification checks do not change the record's `version`.

## Limits and data notes

- **Network:** testnet or mainnet only, using that network's Horizon. Horizon base URLs must be HTTPS (plain HTTP only for `localhost`/`127.0.0.1`) with no credentials, query string, or fragment.
- **Payment types:** only the four operation types above are considered. Other operations (for example claimable balances, liquidity pools, or contract calls) are not recognised as payments, and a transaction with only those is `mismatch` with "No payment operation was found".
- **Multiple payments:** a transaction may contain several payments; verification succeeds if any one of them matches.
- **Amounts:** up to 7 decimal places, positive, and no larger than the maximum Stellar amount. Anything else is rejected when the record is saved.
- **Assets:** codes are 1 to 12 letters or digits. Non-`XLM` assets need an issuer address; `XLM` must not have one.
- **Hash format:** 64 hexadecimal characters, stored lowercase. A hash can belong to only one record per network.
- **Operation limit:** up to 20 pages of 200 operations (4,000) are read; larger transactions end as `pending`.
- **Response size and time:** each Horizon response is limited to 1 MiB and 10 seconds.
- **Memos:** a memo (`text`, `id`, `hash`, `return`) is stored as evidence, truncated to 128 characters with NUL characters removed. It is **never** used for matching and does not change the outcome.
- **Privacy:** public views without recipient consent withhold the hash, wallet, and details such as destination, ledger, explorer link and memo. The status is still shown.
- **Point in time:** a result reflects what Horizon reported when it was checked. It is not a guarantee about later events.

See also [architecture](architecture.md), [API routes](api.md), [security](security.md), and [funding lifecycle and budget controls](funding-lifecycle.md).
