# Publication and public API privacy

This page documents how AidTrace handles public API privacy, whitelisted public fields, beneficiary
redaction, and the planned publication approval workflow. It is grounded in `server/records.ts` and
the response tests in `tests/public-programme-privacy.test.ts` and `tests/public-api-docs.test.ts`.

For the full query-parameter reference and pagination headers, see [Public API](public-api.md). For
route authorization across all roles, see [API](api.md). For verification statuses and reconciliation
boundaries, see [Payment verification and reconciliation](payment-verification-and-reconciliation.md).

## Boundaries

- **Public endpoints are strictly read-only.** `GET /api/transparency` and `GET /api/records/:id`
  never create, edit, verify, void, or publish records, and AidTrace never executes payments.
- **Beneficiary identity is excluded by default.** For any record without explicit recipient consent
  (`recipientConsent: false`), public output replaces `recipient` with a deterministic pseudonym
  (`Beneficiary-` plus 12 lowercase hexadecimal characters), empties `recipientAddress`, `txHash`,
  and `note`, and strips sensitive transaction details from `verification`.
- **Money sent and aid delivered are separate.** `summary.byStatus` reports amounts recorded as sent
  per status and asset. Public output never claims delivery, wallet control, or beneficiary impact.
- **Implemented vs. planned roadmap scope.** Explicit publication approval workflows and
  unpublished-record filtering (`#291`, `#292`, `#296`) are tracked separately and are **not yet
  implemented on `main`**. Each section below marks what is live today versus planned so contributors
  do not rely on unsupported fields or endpoints.

All examples on this page use synthetic data.

## Publication approval workflow

### Planned workflow (`#291`, `#292`, `#296` — not yet implemented on `main`)

The planned publication model separates internal drafting/review from public visibility:

- Records and programme summaries remain unpublished while in draft or awaiting approval.
- Explicit publication approval is required before a record or programme enters public API output.
- Public endpoints must exclude unpublished records and never leak beneficiary identity, internal
  review notes, or evidence files.

### Current behavior on `main` (`server/records.ts`)

On current `main`, there is no separate publication approval state or `published` column on
`aid_records`:

- `GET /api/transparency` and `GET /api/records/:id` query `aid_records` directly and apply the
  `publicRecord` privacy projection to every record returned to anonymous callers or non-owner
  sessions.
- No `publicationStatus`, `published`, or `approvedAt` field is returned on `main`.
- Passing an unsupported status such as `?status=draft` or `?status=unpublished` to
  `GET /api/transparency` is rejected with HTTP `400` and `{ "error": "Invalid status filter." }`.

## Whitelisted public API fields

When a caller is anonymous—or authenticated as a `donor`, a non-owning `organization`, or a
`beneficiary` viewing another recipient's record—`server/records.ts` applies `publicRecord(record, consent)`.

### Record fields (`recipientConsent: false`)

| Field                                                            | Public value                                                                            |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `id`, `purpose`, `amount`, `asset`, `assetIssuer`                | Returned as stored.                                                                     |
| `network`, `date`, `status`, `createdAt`, `updatedAt`, `version` | Returned as stored.                                                                     |
| `organization`, `organizationName`, `createdBy`                  | Returned as stored (organization and creating wallet).                                  |
| `recipientConsent`                                               | `false`.                                                                                |
| `recipient`                                                      | Replaced with `Beneficiary-<12 hex chars>` (HMAC-SHA256 of `recipientAddress`).         |
| `recipientAddress`, `txHash`, `note`                             | Replaced with `""` (empty string).                                                      |
| `verification`                                                   | Filtered to the whitelisted verification fields below (or omitted if not yet verified). |

### Verification fields (`recipientConsent: false`)

| Field                                                                         | Public value |
| ----------------------------------------------------------------------------- | ------------ |
| `status`, `checkedAt`, `network`, `differences`, `reason`, `sourceAccount`    | Returned.    |
| `amount`, `asset`, `assetIssuer`                                              | Returned.    |
| `destination`, `link`, `createdAt`, `ledger`, `memo`, `memoType`, `reference` | Removed.     |

### Always excluded from public output

Public responses never expose:

- Beneficiary names, wallet addresses, private notes, transaction hashes, or memos when
  `recipientConsent` is `false`
- Evidence files, storage keys, or evidence download links
- Audit logs, sessions, CSRF tokens, or role assignments
- Internal database column names (such as `recipient_name`, `recipient_wallet`, `actor_wallet`, or
  `differences_json`)

### Who can view unredacted fields

| Caller                                                             | `GET /api/transparency` | `GET /api/records/:id` |
| ------------------------------------------------------------------ | ----------------------- | ---------------------- |
| Anonymous                                                          | Public projection       | Public projection      |
| `donor` or non-owning `organization`                               | Public projection       | Public projection      |
| `beneficiary` (own record: `session.address === recipientAddress`) | Public projection       | Full record            |
| `beneficiary` (another recipient's record)                         | Public projection       | Public projection      |
| Owning `organization` (`activeOrganization === organization`)      | Full record             | Full record            |
| `admin`                                                            | Full record             | Full record            |
| Any caller when `recipientConsent` is `true`                       | Full record             | Full record            |

Responses are always sent with `Cache-Control: no-store`.

## Example public responses

### `GET /api/transparency` (anonymous, `recipientConsent: false`)

```json
{
  "facets": {
    "organizations": ["GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
    "assets": ["USDC"]
  },
  "summary": {
    "byStatus": [{ "status": "verified", "asset": "USDC", "amount": "25" }]
  },
  "total": 1,
  "records": [
    {
      "id": "0123456789abcdef0123456789abcdef",
      "recipient": "Beneficiary-a1b2c3d4e5f6",
      "recipientAddress": "",
      "purpose": "Winter blankets",
      "amount": "25",
      "asset": "USDC",
      "assetIssuer": "",
      "network": "testnet",
      "txHash": "",
      "date": "2026-12-01",
      "note": "",
      "organization": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "organizationName": "Example Relief Org",
      "createdAt": "2026-12-01T10:00:00.000Z",
      "status": "verified",
      "createdBy": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "recipientConsent": false,
      "version": 1,
      "verification": {
        "status": "verified",
        "checkedAt": "2026-12-01T11:00:00.000Z",
        "network": "testnet",
        "differences": [],
        "sourceAccount": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "amount": "25",
        "asset": "USDC"
      }
    }
  ],
  "nextCursor": null,
  "hasMore": false
}
```

### `GET /api/records/:id`

Returns `{ "record": { ... } }` with the exact same record shape and privacy projection as one entry
in `records` above. An unknown id returns HTTP `404` with `{ "error": "Record not found." }`.
