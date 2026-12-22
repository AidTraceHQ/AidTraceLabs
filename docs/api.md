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
| `POST /api/payment-imports/preview`                                | Active organization member or admin, CSRF     | Validate a payment CSV preview without writing records or starting verification.                     |
| `POST /api/payment-imports/commit`                                 | Active organization member or admin, CSRF     | Atomically commit a valid preview/CSV using an idempotent retry key; records stay `unverified`.      |
| `GET /api/admin/roles`                                             | Admin                                         | Filter and page role assignments.                                                                    |
| `POST /api/admin/roles`                                            | Admin, CSRF                                   | Assign a role.                                                                                       |
| `DELETE /api/admin/roles/:address`                                 | Admin, CSRF                                   | Remove a role assignment.                                                                            |
| `GET /api/admin/organization-memberships`                          | Admin                                         | List organization memberships.                                                                       |
| `POST /api/admin/organization-memberships`                         | Admin, CSRF                                   | Grant a wallet membership in an organization.                                                        |
| `DELETE /api/admin/organization-memberships/:organization/:member` | Admin, CSRF                                   | Revoke a wallet's organization membership.                                                           |
| `GET /api/audit`                                                   | Admin                                         | Filter and page audit events.                                                                        |
| `POST /api/programmes/:programmeId/auditor-assignments`            | Organization owner, CSRF                      | Ask an independent wallet to review one programme.                                                   |
| `GET /api/programmes/:programmeId/auditor-assignments`             | Organization owner or admin                   | List the programme's reviewer assignments with their full history.                                   |
| `GET /api/programmes/:programmeId/review`                          | Active reviewer, owner or admin               | Return the programme and its disbursement batches.                                                   |
| `GET /api/auditor-assignments`                                     | Authenticated                                 | List assignments that name the session wallet as reviewer.                                           |
| `GET /api/auditor-assignments/:assignmentId`                       | Assigned reviewer, owner or admin             | Return one assignment with its full history.                                                         |
| `POST /api/auditor-assignments/:assignmentId/accept`               | Assigned reviewer, CSRF                       | Accept a requested assignment.                                                                       |
| `POST /api/auditor-assignments/:assignmentId/decline`              | Assigned reviewer, CSRF                       | Decline a requested assignment.                                                                      |
| `POST /api/auditor-assignments/:assignmentId/revoke`               | Assigned reviewer, owner or admin, CSRF       | End a requested or active assignment; a reason is required.                                          |

Organization membership, role scopes, selection, and tenant isolation are documented in [Organizations and access](organizations-and-access.md). Membership is separate from the wallet-wide role: admins grant each wallet's membership, and a member can select only organizations to which it belongs. Active selection is stored per session. A legacy `organization` role automatically retains access to its own organization; admins may select any organization. Membership and selection changes are audited. Public record privacy projections are unchanged.

Independent reviewer assignments are scoped to one programme. The organization's own wallet (the owner) requests an assignment with `{ reviewerWallet, note? }`; the reviewer must not be the organization or one of its members. The reviewer accepts or declines, so the organization never approves its own request, and only an `active` assignment opens `GET /api/programmes/:programmeId/review` to that reviewer, for that programme only. The reviewer, the owner or an admin can revoke with `{ reason }`. `accept`, `decline` and `revoke` accept an optional `expectedVersion`; a stale value returns `409` and changes nothing. A reviewer can hold one `requested` or `active` assignment per programme at a time, and `declined` and `revoked` are final. Each change appends a numbered version to the assignment's `history` and an `auditor_assignment_*` audit event with the actor and time, in one transaction; earlier versions are never rewritten. Missing and out-of-scope programmes and assignments both return `404`. List routes return at most 100 assignments, newest first. An assignment records oversight only and makes no finding about the organization.

The two public read-only routes, `GET /api/transparency` and `GET /api/records/:id`, are documented in detail in [Public API](public-api.md), including the public field allowlist, pagination, and status codes.

The transparency query accepts `q`, `organization`, `asset`, `network`, `status`, `from`, `to`, `limit`, and `cursor`. Admin roles accept `role`, `q`, `limit`, and `cursor`; audit accepts `action`, `address`, `recordId`, `q`, `limit`, and `cursor`. The API validates filters and binds signed cursors to their query filters.

List responses include `nextCursor` and `hasMore`. `GET /api/transparency` also includes `total`, the number of records matching the bound filters, independent of `limit` and `cursor`.

Payment import preview accepts a CSV body (or JSON `{ "csv": "..." }`) with the documented record columns and returns per-row validation errors, duplicate network/transaction-hash detection, and normalized rows without writing anything. Commit accepts the preview output (`preview` or `rows`) or the same CSV, requires a `retryKey` (or `Idempotency-Key` header), validates all rows again, and commits every row in one transaction or none. Retrying the same key with the same rows replays the stored result; reusing a key for different rows returns `409`. Imported records remain `unverified`, do not trigger Horizon verification, and each import is audited.

Authentication challenge inputs are `{ address, network }`. Signature verification accepts `{ challengeId, address, network, signature }`. Record write fields are validated server-side; mutating request bodies include `csrfToken`.

Record responses may include a `verification` object with the latest check's evidence. When Horizon reports a transaction memo, `verification.memo` holds its value and `verification.memoType` holds one of `text`, `id`, `hash`, or `return`; both are omitted when the transaction has no memo (`none`) or the result did not reach a transaction (`not-found`, `pending`, `unverified`). An `id` memo is a uint64 returned as a decimal string, and `hash`/`return` memos keep Horizon's base64 encoding. The memo is capture-only evidence for reconciliation and never affects whether a record is `verified` or `mismatch`. Consent-off public projections omit both fields, like the other withheld verification details.
Every record in list, single-record, create, edit, verify and void responses includes `version`, a positive integer that starts at `1`. Each successful `PUT /api/records/:id` and `POST /api/records/:id/void` increases it by one; verification checks do not change it. `PUT /api/records/:id` accepts an optional `expectedVersion`: send the `version` the edit started from. A value that is not a positive integer returns `400`. If the record's current `version` differs, the edit is rejected with `409` and `{ "error": "Record changed concurrently. Refresh before editing." }`, and nothing is changed. Without `expectedVersion`, the server checks against the version it read at the start of the same request, so the edit succeeds unless another write lands during that request.

When a per-IP rate limit is exceeded, the API responds with HTTP `429`, a `Retry-After` header, and `{ "error": "Too many requests. Wait a few minutes and try again.", "code": "rate_limit_exceeded" }`.

Funding commitments have no endpoint. The stage amounts and append-only history described in [funding lifecycle and budget controls](funding-lifecycle.md) are not stored in the database and are not returned by any route.

See the route handlers in `server/auth.ts`, `server/records.ts` and `server/auditor-assignments.ts` for exact schemas and response fields. Contract-level integration tests are in `tests/backend.test.ts` and `tests/auditor-assignments-api.test.ts`.

## Delivery accountability states (UI)

The frontend renders four separate accountability labels so users can distinguish what is verified from what is only reported or acknowledged:

| Label                  | Meaning                                               |
| ---------------------- | ----------------------------------------------------- |
| Payment verified       | The payment matched a successful Stellar transaction. |
| Delivery reported      | Delivery of aid to the beneficiary was reported.      |
| Acknowledged           | The beneficiary acknowledged receipt.                 |
| Independently verified | An independent reviewer verified the delivery.        |

The component lives in `src/delivery/AccountabilityStates.tsx` with styles in `src/delivery/accountability.css`, and is rendered on the public-ledger panel in `src/App.tsx`.

Each state carries its own count; counts are never added together. Every state has a distinct text label and symbol, so the UI works without relying on colour. States are rendered as focusable buttons with distinct `aria-label` values for keyboard access. Beneficiary personal data stays off-chain, evidence stays private, and a hash proves integrity only — it does not establish truth.
