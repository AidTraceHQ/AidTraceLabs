# Public API

This page documents the public, read-only routes: `GET /api/transparency`, `GET /api/records/:id`, and `GET /api/public/programmes/:id`. It is written from `server/records.ts` and `server/programme-publication.ts`. The general route table is in [API](api.md), and what the verification status means is in [Payment verification](payment-verification.md).

## What the public API is, and is not

- **These routes are read-only.** They never create, change, verify, or void a record, never publish or withdraw a programme, and never move funds. AidTrace does not execute payments.
- **Only approved fields are returned.** The public projection is an explicit allowlist. Private beneficiary data and evidence files are never part of a public response.
- **Money sent and aid delivered are separate.** A record shows that a payment was made and whether a matching Stellar transaction was found. It does not show that the aid reached, or was used by, the beneficiary. See [Payment verification](payment-verification.md).
- **No integration or availability promise.** This page describes how the routes behave today. It makes no service level or uptime commitment, and it does not describe any external integration.

All examples on this page use synthetic data.

## Routes

| Method and path                  | Access                                       | Returns                                          |
| -------------------------------- | -------------------------------------------- | ------------------------------------------------ |
| `GET /api/transparency`          | Public; an optional session changes the view | A page of records, a status summary, and facets. |
| `GET /api/records/:id`           | Public; an optional session changes the view | One record with the same privacy projection.     |
| `GET /api/public/programmes/:id` | Public                                       | The latest published snapshot of a programme.    |

No login is needed. Without a session, or with a session that does not own the record, the response is the public projection described below. Only the owning organization and admins (and, for a single record, the recipient wallet itself) see the private fields.

Responses are sent with `Cache-Control: no-store`.

## `GET /api/transparency`

### Query parameters

All parameters are optional. Every value is a string of at most 160 characters.

| Parameter      | Meaning                                                                        | Valid values                                                               |
| -------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `network`      | Only records on this network.                                                  | `testnet` or `mainnet`.                                                    |
| `status`       | Only records with this status.                                                 | `verified`, `mismatch`, `not-found`, `unverified`, `pending`, or `voided`. |
| `organization` | Only records from this organization wallet.                                    | A valid Stellar public key.                                                |
| `asset`        | Only records in this asset.                                                    | 1 to 12 letters or digits. Matched case-insensitively.                     |
| `from`, `to`   | Only records with a disbursement date on or after `from` or on or before `to`. | A real calendar date as `YYYY-MM-DD`. `from` must not be later than `to`.  |
| `q`            | Text search over the purpose, the organization name, and the record id.        | A non-empty string.                                                        |
| `limit`        | Page size.                                                                     | An integer from 1 to 100. Defaults to 20.                                  |
| `cursor`       | Continue from a previous page.                                                 | The `nextCursor` value from the previous response, unchanged.              |

### Response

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

| Field                                   | Meaning                                                                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `records`                               | The current page, newest first (`createdAt`, then `id`).                                                                |
| `total`                                 | How many records match the filters, independent of `limit` and `cursor`.                                                |
| `summary.byStatus`                      | The total amount for each status and asset across all matching records, not only the current page.                      |
| `facets.organizations`, `facets.assets` | Every organization wallet and asset code that has a record, for building filters. They are not narrowed by the filters. |
| `nextCursor`                            | An opaque, signed cursor for the next page, or `null` on the last page.                                                 |
| `hasMore`                               | `true` when another page exists.                                                                                        |

The `summary` amounts are totals per status. They are money recorded as sent. They are not a measure of aid delivered, and AidTrace reports no delivery figure.

### Pagination

- Pages are ordered by `createdAt` and then `id`, newest first, so a page never reorders while you read it.
- To read the next page, send the same filters with `cursor` set to the `nextCursor` of the previous response. Do not build or edit a cursor.
- The cursor is signed and bound to the filters of the request that produced it. Changing a filter, or sending a cursor that was altered, returns `400` with `Invalid pagination cursor.`.
- Each response also sets `X-Has-More` and, when there is a next page, `X-Next-Cursor` and a `Link` header with `rel="next"` that already carries `limit` and `cursor`.

## `GET /api/records/:id`

Returns `{ "record": { ... } }` with the same record shape and the same privacy projection as one entry of `records` above. An unknown id returns `404` with `{ "error": "Record not found." }`.

## `GET /api/public/programmes/:id`

Returns the snapshot an organization chose to publish for a programme. Publishing freezes the snapshot: payments recorded later do not appear until the organization publishes again. A programme that was never published and one whose publication was withdrawn both return `404` with `{ "error": "Programme is not published." }`. Withdrawal does not delete anything; the publication history stays available to the organization and admins.

```json
{
  "programme": {
    "id": "prog-winter-2026",
    "name": "Winter food parcels",
    "organizationWallet": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "organizationName": "Example Relief Org",
    "publicationVersion": 3,
    "publishedAt": "2026-12-01T10:00:00.000Z",
    "moneySent": [
      {
        "network": "testnet",
        "asset": "USDC",
        "assetIssuer": null,
        "amount": "40",
        "paymentCount": 3
      }
    ],
    "aidDelivered": null
  }
}
```

Only these fields are returned; anything else is dropped even if it was stored with the snapshot. `moneySent` totals only verified, non-voided payments linked to the programme through a disbursement batch that was not cancelled. `aidDelivered` is a separate measure. AidTrace does not record delivery yet, so it is always `null` and is never derived from `moneySent`. Beneficiary names and wallets, transaction hashes, notes, evidence files, and who published or withdrew the programme are never part of the response.

## Public fields

For a record whose recipient has not given consent (`recipientConsent` is `false`), the public projection is:

| Field                                                                                                                     | Public value                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `id`, `purpose`, `amount`, `asset`, `assetIssuer`                                                                         | Returned as stored.                                                                          |
| `network`, `date`, `status`, `createdAt`, `updatedAt`, `version`                                                          | Returned as stored.                                                                          |
| `organization`, `organizationName`, `createdBy`                                                                           | Returned as stored. These are the organization and the wallet that created the record.       |
| `recipient`                                                                                                               | Replaced by a stable label of the form `Beneficiary-` followed by 12 hexadecimal characters. |
| `recipientAddress`, `txHash`, `note`                                                                                      | Replaced by an empty string.                                                                 |
| `verification.status`, `checkedAt`, `network`, `differences`, `reason`, `sourceAccount`, `amount`, `asset`, `assetIssuer` | Returned as stored.                                                                          |
| `verification.destination`, `link`, `createdAt`, `ledger`, `memo`, `memoType`, `reference`                                | Removed.                                                                                     |

When the recipient has given consent, the record is returned in full, including the recipient name, recipient wallet, transaction hash, note, and the full verification details.

These are never part of any public response:

- beneficiary names and wallets for records without consent
- evidence files and their storage keys
- audit events, sessions, and role assignments

## Status codes

| Code  | When                                                                                                                                                                                                                                                                                                       |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200` | The request was valid.                                                                                                                                                                                                                                                                                     |
| `400` | A filter or pagination value is invalid. The body is `{ "error": "..." }`, for example `Invalid network filter.` or `limit must be an integer between 1 and 100.`.                                                                                                                                         |
| `404` | `GET /api/records/:id`: no record has that id. `GET /api/public/programmes/:id`: the programme is not currently published.                                                                                                                                                                                 |
| `429` | A per-IP limit was exceeded. `GET /api/transparency` allows 600 requests per 15 minutes by default. `GET /api/records/:id` also counts toward the API-wide limit of 120 requests per 15 minutes. Deployments can change both. The response has a `Retry-After` header and `"code": "rate_limit_exceeded"`. |
| `503` | The database was briefly unavailable. The body is `{ "error": "database_unavailable" }`. Retry later.                                                                                                                                                                                                      |

## Notes for consumers

- Treat `verification.status` as the result of a payment check, not as proof of delivery or of who controls a wallet.
- A `voided` record stays in the list with status `voided`. Voiding does not delete it.
- Do not try to rebuild a hidden field, for example by comparing the `Beneficiary-` labels with outside data.
