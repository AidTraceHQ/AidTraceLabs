# In-app notifications and privacy

This page defines the in-app notification event contract, recipient authorization boundaries,
deduplication rules, privacy allowlists, read-state semantics, and category preferences for
AidTrace.

## Current implementation status

**In-app notifications are not yet implemented on `main`.**

- `migrations/` currently contains no notifications or notification-preferences tables.
- `server/app.ts` mounts only `authRouter`, `recordsRouter`, and `GET /api/_healthcheck`.
  Unmatched paths such as `/api/notifications` and `/api/notifications/preferences` return HTTP
  `404` (`{ "error": "Route not found." }`).
- This document defines the contributor contract for the planned in-app notification drafts
  (`#345` workflow notification persistence, `#346` tenant-scoped inbox API, and `#347`
  membership-scoped category preferences), aligned with the authentication (`server/auth.ts`),
  organization membership (`server/records.ts`, `server/organization-policy.ts`,
  `server/organization-context.ts`), append-only audit log
  (`migrations/005_audit_events_append_only.sql`), and public privacy projection rules already
  implemented in this repository.
- **External delivery is out of scope.** Email, webhook, SMS, and push alerts are excluded from
  this guide (see the separate [Webhook or Email Alerts](issues/10-webhook-email-alerts.md)
  backlog note).

All examples below use synthetic data and represent the planned `#345`–`#347` contract unless noted
as live today.

## Existing security and tenant primitives (implemented today)

Any notification implementation must reuse these existing boundaries rather than inventing a
parallel authorization or privacy layer:

- **Session identity (`server/auth.ts`):** Wallet challenge/signature login with HttpOnly, Secure,
  `SameSite=Lax` cookies. Unauthenticated calls to protected routes return `401` with
  `Cache-Control: no-store`.
- **Organization membership vs. wallet role (`migrations/008_organization_memberships.sql`,
  `server/records.ts`, `server/organization-policy.ts`):** Tenant access is authorized by
  membership in the active organization, not solely by a global wallet role. `canPerform` in
  `server/organization-policy.ts` is default-deny and rejects cross-organization memberships and
  unknown roles.
- **CSRF and Origin checks (`server/records.ts`, `server/http-security.ts`):** State-changing
  authenticated requests require an allowed `Origin` and a valid `csrfToken`.
- **Append-only audit history (`migrations/005_audit_events_append_only.sql`):** `audit_events`
  cannot be updated or deleted by `aidtrace_runtime`. Notifications are a convenience inbox and
  never replace or alter mandatory audit events.

## Supported events, recipients, and deduplication (planned `#345`)

### Event and category allowlist

Notification writes must enforce a closed allowlist of event types and categories. Unknown event
types or categories must be rejected before persistence.

| Category       | Allowlisted event types                                                                         | Subject type   | Triggering workflow                                              |
| -------------- | ----------------------------------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------- |
| `verification` | `record.verification_mismatch`, `record.verification_not_found`, `record.verification_verified` | `aid_record`   | Verification check outcome recorded in `verification_results`    |
| `records`      | `record.voided`                                                                                 | `aid_record`   | Record voided via `POST /api/records/:id/void`                   |
| `disputes`     | `dispute.opened`, `dispute.state_changed`                                                       | `dispute`      | Dispute opened or transitioned (`migrations/027_disputes.sql`)   |
| `membership`   | `organization.membership_granted`, `organization.membership_revoked`                            | `organization` | Admin membership change on `/api/admin/organization-memberships` |

Notifications must never claim delivery of physical aid or promise outcomes beyond recorded state
transitions.

### Recipient scoping

- Every notification is scoped to one `(organizationWallet, recipientWallet)` pair.
- Recipients must hold an authorized membership for `organizationWallet` (or be the affected
  member on a membership change). A wallet without membership in that organization never receives
  or reads that organization's notifications.
- There are no public or anonymous notification feeds.

### Deduplication

- Every source workflow event produces at most one notification per
  `(organizationWallet, recipientWallet, eventType, sourceEventId)`.
- Persistence enforces this with a unique constraint and conflict-safe insert
  (`ON CONFLICT DO NOTHING`) so request retries, scheduled re-checks (`npm run records:reverify`),
  or replayed handlers do not create duplicate inbox entries.

## Privacy: allowed display fields and exclusions

Notification rows are designed for minimal inbox triage while keeping sensitive program and
beneficiary data out of notification storage and responses.

### Allowed display fields

| Field                | Type / format                               | Purpose                                                                                   |
| -------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `id`                 | Opaque identifier                           | Stable row ID for read-state updates and cursor tie-breaking.                             |
| `organizationWallet` | Stellar Ed25519 public key                  | Tenant scope owning the workflow event.                                                   |
| `recipientWallet`    | Stellar Ed25519 public key                  | Member wallet authorized to view this notification.                                       |
| `category`           | Allowlisted category string                 | Matches member preference controls (`verification`, `records`, `disputes`, `membership`). |
| `eventType`          | Allowlisted event type string               | Exact workflow transition that generated the notification.                                |
| `subjectType`        | `aid_record` \| `dispute` \| `organization` | Kind of internal record referenced.                                                       |
| `subjectId`          | Opaque internal identifier                  | Reference to fetch authorized details through the primary route.                          |
| `summary`            | Short generic non-PII text                  | Safe inbox label (for example, `"Verification mismatch on record ..."`).                  |
| `createdAt`          | ISO-8601 UTC timestamp                      | Event recording time; primary descending sort key.                                        |
| `readAt`             | ISO-8601 UTC timestamp or `null`            | When the recipient marked the notification read, or `null` if unread.                     |

Planned notification item shape (illustrative `#345`/`#346` contract; not a live route on `main`):

```json
{
  "id": "0123456789abcdef0123456789abcdef",
  "organizationWallet": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "recipientWallet": "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
  "category": "verification",
  "eventType": "record.verification_mismatch",
  "subjectType": "aid_record",
  "subjectId": "abcdef0123456789abcdef0123456789",
  "summary": "Verification reported a mismatch on aid record abcdef0123456789abcdef0123456789.",
  "createdAt": "2026-12-01T12:00:00.000Z",
  "readAt": null
}
```

### Strictly excluded fields

The following data must **never** appear in notification summaries, stored payloads, or inbox
responses:

- Beneficiary names (`recipientName`) and beneficiary wallet addresses (`recipientAddress`)
- Private record `note` fields and consent-off verification details (`txHash`, `destination`,
  `ledger`, `link`, `memo`, `memoType`, `reference`), consistent with `publicRecord` in
  `server/records.ts`
- Evidence files, storage keys, or signed URLs
- Session cookies, `sessionToken`, `csrfToken`, wallet signatures, or secrets (`SESSION_SECRET`,
  `PSEUDONYM_SECRET`)
- Identifiers, counts, or metadata belonging to another organization

## Inbox pagination and read-state behavior (planned `#346`)

- **Authorization:** Authenticated members may list and update **only** notifications matching both
  their session wallet (`recipientWallet`) and their active authorized organization
  (`organizationWallet`). Requests without a session return `401`; requests targeting an
  unauthorized organization return `403`.
- **Bounded, stable pagination:** Follows the existing `readPage` / `sendPage` conventions in
  `server/records.ts` and [Public API](public-api.md): `limit` is an integer from `1` to `100`
  (default `20`), ordered by `(created_at DESC, id DESC)`, with a signed HMAC `cursor` bound to
  the query filters and `Cache-Control: no-store`.
- **Idempotent read-state updates:** Marking a notification as read sets `readAt` when `null` and
  succeeds without error if `readAt` is already set, preserving the first read timestamp. Updating
  a notification that does not exist or belongs to another user or organization returns `404`
  without revealing whether the ID exists elsewhere.
- **Error contract:** Invalid pagination, unknown filters, or malformed bodies return `400` with
  `{ "error": "..." }`; CSRF or Origin failures return `403`; rate-limit exhaustion returns `429`
  with `"code": "rate_limit_exceeded"`; transient database outages return `503`.

## Membership-scoped category preferences (planned `#347`)

- **Scope:** Preferences are stored per `(organizationWallet, memberWallet)` membership. A member
  can read and update only their own preferences within an authorized organization.
- **Explicit defaults:** Every documented category has an explicit boolean default (`true` for
  `verification`, `records`, `disputes`, and `membership`) so behavior is predictable before any
  custom preference row is saved.
- **Allowlist validation:** Updates may modify only documented categories. Supplying an unknown
  category key or a non-boolean value rejects the entire request with HTTP `400`.
- **History immutability:** Changing notification preferences affects only future inbox delivery or
  filtering. Preference edits **never** rewrite, delete, or retroactively hide existing
  notification rows, and **never** suppress, alter, or delete mandatory `audit_events`.
- **No outbound subscriptions:** Preferences control in-app categories only; there are no email,
  webhook, SMS, or push subscriptions.

Planned preference payload shape (illustrative `#347` contract; not a live route on `main`):

```json
{
  "organizationWallet": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "memberWallet": "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
  "categories": {
    "verification": true,
    "records": true,
    "disputes": true,
    "membership": true
  }
}
```

See also [API routes](api.md), [Public API](public-api.md), [Security](security.md),
[Architecture](architecture.md), and
[Webhook or Email Alerts](issues/10-webhook-email-alerts.md).
