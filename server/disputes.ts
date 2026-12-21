import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { AuditorAssignmentError } from './auditor-assignments.js';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';

export const DISPUTE_STATES = ['open', 'under-review', 'resolved', 'dismissed'] as const;
export type DisputeState = (typeof DISPUTE_STATES)[number];

export type DisputeDecision = 'review' | 'resolve' | 'dismiss';

export const MAX_DISPUTE_REASON_LENGTH = 2000;
export const MAX_DISPUTE_NOTE_LENGTH = 2000;
export const MAX_LISTED_DISPUTES = 100;
const MAX_IDENTIFIER_LENGTH = 200;

export type DisputeVersion = Readonly<{
  version: number;
  state: DisputeState;
  stateNote: string | null;
  changedBy: string;
  changedAt: string;
}>;

export type Dispute = Readonly<{
  id: string;
  aidRecordId: string;
  claimType: 'payment' | 'delivery' | 'evidence';
  openedBy: string;
  reason: string;
  organizationWallet: string;
  state: DisputeState;
  stateNote: string | null;
  stateChangedBy: string | null;
  stateChangedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  history: readonly DisputeVersion[];
}>;

export type DisputeActor = Readonly<{ address: string; role: string }>;

export type DisputeAuditEvent = Readonly<{
  action: string;
  actor: string;
  subject: string;
  summary: string;
  metadata: Record<string, unknown>;
}>;

export type NewDispute = Readonly<{
  id: string;
  aidRecordId: string;
  claimType: 'payment' | 'delivery' | 'evidence';
  openedBy: string;
  reason: string;
  organizationWallet: string;
}>;

export type NewDisputeVersion = Readonly<{
  version: number;
  state: DisputeState;
  stateNote: string | null;
  changedBy: string;
}>;

export type DisputeStore = Readonly<{
  findRecord(recordId: string): Promise<{ id: string; organizationWallet: string } | null>;
  findDispute(id: string): Promise<Dispute | null>;
  listForRecord(recordId: string): Promise<Dispute[]>;
  listForOrganization(organizationWallet: string): Promise<Dispute[]>;
  open(dispute: NewDispute, audit: DisputeAuditEvent): Promise<Dispute | null>;
  transition(
    disputeId: string,
    next: NewDisputeVersion,
    audit: DisputeAuditEvent,
  ): Promise<Dispute | null>;
  isOrganizationMember(wallet: string, organizationWallet: string): Promise<boolean>;
  hasActiveAssignment(reviewerWallet: string, organizationWallet: string): Promise<boolean>;
}>;

export type DisputeMemoryStore = DisputeStore & {
  audit: Array<DisputeAuditEvent & { createdAt: string }>;
};

export type DisputeServiceDependencies = {
  store: DisputeStore;
  now?: () => Date;
  generateId?: () => string;
};

export class DisputeError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 500,
    message: string,
  ) {
    super(message);
    this.name = 'DisputeError';
  }
}

type Transition = Readonly<{
  from: readonly DisputeState[];
  to: DisputeState;
  action: string;
  pastTense: string;
}>;

const TRANSITIONS: Readonly<Record<DisputeDecision, Transition>> = {
  review: {
    from: ['open'],
    to: 'under-review',
    action: 'dispute_reviewed',
    pastTense: 'reviewed',
  },
  resolve: {
    from: ['under-review'],
    to: 'resolved',
    action: 'dispute_resolved',
    pastTense: 'resolved',
  },
  dismiss: {
    from: ['open', 'under-review'],
    to: 'dismissed',
    action: 'dispute_dismissed',
    pastTense: 'dismissed',
  },
};

const disputeNotFound = () => new DisputeError(404, 'Dispute was not found.');
const recordNotFound = () => new DisputeError(404, 'Record was not found.');
const concurrentChange = () =>
  new DisputeError(409, 'Dispute changed concurrently. Refresh and try again.');

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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
  return typeof value === 'string' && /^[0-9A-Fa-f]{56}$/.test(value);
}

function readReason(value: unknown, required: boolean, label: string): string | null {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (value !== undefined && value !== null) {
    throw new DisputeError(400, `${label} must be text.`);
  }
  const cleaned = [...text]
    .filter((character) => !isControlCharacter(character.charCodeAt(0), true))
    .join('')
    .trim();
  if (cleaned.length > MAX_DISPUTE_REASON_LENGTH) {
    throw new DisputeError(
      400,
      `${label} must be ${MAX_DISPUTE_REASON_LENGTH} characters or fewer.`,
    );
  }
  if (!cleaned) {
    if (required) throw new DisputeError(400, `${label} is required.`);
    return null;
  }
  return cleaned;
}

function readStateNote(value: unknown, required: boolean, label: string): string | null {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (value !== undefined && value !== null) {
    throw new DisputeError(400, `${label} must be text.`);
  }
  const cleaned = [...text]
    .filter((character) => !isControlCharacter(character.charCodeAt(0), true))
    .join('')
    .trim();
  if (cleaned.length > MAX_DISPUTE_NOTE_LENGTH) {
    throw new DisputeError(400, `${label} must be ${MAX_DISPUTE_NOTE_LENGTH} characters or fewer.`);
  }
  if (!cleaned) {
    if (required) throw new DisputeError(400, `${label} is required.`);
    return null;
  }
  return cleaned;
}

function readExpectedVersion(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new DisputeError(400, 'expectedVersion must be a positive integer.');
  }
  return value;
}

function readClaimType(value: unknown): 'payment' | 'delivery' | 'evidence' {
  if (value === 'payment' || value === 'delivery' || value === 'evidence') return value;
  throw new DisputeError(400, 'Claim type must be one of payment, delivery, evidence.');
}

function actingAs(actor: DisputeActor, dispute: Dispute): string {
  if (actor.address === dispute.openedBy) return 'opener';
  return actor.role === 'admin' ? 'admin' : 'other';
}

function auditMetadata(
  dispute: Dispute,
  input: Record<string, unknown>,
  version: number,
  state: DisputeState,
  occurredAt: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    disputeId: dispute.id,
    aidRecordId: dispute.aidRecordId,
    claimType: dispute.claimType,
    openedBy: dispute.openedBy,
    organizationWallet: dispute.organizationWallet,
    version,
    state,
    occurredAt,
    expectedVersion: readExpectedVersion(input.expectedVersion) ?? dispute.version,
    ...extra,
  };
}

export function createDisputeService(dependencies: DisputeServiceDependencies) {
  const { store } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const generateId = dependencies.generateId ?? (() => randomBytes(16).toString('hex'));

  async function assertCanOpen(actor: DisputeActor): Promise<void> {
    if (!actor.address) {
      throw new DisputeError(403, 'A wallet address is required to open a dispute.');
    }
  }

  async function assertCanReview(actor: DisputeActor, organizationWallet: string): Promise<void> {
    if (actor.role === 'admin') return;
    const hasAssignment = await store.hasActiveAssignment(actor.address, organizationWallet);
    if (!hasAssignment) {
      throw new DisputeError(403, 'Only an assigned reviewer or an admin can review this dispute.');
    }
  }

  async function assertCanDecide(
    actor: DisputeActor,
    organizationWallet: string,
    decision: DisputeDecision,
  ): Promise<void> {
    if (actor.role === 'admin') return;
    if (decision === 'resolve' && actor.address === organizationWallet) return;
    throw new DisputeError(
      403,
      'Only an admin or the record organization can resolve or dismiss this dispute.',
    );
  }

  async function loadVisibleDispute(actor: DisputeActor, disputeId: unknown): Promise<Dispute> {
    if (!validIdentifier(disputeId)) throw disputeNotFound();
    const dispute = await store.findDispute(disputeId);
    if (!dispute) throw disputeNotFound();
    if (
      dispute.openedBy !== actor.address &&
      actor.role !== 'admin' &&
      actor.address !== dispute.organizationWallet &&
      !(await store.hasActiveAssignment(actor.address, dispute.organizationWallet))
    ) {
      throw disputeNotFound();
    }
    return dispute;
  }

  async function open(
    actor: DisputeActor,
    inputOrRecordId: unknown,
    maybeInput?: unknown,
  ): Promise<Dispute> {
    const input = asInput(
      typeof inputOrRecordId === 'string'
        ? { aidRecordId: inputOrRecordId, ...(isObject(maybeInput) ? maybeInput : {}) }
        : inputOrRecordId,
    );
    await assertCanOpen(actor);

    const aidRecordId = input.aidRecordId ?? input.aid_record_id ?? input.recordId;
    if (!validIdentifier(aidRecordId)) throw recordNotFound();

    const record = await store.findRecord(aidRecordId);
    if (!record) throw recordNotFound();

    const claimType = readClaimType(input.claimType ?? input.claim_type);
    const reason = readReason(input.reason, true, 'Reason');

    const openedBy = actor.address;
    const id = validIdentifier(input.id ?? input.disputeId ?? input.dispute_id)
      ? ((input.id ?? input.disputeId ?? input.dispute_id) as string)
      : generateId();
    const occurredAt = now().toISOString();
    const version = 1;

    const opened = await store.open(
      {
        id,
        aidRecordId,
        claimType,
        openedBy,
        reason,
        organizationWallet: record.organizationWallet,
      },
      {
        action: 'dispute_opened',
        actor: openedBy,
        subject: openedBy,
        summary: `Dispute ${id} opened for record ${aidRecordId} by ${openedBy}.`,
        metadata: {
          disputeId: id,
          aidRecordId,
          claimType,
          openedBy,
          organizationWallet: record.organizationWallet,
          state: 'open',
          version,
          reason,
          occurredAt,
        },
      },
    );
    if (!opened) {
      throw new DisputeError(409, 'A dispute with this id already exists.');
    }
    void version;
    return opened;
  }

  async function decide(
    actor: DisputeActor,
    disputeIdOrInput: unknown,
    maybeInput: unknown,
    decision: DisputeDecision,
  ): Promise<Dispute> {
    const input = asInput(
      typeof disputeIdOrInput === 'string'
        ? { disputeId: disputeIdOrInput, ...(isObject(maybeInput) ? maybeInput : {}) }
        : disputeIdOrInput,
    );
    const disputeId = input.disputeId ?? input.dispute_id ?? input.id;
    const dispute = await loadVisibleDispute(actor, disputeId);

    const transition = TRANSITIONS[decision];
    if (!transition.from.includes(dispute.state)) {
      throw new DisputeError(
        409,
        `A dispute that is ${dispute.state} cannot be ${transition.pastTense}.`,
      );
    }

    if (decision === 'review') {
      await assertCanReview(actor, dispute.organizationWallet);
    } else {
      await assertCanDecide(actor, dispute.organizationWallet, decision);
    }

    const stateNote = readStateNote(input.stateNote ?? input.note, false, 'State note');
    const expectedVersion = readExpectedVersion(input.expectedVersion) ?? dispute.version;
    if (expectedVersion !== dispute.version) throw concurrentChange();

    const version = dispute.version + 1;
    const occurredAt = now().toISOString();
    const updated = await store.transition(
      dispute.id,
      { version, state: transition.to, stateNote, changedBy: actor.address },
      {
        action: transition.action,
        actor: actor.address,
        subject: dispute.openedBy,
        summary: `Dispute ${dispute.id} for record ${dispute.aidRecordId} was ${transition.pastTense} by ${actor.address}.`,
        metadata: auditMetadata(dispute, input, version, transition.to, occurredAt, {
          actingAs: actingAs(actor, dispute),
          fromState: dispute.state,
          stateNote,
        }),
      },
    );
    if (!updated) throw concurrentChange();
    return updated;
  }

  async function get(actor: DisputeActor, disputeId: unknown): Promise<Dispute> {
    return loadVisibleDispute(actor, disputeId);
  }

  async function listForRecord(actor: DisputeActor, recordId: unknown): Promise<Dispute[]> {
    if (!validIdentifier(recordId)) throw recordNotFound();
    const record = await store.findRecord(recordId);
    if (!record) throw recordNotFound();
    const organizationWallet = record.organizationWallet;
    if (
      actor.role === 'admin' ||
      actor.address === organizationWallet ||
      (await store.hasActiveAssignment(actor.address, organizationWallet))
    ) {
      return store.listForRecord(recordId);
    }
    throw disputeNotFound();
  }

  async function listForOrganization(
    actor: DisputeActor,
    organizationWallet: unknown,
  ): Promise<Dispute[]> {
    if (!validIdentifier(organizationWallet)) throw disputeNotFound();
    if (!validWallet(organizationWallet)) throw disputeNotFound();
    if (
      actor.role === 'admin' ||
      actor.address === organizationWallet ||
      (await store.isOrganizationMember(actor.address, organizationWallet))
    ) {
      return store.listForOrganization(organizationWallet);
    }
    throw disputeNotFound();
  }

  return {
    open,
    create: open,
    openDispute: open,
    decide,
    review: (actor: DisputeActor, disputeId: unknown, input?: unknown) =>
      decide(actor, disputeId, input, 'review'),
    resolve: (actor: DisputeActor, disputeId: unknown, input?: unknown) =>
      decide(actor, disputeId, input, 'resolve'),
    dismiss: (actor: DisputeActor, disputeId: unknown, input?: unknown) =>
      decide(actor, disputeId, input, 'dismiss'),
    get,
    getDispute: get,
    listForRecord,
    listForOrganization,
  };
}

export type DisputeService = ReturnType<typeof createDisputeService>;

// ---------------------------------------------------------------------------
// PostgreSQL store
// ---------------------------------------------------------------------------

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

type DisputeRow = {
  id: string;
  aid_record_id: string;
  claim_type: string;
  opened_by: string;
  reason: string;
  organization_wallet: string;
  state: DisputeState;
  state_note: string | null;
  state_changed_by: string | null;
  state_changed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

const disputeColumns = `d.id, d.aid_record_id, d.claim_type, d.opened_by, d.reason,
       r.organization_wallet, d.state, d.state_note, d.state_changed_by,
       d.state_changed_at, d.created_at, d.updated_at`;

function isoTimestamp(value: Date | string | null): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value).toISOString();
}

function groupDispute(row: DisputeRow): Dispute {
  return {
    id: row.id,
    aidRecordId: row.aid_record_id,
    claimType: row.claim_type as 'payment' | 'delivery' | 'evidence',
    openedBy: row.opened_by,
    reason: row.reason,
    organizationWallet: row.organization_wallet,
    state: row.state,
    stateNote: row.state_note,
    stateChangedBy: row.state_changed_by,
    stateChangedAt: isoTimestamp(row.state_changed_at),
    createdAt: isoTimestamp(row.created_at)!,
    updatedAt: isoTimestamp(row.updated_at)!,
    version: 1,
    history: [
      {
        version: 1,
        state: row.state,
        stateNote: row.state_note,
        changedBy: row.state_changed_by ?? row.opened_by,
        changedAt: isoTimestamp(row.state_changed_at ?? row.created_at)!,
      },
    ],
  };
}

async function selectDispute(database: Queryable, disputeId: string): Promise<Dispute | null> {
  const result = await database.query<DisputeRow>(
    `SELECT ${disputeColumns}
     FROM disputes d
     JOIN aid_records r ON r.id = d.aid_record_id
     WHERE d.id = $1`,
    [disputeId],
  );
  return result.rows[0] ? groupDispute(result.rows[0]) : null;
}

async function selectDisputes(
  database: Queryable,
  column: 'aid_record_id' | 'organization_wallet',
  value: string,
): Promise<Dispute[]> {
  let query: string;
  let values: unknown[];
  if (column === 'aid_record_id') {
    query = `
      SELECT ${disputeColumns}
      FROM disputes d
      JOIN aid_records r ON r.id = d.aid_record_id
      WHERE d.aid_record_id = $1
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT $2
    `;
    values = [value, MAX_LISTED_DISPUTES];
  } else {
    query = `
      SELECT ${disputeColumns}
      FROM disputes d
      JOIN aid_records r ON r.id = d.aid_record_id
      WHERE r.organization_wallet = $1
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT $2
    `;
    values = [value, MAX_LISTED_DISPUTES];
  }
  const result = await database.query<DisputeRow>(query, values);
  return result.rows.map(groupDispute);
}

async function insertDisputeAudit(client: PoolClient, event: DisputeAuditEvent): Promise<void> {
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

export function createPostgresDisputeStore(database: Pool = pool): DisputeStore {
  return {
    findRecord: async (recordId) => {
      const result = await database.query<{ id: string; organization_wallet: string }>(
        `SELECT id, organization_wallet AS "organizationWallet" FROM aid_records WHERE id = $1`,
        [recordId],
      );
      return result.rows[0] ?? null;
    },
    findDispute: (id) => selectDispute(database, id),
    listForRecord: (recordId) => selectDisputes(database, 'aid_record_id', recordId),
    listForOrganization: (organizationWallet) =>
      selectDisputes(database, 'organization_wallet', organizationWallet),
    open(dispute, audit) {
      return withTransaction(async (client) => {
        const inserted = await client.query(
          `INSERT INTO disputes
             (id, aid_record_id, claim_type, opened_by, reason, state, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'open', NOW(), NOW())
           ON CONFLICT (id) DO NOTHING`,
          [dispute.id, dispute.aidRecordId, dispute.claimType, dispute.openedBy, dispute.reason],
        );
        if (inserted.rowCount !== 1) return null;
        await insertDisputeAudit(client, audit);
        return selectDispute(client, dispute.id);
      }, database);
    },
    transition(disputeId, next, audit) {
      return withTransaction(async (client) => {
        const current = await client.query<DisputeRow>(
          `SELECT ${disputeColumns}
           FROM disputes d
           JOIN aid_records r ON r.id = d.aid_record_id
           WHERE d.id = $1
           FOR UPDATE`,
          [disputeId],
        );
        if (current.rowCount !== 1) return null;
        const updated = await client.query(
          `UPDATE disputes
            SET state = $2, state_note = $3, state_changed_by = $4,
                state_changed_at = NOW(), updated_at = NOW()
           WHERE id = $1 AND state <> $2
           RETURNING id`,
          [disputeId, next.state, next.stateNote, next.changedBy],
        );
        if (updated.rowCount !== 1) return null;
        await insertDisputeAudit(client, audit);
        return selectDispute(client, disputeId);
      }, database);
    },
  };
}

// ---------------------------------------------------------------------------
// Memory store
// ---------------------------------------------------------------------------

export function createMemoryDisputeStore(
  initialDisputes: readonly Dispute[] = [],
  clock: () => Date = () => new Date(),
): DisputeMemoryStore {
  const disputes = new Map<string, Dispute>();
  const audit: Array<DisputeAuditEvent & { createdAt: string }> = [];

  for (const dispute of initialDisputes) disputes.set(dispute.id, dispute);

  const view = (dispute: Dispute): Dispute => ({
    ...dispute,
    history: dispute.history.map((entry) => ({ ...entry })),
  });

  const store: DisputeMemoryStore = {
    async findRecord(recordId) {
      for (const dispute of disputes.values()) {
        if (dispute.aidRecordId === recordId) {
          return { id: recordId, organizationWallet: dispute.organizationWallet };
        }
      }
      return null;
    },
    async findDispute(id) {
      const dispute = disputes.get(id);
      return dispute ? view(dispute) : null;
    },
    async listForRecord(recordId) {
      return [...disputes.values()]
        .filter((dispute) => dispute.aidRecordId === recordId)
        .sort(
          (left, right) =>
            right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
        )
        .slice(0, MAX_LISTED_DISPUTES)
        .map(view);
    },
    async listForOrganization(organizationWallet) {
      return [...disputes.values()]
        .filter((dispute) => dispute.organizationWallet === organizationWallet)
        .sort(
          (left, right) =>
            right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
        )
        .slice(0, MAX_LISTED_DISPUTES)
        .map(view);
    },
    async open(dispute, auditEvent) {
      if (disputes.has(dispute.id)) return null;
      const createdAt = clock().toISOString();
      const created: Dispute = {
        ...dispute,
        state: 'open',
        stateNote: null,
        stateChangedBy: null,
        stateChangedAt: null,
        createdAt,
        updatedAt: createdAt,
        version: 1,
        history: [
          {
            version: 1,
            state: 'open',
            stateNote: null,
            changedBy: dispute.openedBy,
            changedAt: createdAt,
          },
        ],
      };
      disputes.set(dispute.id, created);
      audit.push({ ...auditEvent, createdAt });
      return view(created);
    },
    async transition(disputeId, next, auditEvent) {
      const dispute = disputes.get(disputeId);
      if (!dispute) return null;
      if (dispute.history.some((entry) => entry.version === next.version)) return null;
      const changedAt = clock().toISOString();
      const history = [...dispute.history, { ...next, changedAt }];
      const latest = history[history.length - 1]!;
      const updated: Dispute = {
        ...dispute,
        state: latest.state,
        stateNote: latest.stateNote,
        stateChangedBy: latest.changedBy,
        stateChangedAt: latest.changedAt,
        updatedAt: changedAt,
        version: latest.version,
        history,
      };
      disputes.set(disputeId, updated);
      audit.push({ ...auditEvent, createdAt: changedAt });
      return view(updated);
    },
    isOrganizationMember: async () => false,
    hasActiveAssignment: async () => false,
    audit,
  };

  return store;
}

export const createInMemoryDisputeStore = createMemoryDisputeStore;

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

export type AuthenticateDisputeRequest = (
  request: Request,
  response: Response,
  write: boolean,
) => Promise<DisputeActor | null>;

function requestBody(request: Request): Record<string, unknown> {
  return isObject(request.body) ? request.body : {};
}

export const authenticateDisputeRequest: AuthenticateDisputeRequest = async (
  request,
  response,
  write,
) => {
  const current = await getSession(request);
  if (!current) {
    response.status(401).json({ error: 'Session expired. Reconnect Freighter to continue.' });
    return null;
  }
  if (write) {
    if (!requireAllowedOrigin(request, response)) return null;
    const candidate =
      isObject(request.body) && typeof request.body.csrfToken === 'string'
        ? request.body.csrfToken
        : request.header('x-csrf-token');
    if (!csrfMatches(candidate, current.session.csrfTokenHash)) {
      response.status(403).json({ error: 'CSRF check failed. Refresh the app and retry.' });
      return null;
    }
    if (!(await rateLimit('write:' + current.session.address, 60, 60 * 1000))) {
      response.status(429).json({ error: 'Write rate limit reached. Retry in a minute.' });
      return null;
    }
  }
  return { address: current.session.address, role: current.session.role };
};

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

export type DisputeRouterDependencies = {
  service: DisputeService;
  authenticate?: AuthenticateDisputeRequest;
};

export function createDisputeRouter(dependencies: DisputeRouterDependencies) {
  const { service } = dependencies;
  const authenticate = dependencies.authenticate ?? authenticateDisputeRequest;
  const router = Router();

  function route(
    write: boolean,
    handle: (actor: DisputeActor, request: Request, response: Response) => Promise<void>,
  ) {
    return async (request: Request, response: Response) => {
      const actor = await authenticate(request, response, write);
      if (!actor) return;
      try {
        await handle(actor, request, response);
      } catch (failure) {
        if (failure instanceof DisputeError) {
          response.status(failure.status).json({ error: failure.message });
          return;
        }
        if (failure instanceof AuditorAssignmentError) {
          response.status(failure.status).json({ error: failure.message });
          return;
        }
        throw failure;
      }
    };
  }

  router.get(
    '/api/disputes',
    noStore,
    route(false, async (actor, request, response) => {
      const recordId = request.query.recordId;
      const organizationWallet = request.query.organizationWallet;
      if (typeof recordId === 'string' && recordId.length > 0) {
        const disputes = await service.listForRecord(actor, recordId);
        response.json({ disputes });
      } else if (typeof organizationWallet === 'string' && organizationWallet.length > 0) {
        const disputes = await service.listForOrganization(actor, organizationWallet);
        response.json({ disputes });
      } else {
        response.status(400).json({ error: 'Provide recordId or organizationWallet.' });
      }
    }),
  );

  router.get(
    '/api/disputes/:disputeId',
    noStore,
    route(false, async (actor, request, response) => {
      const dispute = await service.get(actor, request.params.disputeId);
      response.json({ dispute });
    }),
  );

  router.get(
    '/api/records/:recordId/disputes',
    noStore,
    route(false, async (actor, request, response) => {
      const disputes = await service.listForRecord(actor, request.params.recordId);
      response.json({ disputes });
    }),
  );

  router.post(
    '/api/disputes',
    noStore,
    route(true, async (actor, request, response) => {
      const dispute = await service.open(actor, requestBody(request));
      response.status(201).json({ dispute });
    }),
  );

  for (const [suffix, decision] of [
    ['review', 'review'],
    ['respond', 'review'],
    ['resolve', 'resolve'],
    ['dismiss', 'dismiss'],
  ] as const) {
    router.post(
      `/api/disputes/:disputeId/${suffix}`,
      noStore,
      route(true, async (actor, request, response) => {
        const body = requestBody(request);
        const dispute = await service.decide(
          actor,
          request.params.disputeId,
          {
            ...body,
            stateNote: body.stateNote ?? body.note,
            expectedVersion: body.expectedVersion,
          },
          decision,
        );
        response.json({ dispute });
      }),
    );
  }

  return router;
}

export const disputeRouter = createDisputeRouter({
  service: createDisputeService({ store: createPostgresDisputeStore() }),
});

function asInput(value: unknown, fallback: Record<string, unknown> = {}): Record<string, unknown> {
  if (value === undefined || value === null) return fallback;
  if (!isObject(value)) throw new DisputeError(400, 'Request body must be an object.');
  return value;
}
