# Payment import and reconciliation exports

This page documents AidTrace's CSV payment import workflow (preview and commit) and reconciliation
export conventions. It is grounded in `server/payment-import.ts`, `server/records.ts`,
`server/stellar-verification.ts`, and `docs/payment-verification-and-reconciliation.md`.

For payment boundaries and verification rules, see [Payment recording boundary](payment-recording.md),
[Payment verification](payment-verification.md), and
[Payment verification and reconciliation states](payment-verification-and-reconciliation.md).

## Boundaries

- **Imports create records only; they do not execute or verify payments.** Committing a CSV import
  inserts `aid_records` rows with `status: "unverified"` and `version: 1` for the caller's active
  organization. AidTrace never signs, submits, holds, transfers, or releases funds, and import
  commit does not call Stellar Horizon to verify transaction hashes.
- **Verification is a separate step.** Imported records that include a `txHash` remain `unverified`
  until an explicit verification check (`POST /api/records/:id/verify` or `npm run records:reverify`)
  runs against Horizon.
- **Implemented vs. planned export scope.** Payment CSV preview (`POST /api/payment-imports/preview`)
  and commit (`POST /api/payment-imports/commit`) are live on `main` (`server/payment-import.ts`),
  and filtered reconciliation totals are live via `GET /api/transparency` (`server/records.ts`).
  Dedicated reconciliation CSV export endpoints (`#404`) are tracked separately and are not yet
  implemented on `main`; the reconciliation export section below documents the live summary fields
  and the CSV export contract (asset precision and formula-safe encoding) so contributors implement
  and consume exports consistently.

All examples on this page use synthetic data.

## Payment CSV import

### Endpoints and authorization

Both preview and commit routes require an authenticated session cookie, an allowed `Origin`, a valid
CSRF token (`X-CSRF-Token` header or `csrfToken` body field), and an active organization context
(`organization` or `admin` role). Requests are subject to the per-actor write rate limit (60
requests per minute).

| Step    | Primary endpoint                    | Alias endpoints                                                         |
| ------- | ----------------------------------- | ----------------------------------------------------------------------- |
| Preview | `POST /api/payment-imports/preview` | `POST /api/records/import/preview`, `POST /api/payments/import/preview` |
| Commit  | `POST /api/payment-imports/commit`  | `POST /api/records/import/commit`, `POST /api/payments/import/commit`   |

- **Preview** accepts `text/csv`, `text/plain`, or JSON containing a CSV string under `csv`,
  `content`, `csvContent`, or `file`.
- **Commit** accepts the same CSV inputs or JSON containing `rows`, `records`, or `preview.rows`.
  Commit requires a non-empty retry key (at most 200 characters) via `retryKey`, `idempotencyKey`,
  `Idempotency-Key`, or `X-Idempotency-Key`.

### CSV headers

Header names are matched case-insensitively after stripping a leading UTF-8 BOM and non-alphanumeric
characters (for example, `recipient_address` and `recipientAddress` both map to `recipientAddress`).
Unknown or duplicate headers are rejected with HTTP `400`.

#### Required columns

| Column             | Validation rule                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------- |
| `recipient`        | Required non-empty text, up to 160 characters.                                              |
| `recipientAddress` | Required valid Stellar Ed25519 public key (`G...`).                                         |
| `purpose`          | Required non-empty text, up to 240 characters.                                              |
| `amount`           | Positive decimal string with at most 7 decimal places, up to `9223372036854775807` stroops. |
| `asset`            | 1 to 12 uppercase ASCII letters or digits (`XLM` for native payments).                      |
| `network`          | `testnet` or `mainnet`.                                                                     |
| `date`             | Valid `YYYY-MM-DD` disbursement date.                                                       |

#### Optional columns

| Column             | Validation rule                                                                           |
| ------------------ | ----------------------------------------------------------------------------------------- |
| `assetIssuer`      | Must be empty/omitted for `XLM`; required valid Stellar Ed25519 public key for non-`XLM`. |
| `txHash`           | Optional; if provided, must be 64 hexadecimal characters (normalized to lowercase).       |
| `note`             | Optional text, up to 500 characters.                                                      |
| `recipientConsent` | Optional boolean: `true`/`1` or `false`/`0`/empty (defaults to `false`).                  |

`organization` and `status` are recognized by the header parser so exported templates do not trigger
an unknown-column error, but their cell values are ignored: imported records always bind to the
session's active organization and always start with `status: "unverified"`.

### Limits

| Limit                    | Value                         | Exceeded response                                    |
| ------------------------ | ----------------------------- | ---------------------------------------------------- |
| Maximum CSV byte size    | `65536` bytes (`64 KB` UTF-8) | HTTP `413` — `CSV file exceeds the 64 KB limit.`     |
| Maximum data rows        | `200` rows (excluding header) | HTTP `400` — `CSV contains more than 200 data rows.` |
| Maximum retry key length | `200` characters              | HTTP `400` — `A retry key is required (...)`         |

### Preview errors and validation behavior

Structural CSV errors fail the preview request immediately with HTTP `400` (or `413` for size):

- Empty CSV (`CSV is empty.`) or header-only CSV (`CSV has no data rows.`)
- Unclosed quoted field (`CSV has an unclosed quoted field.`)
- Empty, unexpected, duplicate, or missing required header columns
- More than `200` data rows

When the CSV structure is valid, `POST /api/payment-imports/preview` returns HTTP `200` with
`{ valid, rowCount, validRowCount, invalidRowCount, rows, errors }`. Row numbers are 1-based file
line numbers (the first data row is `rowNumber: 2`). Row-level errors set `valid: false` on both
the affected row and the overall preview:

- Column count mismatch (`Row has <n> columns; expected <m>.`)
- Invalid `recipientConsent` value (`recipientConsent must be true or false.`)
- Invalid record fields (`Invalid record. Check address, positive amount, asset, network, date and transaction hash.`)
- Duplicate `(network, txHash)` within the same CSV file
- Existing `(network, txHash)` already stored for the organization in `aid_records`

### Commit behavior and idempotency

`POST /api/payment-imports/commit` re-validates all rows before writing and commits atomically inside
a single database transaction:

- If any row is invalid or duplicates an existing `(network, txHash)`, the entire import is rejected
  with HTTP `400` (or `409` on concurrent unique-constraint conflict) and zero records are created.
- On success, commit returns HTTP `201` with `{ import, records }`, writes a `record_created` audit
  event per record and a `payment_import_committed` audit event for the batch, and stores the
  idempotency record in `payment_imports`.
- Replaying the same retry key with the exact same normalized payload returns HTTP `200` with
  `idempotentReplay: true` and the original `{ import, records }` payload without creating duplicate
  records.
- Reusing the same retry key with a different payload returns HTTP `409`
  (`This retry key was already used for a different payment import.`).

### Synthetic CSV import example

```csv
recipient,recipientAddress,purpose,amount,asset,assetIssuer,network,txHash,date,note,recipientConsent
Synthetic Household 01,GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7,Emergency food voucher,25.5,XLM,,testnet,,2026-12-01,Synthetic import example,false
```

Previewing this CSV returns `valid: true`, `rowCount: 1`, `validRowCount: 1`, `invalidRowCount: 0`.
Committing it creates one `aid_records` row with `status: "unverified"` and does not submit a
Stellar transaction or query Horizon.

## Reconciliation exports

### Report fields

#### Live today: `GET /api/transparency` reconciliation summary

`GET /api/transparency` returns `summary.byStatus`, grouped by `(status, asset)` over the active
query filters (`network`, `status`, `organization`, `asset`, `from`, `to`, `q`):

| Field    | Type   | Meaning                                                                           |
| -------- | ------ | --------------------------------------------------------------------------------- |
| `status` | string | One of `verified`, `mismatch`, `not-found`, `unverified`, `pending`, or `voided`. |
| `asset`  | string | Asset code (`XLM` or issued asset code such as `USDC`).                           |
| `amount` | string | Exact decimal sum of `amount_stroops` for that `(status, asset)` group.           |

#### Planned reconciliation CSV export fields (`#404` — not yet implemented on `main`)

When reconciliation CSV exports are added alongside existing CSV exports (`#331`, `#332`, `#333`),
each exported row should represent one record or reconciliation bucket using these canonical fields
without promising delivery or beneficiary impact:

- Record identity and scope: `recordId`, `organization`, `network`, `date`, `status`
- Payment reference and precision: `amount`, `asset`, `assetIssuer`, `txHash`
- Verification metadata: `checkedAt`, `verificationReason` (or empty when `verified` / `unverified`)
- Totals must remain grouped by `(status, asset)` and never summed across different assets.

### Asset precision

Stellar amounts are stored as exact 64-bit integer stroops (`1 unit = 10,000,000 stroops`, 7
decimal places, maximum `9223372036854775807` stroops).

- Always format exported amounts as exact decimal strings derived from integer stroops (for example,
  `250000000` stroops → `"25"`, `122500000` stroops → `"12.25"`, `1` stroop → `"0.0000001"`), as
  implemented by `stroopsToAmount` in `server/records.ts`.
- Never convert amounts through IEEE-754 floating-point numbers (`Number` / `parseFloat`) during
  import, aggregation, or CSV export, because values above `2^53 - 1` stroops lose precision.
- Never combine amounts across distinct assets (for example, `XLM` and `USDC`).

### Formula-safe CSV

Spreadsheet applications (Excel, Google Sheets, LibreOffice Calc) evaluate cells that begin with
formula trigger characters. Any CSV export of user-supplied or externally sourced text fields
(such as `recipient`, `purpose`, `note`, `voidReason`, or `verificationReason`) must neutralize
formula injection before RFC 4180 quoting:

1. If a cell value starts with `=`, `+`, `-`, `@`, a tab (`\t`), or a carriage return (`\r`)—even
   after leading whitespace—prefix the value with a single quote (`'`).
2. Wrap fields containing commas, double quotes, newlines, or a neutralized prefix in double quotes
   (`"`), escaping internal double quotes by doubling them (`""`).
3. Keep numeric `amount` values positive and unsigned so they never start with `-` or `+` and do
   not require a leading apostrophe.
