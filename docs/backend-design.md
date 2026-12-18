# AidTrace Backend Design

This document describes the backend currently in this repository. Implemented behavior is distinguished from operational requirements that have not been verified. AidTrace uses PostgreSQL, an Express API, and read-only Stellar Horizon requests. The repository does not include a Soroban contract.

## Architecture

```mermaid
flowchart LR
  Browser[React and Vite] -->|same-origin /api proxy| API[Express API]
  Browser -->|signs challenge| Wallet[Freighter]
  API --> DB[(PostgreSQL)]
  API -->|read-only transaction and operation queries| Horizon[Stellar Horizon]
  Horizon --> Network[Testnet or Mainnet]
```

The frontend is in `src/`. `server/app.ts` composes CORS, JSON parsing, the auth router, record routes, health check, and error handlers. `server/auth.ts` implements wallet challenge authentication, sessions, CSRF, and session revocation. `server/milestones.ts` implements the milestone workflow. `server/records.ts` implements aid records, public and beneficiary views, role administration, audit queries, pagination, and rate limits. `server/stellar-verification.ts` queries Horizon. `server/db.ts` owns the PostgreSQL pool and transaction helper. SQL migrations are in `migrations/`; the migration and admin seed commands are in `scripts/`.

The Vite development server listens on port 5173 and proxies `/api` to port 3001 by default. `API_PROXY_TARGET` changes the proxy destination for container networking. Production can host the Vite assets separately from Express, but a same-origin HTTPS reverse proxy is preferred for the session cookie.

## Data Model

All application tables use PostgreSQL. Migration `001_initial_schema.sql` creates the initial tables and indexes below. The migration runner separately creates `schema_migrations` to track applied files. Migration `002_unique_network_tx_hash.sql` normalizes transaction hashes and adds the unique network/hash constraint. Migration `003_wallet_roles_updated_index.sql` adds an index for the admin role-list ordering. Migration `005_record_pagination_indexes.sql` adds the ordering index used by filtered record pages. Migration `008_organization_memberships.sql` adds wallet-to-organization membership and a session's active organization. Membership rows cascade when their organization or member wallet is deleted; the active organization is cleared when that organization is deleted. Migration `018_disbursement_batches.sql` adds programme-scoped batches and record links. Migration `028_milestone_workflow.sql` adds milestones with append-only state and funding histories. Migration `029_funding_budget_invariants.sql` adds a trigger that enforces funding budget limits and version order. Batch membership links cascade when a batch is deleted; record, organization, and programme references otherwise use PostgreSQL's default restrictive behavior.

### `schema_migrations`

Created by `scripts/migrate.ts` before application migrations.

| Column       | Type          | Constraint/default       |
| ------------ | ------------- | ------------------------ |
| `version`    | `TEXT`        | Primary key              |
| `applied_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` |

Indexes: primary-key index on `version`.

### `users`

| Column                  | Type          | Constraint/default       |
| ----------------------- | ------------- | ------------------------ |
| `wallet_address`        | `TEXT`        | Primary key              |
| `created_at`            | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` |
| `last_authenticated_at` | `TIMESTAMPTZ` | Nullable                 |

Indexes: primary-key index on `wallet_address`.

### `wallet_roles`

| Column           | Type          | Constraint/default                                                   |
| ---------------- | ------------- | -------------------------------------------------------------------- |
| `wallet_address` | `TEXT`        | Primary key; foreign key to `users.wallet_address`                   |
| `role`           | `TEXT`        | `NOT NULL`; check in `donor`, `organization`, `beneficiary`, `admin` |
| `updated_by`     | `TEXT`        | `NOT NULL`; foreign key to `users.wallet_address`                    |
| `updated_at`     | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                                             |

Wallets without a row are treated as donors. Indexes: `wallet_roles_role_wallet_idx(role, wallet_address)` for role filters and `wallet_roles_updated_wallet_idx(updated_at DESC, wallet_address DESC)` for the admin role-list ordering.

### `organizations`

| Column            | Type          | Constraint/default                                 |
| ----------------- | ------------- | -------------------------------------------------- |
| `wallet_address`  | `TEXT`        | Primary key; foreign key to `users.wallet_address` |
| `display_name`    | `TEXT`        | `NOT NULL`                                         |
| `normalized_name` | `TEXT`        | `NOT NULL UNIQUE`                                  |
| `created_at`      | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                           |
| `updated_at`      | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                           |

The wallet address is the organization's account used by payment-source verification. The primary-key and unique constraints provide indexes on `wallet_address` and `normalized_name`.

### `organization_memberships`

| Column                | Type          | Constraint/default                                                |
| --------------------- | ------------- | ----------------------------------------------------------------- |
| `organization_wallet` | `TEXT`        | Part of primary key; organization foreign key, cascades on delete |
| `member_wallet`       | `TEXT`        | Part of primary key; user foreign key, cascades on delete         |
| `granted_by`          | `TEXT`        | `NOT NULL`; user wallet that granted membership                   |
| `created_at`          | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                                          |

Admins grant and revoke memberships through the protected organization-membership routes. The composite primary key prevents duplicate memberships; `organization_memberships_member_idx(member_wallet, organization_wallet)` supports listing a wallet's authorized workspaces.

### `sessions`

| Column                       | Type          | Constraint/default                                                                |
| ---------------------------- | ------------- | --------------------------------------------------------------------------------- |
| `session_hash`               | `TEXT`        | Primary key; stores the token digest, not the cookie token                        |
| `wallet_address`             | `TEXT`        | `NOT NULL`; foreign key to `users.wallet_address`                                 |
| `network`                    | `TEXT`        | `NOT NULL`; check in `testnet`, `mainnet`                                         |
| `csrf_token_hash`            | `TEXT`        | `NOT NULL`                                                                        |
| `created_at`                 | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                                                          |
| `expires_at`                 | `TIMESTAMPTZ` | `NOT NULL`                                                                        |
| `revoked_at`                 | `TIMESTAMPTZ` | Nullable                                                                          |
| `last_seen_at`               | `TIMESTAMPTZ` | Nullable; advanced on authenticated requests, at most once per minute per session |
| `active_organization_wallet` | `TEXT`        | Nullable; organization foreign key, cleared when organization is deleted          |

Indexes: `sessions_wallet_expiry_idx(wallet_address, revoked_at, expires_at)` and partial `sessions_expiry_idx(expires_at) WHERE revoked_at IS NULL`, plus the primary key.

### `challenges`

| Column           | Type          | Constraint/default                                |
| ---------------- | ------------- | ------------------------------------------------- |
| `challenge_id`   | `TEXT`        | Primary key                                       |
| `nonce`          | `TEXT`        | `NOT NULL UNIQUE`                                 |
| `wallet_address` | `TEXT`        | `NOT NULL`; foreign key to `users.wallet_address` |
| `network`        | `TEXT`        | `NOT NULL`; check in `testnet`, `mainnet`         |
| `signed_message` | `TEXT`        | `NOT NULL`                                        |
| `created_at`     | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                          |
| `expires_at`     | `TIMESTAMPTZ` | `NOT NULL`                                        |
| `used_at`        | `TIMESTAMPTZ` | Nullable                                          |

Indexes: `challenges_wallet_expiry_idx(wallet_address, expires_at, used_at)`, the primary key, and the unique nonce index.

### `aid_records`

| Column                | Type          | Constraint/default                                                                          |
| --------------------- | ------------- | ------------------------------------------------------------------------------------------- |
| `id`                  | `TEXT`        | Primary key                                                                                 |
| `organization_wallet` | `TEXT`        | `NOT NULL`; foreign key to `organizations.wallet_address`                                   |
| `recipient_name`      | `TEXT`        | `NOT NULL`                                                                                  |
| `recipient_wallet`    | `TEXT`        | `NOT NULL`; validated by the API, no foreign key                                            |
| `purpose`             | `TEXT`        | `NOT NULL`                                                                                  |
| `amount_stroops`      | `BIGINT`      | `NOT NULL CHECK (amount_stroops > 0)`                                                       |
| `asset_code`          | `TEXT`        | `NOT NULL`                                                                                  |
| `asset_issuer`        | `TEXT`        | Nullable                                                                                    |
| `network`             | `TEXT`        | `NOT NULL`; check in `testnet`, `mainnet`                                                   |
| `tx_hash`             | `TEXT`        | Nullable; unique with `network` after migration 002                                         |
| `disbursement_date`   | `DATE`        | `NOT NULL`                                                                                  |
| `note`                | `TEXT`        | `NOT NULL DEFAULT ''`                                                                       |
| `recipient_consent`   | `BOOLEAN`     | `NOT NULL DEFAULT FALSE`                                                                    |
| `status`              | `TEXT`        | `NOT NULL`; check in `verified`, `mismatch`, `not-found`, `unverified`, `pending`, `voided` |
| `created_by`          | `TEXT`        | `NOT NULL`; foreign key to `users.wallet_address`                                           |
| `created_at`          | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                                                                    |
| `updated_at`          | `TIMESTAMPTZ` | Nullable                                                                                    |
| `void_reason`         | `TEXT`        | Nullable                                                                                    |
| `voided_by`           | `TEXT`        | Nullable; foreign key to `users.wallet_address`                                             |
| `voided_at`           | `TIMESTAMPTZ` | Nullable                                                                                    |

The void-field check requires `void_reason`, `voided_by`, and `voided_at` to be either all NULL or all populated. Migration 002 converts blank hashes to NULL, lowercases nonblank hashes, and adds `UNIQUE (network, tx_hash)`; PostgreSQL permits multiple NULLs under this unique constraint. Its preflight groups case-insensitively by network/hash and aborts with the duplicate rows if conflicts exist.

Indexes: `aid_records_created_idx(created_at DESC, id DESC)`, `aid_records_organization_created_idx(organization_wallet, created_at DESC, id DESC)`, `aid_records_recipient_created_idx(recipient_wallet, created_at DESC, id DESC)`, `aid_records_network_status_date_idx(network, status, disbursement_date, id)`, `aid_records_network_status_created_idx(network, status, created_at DESC, id DESC)` (migration 005), the primary key, and the migration-002 unique index on `(network, tx_hash)`.

### `programmes`, `disbursement_batches`, and `disbursement_batch_records`

Migration 018 creates organization-owned programmes and batches. A composite foreign key requires each batch's programme to belong to the same organization. Batches require a reference, date, selected network (`testnet` or `mainnet`), and state (`draft`, `open`, `reconciled`, or `cancelled`).

Batch-record links use composite foreign keys to require both the batch and aid record to match the link's organization and network. An aid record can belong to at most one batch. `disbursement_batch_totals` is a view that calculates record counts and exact stroop totals from linked records, grouped by asset code and issuer; totals are not stored on the batch. The schema only groups and summarizes existing aid records: it does not submit payments or release funds.

### `verification_results`

| Column                   | Type          | Constraint/default                                                                |
| ------------------------ | ------------- | --------------------------------------------------------------------------------- |
| `id`                     | `TEXT`        | Primary key                                                                       |
| `aid_record_id`          | `TEXT`        | `NOT NULL`; foreign key to `aid_records.id`                                       |
| `status`                 | `TEXT`        | `NOT NULL`; check in `verified`, `mismatch`, `not-found`, `unverified`, `pending` |
| `differences_json`       | `JSONB`       | `NOT NULL DEFAULT '[]'::jsonb`                                                    |
| `reason`                 | `TEXT`        | Nullable                                                                          |
| `ledger`                 | `BIGINT`      | Nullable                                                                          |
| `transaction_created_at` | `TIMESTAMPTZ` | Nullable                                                                          |
| `source_account`         | `TEXT`        | Nullable                                                                          |
| `destination`            | `TEXT`        | Nullable                                                                          |
| `amount_stroops`         | `BIGINT`      | Nullable                                                                          |
| `asset_code`             | `TEXT`        | Nullable                                                                          |
| `asset_issuer`           | `TEXT`        | Nullable                                                                          |
| `memo`                   | `TEXT`        | Nullable; migration 003                                                           |
| `memo_type`              | `TEXT`        | Nullable; check in `text`, `id`, `hash`, `return`; migration 003                  |
| `checked_at`             | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                                                          |
| `cache_expires_at`       | `TIMESTAMPTZ` | Nullable                                                                          |

Migration 003 adds `memo` and `memo_type` with named checks: `verification_results_memo_type_check` limits the type, and `verification_results_memo_pair_check` requires `memo` to be NULL exactly when `memo_type` is NULL. Existing rows keep NULL for both.

Indexes: `verification_record_checked_idx(aid_record_id, checked_at DESC, id DESC)`, `verification_status_checked_idx(status, checked_at DESC)`, and the primary key.

### `rate_limits`

| Column          | Type          | Constraint/default                                       |
| --------------- | ------------- | -------------------------------------------------------- |
| `key_hash`      | `TEXT`        | Part of composite primary key `(key_hash, window_start)` |
| `window_start`  | `TIMESTAMPTZ` | Part of composite primary key                            |
| `request_count` | `INTEGER`     | `NOT NULL CHECK (request_count >= 0)`                    |
| `expires_at`    | `TIMESTAMPTZ` | `NOT NULL`                                               |

Index: `rate_limits_expiry_idx(expires_at)`. The application stores digests of rate-limit keys, not raw wallet-derived keys.

### `audit_events`

| Column           | Type          | Constraint/default                              |
| ---------------- | ------------- | ----------------------------------------------- |
| `id`             | `TEXT`        | Primary key                                     |
| `action`         | `TEXT`        | `NOT NULL`                                      |
| `actor_wallet`   | `TEXT`        | Nullable; foreign key to `users.wallet_address` |
| `subject_wallet` | `TEXT`        | Nullable; foreign key to `users.wallet_address` |
| `record_id`      | `TEXT`        | Nullable; foreign key to `aid_records.id`       |
| `summary`        | `TEXT`        | `NOT NULL`                                      |
| `metadata_json`  | `JSONB`       | `NOT NULL DEFAULT '{}'::jsonb`                  |
| `created_at`     | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                        |

Indexes: `audit_events_created_idx(created_at DESC, id DESC)`, `audit_events_actor_created_idx(actor_wallet, created_at DESC, id DESC)`, `audit_events_record_created_idx(record_id, created_at DESC, id DESC)`, `audit_events_action_created_idx(action, created_at DESC, id DESC)`, and the primary key. Migration 005 gives `aidtrace_runtime` `SELECT` and `INSERT` only; `aidtrace_migration` owns the table and retains maintenance access.

Audit writes pass structured detail in `metadata_json` as a parameterized `$n::jsonb` argument, never by interpolating values into SQL text. Role changes store `previousRole` and `newRole`; membership grants and revocations store `organizationWallet`; active organization selection stores `organizationWallet`; record voids store `voidReason`; verification checks store `status` and `ledger`; record creates and updates store `network` and `status` (updates also store `version`); and session events store `network` (logout-everywhere also stores `scope`). Session tokens and CSRF tokens are never written to audit rows. The `GET /api/audit` response contract does not include `metadata_json`.

### `disputes`

A dispute challenges a recorded claim without changing it. It is not an accusation and nothing resolves it automatically; a person sets the state.

| Column             | Type          | Constraint                                                                        |
| ------------------ | ------------- | --------------------------------------------------------------------------------- |
| `id`               | `TEXT`        | Primary key                                                                       |
| `aid_record_id`    | `TEXT`        | `NOT NULL`; foreign key to `aid_records.id` with `ON DELETE RESTRICT`             |
| `claim_type`       | `TEXT`        | `NOT NULL`; one of `payment`, `delivery`, `evidence`                              |
| `opened_by`        | `TEXT`        | `NOT NULL`; foreign key to `users.wallet_address`                                 |
| `reason`           | `TEXT`        | `NOT NULL`; 1 to 2000 characters after trimming                                   |
| `state`            | `TEXT`        | `NOT NULL DEFAULT 'open'`; one of `open`, `under-review`, `resolved`, `dismissed` |
| `state_note`       | `TEXT`        | Nullable; 1 to 2000 characters after trimming                                     |
| `state_changed_by` | `TEXT`        | Nullable; foreign key to `users.wallet_address`                                   |
| `state_changed_at` | `TIMESTAMPTZ` | Nullable; set together with `state_changed_by` once the state leaves `open`       |
| `created_at`       | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                                                          |
| `updated_at`       | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`                                                          |

Indexes: `disputes_record_created_idx(aid_record_id, created_at DESC, id DESC)`, `disputes_state_created_idx(state, created_at DESC, id DESC)`, and the primary key.

The linked record is never deleted or overwritten: the foreign key restricts deletion, and opening or deciding a dispute does not write to `aid_records`. A trigger rejects deleting a dispute and rewriting its reference, claim type, opening actor, reason or creation time. Migration 027 gives `aidtrace_runtime` `SELECT`, `INSERT` and `UPDATE` on the state columns only.

### `milestones`, `milestone_state_changes`, and `milestone_funding_amendments`

Migration 028 adds the milestone workflow. A milestone is a planned deliverable of one organization, with a `title`, `description`, `asset_code`, current `state` (`planned`, `in-progress`, `reported`, `under-review`, `verified`, `rejected` or `cancelled`), `created_by`, `created_at` and `updated_at`. The current state is a cache of the latest state change; both are written in one transaction while the milestone row is locked.

`milestone_state_changes` holds one row per state change: `sequence` (unique per milestone, starting at 1), `from_state` (NULL only for the first row), `to_state`, `actor_wallet`, `actor_capacity` (`organization` or `reviewer`), an optional `note`, and `changed_at`. A row whose `from_state` equals its `to_state` is rejected.

`milestone_funding_amendments` holds one row per funding version: `version` (unique per milestone, starting at 1), `actor_wallet`, `reason`, `amended_at`, and four separate amounts in stroops: `committed_stroops`, `approved_stroops`, `allocated_stroops` and `disbursed_stroops`. Version 1 sets all four; later versions set only the amounts they change and leave the others NULL. The current figures are derived by replaying the versions (`server/funding-commitment-history.ts`). These are declared figures and are not linked to `aid_records`, which remain the record of payments actually sent.

Migration 029 adds the `milestone_funding_enforce_budget` trigger, which runs before each insert into `milestone_funding_amendments`. It locks the milestone row, requires the new `version` to be exactly one more than the latest, and applies the new row on top of the latest recorded value of each stage. It then rejects the insert with `check_violation` (SQLSTATE `23514`) unless approved ≤ committed, allocated ≤ approved and disbursed ≤ allocated. The service checks the same limits first and returns `409`; the trigger also covers writes that do not go through the service. `tests/funding-lifecycle.integration.test.ts` exercises both against PostgreSQL in an isolated schema.

`aidtrace_runtime` has `SELECT` and `INSERT` on the two history tables and no `UPDATE` or `DELETE`, so history can only be appended. On `milestones` it has `SELECT`, `INSERT`, and `UPDATE` on `state` and `updated_at` only. Every state change and amendment also writes an `audit_events` row (`milestone_created`, `milestone_state_changed`, `milestone_funding_amended`). The transition table, the reviewer-independence rule and the API are described in [API](api.md#milestone-workflow).

## Filtered Record Pagination

Record lists always order by `created_at DESC, id DESC`. `GET /api/transparency?network=testnet&status=verified` filters on `(network, status)`, so migration 005 adds `aid_records_network_status_created_idx(network, status, created_at DESC, id DESC)`. The index supplies both the filter and the page order, so the plan needs no `Sort` node above the index scan.

Capture below: PostgreSQL 16, 20,000 synthetic `aid_records` rows with 400 `verified` rows, `ANALYZE` run before each plan, and `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)` on the `listRows` query shape.

Before migration 005 (existing indexes only):

```text
 Limit (actual time=0.051..0.684 rows=21 loops=1)
   Buffers: shared hit=2140
   ->  Nested Loop (actual time=0.050..0.681 rows=21 loops=1)
         ->  Index Scan using aid_records_created_idx on aid_records r (actual time=0.040..0.665 rows=21 loops=1)
               Filter: ((network = 'testnet'::text) AND (status = 'verified'::text))
               Rows Removed by Filter: 1029
               Buffers: shared hit=2139
```

After migration 005:

```text
 Limit (actual time=0.036..0.055 rows=21 loops=1)
   Buffers: shared hit=2 read=3
   ->  Nested Loop (actual time=0.035..0.053 rows=21 loops=1)
         ->  Index Scan using aid_records_network_status_created_idx on aid_records r (actual time=0.026..0.039 rows=21 loops=1)
               Index Cond: ((network = 'testnet'::text) AND (status = 'verified'::text))
               Buffers: shared hit=1 read=3
```

Both plans return the same rows in the same order. The new index turns the filter into an `Index Cond` and reduces the buffer count from 2,140 to 5. Page contents, `hasMore`, and signed cursors are unchanged because the query and cursor comparison are untouched.

## API Routes

All handlers use `Cache-Control: no-store`; errors generally return `{ "error": "..." }`. The `Origin` allowlist comes from `CORS_ALLOWED_ORIGINS` (defaulting to `PUBLIC_APP_ORIGIN`). Protected writes require a valid session, allowed Origin, session-bound CSRF token, and applicable role. The API does not expose a database-readiness health route.

| Method and path                                                    | Access                                                   | Behavior and filters                                                                                                                                                 |
| ------------------------------------------------------------------ | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/_healthcheck`                                            | Public                                                   | Process liveness response `{ok:true,service:"aidtrace-wallet-api"}`; does not query PostgreSQL.                                                                      |
| `POST /api/auth/challenge`                                         | Public, allowed Origin                                   | Body `{address, network}`; validates a Stellar public key and `testnet`/`mainnet`, creates a five-minute challenge; limit 8 per 15 minutes per wallet.               |
| `POST /api/auth/verify`                                            | Public, allowed Origin                                   | Body `{challengeId,address,network,signature}`; validates and consumes challenge, verifies signature, creates session cookie; limit 12 per minute per wallet.        |
| `GET /api/me`                                                      | Optional session                                         | Returns `{session:null}` or current wallet/network/role/active organization/CSRF token/expiry. Invalid or absent session clears the cookie.                          |
| `POST /api/auth/logout`                                            | Optional session, allowed Origin; CSRF if session exists | Body includes `csrfToken` when signed in; revokes current session and clears cookie.                                                                                 |
| `POST /api/auth/logout-everywhere`                                 | Any authenticated role, allowed Origin + CSRF            | Revokes all active sessions for the current wallet and clears cookie.                                                                                                |
| `GET /api/organizations`                                           | Any authenticated role                                   | Lists only organizations the wallet may select and returns the active organization.                                                                                  |
| `POST /api/organizations/active`                                   | Any authenticated role, Origin + CSRF                    | Body `{csrfToken,organizationWallet}`; selects an authorized organization for this session, or `null` to clear it.                                                   |
| `GET /api/transparency`                                            | Public; optional session affects private projection      | Filters: `q`, `organization`, `asset`, `network`, `status`, `from`, `to`, `limit`, `cursor`; returns records, facets, status/asset summary, and pagination metadata. |
| `GET /api/beneficiary`                                             | Beneficiary or admin                                     | Same record filters/pagination, always SQL-scoped to the session wallet's recipient address.                                                                         |
| `POST /api/records`                                                | Organization or admin, Origin + CSRF                     | Validates and creates record; begins verification, returns `201 {record}`. Writes limited to 60/minute per wallet.                                                   |
| `PUT /api/records/:id`                                             | Owning organization or admin, Origin + CSRF              | Validates and updates a non-voided record; re-verifies and returns `{record}`.                                                                                       |
| `POST /api/records/:id/void`                                       | Owning organization or admin, Origin + CSRF              | Body `{csrfToken,reason}`; reason must be at least five characters; stores actor/time/reason without deleting record.                                                |
| `POST /api/records/:id/verify`                                     | Any authenticated role, Origin + CSRF                    | Rechecks record unless a latest verified/mismatch result is still cached; limit 30/minute per wallet.                                                                |
| `GET /api/admin/roles`                                             | Admin                                                    | Filters `role`, `q`, `limit`, `cursor`; returns roles and pagination metadata.                                                                                       |
| `POST /api/admin/roles`                                            | Admin, Origin + CSRF                                     | Body `{csrfToken,address,role}`; assigns role and creates organization metadata for organization role. Prevents self-demotion and demoting the last admin (409).     |
| `DELETE /api/admin/roles/:address`                                 | Admin, Origin + CSRF                                     | CSRF token in JSON body; removes explicit role, reverting wallet to donor; prevents self-removal and removing the last admin (409).                                  |
| `GET /api/admin/organization-memberships`                          | Admin                                                    | Lists organization memberships.                                                                                                                                      |
| `POST /api/admin/organization-memberships`                         | Admin, Origin + CSRF                                     | Body `{csrfToken,organizationWallet,memberWallet}`; grants membership and audits the change.                                                                         |
| `DELETE /api/admin/organization-memberships/:organization/:member` | Admin, Origin + CSRF                                     | Revokes membership and audits the change.                                                                                                                            |
| `GET /api/audit`                                                   | Admin                                                    | Filters `action`, `address`, `recordId`, `q`, `limit`, `cursor`; returns paginated audit entries.                                                                    |
| `GET /api/milestones`                                              | Active organization member or admin                      | Lists up to 100 milestones, newest first; admins may filter by `organization`.                                                                                       |
| `POST /api/milestones`                                             | Active organization member or admin, Origin + CSRF       | Body `{csrfToken,title,description?,asset,committedAmount,reason?}`; creates a `planned` milestone and funding version 1; returns `201 {milestone}`.                 |
| `GET /api/milestones/:id`                                          | Owning organization or admin                             | Returns the milestone with its state history and funding history.                                                                                                    |
| `POST /api/milestones/:id/transitions`                             | Organization or independent reviewer, Origin + CSRF      | Body `{csrfToken,to,note?}`; applies one allowed transition (409 otherwise) and audits it.                                                                           |
| `POST /api/milestones/:id/funding-amendments`                      | Organization or independent reviewer, Origin + CSRF      | Body `{csrfToken,reason,changes}`; appends a funding version (409 if nothing changes) and audits it; returns `201 {milestone}`.                                      |

Role mutations keep at least one active admin, meaning a `wallet_roles` row with `role = 'admin'`. Inside the role-change transaction and before any write, both role handlers take a transaction-scoped advisory lock, so role mutations run one at a time, and then lock every admin row with `SELECT wallet_address FROM wallet_roles WHERE role = 'admin' ORDER BY wallet_address FOR UPDATE`. Both locks come before the per-target `SELECT ... FOR UPDATE`, in the same order in every handler, so concurrent role changes serialize without deadlocking. If the change would take admin away from a wallet that is currently an admin and no other admin is in the locked set, the transaction rolls back with `409 {"error":"At least one active admin must remain."}`, with no role change and no audit event. If the caller is no longer in the locked set, for example because a concurrent request demoted them after the session check, it rolls back with the standard `403`. Under READ COMMITTED, a `FOR UPDATE` that waits on a row changed by another writer re-checks it after that writer commits: deleted rows and rows no longer matching `role = 'admin'` drop out of the result, so the count reflects committed state. Promotions and changes between non-admin roles are not restricted.

List limit defaults to 20 and must be an integer from 1 to 100. Cursors are signed with `SESSION_SECRET`, versioned, and bound to normalized query filters. A page response includes `nextCursor` and `hasMore` in JSON; when another page exists it also includes `X-Next-Cursor`, `X-Has-More`, and `Link` headers. Credentialed CORS exposes those headers.

## Wallet Authentication Flow

1. The client requests a public address/network from Freighter; AidTrace never requests a seed phrase or private key and does not submit a payment.
2. `POST /api/auth/challenge` checks the allowed Origin and validates the address/network. It creates a 24-byte random challenge ID and 32-byte random nonce, stores the exact message and expiry, and returns expiry as milliseconds. The signed message includes the configured origin, address, network, nonce, issuance time, five-minute expiry, and the purpose statement.
3. Freighter signs the exact UTF-8 message. The server verifies `SHA-256(UTF-8("Stellar Signed Message:\\n" + message))` with Ed25519 verification from `@stellar/stellar-sdk` and the public key. Signatures may be valid 64-byte hex or canonical base64.
4. The server conditionally consumes the challenge in a PostgreSQL transaction, resolves the current wallet role, stores a SHA-256 digest of a random 32-byte session token, stores a digest of a session-derived CSRF token, and writes a wallet-authenticated audit event. Replay returns 409; missing, expired, mismatched, or invalid challenges/signatures return 401.
5. The cookie is `aidtrace_session`, HttpOnly, Secure, SameSite=Lax, path `/`, seven-day max age. Every authenticated request reloads active, unexpired session, current role, and membership-valid active organization from PostgreSQL. It also advances `sessions.last_seen_at`, but only when the stored value is at least one minute old, so recency tracking does not add one `UPDATE` per request. `GET /api/me` also returns the CSRF token and effective active organization to the authenticated client.
6. State-changing routes check Origin and constant-time comparison of the supplied CSRF token's digest. Logout revokes one session; logout-everywhere revokes every active session for the wallet. Both clear the cookie and audit revocation.

`SESSION_SECRET` must be at least 32 bytes. It keys the CSRF derivation and cursor signatures. `PSEUDONYM_SECRET` is a separate HMAC key for consent-off beneficiary labels; it must be at least 32 bytes, and production does not accept a missing key or the example placeholder. Only `NODE_ENV=development` with no configured key uses the explicitly named development fallback.

## Stellar Verification Rules

`checkTransaction` uses the selected network's configured Horizon base URL, defaults to public Testnet/Mainnet Horizon endpoints, uses a 10-second request timeout, and performs read-only GET requests. It first checks transaction success, then reads operations in ascending pages of 200 with a 20-page bound.

Eligible operation types are `payment`, `create_account`, `path_payment_strict_receive`, and `path_payment_strict_send`. One operation must match all of: source organization wallet, recipient wallet, exact amount in stroops, asset code, and issuer. Path strict-send uses destination amount/asset fields. Create-account uses account, starting balance, native XLM, and funder/source. Fields from separate operations are never combined. Reaching the operation page bound without a complete read yields `pending`.

| Status       | Implemented meaning                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `verified`   | Successful transaction has one operation matching all checked record fields.                                                                |
| `mismatch`   | Transaction is unsuccessful or no eligible operation fully matches; differences are recorded.                                               |
| `not-found`  | Horizon returns 404 for the hash on the selected network.                                                                                   |
| `unverified` | No transaction hash was supplied.                                                                                                           |
| `pending`    | Horizon is unavailable/unreadable, success is not confirmed, operation pagination is incomplete/over budget, or the Horizon URL is invalid. |
| `voided`     | Aid-record status set by a void operation; it is not a verification-result status. Void preserves the record and history.                   |

The transaction memo is captured as reconciliation evidence only; it is never compared with the record and never changes the result status. When Horizon reports `memo_type` `text`, `id`, `hash`, or `return` with a string memo, `verified` and `mismatch` results that reached the transaction carry `memo` and `memoType`; `none`, unknown types, and missing or non-string values yield no memo. Text memos are stored as given except that NUL characters, which PostgreSQL `TEXT` cannot hold, are removed; `id` memos stay decimal strings because they are uint64 values, and `hash`/`return` memos keep Horizon's base64 encoding. Stored values are bounded to 128 characters. `not-found`, `pending`, and `unverified` results have no memo.

Verified and mismatch results may be cached for one hour. Pending and other statuses do not receive a cache expiry. Verification history is stored in `verification_results`; a later verification updates the record's status unless the record is already voided. `verified` proves only the checked public payment fields, not identity, consent, intended use, or real-world impact.

## Security and Current Gaps

- Roles and organization membership are enforced on the API. Wallets without an explicit role default to donor. Organization members may create and manage records only for their session's authorized active organization; admins retain access to every organization. Organization members and admins may view private record details for the active organization; anonymous and other public record projections are unchanged. Beneficiary reads are wallet-scoped in SQL. Admin self-demotion/removal is blocked, and no admin can demote or remove the last remaining admin (see API Routes).
- Mutations require allowed Origin and CSRF. CORS uses exact configured origins and credentials; wildcard credentialed CORS is not used. JSON request bodies are strict and limited to 32 KB. Error responses do not include request bodies by design, although unexpected server errors are logged.
- `SESSION_SECRET` and `PSEUDONYM_SECRET` are server-only. Never place either in a `VITE_*` setting, logs, or committed env files. The pseudonym HMAC is domain-separated and derived from the beneficiary wallet; it provides stable pseudonyms, not anonymity.
- Without recipient consent, public transparency replaces the beneficiary name with an HMAC label and withholds recipient wallet, transaction hash, note, and selected verification details (destination, explorer link, transaction time, ledger, and transaction memo). Organization and creator wallet, purpose, amount, and date remain visible. With consent, the public record projection includes the full record.
- Database rate limits are atomic and keyed by digests for challenges (8/15m/address), signature verification (12/min/address), writes (60/min/wallet), and record verification (30/min/wallet). General per-IP and public-read rate limits are not implemented.
- Successful authentication, logout, role change/removal, record create/update/void, and non-cached verification are audited. Challenge attempts, failed auth, admin seeding, and all security rejections are not comprehensively audited. The schema does not enforce append-only access for audit rows.
- SQL values are parameterized. Application validation covers Stellar public keys, networks, hashes, amounts/stroops, assets/issuers, dates, text sizes, roles, list filters, and cursors. The server health route is process liveness only; a database readiness probe is not implemented.

## Deployment Requirements

- Use Node.js 20 or newer and PostgreSQL. The local example uses PostgreSQL on port 5432; CI uses PostgreSQL 16. The project also has Docker API and Compose configuration, but Compose execution is not verified on every machine.
- The runtime pool sets `idle_in_transaction_session_timeout` (30 s, `IDLE_IN_TRANSACTION_TIMEOUT_MS` in `server/db.ts`) so a client that opens a transaction and stalls is ended by PostgreSQL and releases its row locks; `statement_timeout` (15 s) and `query_timeout` (20 s) still bound individual statements.
- Set `DATABASE_URL` for the `aidtrace_runtime` pool and `DATABASE_URL_UNPOOLED` for the `aidtrace_migration` identity. The runtime role must not own or inherit write access to `audit_events`. Use a direct (non-pooled) endpoint for migration where available. Remote connection examples should use `sslmode=verify-full`.
- Configure distinct 32-byte-minimum `SESSION_SECRET` and `PSEUDONYM_SECRET`; exact `PUBLIC_APP_ORIGIN` and `CORS_ALLOWED_ORIGINS`; `PORT`; network-specific Horizon URLs; and optionally `DEFAULT_STELLAR_NETWORK`. Bootstrap the first admin by setting a public Stellar `ADMIN_WALLET` and running `npm run db:seed-admin`; there is no public bootstrap route.
- Integration tests use `TEST_DATABASE_URL` and require `TEST_DATABASE_BRANCH=test`, `TEST_DATABASE_URL_UNPOOLED`, and `PRODUCTION_DATABASE_HOST`. The test setup rejects a test endpoint that matches the production hostname or runtime endpoint. Use Neon dev for local runtime and a separate Neon test branch for integration tests; never target production.
- `npm run db:migrate` applies ordered `NNN_name.sql` migrations and records versions in `schema_migrations`. Migration 002 checks for case-insensitive duplicate hashes before creating the unique index and aborts without applying that migration if duplicates exist. Migration 003 adds the `wallet_roles` ordering index used by admin role listings. Migration 005 adds the ordering index used by filtered record pages.
- For production, serve the built Vite assets behind HTTPS with Express behind the same-origin `/api` proxy where possible. The cookie is Secure and SameSite=Lax. A cross-site deployment requires a separate cookie/CORS review.
- Configure PostgreSQL access restrictions, least-privilege app/migration identities, backup retention, and tested restore procedures before production operation. No production deployment, backup/restore exercise, or browser-level Freighter cookie verification is claimed by this design.

## Verification Evidence

The executable checks are `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, `npm run build`, and the aggregate `npm run check` (typecheck, lint, test, build). The backend tests use Supertest/Vitest and mocked Horizon calls; when `TEST_DATABASE_URL` is configured, database integration tests use the guarded test endpoint. Local Docker Compose, production hosting, browser-level Freighter journeys, and the admin seed require their respective environment/account prerequisites and must not be inferred from unit or API test results.
