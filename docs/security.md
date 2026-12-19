# Security Overview

This document summarizes the implemented controls and known gaps. It is not a security certification
or a claim that a deployed service has been penetration-tested.

## Threat model summary

AidTrace handles wallet public addresses, session state, role assignments, aid record details, and
public chain data. Relevant risks include forged wallet identity, cross-site requests, unauthorized
record/role changes, transaction mismatch, accidental publication of beneficiary data, SQL
injection, secret compromise, and abuse of public endpoints.

## Current controls

- Wallet ownership uses a five-minute, single-use challenge and Stellar SDK signature verification.
  No secret key is requested or stored.
- Session and CSRF tokens are random and stored hashed; cookies are HttpOnly, Secure, and
  SameSite=Lax. Logout-everywhere revokes sessions for one wallet.
- Mutations enforce server-side roles, organization ownership, CSRF, and configured Origin checks.
  SQL values are parameterized.
- Transaction checks compare source, destination, amount, asset, and issuer against a matching
  operation on the selected network. Horizon failures or incomplete pagination are not reported as
  verified.
- Consent-off public projections use an HMAC pseudonym keyed by `PSEUDONYM_SECRET`, separate from
  `SESSION_SECRET`, and withhold selected direct identifiers. This is data minimization, not
  anonymity.
- Rate limits use database-backed counters for selected authentication, write, and verification
  operations. Responses disable caching.
- Persistent limits on sensitive routes (table `rate_limits`, fixed windows). Stored keys are
  HMAC-SHA256 digests of `scope:identifier` keyed from `PSEUDONYM_SECRET`; wallet addresses and
  client IPs are never stored raw, and the digest cannot be recomputed from a guessed address
  without the secret. Over-limit requests receive the standard `429` contract (see
  [api.md](api.md)).

  | Route                                                  | Key                            | Default limit        | Env override                            |
  | ------------------------------------------------------ | ------------------------------ | -------------------- | --------------------------------------- |
  | `GET /api/transparency`, `GET /api/records/:id`        | client IP (`TRUST_PROXY_HOPS`) | 300 / 15 min         | `PERSISTENT_PUBLIC_READ_RATE_LIMIT_MAX` |
  | `GET /api/beneficiary`                                 | session wallet                 | 60 / min             | `BENEFICIARY_READ_RATE_LIMIT_MAX`       |
  | `POST /api/records` (may trigger Horizon verification) | session wallet                 | 20 / min             | `RECORD_CREATE_RATE_LIMIT_MAX`          |
  | `POST /api/records/:id/verify`                         | session wallet                 | 30 / min             | fixed                                   |
  | `POST /api/auth/challenge`, `/api/auth/verify`         | wallet                         | 8 / 15 min, 12 / min | fixed                                   |

  These add to, and do not replace, the in-memory per-IP limiters. The repository has no
  code-redemption route; any future one must use `enforcePersistentLimit` from
  `server/rate-limits.ts` with a hashed key.

- The `aidtrace_runtime` database role can read and append audit events but cannot update or delete
  them. The separate `aidtrace_migration` owner role retains maintenance access; this does not
  protect against that owner or a database superuser.

## Secret handling

Set distinct random values of at least 32 bytes for `SESSION_SECRET` and `PSEUDONYM_SECRET`. Values
beginning with `replace-with-` are treated as placeholders and rejected. Production startup fails if
`PSEUDONYM_SECRET` is missing or too short. Startup also fails, in any environment, if
`SESSION_SECRET` and `PSEUDONYM_SECRET` are set to the same value. Only local `NODE_ENV=development`
has a clearly marked fallback; configure an explicit key for any shared environment. Never expose
these values through `VITE_*`, source control, logs, or issue reports.

## Backup and recovery

- Backups are operator-owned and encrypted; encryption keys are stored separately from backups in an
  approved secret manager.
- Restores run only into isolated non-production databases or provider branches. The documented
  procedure contains no destructive production restore step.
- Recovery targets are an RPO of 24 hours and an RTO of 4 hours until the operator measures them in
  the deployed environment.
- An isolated restore exercise on 2026-11-23 restored a synthetic record, applied migrations, and
  passed the remote smoke check. No beneficiary data, connection strings, or row contents were
  printed. See [deployment.md](deployment.md#backups-and-restore).
- Hosted-provider backup configuration and a production-like restore remain unexercised.

## Known gaps

General per-IP/read rate limiting, last-admin protection, complete failure/rejection audit coverage,
and explicit evidence of beneficiary consent are not implemented. Public records can still reveal
amounts, dates, purposes, organization, and creator. A `verified` status does not establish
identity, consent, purpose, or impact.

Report vulnerabilities privately using [SECURITY.md](../SECURITY.md). Use a dedicated test database
and Stellar testnet for authorized checks; do not test against a live deployment without permission.

## API error logging and request correlation

Every API request receives a random request correlation ID. The API returns it in the `X-Request-Id`
response header; cross-origin clients may read that header because it is included in the CORS
exposed-header list.

Unexpected API failures are emitted as one-line JSON events containing only the HTTP method, matched
route template, response status, request ID, and a coarse error category. Request bodies, cookies,
authorization values, signatures, tokens, query strings, raw exception messages, stack traces, and
database connection details are not included. Client-facing generic error responses remain
unchanged.

Treat request IDs as diagnostic correlation values, not authentication credentials. Avoid copying
sensitive request data into error messages or separate logs.
