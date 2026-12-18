/**
 * Auditable milestone workflow.
 *
 * A milestone is a planned deliverable owned by one organization. Three kinds of fact stay
 * separate here, and none of them is inferred from another:
 *
 * - Delivery state: an explicit transition table moves a milestone from planned, through work and
 *   a completion report by the organization, to a review by someone independent of it. A report
 *   of completion is a claim; only a reviewer moves a milestone to `verified`.
 * - Funding stages: committed, approved, allocated and disbursed amounts are recorded as separate
 *   figures. Corrections append a new version (see `funding-commitment-history.ts`); earlier
 *   versions are never rewritten. These figures are declarations, not on-chain evidence: payments
 *   that were actually sent are the `aid_records` rows and their Horizon verification.
 * - History: every state change and funding amendment records its actor and time, is appended to
 *   its own history table, and writes an `audit_events` row in the same transaction.
 */
import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { pool, withTransaction } from './db.js';
import {
  appendFundingCommitmentAmendment,
  createFundingCommitmentHistory,
  fundingBudgetViolations,
  fundingCommitmentAmountFields,
  getCurrentFundingCommitment,
  type FundingCommitmentAmendment,
  type FundingCommitmentAmountField,
  type FundingCommitmentAmounts,
  type FundingCommitmentHistory,
} from './funding-commitment-history.js';
import { noStore } from './http-security.js';
import { authorize, stroopsToAmount } from './records.js';

// ---------------------------------------------------------------------------------------------
// States and the transition table
// ---------------------------------------------------------------------------------------------

export const MILESTONE_STATES = [
  'planned',
  'in-progress',
  'reported',
  'under-review',
  'verified',
  'rejected',
  'cancelled',
] as const;
export type MilestoneState = (typeof MILESTONE_STATES)[number];

/**
 * Who may make a change. `organization` is the owning organization (its active members) or an
 * admin acting for it. `reviewer` is an admin who is independent of the organization: not its
 * wallet, not its member, and not anyone who acted for it on this milestone.
 */
export type MilestoneCapacity = 'organization' | 'reviewer';

export type MilestoneTransitionRule = Readonly<{
  from: MilestoneState;
  to: MilestoneState;
  capacity: MilestoneCapacity;
  requiresNote: boolean;
}>;

function rule(
  from: MilestoneState,
  to: MilestoneState,
  capacity: MilestoneCapacity,
  requiresNote = false,
): MilestoneTransitionRule {
  return Object.freeze({ from, to, capacity, requiresNote });
}

/** Every allowed transition. Anything not listed here is rejected with 409. */
export const MILESTONE_TRANSITIONS: readonly MilestoneTransitionRule[] = Object.freeze([
  rule('planned', 'in-progress', 'organization'),
  rule('planned', 'cancelled', 'organization', true),
  rule('in-progress', 'reported', 'organization'),
  rule('in-progress', 'cancelled', 'organization', true),
  // The organization may withdraw its report before a reviewer has picked it up.
  rule('reported', 'in-progress', 'organization', true),
  rule('reported', 'under-review', 'reviewer'),
  rule('under-review', 'verified', 'reviewer'),
  rule('under-review', 'rejected', 'reviewer', true),
  rule('rejected', 'in-progress', 'organization'),
]);

const milestoneStateSet = new Set<string>(MILESTONE_STATES);

export function isMilestoneState(value: unknown): value is MilestoneState {
  return typeof value === 'string' && milestoneStateSet.has(value);
}

export function findMilestoneTransition(
  from: MilestoneState,
  to: MilestoneState,
): MilestoneTransitionRule | undefined {
  return MILESTONE_TRANSITIONS.find((entry) => entry.from === from && entry.to === to);
}

export function transitionsFrom(state: MilestoneState): readonly MilestoneTransitionRule[] {
  return MILESTONE_TRANSITIONS.filter((entry) => entry.from === state);
}

/**
 * What the delivery state says about the completion claim. A report by the organization is never
 * presented as verification; only a reviewer's `verified` decision is.
 */
export type DeliveryClaimStatus =
  | 'not-reported'
  | 'reported-unverified'
  | 'under-independent-review'
  | 'independently-verified'
  | 'rejected-on-review';

export function deliveryClaimStatus(state: MilestoneState): DeliveryClaimStatus {
  switch (state) {
    case 'reported':
      return 'reported-unverified';
    case 'under-review':
      return 'under-independent-review';
    case 'verified':
      return 'independently-verified';
    case 'rejected':
      return 'rejected-on-review';
    default:
      return 'not-reported';
  }
}

/**
 * Approval is a reviewer's decision; commitment, allocation and disbursement are figures the
 * organization reports. Each stage is amended on its own.
 */
export const FUNDING_FIELD_CAPACITY: Readonly<
  Record<FundingCommitmentAmountField, MilestoneCapacity>
> = Object.freeze({
  committedAmount: 'organization',
  approvedAmount: 'reviewer',
  allocatedAmount: 'organization',
  disbursedAmount: 'organization',
});

// ---------------------------------------------------------------------------------------------
// Milestone values
// ---------------------------------------------------------------------------------------------

export type MilestoneStateChange = Readonly<{
  sequence: number;
  fromState: MilestoneState | null;
  toState: MilestoneState;
  actor: string;
  capacity: MilestoneCapacity;
  note: string | null;
  changedAt: string;
}>;

export type Milestone = Readonly<{
  id: string;
  organizationWallet: string;
  title: string;
  description: string;
  asset: string;
  state: MilestoneState;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  stateChanges: readonly MilestoneStateChange[];
  fundingHistory: FundingCommitmentHistory;
}>;

export type MilestoneActor = Readonly<{
  address: string;
  role: string;
  activeOrganization: string | null;
}>;

export type MilestoneAuditAction =
  'milestone_created' | 'milestone_state_changed' | 'milestone_funding_amended';

export type MilestoneAuditEvent = Readonly<{
  action: MilestoneAuditAction;
  actor: string;
  organizationWallet: string;
  milestoneId: string;
  summary: string;
  occurredAt: string;
  metadata: Readonly<Record<string, unknown>>;
}>;

export type MilestoneDecision<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; status: 400 | 403 | 404 | 409; error: string }>;

function denied(status: 400 | 403 | 404 | 409, error: string): MilestoneDecision<never> {
  return Object.freeze({ ok: false, status, error });
}

function allowed<T>(value: T): MilestoneDecision<T> {
  return Object.freeze({ ok: true, value });
}

// ---------------------------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------------------------

const notFoundMessage = 'Milestone not found.';

export function canViewMilestone(
  milestone: Pick<Milestone, 'organizationWallet'>,
  actor: MilestoneActor,
): boolean {
  return actor.role === 'admin' || actor.activeOrganization === milestone.organizationWallet;
}

/** Wallets that have acted for the organization on this milestone. */
export function organizationActors(milestone: Milestone): ReadonlySet<string> {
  const actors = new Set<string>([milestone.createdBy]);
  for (const change of milestone.stateChanges) {
    if (change.capacity === 'organization') actors.add(change.actor);
  }
  for (const amendment of milestone.fundingHistory) {
    const fields = Object.keys(amendment.changedFields) as FundingCommitmentAmountField[];
    if (fields.some((field) => FUNDING_FIELD_CAPACITY[field] === 'organization')) {
      actors.add(amendment.actor);
    }
  }
  return actors;
}

/** Returns why the actor may not act in this capacity, or `null` when it may. */
export function capacityDenial(
  milestone: Milestone,
  actor: MilestoneActor,
  capacity: MilestoneCapacity,
  actorIsOrganizationMember: boolean,
): string | null {
  if (capacity === 'organization') {
    return canViewMilestone(milestone, actor)
      ? null
      : 'Only the owning organization or an admin can make this change.';
  }
  if (actor.role !== 'admin') {
    return 'Only an independent reviewer can make this change.';
  }
  if (actor.address === milestone.organizationWallet || actorIsOrganizationMember) {
    return 'Reviewers must be independent of the organization that delivers the milestone.';
  }
  if (organizationActors(milestone).has(actor.address)) {
    return 'Reviewers cannot review a milestone they created, changed or reported for the organization.';
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Input parsing
// ---------------------------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Same control-character filter as record text in records.ts.
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
}

const amountPattern = /^(\d+)(?:\.(\d{1,7}))?$/;
const maximumStroops = BigInt(Number.MAX_SAFE_INTEGER);

/** Parses a non-negative decimal amount with up to seven places into whole stroops. */
export function parseMilestoneAmount(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = amountPattern.exec(value.trim());
  if (!match) return null;
  const stroops = BigInt(match[1]) * 10_000_000n + BigInt((match[2] || '').padEnd(7, '0'));
  return stroops <= maximumStroops ? Number(stroops) : null;
}

function formatAmount(stroops: number): string {
  return stroopsToAmount(String(stroops));
}

const noteMaximum = 1000;
const noteRequiredMinimum = 5;

function parseNote(value: unknown, required: boolean): MilestoneDecision<string | null> {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    return denied(400, 'A transition note must be text.');
  }
  const note = cleanText(value) || null;
  if (note && note.length > noteMaximum) {
    return denied(400, `A transition note can be at most ${noteMaximum} characters.`);
  }
  if (required && (!note || note.length < noteRequiredMinimum)) {
    return denied(
      400,
      `This transition needs a note of at least ${noteRequiredMinimum} characters.`,
    );
  }
  return allowed(note);
}

// ---------------------------------------------------------------------------------------------
// Pure decisions
// ---------------------------------------------------------------------------------------------

export type PlannedTransition = Readonly<{ rule: MilestoneTransitionRule; note: string | null }>;

/**
 * Decides one requested transition against the current milestone. Unknown target states are 400;
 * a target the table does not allow from the current state is 409; an actor without the rule's
 * capacity is 403. Nothing is written here.
 */
export function evaluateMilestoneTransition(
  milestone: Milestone,
  actor: MilestoneActor,
  requested: { to: unknown; note?: unknown },
  actorIsOrganizationMember: boolean,
): MilestoneDecision<PlannedTransition> {
  if (!canViewMilestone(milestone, actor)) return denied(404, notFoundMessage);
  if (!isMilestoneState(requested.to)) {
    return denied(400, `Unknown milestone state. Use one of: ${MILESTONE_STATES.join(', ')}.`);
  }
  const transition = findMilestoneTransition(milestone.state, requested.to);
  if (!transition) {
    const next = transitionsFrom(milestone.state).map((entry) => entry.to);
    return denied(
      409,
      `A milestone cannot move from ${milestone.state} to ${requested.to}. ` +
        (next.length ? `Allowed next states: ${next.join(', ')}.` : 'This state is final.'),
    );
  }
  const denial = capacityDenial(milestone, actor, transition.capacity, actorIsOrganizationMember);
  if (denial) return denied(403, denial);
  const note = parseNote(requested.note, transition.requiresNote);
  if (!note.ok) return note;
  return allowed(Object.freeze({ rule: transition, note: note.value }));
}

export type PlannedFundingAmendment = Readonly<{
  changes: Partial<FundingCommitmentAmounts>;
  reason: string;
}>;

/** Validates a funding amendment request and the actor's capacity for every changed stage. */
export function evaluateFundingAmendment(
  milestone: Milestone,
  actor: MilestoneActor,
  body: unknown,
  actorIsOrganizationMember: boolean,
): MilestoneDecision<PlannedFundingAmendment> {
  if (!canViewMilestone(milestone, actor)) return denied(404, notFoundMessage);
  const input = isObject(body) ? body : {};
  const reason = cleanText(input.reason) || '';
  if (reason.length < noteRequiredMinimum || reason.length > 500) {
    return denied(400, 'A funding amendment needs a reason of 5 to 500 characters.');
  }
  if (!isObject(input.changes) || Object.keys(input.changes).length === 0) {
    return denied(400, 'A funding amendment must change at least one amount.');
  }
  const changes: Partial<Record<FundingCommitmentAmountField, number>> = {};
  for (const [field, value] of Object.entries(input.changes)) {
    if (!(fundingCommitmentAmountFields as readonly string[]).includes(field)) {
      return denied(
        400,
        `Unsupported funding field ${field}. Use: ${fundingCommitmentAmountFields.join(', ')}.`,
      );
    }
    const stroops = parseMilestoneAmount(value);
    if (stroops === null) {
      return denied(400, `${field} must be a non-negative amount with at most seven decimals.`);
    }
    changes[field as FundingCommitmentAmountField] = stroops;
  }
  const capacities = new Set(
    (Object.keys(changes) as FundingCommitmentAmountField[]).map(
      (field) => FUNDING_FIELD_CAPACITY[field],
    ),
  );
  for (const capacity of capacities) {
    const denial = capacityDenial(milestone, actor, capacity, actorIsOrganizationMember);
    if (denial) return denied(403, denial);
  }
  const current = getCurrentFundingCommitment(milestone.fundingHistory);
  const unchanged = (Object.keys(changes) as FundingCommitmentAmountField[]).filter(
    (field) => changes[field] === current[field],
  );
  if (unchanged.length) {
    return denied(409, `The amendment does not change ${unchanged.join(', ')}.`);
  }
  const violations = fundingBudgetViolations({ ...current, ...changes });
  if (violations.length) {
    return denied(
      409,
      'Over budget: ' +
        violations
          .map(
            (violation) =>
              `${violation.field} ${formatAmount(violation.amount)} exceeds ` +
              `${violation.limit} ${formatAmount(violation.limitAmount)}`,
          )
          .join('; ') +
        '.',
    );
  }
  return allowed(Object.freeze({ changes: Object.freeze(changes), reason }));
}

// ---------------------------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------------------------

function amountFields(
  fields: Partial<FundingCommitmentAmounts>,
): Partial<Record<FundingCommitmentAmountField, string>> {
  const formatted: Partial<Record<FundingCommitmentAmountField, string>> = {};
  for (const field of fundingCommitmentAmountFields) {
    const value = fields[field];
    if (value !== undefined) formatted[field] = formatAmount(value);
  }
  return formatted;
}

export function serializeMilestone(milestone: Milestone) {
  const funding = getCurrentFundingCommitment(milestone.fundingHistory);
  const latestReport = [...milestone.stateChanges]
    .reverse()
    .find((change) => change.toState === 'reported');
  const decided = milestone.state === 'verified' || milestone.state === 'rejected';
  const review = decided ? milestone.stateChanges.at(-1) : undefined;
  return {
    id: milestone.id,
    organizationWallet: milestone.organizationWallet,
    title: milestone.title,
    description: milestone.description,
    asset: milestone.asset,
    state: milestone.state,
    allowedTransitions: transitionsFrom(milestone.state).map((entry) => ({
      to: entry.to,
      capacity: entry.capacity,
      requiresNote: entry.requiresNote,
    })),
    delivery: {
      status: deliveryClaimStatus(milestone.state),
      independentlyVerified: milestone.state === 'verified',
      latestReport: latestReport
        ? { by: latestReport.actor, at: latestReport.changedAt, note: latestReport.note }
        : null,
      review: review
        ? { outcome: review.toState, by: review.actor, at: review.changedAt, note: review.note }
        : null,
    },
    funding: {
      version: funding.version,
      committedAmount: formatAmount(funding.committedAmount),
      approvedAmount: formatAmount(funding.approvedAmount),
      allocatedAmount: formatAmount(funding.allocatedAmount),
      disbursedAmount: formatAmount(funding.disbursedAmount),
    },
    fundingHistory: milestone.fundingHistory.map((amendment) => ({
      version: amendment.version,
      actor: amendment.actor,
      amendedAt: amendment.amendedAt,
      reason: amendment.reason,
      changedFields: amountFields(amendment.changedFields),
    })),
    stateHistory: milestone.stateChanges.map((change) => ({ ...change })),
    createdBy: milestone.createdBy,
    createdAt: milestone.createdAt,
    updatedAt: milestone.updatedAt,
  };
}

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

export type NewMilestone = Readonly<{
  id: string;
  organizationWallet: string;
  title: string;
  description: string;
  asset: string;
  createdBy: string;
  createdAt: string;
}>;

/** Appends to a milestone while the store holds its row lock. */
export interface MilestoneWriter {
  /** Appends the change and moves the milestone's current state to `change.toState`. */
  appendStateChange(change: MilestoneStateChange): Promise<void>;
  appendFundingAmendment(amendment: FundingCommitmentAmendment): Promise<void>;
  appendAudit(event: MilestoneAuditEvent): Promise<void>;
}

export interface MilestoneStore {
  create(
    milestone: NewMilestone,
    initialChange: MilestoneStateChange,
    initialFunding: FundingCommitmentAmendment,
    audit: MilestoneAuditEvent,
  ): Promise<void>;
  find(id: string): Promise<Milestone | null>;
  /** Newest first; `null` lists every organization. */
  list(organizationWallet: string | null, limit: number): Promise<Milestone[]>;
  isOrganizationMember(organizationWallet: string, wallet: string): Promise<boolean>;
  /**
   * Runs `work` against the locked milestone in one transaction. Returns `null` when the
   * milestone does not exist. If `work` throws, nothing it appended is kept.
   */
  update<T>(
    id: string,
    work: (milestone: Milestone, writer: MilestoneWriter) => Promise<T>,
  ): Promise<T | null>;
}

type MilestoneRow = QueryResultRow & {
  id: string;
  organization_wallet: string;
  title: string;
  description: string;
  asset_code: string;
  state: MilestoneState;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
};

type StateChangeRow = QueryResultRow & {
  milestone_id: string;
  sequence: number;
  from_state: MilestoneState | null;
  to_state: MilestoneState;
  actor_wallet: string;
  actor_capacity: MilestoneCapacity;
  note: string | null;
  changed_at: Date | string;
};

type FundingRow = QueryResultRow & {
  milestone_id: string;
  version: number;
  actor_wallet: string;
  reason: string;
  committed_stroops: string | null;
  approved_stroops: string | null;
  allocated_stroops: string | null;
  disbursed_stroops: string | null;
  amended_at: Date | string;
};

const fundingColumns: Readonly<Record<FundingCommitmentAmountField, keyof FundingRow>> = {
  committedAmount: 'committed_stroops',
  approvedAmount: 'approved_stroops',
  allocatedAmount: 'allocated_stroops',
  disbursedAmount: 'disbursed_stroops',
};

type Queryable = Pick<PoolClient, 'query'>;

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function mapStateChange(row: StateChangeRow): MilestoneStateChange {
  return Object.freeze({
    sequence: Number(row.sequence),
    fromState: row.from_state,
    toState: row.to_state,
    actor: row.actor_wallet,
    capacity: row.actor_capacity,
    note: row.note,
    changedAt: iso(row.changed_at),
  });
}

function mapFunding(row: FundingRow): FundingCommitmentAmendment {
  const changedFields: Partial<Record<FundingCommitmentAmountField, number>> = {};
  for (const field of fundingCommitmentAmountFields) {
    const value = row[fundingColumns[field]];
    if (value !== null && value !== undefined) changedFields[field] = Number(value);
  }
  return Object.freeze({
    version: Number(row.version),
    actor: row.actor_wallet,
    amendedAt: iso(row.amended_at),
    reason: row.reason,
    changedFields: Object.freeze(changedFields),
  });
}

function assemble(row: MilestoneRow, changes: StateChangeRow[], funding: FundingRow[]): Milestone {
  return Object.freeze({
    id: row.id,
    organizationWallet: row.organization_wallet,
    title: row.title,
    description: row.description,
    asset: row.asset_code,
    state: row.state,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    stateChanges: Object.freeze(changes.map(mapStateChange)),
    fundingHistory: Object.freeze(funding.map(mapFunding)),
  });
}

const milestoneColumns = `id, organization_wallet, title, description, asset_code, state, created_by,
  created_at, updated_at`;

async function loadHistories(db: Queryable, ids: string[]) {
  const [changes, funding] = await Promise.all([
    db.query<StateChangeRow>(
      `SELECT milestone_id, sequence, from_state, to_state, actor_wallet, actor_capacity, note,
              changed_at
       FROM milestone_state_changes
       WHERE milestone_id = ANY($1::text[])
       ORDER BY milestone_id, sequence`,
      [ids],
    ),
    db.query<FundingRow>(
      `SELECT milestone_id, version, actor_wallet, reason, committed_stroops, approved_stroops,
              allocated_stroops, disbursed_stroops, amended_at
       FROM milestone_funding_amendments
       WHERE milestone_id = ANY($1::text[])
       ORDER BY milestone_id, version`,
      [ids],
    ),
  ]);
  return { changes: changes.rows, funding: funding.rows };
}

async function loadMilestones(db: Queryable, rows: MilestoneRow[]): Promise<Milestone[]> {
  if (rows.length === 0) return [];
  const { changes, funding } = await loadHistories(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) =>
    assemble(
      row,
      changes.filter((change) => change.milestone_id === row.id),
      funding.filter((amendment) => amendment.milestone_id === row.id),
    ),
  );
}

async function insertStateChange(db: Queryable, milestoneId: string, change: MilestoneStateChange) {
  await db.query(
    `INSERT INTO milestone_state_changes
       (id, milestone_id, sequence, from_state, to_state, actor_wallet, actor_capacity, note,
        changed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      randomBytes(16).toString('hex'),
      milestoneId,
      change.sequence,
      change.fromState,
      change.toState,
      change.actor,
      change.capacity,
      change.note,
      change.changedAt,
    ],
  );
}

async function insertFunding(
  db: Queryable,
  milestoneId: string,
  amendment: FundingCommitmentAmendment,
) {
  const amount = (field: FundingCommitmentAmountField) => {
    const value = amendment.changedFields[field];
    return value === undefined ? null : String(value);
  };
  await db.query(
    `INSERT INTO milestone_funding_amendments
       (id, milestone_id, version, actor_wallet, reason, committed_stroops, approved_stroops,
        allocated_stroops, disbursed_stroops, amended_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      randomBytes(16).toString('hex'),
      milestoneId,
      amendment.version,
      amendment.actor,
      amendment.reason,
      amount('committedAmount'),
      amount('approvedAmount'),
      amount('allocatedAmount'),
      amount('disbursedAmount'),
      amendment.amendedAt,
    ],
  );
}

async function insertAudit(db: Queryable, event: MilestoneAuditEvent) {
  await db.query(
    `INSERT INTO audit_events
       (id, action, actor_wallet, subject_wallet, record_id, summary, metadata_json, created_at)
     VALUES ($1, $2, $3, $4, NULL, $5, $6::jsonb, $7)`,
    [
      randomBytes(16).toString('hex'),
      event.action,
      event.actor,
      event.organizationWallet,
      event.summary.slice(0, 1000),
      JSON.stringify({ milestoneId: event.milestoneId, ...event.metadata }),
      event.occurredAt,
    ],
  );
}

export function createPostgresMilestoneStore(
  database: Pick<Pool, 'query' | 'connect'> = pool,
): MilestoneStore {
  return {
    async create(milestone, initialChange, initialFunding, audit) {
      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO milestones
             (id, organization_wallet, title, description, asset_code, state, created_by,
              created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
          [
            milestone.id,
            milestone.organizationWallet,
            milestone.title,
            milestone.description,
            milestone.asset,
            initialChange.toState,
            milestone.createdBy,
            milestone.createdAt,
          ],
        );
        await insertStateChange(client, milestone.id, initialChange);
        await insertFunding(client, milestone.id, initialFunding);
        await insertAudit(client, audit);
      }, database);
    },

    async find(id) {
      const result = await database.query<MilestoneRow>(
        `SELECT ${milestoneColumns} FROM milestones WHERE id = $1`,
        [id],
      );
      const [milestone] = await loadMilestones(database, result.rows);
      return milestone ?? null;
    },

    async list(organizationWallet, limit) {
      const result = await database.query<MilestoneRow>(
        `SELECT ${milestoneColumns}
         FROM milestones
         WHERE $1::text IS NULL OR organization_wallet = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        [organizationWallet, limit],
      );
      return loadMilestones(database, result.rows);
    },

    async isOrganizationMember(organizationWallet, wallet) {
      const result = await database.query(
        `SELECT 1 FROM organization_memberships
         WHERE organization_wallet = $1 AND member_wallet = $2`,
        [organizationWallet, wallet],
      );
      return result.rowCount === 1;
    },

    async update(id, work) {
      return withTransaction(async (client) => {
        const locked = await client.query<MilestoneRow>(
          `SELECT ${milestoneColumns} FROM milestones WHERE id = $1 FOR UPDATE`,
          [id],
        );
        const [milestone] = await loadMilestones(client, locked.rows);
        if (!milestone) return null;
        const writer: MilestoneWriter = {
          async appendStateChange(change) {
            await insertStateChange(client, id, change);
            await client.query('UPDATE milestones SET state = $2, updated_at = $3 WHERE id = $1', [
              id,
              change.toState,
              change.changedAt,
            ]);
          },
          async appendFundingAmendment(amendment) {
            await insertFunding(client, id, amendment);
            await client.query('UPDATE milestones SET updated_at = $2 WHERE id = $1', [
              id,
              amendment.amendedAt,
            ]);
          },
          async appendAudit(event) {
            await insertAudit(client, event);
          },
        };
        return work(milestone, writer);
      }, database);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------

export type MilestoneServiceOptions = Readonly<{
  store: MilestoneStore;
  now?: () => Date;
  newId?: () => string;
}>;

const listLimit = 100;
const assetPattern = /^[A-Za-z0-9]{1,12}$/;

export function createMilestoneService(options: MilestoneServiceOptions) {
  const { store } = options;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => randomBytes(16).toString('hex'));

  async function isMember(milestone: Milestone, actor: MilestoneActor): Promise<boolean> {
    return store.isOrganizationMember(milestone.organizationWallet, actor.address);
  }

  async function reload(id: string): Promise<MilestoneDecision<Milestone>> {
    const milestone = await store.find(id);
    return milestone ? allowed(milestone) : denied(404, notFoundMessage);
  }

  return {
    async create(actor: MilestoneActor, body: unknown): Promise<MilestoneDecision<Milestone>> {
      const organizationWallet = actor.activeOrganization;
      if (!organizationWallet) {
        return denied(403, 'Select an organization before creating a milestone.');
      }
      const input = isObject(body) ? body : {};
      const title = cleanText(input.title) || '';
      if (title.length < 1 || title.length > 200) {
        return denied(400, 'A milestone needs a title of 1 to 200 characters.');
      }
      const description = cleanText(input.description ?? '');
      if (description === null || description.length > 2000) {
        return denied(400, 'A milestone description can be at most 2000 characters.');
      }
      const asset = cleanText(input.asset) || '';
      if (!assetPattern.test(asset)) {
        return denied(400, 'A milestone needs an asset code of 1 to 12 letters or digits.');
      }
      for (const field of ['approvedAmount', 'allocatedAmount', 'disbursedAmount'] as const) {
        if (input[field] !== undefined) {
          return denied(
            400,
            `${field} cannot be set when a milestone is created. Record it as a funding amendment.`,
          );
        }
      }
      const committed = parseMilestoneAmount(input.committedAmount);
      if (committed === null) {
        return denied(
          400,
          'committedAmount must be a non-negative amount with at most seven decimals.',
        );
      }
      const reason = cleanText(input.reason) || 'Initial commitment';
      if (reason.length > 500) {
        return denied(400, 'A funding reason can be at most 500 characters.');
      }

      const at = now().toISOString();
      const id = newId();
      const funding = createFundingCommitmentHistory({
        amounts: {
          committedAmount: committed,
          approvedAmount: 0,
          allocatedAmount: 0,
          disbursedAmount: 0,
        },
        actor: actor.address,
        amendedAt: at,
        reason,
      });
      const initialChange: MilestoneStateChange = Object.freeze({
        sequence: 1,
        fromState: null,
        toState: 'planned',
        actor: actor.address,
        capacity: 'organization',
        note: null,
        changedAt: at,
      });
      await store.create(
        {
          id,
          organizationWallet,
          title,
          description,
          asset,
          createdBy: actor.address,
          createdAt: at,
        },
        initialChange,
        funding[0],
        {
          action: 'milestone_created',
          actor: actor.address,
          organizationWallet,
          milestoneId: id,
          summary: `Created milestone ${id} in state planned.`,
          occurredAt: at,
          metadata: {
            toState: 'planned',
            capacity: 'organization',
            committedAmount: formatAmount(committed),
          },
        },
      );
      return reload(id);
    },

    async get(actor: MilestoneActor, id: string): Promise<MilestoneDecision<Milestone>> {
      const milestone = await store.find(id);
      if (!milestone || !canViewMilestone(milestone, actor)) return denied(404, notFoundMessage);
      return allowed(milestone);
    },

    async list(
      actor: MilestoneActor,
      organizationFilter: string | undefined,
    ): Promise<MilestoneDecision<Milestone[]>> {
      if (actor.role === 'admin') {
        return allowed(await store.list(organizationFilter ?? null, listLimit));
      }
      if (!actor.activeOrganization) {
        return denied(403, 'Select an organization to list its milestones.');
      }
      if (organizationFilter && organizationFilter !== actor.activeOrganization) {
        return denied(403, 'You can list milestones only for your active organization.');
      }
      return allowed(await store.list(actor.activeOrganization, listLimit));
    },

    async transition(
      actor: MilestoneActor,
      id: string,
      body: unknown,
    ): Promise<MilestoneDecision<Milestone>> {
      const input = isObject(body) ? body : {};
      const outcome = await store.update(id, async (milestone, writer) => {
        const decision = evaluateMilestoneTransition(
          milestone,
          actor,
          { to: input.to, note: input.note },
          await isMember(milestone, actor),
        );
        if (!decision.ok) return decision;
        const { rule: transition, note } = decision.value;
        const at = now().toISOString();
        const change: MilestoneStateChange = Object.freeze({
          sequence: milestone.stateChanges.length + 1,
          fromState: transition.from,
          toState: transition.to,
          actor: actor.address,
          capacity: transition.capacity,
          note,
          changedAt: at,
        });
        await writer.appendStateChange(change);
        await writer.appendAudit({
          action: 'milestone_state_changed',
          actor: actor.address,
          organizationWallet: milestone.organizationWallet,
          milestoneId: milestone.id,
          summary: `Moved milestone ${milestone.id} from ${transition.from} to ${transition.to}.`,
          occurredAt: at,
          metadata: {
            fromState: transition.from,
            toState: transition.to,
            capacity: transition.capacity,
            sequence: change.sequence,
            hasNote: note !== null,
          },
        });
        return allowed(milestone.id);
      });
      if (!outcome) return denied(404, notFoundMessage);
      if (!outcome.ok) return outcome;
      return reload(outcome.value);
    },

    async amendFunding(
      actor: MilestoneActor,
      id: string,
      body: unknown,
    ): Promise<MilestoneDecision<Milestone>> {
      const outcome = await store.update(id, async (milestone, writer) => {
        const decision = evaluateFundingAmendment(
          milestone,
          actor,
          body,
          await isMember(milestone, actor),
        );
        if (!decision.ok) return decision;
        const at = now().toISOString();
        const history = appendFundingCommitmentAmendment(milestone.fundingHistory, {
          actor: actor.address,
          amendedAt: at,
          reason: decision.value.reason,
          changedFields: decision.value.changes,
        });
        const amendment = history.at(-1)!;
        await writer.appendFundingAmendment(amendment);
        await writer.appendAudit({
          action: 'milestone_funding_amended',
          actor: actor.address,
          organizationWallet: milestone.organizationWallet,
          milestoneId: milestone.id,
          summary: `Amended funding for milestone ${milestone.id} (version ${amendment.version}).`,
          occurredAt: at,
          metadata: {
            version: amendment.version,
            reason: amendment.reason,
            changedFields: amountFields(amendment.changedFields),
          },
        });
        return allowed(milestone.id);
      });
      if (!outcome) return denied(404, notFoundMessage);
      if (!outcome.ok) return outcome;
      return reload(outcome.value);
    },
  };
}

export type MilestoneService = ReturnType<typeof createMilestoneService>;

// ---------------------------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------------------------

const milestoneIdPattern = /^[0-9a-f]{32}$/;

function routeId(request: Request): string | null {
  const raw = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  return typeof raw === 'string' && milestoneIdPattern.test(raw) ? raw : null;
}

function send(response: Response, decision: MilestoneDecision<Milestone>, status = 200) {
  if (!decision.ok) {
    response.status(decision.status).json({ error: decision.error });
    return;
  }
  response.status(status).json({ milestone: serializeMilestone(decision.value) });
}

function actorOf(session: { address: string; role: string; activeOrganization: string | null }) {
  return Object.freeze({
    address: session.address,
    role: session.role,
    activeOrganization: session.activeOrganization,
  });
}

export function createMilestonesRouter(
  service: MilestoneService = createMilestoneService({ store: createPostgresMilestoneStore() }),
): Router {
  const router = Router();

  router.get('/api/milestones', noStore, async (request, response) => {
    const current = await authorize(request, response);
    if (!current) return;
    const organization =
      typeof request.query.organization === 'string' ? request.query.organization : undefined;
    const decision = await service.list(actorOf(current.session), organization);
    if (!decision.ok) {
      response.status(decision.status).json({ error: decision.error });
      return;
    }
    response.json({ milestones: decision.value.map(serializeMilestone) });
  });

  router.post('/api/milestones', noStore, async (request, response) => {
    const current = await authorize(request, response, undefined, true);
    if (!current) return;
    send(response, await service.create(actorOf(current.session), request.body), 201);
  });

  router.get('/api/milestones/:id', noStore, async (request, response) => {
    const current = await authorize(request, response);
    if (!current) return;
    const id = routeId(request);
    if (!id) return send(response, denied(404, notFoundMessage));
    send(response, await service.get(actorOf(current.session), id));
  });

  router.post('/api/milestones/:id/transitions', noStore, async (request, response) => {
    const current = await authorize(request, response, undefined, true);
    if (!current) return;
    const id = routeId(request);
    if (!id) return send(response, denied(404, notFoundMessage));
    send(response, await service.transition(actorOf(current.session), id, request.body));
  });

  router.post('/api/milestones/:id/funding-amendments', noStore, async (request, response) => {
    const current = await authorize(request, response, undefined, true);
    if (!current) return;
    const id = routeId(request);
    if (!id) return send(response, denied(404, notFoundMessage));
    send(response, await service.amendFunding(actorOf(current.session), id, request.body), 201);
  });

  return router;
}

export const milestonesRouter = createMilestonesRouter();
