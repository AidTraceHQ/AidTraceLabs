# Organizations and access

This page explains how organization membership, role scopes, and tenant isolation work, and how UI
visibility differs from server authorization. It is written from `server/auth.ts`,
`server/records.ts`, `server/organization-context.ts`, `server/organization-policy.ts`,
`migrations/008_organization_memberships.sql`, and `src/organizations/OrganizationSwitcher.tsx`.
The general route table is in [API](api.md), table definitions are in
[Backend design](backend-design.md), and the route contracts are exercised by
`tests/backend.test.ts`; the helper modules are exercised by `tests/organization-context.test.ts`
and `tests/organization-policy.test.ts`. All examples use synthetic wallets.

## What an organization is

An organization is a row in the `organizations` table, keyed by its Stellar wallet address. That
address is also the payment source account that record verification compares Horizon transactions
against. An organization is not a user; it is the workspace that aid records belong to.

A wallet gains organization access in exactly two ways:

1. It holds the wallet-wide `organization` role. That wallet's own address is its organization, and
   it keeps that access automatically (a legacy single-organization case).
2. An admin grants it a row in `organization_memberships` for some other organization's wallet.

Admins are not members of any organization. They may nevertheless select and act on any
organization, because their wallet-wide role already authorizes those operations.

## Wallet roles are organization-agnostic

`wallet_roles` stores one role per wallet: `donor`, `organization`, `beneficiary`, or `admin`. A
wallet without a row defaults to `donor`. The role scopes route families, not organizations:

- `admin` gates the admin role routes, the admin membership routes, and the audit route.
- `beneficiary` (or `admin`) gates `GET /api/beneficiary`, which returns records scoped to the
  session wallet as recipient.
- Record writes require an active organization for the session (see below) or the `admin` role.
- `donor` sessions and anonymous visitors get the same public projections as everyone else.

## Membership

`organization_memberships` stores `(organization_wallet, member_wallet)` plus `granted_by`,
`created_at`, and a constrained per-membership role (`owner`, `manager`, `recorder`, or `auditor`).
Existing grants receive `manager` when migration 011 adds the role column. The composite primary
key prevents duplicate grants, and `organization_memberships_member_idx(member_wallet,
organization_wallet)` supports listing a wallet's authorized workspaces. Membership rows are
created only by an admin through `POST /api/admin/organization-memberships` and removed only through
the matching `DELETE` route.
Granting requires the admin role, an allowed origin, and the session CSRF token.

Granting is idempotent: re-granting an existing membership performs no write, returns
`201 { "ok": true }`, and emits no audit event. Revoking a membership that does not exist returns
`404`. Grants and revocations that do change state write the `organization_membership_granted` and
`organization_membership_revoked` audit actions.

## Selecting the active organization

The active organization is stored per session in `sessions.active_organization_wallet`, never in
the client. Selection happens only through `POST /api/organizations/active` with
`{ "csrfToken": "...", "organizationWallet": "G..." }`, or `organizationWallet: null` to clear it.
The server accepts the requested wallet only when the session's wallet is an admin, holds the
`organization` role for that exact wallet, or has a membership row for it; anything else is
`403`. A successful change writes the `organization_context_selected` audit action. There is no
`X-Organization-Id` header and no body field that sets the target organization of a record write.

Because selection lives in the session, every request re-derives the effective organization from
the stored value under the current role and memberships:

- An admin session keeps any organization it selected.
- A session with a membership row for the selected organization keeps it.
- A session holding the `organization` role keeps a selection equal to its own wallet address.
- A session holding the `organization` role with no selection resolves to its own wallet address.
- Donor and beneficiary sessions never resolve to an organization.

This derivation is why a revoked membership takes effect on the very next request, without waiting
for the session to expire.

## Tenant isolation on the server

Every write derives its organization from the session, and the target organization of a created
record is never taken from the request body:

- `POST /api/records` uses the session's effective active organization, or the admin's own wallet.
  A session with neither is rejected with the wallet-role message below.
- `PUT /api/records/:id` and `POST /api/records/:id/void` require the record's organization to equal
  the session's active organization unless the session is admin. The `UPDATE` statements
  additionally constrain `organization_wallet`, so a row can never be moved across tenants by a
  concurrent edit.
- `GET /api/beneficiary` returns only records whose recipient wallet is the session wallet.
- `GET /api/audit` and the admin routes are admin-only.
- `GET /api/transparency` and `GET /api/records/:id` stay public and apply the consent-aware
  projection; only an admin session, a session whose active organization owns the record, or (for a
  single record) the recipient wallet sees private fields.

Revocation is the boundary case that proves isolation: once an admin removes a member's row, that
member's next `GET /api/me` reports `activeOrganization: null`, private record fields fall back to
the public projection, and record writes fail with `403`. Deleting an organization clears the stored
selection through the foreign key's `ON DELETE SET NULL`.

## Role scopes within an organization

`server/organization-policy.ts` is a pure, default-deny capability table used for organization
scope decisions. It names four per-organization roles and the capabilities each grants:

| Role       | Capabilities                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `owner`    | `organization:read`, `record:read`, `record:create`, `record:update`, `record:verify`, `record:void`, `audit:read`, `member:manage` |
| `manager`  | `organization:read`, `record:read`, `record:create`, `record:update`, `record:verify`, `record:void`, `audit:read`                  |
| `recorder` | `organization:read`, `record:read`, `record:create`, `record:update`, `record:verify`                                               |
| `auditor`  | `organization:read`, `record:read`, `audit:read`                                                                                    |

Only `owner` holds `member:manage`. Unknown roles and missing memberships receive no capabilities,
and a membership in one organization grants nothing in another.

This table is shared vocabulary, unit-tested in `tests/organization-policy.test.ts`. Membership
roles are persisted and constrained by the database, but the HTTP routes currently authorize by
membership existence rather than applying these capability differences. Route enforcement remains
the wallet-wide role plus membership plus the session's active organization described above.

`server/organization-context.ts` resolves a wallet's memberships the same fail-closed way: a wallet
with no membership fails with `403`, a malformed or ambiguous organization identifier fails with
`400`, and an identifier that is not one of the wallet's confirmed memberships fails with `403`
rather than defaulting. It is a server-side helper covered by unit tests; the HTTP routes implement
the equivalent checks against the session's stored selection.

## UI visibility is not authorization

`GET /api/organizations` returns only the organizations a session may select: an admin sees all of
them, and every other session sees its own `organization`-role wallet plus its membership rows. The
switcher in `src/organizations/OrganizationSwitcher.tsx` renders exactly that server-derived list and
renders nothing at all when the list is empty. When a selection is rejected, the switcher keeps the
previous selection and shows the server's error.

The app also hides create, edit, and void controls when the session lacks an active organization or
does not own the selected record. That is convenience only. Hidden controls are not a security
boundary, and visible controls are not a grant: every write still revalidates the session, the
wallet role, the membership-derived organization, the CSRF token, the request origin, and the write
rate limit. A wallet that calls the API directly, or whose membership is revoked mid-session, gets
exactly the server outcome below.

## Denied and boundary outcomes

| Situation                                                    | Outcome                                                                                      |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Select an organization the wallet is not a member of         | `403` `You are not a member of that organization.` The session keeps the previous selection. |
| Select a value that is neither a wallet address nor `null`   | `400` `A valid organization wallet or null is required.`                                     |
| Create a record without an active organization or admin role | `403` `Your wallet role is not permitted to perform this action.`                            |
| Edit another organization's record                           | `403` `Organizations can edit only their own records.`                                       |
| Void another organization's record                           | `403` `Organizations can void only their own records.`                                       |
| Grant membership for an unknown organization                 | `404` `Organization not found.`                                                              |
| Grant membership with malformed wallet addresses             | `400` `Valid organization and member wallet addresses are required.`                         |
| Revoke a membership that does not exist                      | `404` `Organization membership not found.`                                                   |
| Call a protected route with an expired session               | `401` `Session expired. Reconnect Freighter to continue.`                                    |
| Write with a missing or stale CSRF token                     | `403` `CSRF check failed. Refresh the app and retry.`                                        |
| Exceed the per-wallet write rate limit                       | `429` `Write rate limit reached. Retry in a minute.`                                         |

## Examples

All payloads are synthetic. Mutating requests require the session's CSRF token.

List the organizations a session may select:

```json
{
  "organizations": [
    {
      "walletAddress": "GORGANIZATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "displayName": "Relief Org A"
    },
    {
      "walletAddress": "GORGANIZATIONBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      "displayName": "Rural Health"
    }
  ],
  "activeOrganization": "GORGANIZATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
}
```

Select one (or send `organizationWallet: null` to clear):

```json
{ "csrfToken": "…", "organizationWallet": "GORGANIZATIONBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" }
```

```json
{ "activeOrganization": "GORGANIZATIONBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" }
```

List memberships (admin only):

```json
{
  "memberships": [
    {
      "organizationWallet": "GORGANIZATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "organizationName": "Relief Org A",
      "memberWallet": "GMEMBERRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRR",
      "grantedBy": "GADMINNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN",
      "createdAt": "2026-12-01T10:00:00.000Z"
    }
  ]
}
```

Grant and revoke (admin only):

```json
{
  "csrfToken": "…",
  "organizationWallet": "GORGANIZATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "memberWallet": "GMEMBERRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRR"
}
```

Both the grant (`201`) and the revoke (`200`) respond with `{ "ok": true }`.
