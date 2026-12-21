# Publication and public API privacy

This page documents how AidTrace handles public API privacy, whitelisted public fields, beneficiary
redaction, and programme publication history. It is grounded in `server/records.ts`, the
`migrations/030_programme_publications.sql` schema, and response tests including
`tests/public-programme-privacy.test.ts`.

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
- **Implemented vs. planned roadmap scope.** Append-only programme publication decisions and
  publication-aware public API filtering (`#289`) are implemented. An application workflow for
  making those decisions (`#291`, `#292`, `#296`) is **not yet implemented on `main`**; there is no
  automatic publication.

All examples on this page use synthetic data.

## Publication approval workflow

### Stored publication history (`migrations/030_programme_publications.sql`, `#289`)

The schema stores explicit publication decisions separately from programme content:

- A programme with no publication events is private. The first event must explicitly publish a
  selected version; a withdrawal is a subsequent event retaining that selected version.
- Every event records its actor and timestamp. Events are sequential, alternate between published
  and withdrawn, and cannot be updated or deleted by the runtime role.
- The event table contains no beneficiary data, evidence keys, or public content. Public response
  fields continue to be controlled by the explicit allowlist documented below.

### Public API publication gate

`server/records.ts` uses publication history as a visibility gate:

- `GET /api/transparency` includes only records linked to a batch in a programme whose latest
  publication event is `published`. An organization's active workspace can still view its own
  records, and admins retain their existing access. Summary totals and facets use the same
  visibility boundary.
- `GET /api/records/:id` returns `404` for unpublished records to callers without private access.
  The owning organization, an admin, and the beneficiary viewing their own record retain existing
  private access.
- Records not linked to a published programme remain private to public callers. Publication events
  must be explicitly inserted through the database role; this change adds no automatic publication
  or publication-management HTTP endpoint.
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
