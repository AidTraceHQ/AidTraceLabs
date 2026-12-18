# API

All API responses are configured with `Cache-Control: no-store`. Error responses use `{ "error": "..." }` (per-IP rate-limit responses also include `"code": "rate_limit_exceeded"`). Protected writes require an allowed `Origin`, an authenticated session, and a valid CSRF token unless noted. List routes use bounded cursor pagination.

| Method and path                                                    | Access                                        | Purpose                                                                                              |
| ------------------------------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /api/_healthcheck`                                            | Public                                        | Process liveness; does not check database readiness.                                                 |
| `POST /api/auth/challenge`                                         | Public, allowed Origin                        | Create a short-lived wallet challenge.                                                               |
| `POST /api/auth/verify`                                            | Public, allowed Origin                        | Verify wallet signature and set session cookie.                                                      |
| `GET /api/me`                                                      | Optional session                              | Return current session, including its effective active organization, or `null`.                      |
| `POST /api/auth/logout`                                            | Optional session, Origin; CSRF when signed in | Revoke current session and clear cookie.                                                             |
| `POST /api/auth/logout-everywhere`                                 | Authenticated, CSRF                           | Revoke every session for the wallet.                                                                 |
| `GET /api/organizations`                                           | Authenticated                                 | List organizations available to the wallet and its active selection.                                 |
| `POST /api/organizations/active`                                   | Authenticated, CSRF                           | Select an authorized organization for this session.                                                  |
| `GET /api/transparency`                                            | Public; optional session changes projection   | Filter and page public records and summary/facets.                                                   |
| `GET /api/records/:id`                                             | Public; optional session changes projection   | Return one record with the same privacy projection as the list.                                      |
| `GET /api/beneficiary`                                             | Beneficiary or admin                          | Return records scoped to the session wallet and filters.                                             |
| `POST /api/records`                                                | Active organization member or admin, CSRF     | Create a record in the session's active organization and begin verification when a hash is supplied. |
| `PUT /api/records/:id`                                             | Owning organization or admin, CSRF            | Edit an allowed record.                                                                              |
| `POST /api/records/:id/void`                                       | Owning organization or admin, CSRF            | Void a record with a reason; does not delete it.                                                     |
| `POST /api/records/:id/verify`                                     | Authenticated, CSRF                           | Request a verification check.                                                                        |
| `GET /api/admin/roles`                                             | Admin                                         | Filter and page role assignments.                                                                    |
| `POST /api/admin/roles`                                            | Admin, CSRF                                   | Assign a role.                                                                                       |
| `DELETE /api/admin/roles/:address`                                 | Admin, CSRF                                   | Remove a role assignment.                                                                            |
| `GET /api/admin/organization-memberships`                          | Admin                                         | List organization memberships.                                                                       |
| `POST /api/admin/organization-memberships`                         | Admin, CSRF                                   | Grant a wallet membership in an organization.                                                        |
| `DELETE /api/admin/organization-memberships/:organization/:member` | Admin, CSRF                                   | Revoke a wallet's organization membership.                                                           |
| `GET /api/funding-commitments`                                     | Organization member or admin, scoped          | List funding commitments for the active organization (admins may filter by organization).            |
| `POST /api/funding-commitments`                                    | Organization member or admin, CSRF            | Create a funding commitment with committed, approved, allocated, and disbursed amounts.              |
| `GET /api/funding-commitments/:id`                                 | Organization member or admin, scoped          | Return one commitment with its full append-only version history.                                     |
| `POST /api/funding-commitments/:id/amend`                          | Organization member or admin, CSRF            | Correct amounts by appending a new version; earlier versions are retained and audited.               |
| `GET /api/audit`                                                   | Admin                                         | Filter and page audit events.                                                                        |

Organization membership is separate from the wallet-wide role: admins grant each wallet's membership, and a member can select only organizations to which it belongs. Active selection is stored per session. A legacy `organization` role automatically retains access to its own organization; admins may select any organization. Membership and selection changes are audited. Public record privacy projections are unchanged.

Funding commitments are a separate lifecycle from aid records: creating a commitment never writes an
aid record or disbursement batch. Amounts are held in four independently revised fields —
`committedAmount`, `approvedAmount`, `allocatedAmount`, and `disbursedAmount` — and every correction
appends a versioned change with actor, timestamp, and reason rather than overwriting history.
Commitments are scoped to the acting wallet's active organization; admins may target any existing
organization and may list across organizations. Commitment state changes are recorded in
`audit_events` with actions `funding_commitment_created` and `funding_commitment_amended`.

The two public read-only routes, `GET /api/transparency` and `GET /api/records/:id`, are documented in detail in [Public API](public-api.md), including the public field allowlist, pagination, and status codes.

The transparency query accepts `q`, `organization`, `asset`, `network`, `status`, `from`, `to`, `limit`, and `cursor`. Admin roles accept `role`, `q`, `limit`, and `cursor`; audit accepts `action`, `address`, `recordId`, `q`, `limit`, and `cursor`. The API validates filters and binds signed cursors to their query filters.

List responses include `nextCursor` and `hasMore`. `GET /api/transparency` also includes `total`, the number of records matching the bound filters, independent of `limit` and `cursor`.

Authentication challenge inputs are `{ address, network }`. Signature verification accepts `{ challengeId, address, network, signature }`. Record write fields are validated server-side; mutating request bodies include `csrfToken`.

Record responses may include a `verification` object with the latest check's evidence. When Horizon reports a transaction memo, `verification.memo` holds its value and `verification.memoType` holds one of `text`, `id`, `hash`, or `return`; both are omitted when the transaction has no memo (`none`) or the result did not reach a transaction (`not-found`, `pending`, `unverified`). An `id` memo is a uint64 returned as a decimal string, and `hash`/`return` memos keep Horizon's base64 encoding. The memo is capture-only evidence for reconciliation and never affects whether a record is `verified` or `mismatch`. Consent-off public projections omit both fields, like the other withheld verification details.
Every record in list, single-record, create, edit, verify and void responses includes `version`, a positive integer that starts at `1`. Each successful `PUT /api/records/:id` and `POST /api/records/:id/void` increases it by one; verification checks do not change it. `PUT /api/records/:id` accepts an optional `expectedVersion`: send the `version` the edit started from. A value that is not a positive integer returns `400`. If the record's current `version` differs, the edit is rejected with `409` and `{ "error": "Record changed concurrently. Refresh before editing." }`, and nothing is changed. Without `expectedVersion`, the server checks against the version it read at the start of the same request, so the edit succeeds unless another write lands during that request.

When a per-IP rate limit is exceeded, the API responds with HTTP `429`, a `Retry-After` header, and `{ "error": "Too many requests. Wait a few minutes and try again.", "code": "rate_limit_exceeded" }`.

See the route handlers in `server/auth.ts` and `server/records.ts` for exact schemas and response fields. Contract-level integration tests are in `tests/backend.test.ts`.
