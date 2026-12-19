/**
 * Independent reviewer assignments for one programme.
 *
 * An organization owner requests a review of one of its programmes by a named wallet. The
 * reviewer accepts or declines; nobody on the organization's side can approve its own request.
 * Only an active assignment opens the programme to the reviewer, and only that programme.
 * The owner, an admin or the reviewer can revoke an assignment.
 *
 * Nothing is overwritten. Each state change appends a numbered version and an audit event in the
 * same transaction, so the full history (who changed what, and when) stays readable. An
 * assignment records oversight only: it makes no finding about the organization.
 */
import { randomBytes } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import { Router, type Request, type Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import { canPerform, type OrganizationMembership } from './organization-policy.js';

export const AUDITOR_ASSIGNMENT_STATES = ['requested', 'active', 'declined', 'revoked'] as const;
export type AuditorAssignmentState = (typeof AUDITOR_ASSIGNMENT_STATES)[number];
export type AuditorAssignmentDecision = 'accept' | 'decline' | 'revoke';

export const MAX_ASSIGNMENT_NOTE_LENGTH = 500;
/** Upper bound on assignments returned by one list call. */
export const MAX_LISTED_ASSIGNMENTS = 100;
/** Upper bound on disbursement batches returned with a programme review. */
export const MAX_REVIEW_BATCHES = 100;
const MAX_IDENTIFIER_LENGTH = 200;

export type AuditorAssignmentVersion = Readonly<{
  version: number;
  state: AuditorAssignmentState;
  changedBy: string;
  note: string | null;
  changedAt: string;
}>;

export type AuditorAssignment = Readonly<{
  id: string;
  programmeId: string;
  organizationWallet: string;
  reviewerWallet: string;
  requestedBy: string;
  createdAt: string;
  /** State and version of the latest entry in `history`. */
  state: AuditorAssignmentState;
  version: number;
  /** Every version in ascending order, starting with the request. */
  history: readonly AuditorAssignmentVersion[];
}>;

export type ProgrammeSummary = Readonly<{
  id: string;
  organizationWallet: string;
  name: string;
  createdAt: string;
}>;

export type ProgrammeBatch = Readonly<{
  id: string;
  reference: string;
  batchDate: string;
  network: string;
  state: string;
  createdAt: string;
}>;

export type ProgrammeReviewAccess = 'admin' | 'organization' | 'reviewer';

export type ProgrammeReview = Readonly<{
  programme: ProgrammeSummary;
  accessBasis: ProgrammeReviewAccess;
  batches: readonly ProgrammeBatch[];
}>;

/** The wallet from the verified session and its wallet-wide role. */
export type AssignmentActor = Readonly<{ address: string; role: string }>;

export type AssignmentAuditEvent = Readonly<{
  action: string;
  actor: string;
  subject: string;
  summary: string;
  metadata: Record<string, unknown>;
}>;

export type NewAuditorAssignment = Readonly<{
  id: string;
  programmeId: string;
  organizationWallet: string;
  reviewerWallet: string;
  requestedBy: string;
  note: string | null;
}>;

export type NewAuditorAssignmentVersion = Readonly<{
  version: number;
  state: AuditorAssignmentState;
  changedBy: string;
  note: string | null;
}>;

export interface AuditorAssignmentStore {
  findProgramme(programmeId: string): Promise<ProgrammeSummary | null>;
  listProgrammeBatches(programmeId: string, organizationWallet: string): Promise<ProgrammeBatch[]>;
  isOrganizationMember(wallet: string, organizationWallet: string): Promise<boolean>;
  findAssignment(id: string): Promise<AuditorAssignment | null>;
  listForProgramme(programmeId: string): Promise<AuditorAssignment[]>;
  listForReviewer(reviewerWallet: string): Promise<AuditorAssignment[]>;
  hasActiveAssignment(reviewerWallet: string, programmeId: string): Promise<boolean>;
  /**
   * Writes the assignment, its first version and the audit event atomically. Returns null, and
   * writes nothing, when the reviewer already has a requested or active assignment for the
   * programme.
   */
  createAssignment(
    assignment: NewAuditorAssignment,
    audit: AssignmentAuditEvent,
  ): Promise<AuditorAssignment | null>;
  /**
   * Appends `next` and the audit event atomically. Returns null, and writes nothing, when
   * `next.version` already exists because another change landed first.
   */
  appendVersion(
    assignmentId: string,
    next: NewAuditorAssignmentVersion,
    audit: AssignmentAuditEvent,
  ): Promise<AuditorAssignment | null>;
}

export class AuditorAssignmentError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = 'AuditorAssignmentError';
  }
}

type Transition = Readonly<{
  from: readonly AuditorAssignmentState[];
  to: AuditorAssignmentState;
  action: string;
  pastTense: string;
}>;

const TRANSITIONS: Readonly<Record<AuditorAssignmentDecision, Transition>> = {
  accept: {
    from: ['requested'],
    to: 'active',
    action: 'auditor_assignment_accepted',
    pastTense: 'accepted',
  },
  decline: {
    from: ['requested'],
    to: 'declined',
    action: 'auditor_assignment_declined',
    pastTense: 'declined',
  },
  revoke: {
    from: ['requested', 'active'],
    to: 'revoked',
    action: 'auditor_assignment_revoked',
    pastTense: 'revoked',
  },
};

// Missing and out-of-scope resources share one response, so a guessed ID reveals nothing.
const programmeNotFound = () => new AuditorAssignmentError(404, 'Programme was not found.');
const assignmentNotFound = () => new AuditorAssignmentError(404, 'Assignment was not found.');
const concurrentChange = () =>
  new AuditorAssignmentError(409, 'Assignment changed concurrently. Refresh and try again.');

function isControlCharacter(code: number, allowLineBreaks: boolean): boolean {
  if (allowLineBreaks && (code === 9 || code === 10 || code === 13)) return false;
  return code < 32 || code === 127;
}

function validIdentifier(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IDENTIFIER_LENGTH) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    if (isControlCharacter(value.charCodeAt(index), false)) return false;
  }
  return true;
}

function validWallet(value: unknown): value is string {
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
}

/** Trims a free-text note and drops control characters other than tabs and line breaks. */
function readNote(value: unknown, required: boolean, label: string): string | null {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (value !== undefined && value !== null) {
    throw new AuditorAssignmentError(400, `${label} must be text.`);
  }
  const cleaned = [...text]
    .filter((character) => !isControlCharacter(character.charCodeAt(0), true))
    .join('')
    .trim();
  if (cleaned.length > MAX_ASSIGNMENT_NOTE_LENGTH) {
    throw new AuditorAssignmentError(
      400,
      `${label} must be ${MAX_ASSIGNMENT_NOTE_LENGTH} characters or fewer.`,
    );
  }
  if (!cleaned) {
    if (required) throw new AuditorAssignmentError(400, `${label} is required.`);
    return null;
  }
  return cleaned;
}

function readExpectedVersion(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new AuditorAssignmentError(400, 'expectedVersion must be a positive integer.');
  }
  return value;
}

/**
 * The organization's own wallet is its owner. Membership rows carry no role yet, so a member
 * wallet is never treated as an owner here.
 */
function ownerMembership(
  actor: AssignmentActor,
  organizationWallet: string,
): OrganizationMembership | null {
  return actor.role === 'organization' && actor.address === organizationWallet
    ? { organizationWallet, role: 'owner' }
    : null;
}

function isOwner(actor: AssignmentActor, organizationWallet: string): boolean {
  return canPerform(
    ownerMembership(actor, organizationWallet),
    organizationWallet,
    'member:manage',
  );
}

function canOversee(actor: AssignmentActor, organizationWallet: string): boolean {
  return actor.role === 'admin' || isOwner(actor, organizationWallet);
}

function actingAs(actor: AssignmentActor, assignment: AuditorAssignment): string {
  if (actor.address === assignment.reviewerWallet) return 'reviewer';
  return actor.role === 'admin' ? 'admin' : 'organization';
}

export type AuditorAssignmentServiceDependencies = {
  store: AuditorAssignmentStore;
  now?: () => Date;
  generateId?: () => string;
};

export function createAuditorAssignmentService(dependencies: AuditorAssignmentServiceDependencies) {
  const { store } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const generateId = dependencies.generateId ?? (() => randomBytes(16).toString('hex'));

  async function findProgramme(programmeId: unknown): Promise<ProgrammeSummary | null> {
    return validIdentifier(programmeId) ? store.findProgramme(programmeId) : null;
  }

  /** Returns the assignment only to its reviewer, the organization owner or an admin. */
  async function visibleAssignment(
    actor: AssignmentActor,
    assignmentId: unknown,
  ): Promise<AuditorAssignment> {
    const assignment = validIdentifier(assignmentId)
      ? await store.findAssignment(assignmentId)
      : null;
    if (
      !assignment ||
      (assignment.reviewerWallet !== actor.address &&
        !canOversee(actor, assignment.organizationWallet))
    ) {
      throw assignmentNotFound();
    }
    return assignment;
  }

  return {
    /** An organization owner asks a wallet outside the organization to review one programme. */
    async request(
      actor: AssignmentActor,
      programmeId: unknown,
      input: { reviewerWallet?: unknown; note?: unknown },
    ): Promise<AuditorAssignment> {
      if (actor.role !== 'organization') {
        throw new AuditorAssignmentError(
          403,
          'Only an organization owner can request a reviewer assignment.',
        );
      }
      const programme = await findProgramme(programmeId);
      if (!programme || !isOwner(actor, programme.organizationWallet)) throw programmeNotFound();

      const reviewerWallet = input.reviewerWallet;
      if (!validWallet(reviewerWallet)) {
        throw new AuditorAssignmentError(400, 'A valid reviewer wallet address is required.');
      }
      if (
        reviewerWallet === programme.organizationWallet ||
        reviewerWallet === actor.address ||
        (await store.isOrganizationMember(reviewerWallet, programme.organizationWallet))
      ) {
        throw new AuditorAssignmentError(
          400,
          'The reviewer must be independent of the organization that runs the programme.',
        );
      }
      const note = readNote(input.note, false, 'Note');

      const id = generateId();
      const created = await store.createAssignment(
        {
          id,
          programmeId: programme.id,
          organizationWallet: programme.organizationWallet,
          reviewerWallet,
          requestedBy: actor.address,
          note,
        },
        {
          action: 'auditor_assignment_requested',
          actor: actor.address,
          subject: reviewerWallet,
          summary: `Requested an independent review of programme ${programme.id} by ${reviewerWallet}.`,
          metadata: {
            assignmentId: id,
            programmeId: programme.id,
            organizationWallet: programme.organizationWallet,
            reviewerWallet,
            state: 'requested',
            version: 1,
            note,
            occurredAt: now().toISOString(),
          },
        },
      );
      if (!created) {
        throw new AuditorAssignmentError(
          409,
          'This reviewer already has an open assignment for the programme.',
        );
      }
      return created;
    },

    /**
     * Accepting or declining is reserved for the reviewer. Revoking is open to the reviewer, the
     * organization owner and admins. Revocation needs a reason, which is kept with the version.
     */
    async decide(
      actor: AssignmentActor,
      assignmentId: unknown,
      decision: AuditorAssignmentDecision,
      input: { note?: unknown; expectedVersion?: unknown },
    ): Promise<AuditorAssignment> {
      const assignment = await visibleAssignment(actor, assignmentId);
      const transition = TRANSITIONS[decision];
      if (decision !== 'revoke' && assignment.reviewerWallet !== actor.address) {
        throw new AuditorAssignmentError(
          403,
          'Only the assigned reviewer can accept or decline this assignment.',
        );
      }

      const note = readNote(
        input.note,
        decision === 'revoke',
        decision === 'revoke' ? 'Reason' : 'Note',
      );
      const expectedVersion = readExpectedVersion(input.expectedVersion) ?? assignment.version;
      if (expectedVersion !== assignment.version) throw concurrentChange();
      if (!transition.from.includes(assignment.state)) {
        throw new AuditorAssignmentError(
          409,
          `An assignment that is ${assignment.state} cannot be ${transition.pastTense}.`,
        );
      }

      const version = assignment.version + 1;
      const updated = await store.appendVersion(
        assignment.id,
        { version, state: transition.to, changedBy: actor.address, note },
        {
          action: transition.action,
          actor: actor.address,
          subject: assignment.reviewerWallet,
          summary: `Assignment ${assignment.id} for programme ${assignment.programmeId} was ${transition.pastTense}.`,
          metadata: {
            assignmentId: assignment.id,
            programmeId: assignment.programmeId,
            organizationWallet: assignment.organizationWallet,
            reviewerWallet: assignment.reviewerWallet,
            actingAs: actingAs(actor, assignment),
            fromState: assignment.state,
            state: transition.to,
            version,
            note,
            occurredAt: now().toISOString(),
          },
        },
      );
      if (!updated) throw concurrentChange();
      return updated;
    },

    async get(actor: AssignmentActor, assignmentId: unknown): Promise<AuditorAssignment> {
      return visibleAssignment(actor, assignmentId);
    },

    /** Every assignment for a programme, for its owner or an admin. */
    async listForProgramme(
      actor: AssignmentActor,
      programmeId: unknown,
    ): Promise<AuditorAssignment[]> {
      const programme = await findProgramme(programmeId);
      if (!programme || !canOversee(actor, programme.organizationWallet)) {
        throw programmeNotFound();
      }
      return store.listForProgramme(programme.id);
    },

    /** Assignments naming the calling wallet as reviewer, in any state. */
    async listForReviewer(actor: AssignmentActor): Promise<AuditorAssignment[]> {
      return store.listForReviewer(actor.address);
    },

    /**
     * Opens a programme to its owner, an admin, or a reviewer whose assignment for this exact
     * programme is active. A requested, declined or revoked assignment grants nothing.
     */
    async reviewProgramme(actor: AssignmentActor, programmeId: unknown): Promise<ProgrammeReview> {
      const programme = await findProgramme(programmeId);
      if (!programme) throw programmeNotFound();

      let accessBasis: ProgrammeReviewAccess;
      if (actor.role === 'admin') accessBasis = 'admin';
      else if (isOwner(actor, programme.organizationWallet)) accessBasis = 'organization';
      else if (await store.hasActiveAssignment(actor.address, programme.id)) {
        accessBasis = 'reviewer';
      } else throw programmeNotFound();

      const batches = await store.listProgrammeBatches(programme.id, programme.organizationWallet);
      return { programme, accessBasis, batches };
    },
  };
}

export type AuditorAssignmentService = ReturnType<typeof createAuditorAssignmentService>;

// ---------------------------------------------------------------------------
// PostgreSQL store
// ---------------------------------------------------------------------------

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

type AssignmentRow = {
  id: string;
  programme_id: string;
  organization_wallet: string;
  reviewer_wallet: string;
  requested_by: string;
  created_at: Date | string;
  version: number;
  state: AuditorAssignmentState;
  changed_by: string;
  note: string | null;
  changed_at: Date | string;
};

const assignmentColumns = `a.id, a.programme_id, a.organization_wallet, a.reviewer_wallet,
       a.requested_by, a.created_at, v.version, v.state, v.changed_by, v.note,
       v.created_at AS changed_at`;

// The latest version decides the current state; earlier versions are never rewritten.
const latestState = `(SELECT latest.state
         FROM auditor_assignment_versions latest
         WHERE latest.assignment_id = a.id
         ORDER BY latest.version DESC
         LIMIT 1)`;

function isoTimestamp(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

/** Folds one row per version into assignments, keeping the order the query returned. */
function groupAssignments(rows: AssignmentRow[]): AuditorAssignment[] {
  const grouped = new Map<string, { row: AssignmentRow; history: AuditorAssignmentVersion[] }>();
  for (const row of rows) {
    const entry = grouped.get(row.id) ?? { row, history: [] };
    entry.history.push({
      version: row.version,
      state: row.state,
      changedBy: row.changed_by,
      note: row.note,
      changedAt: isoTimestamp(row.changed_at),
    });
    grouped.set(row.id, entry);
  }
  return [...grouped.values()].map(({ row, history }) => {
    const latest = history[history.length - 1]!;
    return {
      id: row.id,
      programmeId: row.programme_id,
      organizationWallet: row.organization_wallet,
      reviewerWallet: row.reviewer_wallet,
      requestedBy: row.requested_by,
      createdAt: isoTimestamp(row.created_at),
      state: latest.state,
      version: latest.version,
      history,
    };
  });
}

async function selectAssignment(
  database: Queryable,
  assignmentId: string,
): Promise<AuditorAssignment | null> {
  const result = await database.query<AssignmentRow>(
    `SELECT ${assignmentColumns}
     FROM auditor_assignments a
     JOIN auditor_assignment_versions v ON v.assignment_id = a.id
     WHERE a.id = $1
     ORDER BY v.version`,
    [assignmentId],
  );
  return groupAssignments(result.rows)[0] ?? null;
}

async function selectAssignments(
  database: Queryable,
  column: 'programme_id' | 'reviewer_wallet',
  value: string,
): Promise<AuditorAssignment[]> {
  const result = await database.query<AssignmentRow>(
    `WITH selected AS (
       SELECT id FROM auditor_assignments
       WHERE ${column} = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2
     )
     SELECT ${assignmentColumns}
     FROM selected s
     JOIN auditor_assignments a ON a.id = s.id
     JOIN auditor_assignment_versions v ON v.assignment_id = a.id
     ORDER BY a.created_at DESC, a.id DESC, v.version`,
    [value, MAX_LISTED_ASSIGNMENTS],
  );
  return groupAssignments(result.rows);
}

async function insertAudit(client: PoolClient, event: AssignmentAuditEvent): Promise<void> {
  await client.query(
    `INSERT INTO audit_events (id, action, actor_wallet, subject_wallet, record_id, summary, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      randomBytes(16).toString('hex'),
      event.action,
      event.actor,
      event.subject,
      null,
      event.summary.slice(0, 1000),
      JSON.stringify(event.metadata),
    ],
  );
}

/** Reads and appends assignments through `database`, the shared pool by default. */
export function createPostgresAuditorAssignmentStore(
  database: Pool = pool,
): AuditorAssignmentStore {
  return {
    async findProgramme(programmeId) {
      const result = await database.query<{
        id: string;
        organization_wallet: string;
        name: string;
        created_at: Date | string;
      }>('SELECT id, organization_wallet, name, created_at FROM programmes WHERE id = $1', [
        programmeId,
      ]);
      const row = result.rows[0];
      return row
        ? {
            id: row.id,
            organizationWallet: row.organization_wallet,
            name: row.name,
            createdAt: isoTimestamp(row.created_at),
          }
        : null;
    },

    async listProgrammeBatches(programmeId, organizationWallet) {
      const result = await database.query<{
        id: string;
        reference: string;
        batch_date: string;
        network: string;
        state: string;
        created_at: Date | string;
      }>(
        `SELECT b.id, b.reference, to_char(b.batch_date, 'YYYY-MM-DD') AS batch_date, b.network,
                b.state, b.created_at
         FROM disbursement_batches b
         WHERE b.programme_id = $1 AND b.organization_wallet = $2
         ORDER BY b.batch_date DESC, b.id DESC
         LIMIT $3`,
        [programmeId, organizationWallet, MAX_REVIEW_BATCHES],
      );
      return result.rows.map((row) => ({
        id: row.id,
        reference: row.reference,
        batchDate: row.batch_date,
        network: row.network,
        state: row.state,
        createdAt: isoTimestamp(row.created_at),
      }));
    },

    async isOrganizationMember(wallet, organizationWallet) {
      const result = await database.query(
        `SELECT 1 FROM organization_memberships
         WHERE organization_wallet = $1 AND member_wallet = $2`,
        [organizationWallet, wallet],
      );
      return result.rowCount === 1;
    },

    findAssignment: (id) => selectAssignment(database, id),
    listForProgramme: (programmeId) => selectAssignments(database, 'programme_id', programmeId),
    listForReviewer: (reviewerWallet) =>
      selectAssignments(database, 'reviewer_wallet', reviewerWallet),

    async hasActiveAssignment(reviewerWallet, programmeId) {
      const result = await database.query(
        `SELECT 1 FROM auditor_assignments a
         WHERE a.programme_id = $1 AND a.reviewer_wallet = $2 AND ${latestState} = 'active'
         LIMIT 1`,
        [programmeId, reviewerWallet],
      );
      return result.rowCount === 1;
    },

    createAssignment(assignment, audit) {
      return withTransaction(async (client) => {
        // Serializes requests for the same reviewer and programme so two cannot both be open.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
          assignment.programmeId,
          assignment.reviewerWallet,
        ]);
        const open = await client.query(
          `SELECT 1 FROM auditor_assignments a
           WHERE a.programme_id = $1 AND a.reviewer_wallet = $2
             AND ${latestState} IN ('requested', 'active')
           LIMIT 1`,
          [assignment.programmeId, assignment.reviewerWallet],
        );
        if (open.rowCount) return null;

        await client.query(
          'INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT (wallet_address) DO NOTHING',
          [assignment.reviewerWallet],
        );
        await client.query(
          `INSERT INTO auditor_assignments
             (id, programme_id, organization_wallet, reviewer_wallet, requested_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            assignment.id,
            assignment.programmeId,
            assignment.organizationWallet,
            assignment.reviewerWallet,
            assignment.requestedBy,
          ],
        );
        await client.query(
          `INSERT INTO auditor_assignment_versions (assignment_id, version, state, changed_by, note)
           VALUES ($1, 1, 'requested', $2, $3)`,
          [assignment.id, assignment.requestedBy, assignment.note],
        );
        await insertAudit(client, audit);
        return selectAssignment(client, assignment.id);
      }, database);
    },

    appendVersion(assignmentId, next, audit) {
      return withTransaction(async (client) => {
        // The (assignment_id, version) key lets exactly one concurrent change claim a version.
        const appended = await client.query(
          `INSERT INTO auditor_assignment_versions (assignment_id, version, state, changed_by, note)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (assignment_id, version) DO NOTHING
           RETURNING version`,
          [assignmentId, next.version, next.state, next.changedBy, next.note],
        );
        if (appended.rowCount !== 1) return null;
        await insertAudit(client, audit);
        return selectAssignment(client, assignmentId);
      }, database);
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

/**
 * Resolves the session wallet, or responds and returns null. Writes also need an allowed
 * Origin, a valid CSRF token and room in the per-wallet write limit.
 */
export type AuthenticateAssignmentRequest = (
  request: Request,
  response: Response,
  write: boolean,
) => Promise<AssignmentActor | null>;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function error(response: Response, status: number, message: string): void {
  response.status(status).json({ error: message });
}

export const authenticateSession: AuthenticateAssignmentRequest = async (
  request,
  response,
  write,
) => {
  const current = await getSession(request);
  if (!current) {
    error(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return null;
  }
  if (write) {
    if (!requireAllowedOrigin(request, response)) return null;
    const candidate =
      isObject(request.body) && typeof request.body.csrfToken === 'string'
        ? request.body.csrfToken
        : request.header('x-csrf-token');
    if (!csrfMatches(candidate, current.session.csrfTokenHash)) {
      error(response, 403, 'CSRF check failed. Refresh the app and retry.');
      return null;
    }
    if (!(await rateLimit('write:' + current.session.address, 60, 60 * 1000))) {
      error(response, 429, 'Write rate limit reached. Retry in a minute.');
      return null;
    }
  }
  return { address: current.session.address, role: current.session.role };
};

function routeParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function requestBody(request: Request): Record<string, unknown> {
  return isObject(request.body) ? request.body : {};
}

export type AuditorAssignmentRouterDependencies = {
  service: AuditorAssignmentService;
  authenticate?: AuthenticateAssignmentRequest;
};

export function createAuditorAssignmentRouter(dependencies: AuditorAssignmentRouterDependencies) {
  const { service } = dependencies;
  const authenticate = dependencies.authenticate ?? authenticateSession;
  const router = Router();

  function route(
    write: boolean,
    handle: (actor: AssignmentActor, request: Request, response: Response) => Promise<void>,
  ) {
    return async (request: Request, response: Response) => {
      const actor = await authenticate(request, response, write);
      if (!actor) return;
      try {
        await handle(actor, request, response);
      } catch (failure) {
        if (failure instanceof AuditorAssignmentError) {
          error(response, failure.status, failure.message);
          return;
        }
        throw failure;
      }
    };
  }

  router.get(
    '/api/auditor-assignments',
    noStore,
    route(false, async (actor, _request, response) => {
      response.json({ assignments: await service.listForReviewer(actor) });
    }),
  );

  router.get(
    '/api/auditor-assignments/:assignmentId',
    noStore,
    route(false, async (actor, request, response) => {
      const assignment = await service.get(actor, routeParam(request.params.assignmentId));
      response.json({ assignment });
    }),
  );

  for (const decision of ['accept', 'decline', 'revoke'] as const) {
    router.post(
      `/api/auditor-assignments/:assignmentId/${decision}`,
      noStore,
      route(true, async (actor, request, response) => {
        const body = requestBody(request);
        const assignment = await service.decide(
          actor,
          routeParam(request.params.assignmentId),
          decision,
          { note: body.note ?? body.reason, expectedVersion: body.expectedVersion },
        );
        response.json({ assignment });
      }),
    );
  }

  router.get(
    '/api/programmes/:programmeId/auditor-assignments',
    noStore,
    route(false, async (actor, request, response) => {
      const assignments = await service.listForProgramme(
        actor,
        routeParam(request.params.programmeId),
      );
      response.json({ assignments });
    }),
  );

  router.post(
    '/api/programmes/:programmeId/auditor-assignments',
    noStore,
    route(true, async (actor, request, response) => {
      const body = requestBody(request);
      const assignment = await service.request(actor, routeParam(request.params.programmeId), {
        reviewerWallet: body.reviewerWallet,
        note: body.note,
      });
      response.status(201).json({ assignment });
    }),
  );

  router.get(
    '/api/programmes/:programmeId/review',
    noStore,
    route(false, async (actor, request, response) => {
      response.json(await service.reviewProgramme(actor, routeParam(request.params.programmeId)));
    }),
  );

  return router;
}

export const auditorAssignmentRouter = createAuditorAssignmentRouter({
  service: createAuditorAssignmentService({ store: createPostgresAuditorAssignmentStore() }),
});
