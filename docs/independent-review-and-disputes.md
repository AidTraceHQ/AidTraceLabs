# Independent review, conflicts, and disputes

This page documents how AidTrace handles independent reviewer assignments, conflict-of-interest
boundaries, review reports, dispute history, append-only versioned corrections, risk indicators,
and assigned auditor evidence access. It is grounded in `server/auditor-assignments.ts`,
`server/auditor-evidence-access.ts`, `server/risk-indicators.ts`,
`migrations/026_verification_reports.sql`, `migrations/027_disputes.sql`,
and `migrations/029_auditor_assignments.sql`.

For payment verification boundaries, see
[Payment verification and reconciliation](payment-verification-and-reconciliation.md). For public
response redaction and privacy boundaries, see [Public API](public-api.md) and
[Publication and public API](publication-and-public-api.md).

## Boundaries

- **Risk indicators are signals, never findings of fraud.** Automated rules in
  `server/risk-indicators.ts` help human reviewers prioritize which disbursement records to inspect
  first. They never declare wrongdoing, never apply sanctions, and never use machine learning. A
  rule can fire for ordinary operational reasons, and an empty result is not proof that a record is
  correct.
- **Corrections append versions; history is never rewritten.** Assignment state transitions append
  numbered rows in `auditor_assignment_versions` and matching `audit_events` entries in the same
  transaction. Original dispute metadata is immutable and disputes cannot be deleted.
- **No public release of private reports.** Independent review artifacts and assignment records are
  scoped to authorized actors (the assigned reviewer, the organization owner, or an admin) and are
  not exposed through public transparency endpoints.
- **Implemented vs. planned roadmap scope.** Programme-scoped auditor assignments (`#278`),
  rule-based risk indicators, and the `disputes` table (`#284`) are implemented on `main`.
  Standalone conflict-of-interest declarations (`#279`, `#280`), versioned review reports (`#283`),
  and the dispute workflow/history API (`#285`) are tracked separately and are not yet implemented
  on `main`. Each section below marks what is live today versus planned.

All examples on this page use synthetic data.

## Assignment eligibility and lifecycle

Implemented today in `server/auditor-assignments.ts` and `migrations/029_auditor_assignments.sql`
(`#278`).

### Eligibility and independence rules

An organization owner can request an independent review for a single programme via
`POST /api/programmes/:programmeId/auditor-assignments`. The service enforces four eligibility
checks before creating an assignment:

1. **Requester role and ownership.** Only an authenticated `organization` session whose wallet
   matches `programme.organizationWallet` can request a reviewer assignment (`403` for non-owners,
   `404` if the programme does not exist or belongs to another organization).
2. **Valid reviewer wallet.** `reviewerWallet` must be a valid Stellar Ed25519 public key (`400`
   otherwise).
3. **Independence from the organization.** `reviewerWallet` cannot be the programme's
   `organizationWallet`, cannot be the requesting actor's wallet, and cannot appear in
   `organization_memberships` for that organization (`400` with
   `"The reviewer must be independent of the organization that runs the programme."`).
4. **One open assignment per reviewer and programme.** A reviewer cannot hold two concurrent
   `requested` or `active` assignments for the same programme (`409`).

### States, decisions, and append-only versions

Every assignment starts at `version: 1` with state `requested`. Subsequent transitions append a new
numbered row to `auditor_assignment_versions` and an `audit_events` row atomically. Database
triggers (`auditor_assignments_append_only`) and `aidtrace_runtime` grants forbid `UPDATE` and
`DELETE` on both `auditor_assignments` and `auditor_assignment_versions`.

| Decision  | Endpoint                                    | Allowed from            | Resulting state | Who may perform it                       | Note / reason           |
| --------- | ------------------------------------------- | ----------------------- | --------------- | ---------------------------------------- | ----------------------- |
| `accept`  | `POST /api/auditor-assignments/:id/accept`  | `requested`             | `active`        | Assigned reviewer only (`403` otherwise) | Optional (<= 500 chars) |
| `decline` | `POST /api/auditor-assignments/:id/decline` | `requested`             | `declined`      | Assigned reviewer only (`403` otherwise) | Optional (<= 500 chars) |
| `revoke`  | `POST /api/auditor-assignments/:id/revoke`  | `requested` or `active` | `revoked`       | Assigned reviewer, org owner, or `admin` | Required (1–500 chars)  |

- **No self-approval.** Nobody on the organization's side can accept or decline an assignment
  request.
- **Optimistic concurrency.** Callers may pass `expectedVersion` (positive integer). If another
  change landed first, the API returns `409` without mutating state.
- **Scoped programme review access.** `GET /api/programmes/:programmeId/review` returns the
  programme summary, `accessBasis` (`admin`, `organization`, or `reviewer`), and up to 100
  disbursement batches. A reviewer receives access **only** while holding an `active` assignment
  for that exact programme; `requested`, `declined`, and `revoked` assignments return `404`.
- **Write security.** All `POST` assignment routes require an authenticated session, an allowed
  `Origin`, a valid CSRF token, and room in the per-wallet write rate limit (60 requests/minute).

#### Example assignment response (version 2 after acceptance)

```json
{
  "assignment": {
    "id": "asgn-demo-001",
    "programmeId": "prog-demo-001",
    "organizationWallet": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    "reviewerWallet": "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBX7A",
    "requestedBy": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    "createdAt": "2026-01-15T10:00:00.000Z",
    "state": "active",
    "version": 2,
    "history": [
      {
        "version": 1,
        "state": "requested",
        "changedBy": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        "note": "Q1 programme review",
        "changedAt": "2026-01-15T10:00:00.000Z"
      },
      {
        "version": 2,
        "state": "active",
        "changedBy": "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBX7A",
        "note": "Independent review accepted",
        "changedAt": "2026-01-15T10:05:00.000Z"
      }
    ]
  }
}
```

## Conflict-of-interest declarations

- **Implemented today (`server/auditor-assignments.ts`, `migrations/029_auditor_assignments.sql`):**
  Structural independence is enforced at assignment request time: an organization's own wallet, the
  requesting wallet, and any wallet listed in `organization_memberships` for that organization are
  blocked from being assigned as a reviewer. If a conflict arises after assignment, the reviewer,
  organization owner, or an admin can revoke the assignment with a required reason, immediately
  removing programme review access while preserving the versioned history.
- **Planned (`#279`, `#280` — not yet implemented on `main`):** Dedicated conflict-of-interest
  declaration records (explicit disclosure statements, recusal states, and pre-acceptance
  declaration checks) are tracked in `#279` and `#280`. Do not assume standalone conflict
  declaration endpoints exist on current `main`.

## Review reports and versioned corrections

- **Implemented today:** The `verification_reports` and `verification_report_versions` tables
  (`migrations/026_verification_reports.sql`) provide append-only, versioned independent review
  reports with database triggers forbidding `UPDATE`/`DELETE`. Active reviewers can inspect
  programme metadata and disbursement batches through `GET /api/programmes/:programmeId/review`,
  and all assignment state transitions are recorded as append-only versions with audit events.
- **Planned (`#283` — not yet implemented on `main`):** HTTP endpoints for submitting and
  retrieving structured verification reports. When implemented, corrections will append new
  numbered report versions rather than overwriting prior versions, and private reports will remain
  restricted to authorized parties rather than published to public transparency endpoints.

## Assigned auditor evidence access

Implemented today in `server/auditor-evidence-access.ts` (`#470`).

An assigned, non-conflicted auditor can download the evidence of an organization whose programme
they actively review:

- **Active assignment required.** `GET`-style read access is granted only while the auditor's
  wallet holds an `active` assignment for a programme of the evidence's organization.
  `requested`, `declined`, and `revoked` assignments grant nothing.
- **No conflicts.** A wallet that is a member of the organization is conflicted and is denied,
  even if an assignment row exists; structural independence is also enforced when assignments are
  created in `server/auditor-assignments.ts`.
- **Read-only surface.** The module exposes a download only. There is no upload, edit, or delete
  path, and the underlying storage adapter provides read-only methods (`getMetadata`,
  `readBytes`), so an auditor cannot modify or remove evidence files.
- **Private files stay private.** Responses never include the storage key or storage URL, and
  missing, unavailable, or unauthorized evidence all answer `404`, so a guessed ID reveals
  nothing.
- **Access is audited.** Every download writes an `evidence_downloaded` audit event with the
  actor, evidence, organization, and access basis in the same request; if the audit event cannot
  be written, no file is released. Audit wording describes the access neutrally and never labels
  an organization fraudulent.
- **Risk indicators stay signals.** Rules in `server/risk-indicators.ts` explain their trigger
  with the exact notice that they are automated prompts for human review, not findings of
  wrongdoing.

## Assigned auditor evidence access

Implemented today in `server/auditor-evidence-access.ts` (`#470`).

An assigned, non-conflicted auditor can download the evidence of an organization whose programme
they actively review:

- **Active assignment required.** `GET`-style read access is granted only while the auditor's
  wallet holds an `active` assignment for a programme of the evidence's organization.
  `requested`, `declined`, and `revoked` assignments grant nothing.
- **No conflicts.** A wallet that is a member of the organization is conflicted and is denied,
  even if an assignment row exists; structural independence is also enforced when assignments are
  created in `server/auditor-assignments.ts`.
- **Read-only surface.** The module exposes a download only. There is no upload, edit, or delete
  path, and the underlying storage adapter provides read-only methods (`getMetadata`,
  `readBytes`), so an auditor cannot modify or remove evidence files.
- **Private files stay private.** Responses never include the storage key or storage URL, and
  missing, unavailable, or unauthorized evidence all answer `404`, so a guessed ID reveals
  nothing.
- **Access is audited.** Every download writes an `evidence_downloaded` audit event with the
  actor, evidence, organization, and access basis in the same request; if the audit event cannot
  be written, no file is released. Audit wording describes the access neutrally and never labels
  an organization fraudulent.
- **Risk indicators stay signals.** Rules in `server/risk-indicators.ts` explain their trigger
  with the exact notice that they are automated prompts for human review, not findings of
  wrongdoing.

## Dispute history

- **Implemented today (`migrations/027_disputes.sql`, `#284`):** The `disputes` table lets an actor
  challenge an existing `aid_records` row without modifying or deleting the underlying aid record.
  - `claim_type` is one of `payment`, `delivery`, or `evidence`.
  - `state` starts as `open` and may transition to `under-review`, `resolved`, or `dismissed`.
    No state is set automatically.
  - Transitioning out of `open` requires `state_changed_by` and `state_changed_at` (with an
    optional `state_note` of 1–2000 characters).
  - The database trigger `disputes_protect_original` and `aidtrace_runtime` column-level privileges
    forbid deleting disputes or altering `id`, `aid_record_id`, `claim_type`, `opened_by`,
    `reason`, or `created_at`.
- **Planned (`#285` — not yet implemented on `main`):** HTTP endpoints for opening, listing, and
  transitioning disputes with full append-only dispute history are tracked in `#285`. On current
  `main`, no public or authenticated `/api/disputes` HTTP routes are mounted.

## Risk indicators

Implemented today in `server/risk-indicators.ts`.

`evaluateRiskIndicators(records, evaluatedAt, overrides?)` is a pure, deterministic function over
disbursement records. Voided records are excluded from evaluation. Every returned indicator carries
the exact notice:

> `This indicator is an automated prompt for human review. It is not a finding of wrongdoing, and a matching record may have an ordinary explanation.`

| Rule ID                           | Default threshold                                        | What it signals (neutral prompt for review)                                                   |
| --------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `unverified-past-grace`           | `unverifiedGraceDays: 7`                                 | Record has remained `unverified`, `pending`, or `not-found` longer than the grace period.     |
| `verification-mismatch`           | Any non-voided `mismatch` record                         | Horizon transaction details differed from recorded recipient, amount, or asset.               |
| `repeated-identical-disbursement` | `repeatMinimumCount: 3` within `repeatWindowDays: 30`    | Multiple records share organization, recipient, asset, and exact stroop amount in the window. |
| `recipient-concentration`         | `concentrationBasisPoints: 8000` (80%), min `5` records  | One recipient accounts for at least the configured share of an organization's asset total.    |
| `future-dated-disbursement`       | `disbursementDate` strictly after `evaluatedAt` UTC date | Record's disbursement date is ahead of the evaluation date.                                   |

Callers that persist risk indicators must append new rows and audit entries rather than editing
earlier ones.
