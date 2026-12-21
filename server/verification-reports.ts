import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import {
  AuditorAssignmentError,
  type AuditorAssignment,
  type AuditorAssignmentVersion,
} from './auditor-assignments.js';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';

export const VERIFICATION_REPORT_STATES = [
  'submitted',
  'under-review',
  'accepted',
  'rejected',
] as const;
export type VerificationReportState = (typeof VERIFICATION_REPORT_STATES)[number];

export const VERIFICATION_REPORT_ACTIONS = {
  submitted: 'verification_report_submitted',
  finalized: 'verification_report_finalized',
  corrected: 'verification_report_corrected',
} as const;

export const MAX_REPORT_NOTE_LENGTH = 500;
export const MAX_LISTED_REPORTS = 100;
const MAX_IDENTIFIER_LENGTH = 200;

export type VerificationReportVersion = Readonly<{
  version: number;
  state: VerificationReportState;
  changedBy: string;
  note: string | null;
  changedAt: string;
}>;

export type VerificationReport = Readonly<{
  id: string;
  assignmentId: string;
  programmeId: string;
  organizationWallet: string;
  reviewerWallet: string;
  submittedBy: string;
  createdAt: string;
  state: VerificationReportState;
  version: number;
  history: readonly VerificationReportVersion[];
}>;

export type VerificationReportActor = Readonly<{ address: string; role: string }>;

export type VerificationReportAuditEvent = Readonly<{
  action: string;
  actor: string;
  subject: string;
  summary: string;
  metadata: Record<string, unknown>;
}>;

export type NewVerificationReport = Readonly<{
  id: string;
  assignmentId: string;
  programmeId: string;
  organizationWallet: string;
  reviewerWallet: string;
  submittedBy: string;
}>;

export type NewVerificationReportVersion = Readonly<{
  version: number;
  state: VerificationReportState;
  changedBy: string;
  note: string | null;
}>;

export type VerificationReportStore = Readonly<{
  findReport?(id: string): Promise<VerificationReport | null>;
  find?(id: string): Promise<VerificationReport | null>;
  listForProgramme?(programmeId: string): Promise<VerificationReport[]>;
  listForReviewer?(reviewerWallet: string): Promise<VerificationReport[]>;
  createReport?(
    report: NewVerificationReport,
    audit: VerificationReportAuditEvent,
  ): Promise<VerificationReport | null>;
  create?(
    report: NewVerificationReport,
    audit: VerificationReportAuditEvent,
  ): Promise<VerificationReport | null>;
  appendVersion?(
    reportId: string,
    next: NewVerificationReportVersion,
    audit: VerificationReportAuditEvent,
  ): Promise<VerificationReport | null>;
  append?(
    reportId: string,
    next: NewVerificationReportVersion,
    audit: VerificationReportAuditEvent,
  ): Promise<VerificationReport | null>;
  findAssignment?(id: string): Promise<AuditorAssignment | null>;
  getAssignment?(id: string): Promise<AuditorAssignment | null>;
  findActiveAssignment?(
    assignmentId: string,
    reviewerWallet: string,
    programmeId: string,
    organizationWallet: string,
  ): Promise<AuditorAssignment | null>;
  findProgramme?(programmeId: string): Promise<{
    id: string;
    organizationWallet: string;
    name: string;
    createdAt: string;
  } | null>;
  hasActiveAssignment?(reviewerWallet: string, programmeId: string): Promise<boolean>;
  listAssignmentsForProgramme?(programmeId: string): Promise<AuditorAssignment[]>;
  isOrganizationMember?(wallet: string, organizationWallet: string): Promise<boolean>;
  isMember?(wallet: string, organizationWallet: string): Promise<boolean>;
}>;

export type VerificationReportMemoryStore = VerificationReportStore & {
  audit: Array<VerificationReportAuditEvent & { createdAt: string }>;
};

export type VerificationReportServiceDependencies = {
  store: VerificationReportStore;
  now?: () => Date;
  generateId?: () => string;
};

export class VerificationReportError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 500,
    message: string,
  ) {
    super(message);
    this.name = 'VerificationReportError';
  }
}

type Transition = Readonly<{
  action: string;
  pastTense: string;
}>;

const TRANSITIONS: Readonly<Record<'finalize' | 'correct', Transition>> = {
  finalize: {
    action: VERIFICATION_REPORT_ACTIONS.finalized,
    pastTense: 'finalized',
  },
  correct: {
    action: VERIFICATION_REPORT_ACTIONS.corrected,
    pastTense: 'corrected',
  },
};

const reportNotFound = () => new VerificationReportError(404, 'Report was not found.');
const assignmentNotFound = () => new VerificationReportError(404, 'Assignment was not found.');
const concurrentChange = () =>
  new VerificationReportError(409, 'Report changed concurrently. Refresh and try again.');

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

function readNote(value: unknown, required: boolean, label: string): string | null {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (value !== undefined && value !== null) {
    throw new VerificationReportError(400, `${label} must be text.`);
  }
  const cleaned = [...text]
    .filter((character) => !isControlCharacter(character.charCodeAt(0), true))
    .join('')
    .trim();
  if (cleaned.length > MAX_REPORT_NOTE_LENGTH) {
    throw new VerificationReportError(
      400,
      `${label} must be ${MAX_REPORT_NOTE_LENGTH} characters or fewer.`,
    );
  }
  if (!cleaned) {
    if (required) throw new VerificationReportError(400, `${label} is required.`);
    return null;
  }
  return cleaned;
}

function readExpectedVersion(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new VerificationReportError(400, 'expectedVersion must be a positive integer.');
  }
  return value;
}

function readState(value: unknown, label: string): VerificationReportState {
  if (
    value === 'submitted' ||
    value === 'under-review' ||
    value === 'accepted' ||
    value === 'rejected'
  ) {
    return value;
  }
  if (value === 'accept' || value === 'accepted') return 'accepted';
  if (value === 'reject' || value === 'rejected') return 'rejected';
  throw new VerificationReportError(
    400,
    `${label} must be one of ${VERIFICATION_REPORT_STATES.join(', ')}.`,
  );
}

function nestedState(input: Record<string, unknown>): unknown {
  const value = input.finalize;
  if (isObject(value)) return value.state ?? value.status ?? value.decision;
  return value;
}

function readFinalState(input: Record<string, unknown>): VerificationReportState {
  const value = input.state ?? input.status ?? input.decision ?? nestedState(input);
  if (value === undefined || value === null) {
    throw new VerificationReportError(400, 'State is required.');
  }
  return readState(value, 'State');
}

function readCorrectionState(
  input: Record<string, unknown>,
  current: VerificationReportState,
): VerificationReportState {
  const value = input.state ?? input.status ?? input.decision ?? nestedState(input);
  if (value === undefined || value === null) return current;
  return readState(value, 'State');
}

function readCorrectionNote(input: Record<string, unknown>): string | null {
  const value =
    input.note ??
    input.reason ??
    input.correction ??
    input.comment ??
    input.findings ??
    input.summary;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    if (Array.isArray(value) || isObject(value)) {
      return readNote(JSON.stringify(value), false, 'Note');
    }
    throw new VerificationReportError(400, 'Note must be text.');
  }
  return readNote(value, false, 'Note');
}

function asInput(value: unknown, fallback: Record<string, unknown> = {}): Record<string, unknown> {
  if (value === undefined || value === null) return fallback;
  if (!isObject(value)) throw new VerificationReportError(400, 'Request body must be an object.');
  return value;
}

function pickMethod<TArgs extends unknown[]>(
  store: VerificationReportStore,
  names: readonly string[],
): ((...args: TArgs) => Promise<unknown>) | null {
  for (const name of names) {
    const value = (store as unknown as Record<string, unknown>)[name];
    if (typeof value === 'function') {
      return value as (...args: TArgs) => Promise<unknown>;
    }
  }
  return null;
}

async function findReport(
  store: VerificationReportStore,
  id: string,
): Promise<VerificationReport | null> {
  const method = pickMethod<[string]>(store, ['findReport', 'find']);
  if (!method) throw new VerificationReportError(500, 'Report store is not available.');
  return (await method(id)) as VerificationReport | null;
}

async function listReports(
  store: VerificationReportStore,
  column: 'programme' | 'reviewer',
  value: string,
): Promise<VerificationReport[]> {
  const method =
    column === 'programme'
      ? pickMethod<[string]>(store, ['listForProgramme'])
      : pickMethod<[string]>(store, ['listForReviewer']);
  if (!method) throw new VerificationReportError(500, 'Report store is not available.');
  return (await method(value)) as VerificationReport[];
}

async function createReport(
  store: VerificationReportStore,
  report: NewVerificationReport,
  audit: VerificationReportAuditEvent,
): Promise<VerificationReport | null> {
  const method = pickMethod<[NewVerificationReport, VerificationReportAuditEvent]>(store, [
    'createReport',
    'create',
  ]);
  if (!method) throw new VerificationReportError(500, 'Report store is not available.');
  return (await method(report, audit)) as VerificationReport | null;
}

async function appendReportVersion(
  store: VerificationReportStore,
  reportId: string,
  next: NewVerificationReportVersion,
  audit: VerificationReportAuditEvent,
): Promise<VerificationReport | null> {
  const method = pickMethod<[string, NewVerificationReportVersion, VerificationReportAuditEvent]>(
    store,
    ['appendVersion', 'append'],
  );
  if (!method) throw new VerificationReportError(500, 'Report store is not available.');
  return (await method(reportId, next, audit)) as VerificationReport | null;
}

async function loadAssignment(
  store: VerificationReportStore,
  assignmentId: string,
): Promise<AuditorAssignment | null> {
  const method = pickMethod<[string]>(store, ['findAssignment', 'getAssignment']);
  if (method) return (await method(assignmentId)) as AuditorAssignment | null;
  return null;
}

async function isMember(
  store: VerificationReportStore,
  wallet: string,
  organizationWallet: string,
): Promise<boolean> {
  const method = pickMethod<[string, string]>(store, ['isOrganizationMember', 'isMember']);
  if (!method) return false;
  return (await method(wallet, organizationWallet)) as boolean;
}

function actingAs(actor: VerificationReportActor, report: VerificationReport): string {
  if (actor.address === report.reviewerWallet) return 'reviewer';
  return actor.role === 'admin' ? 'admin' : 'organization';
}

function auditMetadata(
  report: VerificationReport,
  input: Record<string, unknown>,
  version: number,
  state: VerificationReportState,
  occurredAt: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    reportId: report.id,
    assignmentId: report.assignmentId,
    programmeId: report.programmeId,
    organizationWallet: report.organizationWallet,
    reviewerWallet: report.reviewerWallet,
    submittedBy: report.submittedBy,
    version,
    state,
    occurredAt,
    expectedVersion: readExpectedVersion(input.expectedVersion) ?? report.version,
    ...extra,
  };
}

export function createVerificationReportService(
  dependencies: VerificationReportServiceDependencies,
) {
  const { store } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const generateId = dependencies.generateId ?? (() => randomBytes(16).toString('hex'));

  async function assertReviewer(
    actor: VerificationReportActor,
    assignment: AuditorAssignment,
  ): Promise<void> {
    if (assignment.reviewerWallet !== actor.address) {
      throw new VerificationReportError(
        403,
        'Only the assigned reviewer can submit or finalize a verification report.',
      );
    }
    if (assignment.state !== 'active') {
      throw new VerificationReportError(
        409,
        `An assignment that is ${assignment.state} cannot be used to submit or finalize a verification report.`,
      );
    }
    if (
      assignment.organizationWallet === actor.address ||
      (await isMember(store, actor.address, assignment.organizationWallet))
    ) {
      throw new VerificationReportError(
        403,
        'The reviewer must be independent of the organization that runs the programme.',
      );
    }
  }

  async function loadVisibleReport(
    actor: VerificationReportActor,
    reportId: unknown,
  ): Promise<VerificationReport> {
    if (!validIdentifier(reportId)) throw reportNotFound();
    const report = await findReport(store, reportId);
    if (
      !report ||
      (report.reviewerWallet !== actor.address &&
        actor.role !== 'admin' &&
        actor.address !== report.organizationWallet)
    ) {
      throw reportNotFound();
    }
    return report;
  }

  async function submit(
    actor: VerificationReportActor,
    inputOrAssignmentId: unknown,
    maybeInput?: unknown,
  ): Promise<VerificationReport> {
    const input = asInput(
      typeof inputOrAssignmentId === 'string'
        ? { assignmentId: inputOrAssignmentId, ...(isObject(maybeInput) ? maybeInput : {}) }
        : inputOrAssignmentId,
    );
    const assignmentId = input.assignmentId ?? input.assignment_id;
    if (!validIdentifier(assignmentId)) throw assignmentNotFound();

    let assignment = await loadAssignment(store, assignmentId);
    if (!assignment && isObject(input.assignment)) {
      assignment = input.assignment as AuditorAssignment;
    }
    if (!assignment) throw assignmentNotFound();
    await assertReviewer(actor, assignment);

    const programmeId = input.programmeId ?? input.programme_id ?? assignment.programmeId;
    if (programmeId !== assignment.programmeId) throw reportNotFound();

    const organizationWallet = assignment.organizationWallet;
    const reviewerWallet = assignment.reviewerWallet;
    if (
      organizationWallet === actor.address ||
      reviewerWallet === organizationWallet ||
      (await isMember(store, reviewerWallet, organizationWallet))
    ) {
      throw new VerificationReportError(
        403,
        'The reviewer must be independent of the organization that runs the programme.',
      );
    }

    const submittedBy = actor.address;
    const id = validIdentifier(input.id ?? input.reportId ?? input.report_id)
      ? ((input.id ?? input.reportId ?? input.report_id) as string)
      : generateId();
    const note = readCorrectionNote(input);
    const occurredAt = now().toISOString();
    const version = 1;

    const created = await createReport(
      store,
      {
        id,
        assignmentId: assignment.id,
        programmeId: assignment.programmeId,
        organizationWallet,
        reviewerWallet,
        submittedBy,
      },
      {
        action: VERIFICATION_REPORT_ACTIONS.submitted,
        actor: actor.address,
        subject: reviewerWallet,
        summary: `Verification report ${id} for programme ${assignment.programmeId} was submitted by ${actor.address}.`,
        metadata: {
          reportId: id,
          assignmentId: assignment.id,
          programmeId: assignment.programmeId,
          organizationWallet,
          reviewerWallet,
          submittedBy,
          state: 'submitted',
          version,
          note,
          occurredAt,
        },
      },
    );
    if (!created) {
      throw new VerificationReportError(409, 'A verification report with this id already exists.');
    }
    return created;
  }

  async function transition(
    actor: VerificationReportActor,
    reportIdOrInput: unknown,
    maybeInput: unknown,
    mode: 'finalize' | 'correct',
  ): Promise<VerificationReport> {
    const input = asInput(
      typeof reportIdOrInput === 'string'
        ? { reportId: reportIdOrInput, ...(isObject(maybeInput) ? maybeInput : {}) }
        : reportIdOrInput,
    );
    const reportId = input.reportId ?? input.report_id ?? input.id;
    const report = await loadVisibleReport(actor, reportId);
    if (report.reviewerWallet !== actor.address) {
      throw new VerificationReportError(
        403,
        'Only the assigned reviewer can finalize or correct a verification report.',
      );
    }

    const assignment = await loadAssignment(store, report.assignmentId);
    if (
      !assignment ||
      assignment.reviewerWallet !== report.reviewerWallet ||
      assignment.programmeId !== report.programmeId ||
      assignment.organizationWallet !== report.organizationWallet
    ) {
      throw reportNotFound();
    }
    await assertReviewer(actor, assignment);

    const expectedVersion = readExpectedVersion(input.expectedVersion) ?? report.version;
    if (expectedVersion !== report.version) throw concurrentChange();

    const state =
      mode === 'finalize' ? readFinalState(input) : readCorrectionState(input, report.state);
    if (mode === 'finalize' && state === report.state) {
      throw new VerificationReportError(409, `The report is already ${state}.`);
    }

    const note = readCorrectionNote(input);
    const version = report.version + 1;
    const occurredAt = now().toISOString();
    const updated = await appendReportVersion(
      store,
      report.id,
      { version, state, changedBy: actor.address, note },
      {
        action: TRANSITIONS[mode].action,
        actor: actor.address,
        subject: report.reviewerWallet,
        summary: `Verification report ${report.id} for programme ${report.programmeId} was ${TRANSITIONS[mode].pastTense} by ${actor.address}.`,
        metadata: auditMetadata(report, input, version, state, occurredAt, {
          actingAs: actingAs(actor, report),
          fromState: report.state,
          note,
        }),
      },
    );
    if (!updated) throw concurrentChange();
    return updated;
  }

  async function get(
    actor: VerificationReportActor,
    reportId: unknown,
  ): Promise<VerificationReport> {
    return loadVisibleReport(actor, reportId);
  }

  async function listForReviewer(actor: VerificationReportActor): Promise<VerificationReport[]> {
    return listReports(store, 'reviewer', actor.address);
  }

  async function listForProgramme(
    actor: VerificationReportActor,
    programmeId: unknown,
  ): Promise<VerificationReport[]> {
    if (!validIdentifier(programmeId)) throw reportNotFound();
    const reports = await listReports(store, 'programme', programmeId);
    if (actor.role === 'admin') return reports;
    if (reports.some((report) => report.organizationWallet === actor.address)) return reports;

    const own = reports.filter((report) => report.reviewerWallet === actor.address);
    if (own.length > 0) return own;

    const programme = await loadProgramme(store, programmeId);
    if (!programme) throw reportNotFound();
    if (actor.address === programme.organizationWallet) return reports;
    if (await isMember(store, actor.address, programme.organizationWallet)) return reports;
    if (await hasActiveAssignment(store, actor.address, programmeId)) return own;
    throw reportNotFound();
  }

  async function listForAssignment(
    actor: VerificationReportActor,
    assignmentId: unknown,
  ): Promise<VerificationReport[]> {
    if (!validIdentifier(assignmentId)) throw assignmentNotFound();
    const assignment = await loadAssignment(store, assignmentId);
    if (
      !assignment ||
      (assignment.reviewerWallet !== actor.address &&
        actor.role !== 'admin' &&
        actor.address !== assignment.organizationWallet)
    ) {
      throw assignmentNotFound();
    }
    const reports = await listReports(store, 'programme', assignment.programmeId);
    return reports.filter((report) => report.assignmentId === assignment.id);
  }

  async function loadProgramme(
    store: VerificationReportStore,
    programmeId: string,
  ): Promise<{ id: string; organizationWallet: string; name: string; createdAt: string } | null> {
    const method = pickMethod<[string]>(store, ['findProgramme']);
    if (!method) return null;
    return (await method(programmeId)) as {
      id: string;
      organizationWallet: string;
      name: string;
      createdAt: string;
    } | null;
  }

  async function hasActiveAssignment(
    store: VerificationReportStore,
    reviewerWallet: string,
    programmeId: string,
  ): Promise<boolean> {
    const method = pickMethod<[string, string]>(store, ['hasActiveAssignment']);
    if (!method) return false;
    return (await method(reviewerWallet, programmeId)) as boolean;
  }

  async function getAssignment(
    actor: VerificationReportActor,
    assignmentId: unknown,
  ): Promise<AuditorAssignment> {
    if (!validIdentifier(assignmentId)) throw assignmentNotFound();
    const assignment = await loadAssignment(store, assignmentId);
    if (
      !assignment ||
      (assignment.reviewerWallet !== actor.address &&
        actor.role !== 'admin' &&
        actor.address !== assignment.organizationWallet)
    ) {
      throw assignmentNotFound();
    }
    return assignment;
  }

  return {
    submit,
    create: submit,
    submitReport: submit,
    finalize: (actor: VerificationReportActor, reportId: unknown, input?: unknown) =>
      transition(actor, reportId, input, 'finalize'),
    finalizeReport: (actor: VerificationReportActor, reportId: unknown, input?: unknown) =>
      transition(actor, reportId, input, 'finalize'),
    correct: (actor: VerificationReportActor, reportId: unknown, input?: unknown) =>
      transition(actor, reportId, input, 'correct'),
    addCorrection: (actor: VerificationReportActor, reportId: unknown, input?: unknown) =>
      transition(actor, reportId, input, 'correct'),
    correction: (actor: VerificationReportActor, reportId: unknown, input?: unknown) =>
      transition(actor, reportId, input, 'correct'),
    get,
    getReport: get,
    getAssignment,
    listForReviewer,
    listForProgramme,
    listForAssignment,
  };
}

export type VerificationReportService = ReturnType<typeof createVerificationReportService>;

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

type ReportRow = {
  id: string;
  assignment_id: string;
  programme_id: string;
  organization_wallet: string;
  reviewer_wallet: string;
  submitted_by: string;
  created_at: Date | string;
  version: number;
  state: VerificationReportState;
  changed_by: string;
  note: string | null;
  changed_at: Date | string;
};

const reportColumns = `r.id, r.assignment_id, r.programme_id, r.organization_wallet,
       r.reviewer_wallet, r.submitted_by, r.created_at, v.version, v.state, v.changed_by,
       v.note, v.created_at AS changed_at`;

type AssignmentRow = {
  id: string;
  programme_id: string;
  organization_wallet: string;
  reviewer_wallet: string;
  requested_by: string;
  created_at: Date | string;
  version: number;
  state: AuditorAssignment['state'];
  changed_by: string;
  note: string | null;
  changed_at: Date | string;
};

const assignmentColumns = `a.id, a.programme_id, a.organization_wallet, a.reviewer_wallet,
       a.requested_by, a.created_at, v.version, v.state, v.changed_by, v.note,
       v.created_at AS changed_at`;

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
    [value, MAX_LISTED_REPORTS],
  );
  return groupAssignments(result.rows);
}

function isoTimestamp(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function groupReports(rows: ReportRow[]): VerificationReport[] {
  const grouped = new Map<string, { row: ReportRow; history: VerificationReportVersion[] }>();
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
      assignmentId: row.assignment_id,
      programmeId: row.programme_id,
      organizationWallet: row.organization_wallet,
      reviewerWallet: row.reviewer_wallet,
      submittedBy: row.submitted_by,
      createdAt: isoTimestamp(row.created_at),
      state: latest.state,
      version: latest.version,
      history,
    };
  });
}

async function selectReport(
  database: Queryable,
  reportId: string,
): Promise<VerificationReport | null> {
  const result = await database.query<ReportRow>(
    `SELECT ${reportColumns}
     FROM verification_reports r
     JOIN verification_report_versions v ON v.report_id = r.id
     WHERE r.id = $1
     ORDER BY v.version`,
    [reportId],
  );
  return groupReports(result.rows)[0] ?? null;
}

async function selectReports(
  database: Queryable,
  column: 'programme_id' | 'reviewer_wallet',
  value: string,
): Promise<VerificationReport[]> {
  const result = await database.query<ReportRow>(
    `WITH selected AS (
       SELECT id FROM verification_reports
       WHERE ${column} = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2
     )
     SELECT ${reportColumns}
     FROM selected s
     JOIN verification_reports r ON r.id = s.id
     JOIN verification_report_versions v ON v.report_id = r.id
     ORDER BY r.created_at DESC, r.id DESC, v.version`,
    [value, MAX_LISTED_REPORTS],
  );
  return groupReports(result.rows);
}

async function insertReportAudit(
  client: PoolClient,
  event: VerificationReportAuditEvent,
): Promise<void> {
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

export function createPostgresVerificationReportStore(
  database: Pool = pool,
): VerificationReportStore {
  return {
    findReport: (id) => selectReport(database, id),
    listForProgramme: (programmeId) => selectReports(database, 'programme_id', programmeId),
    listForReviewer: (reviewerWallet) => selectReports(database, 'reviewer_wallet', reviewerWallet),
    findAssignment: (id) => selectAssignment(database, id),
    getAssignment: (id) => selectAssignment(database, id),
    listAssignmentsForProgramme: (programmeId) =>
      selectAssignments(database, 'programme_id', programmeId),
    findProgramme: async (programmeId) => {
      const result = await database.query(
        `SELECT id, organization_wallet AS "organizationWallet", name, created_at AS "createdAt"
           FROM programmes WHERE id = $1`,
        [programmeId],
      );
      return result.rows[0] ?? null;
    },
    hasActiveAssignment: async (reviewerWallet, programmeId) => {
      const result = await database.query(
        `SELECT 1
           FROM auditor_assignments AS a
           JOIN auditor_assignment_versions AS v ON v.assignment_id = a.id
          WHERE a.reviewer_wallet = $1
            AND a.programme_id = $2
            AND v.version = (
              SELECT MAX(version) FROM auditor_assignment_versions WHERE assignment_id = a.id
            )
            AND v.state = 'active'
          LIMIT 1`,
        [reviewerWallet, programmeId],
      );
      return (result.rowCount ?? 0) > 0;
    },

    createReport(report, audit) {
      return withTransaction(async (client) => {
        const inserted = await client.query(
          `INSERT INTO verification_reports
             (id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO NOTHING`,
          [
            report.id,
            report.assignmentId,
            report.programmeId,
            report.organizationWallet,
            report.reviewerWallet,
            report.submittedBy,
          ],
        );
        if (inserted.rowCount !== 1) return null;
        await client.query(
          `INSERT INTO verification_report_versions (report_id, version, state, changed_by, note)
           VALUES ($1, 1, 'submitted', $2, $3)`,
          [report.id, report.submittedBy, audit.metadata.note ?? null],
        );
        await insertReportAudit(client, audit);
        return selectReport(client, report.id);
      }, database);
    },

    appendVersion(reportId, next, audit) {
      return withTransaction(async (client) => {
        const appended = await client.query(
          `INSERT INTO verification_report_versions (report_id, version, state, changed_by, note)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (report_id, version) DO NOTHING
           RETURNING version`,
          [reportId, next.version, next.state, next.changedBy, next.note],
        );
        if (appended.rowCount !== 1) return null;
        await insertReportAudit(client, audit);
        return selectReport(client, reportId);
      }, database);
    },
  };
}

export function createMemoryVerificationReportStore(
  initialReports: readonly VerificationReport[] = [],
  initialAssignments: readonly AuditorAssignment[] = [],
  members: ReadonlySet<string> = new Set(),
  clock: () => Date = () => new Date(),
): VerificationReportMemoryStore {
  const reports = new Map<string, VerificationReport>();
  const assignments = new Map<string, AuditorAssignment>();
  const audit: Array<VerificationReportAuditEvent & { createdAt: string }> = [];

  for (const report of initialReports) reports.set(report.id, report);
  for (const assignment of initialAssignments) assignments.set(assignment.id, assignment);

  const view = (report: VerificationReport): VerificationReport => ({
    ...report,
    history: report.history.map((entry) => ({ ...entry })),
  });

  const store: VerificationReportMemoryStore = {
    async findReport(id) {
      const report = reports.get(id);
      return report ? view(report) : null;
    },
    async listForProgramme(programmeId) {
      return [...reports.values()]
        .filter((report) => report.programmeId === programmeId)
        .sort(
          (left, right) =>
            right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
        )
        .slice(0, MAX_LISTED_REPORTS)
        .map(view);
    },
    async listForReviewer(reviewerWallet) {
      return [...reports.values()]
        .filter((report) => report.reviewerWallet === reviewerWallet)
        .sort(
          (left, right) =>
            right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
        )
        .slice(0, MAX_LISTED_REPORTS)
        .map(view);
    },
    async createReport(report, auditEvent) {
      if (reports.has(report.id)) return null;
      const createdAt = clock().toISOString();
      const created: VerificationReport = {
        ...report,
        createdAt,
        state: 'submitted',
        version: 1,
        history: [
          {
            version: 1,
            state: 'submitted',
            changedBy: report.submittedBy,
            note: (auditEvent.metadata.note as string | null | undefined) ?? null,
            changedAt: createdAt,
          },
        ],
      };
      reports.set(created.id, created);
      audit.push({ ...auditEvent, createdAt });
      return view(created);
    },
    async appendVersion(reportId, next, auditEvent) {
      const report = reports.get(reportId);
      if (!report || report.history.some((entry) => entry.version === next.version)) return null;
      const changedAt = clock().toISOString();
      const history = [...report.history, { ...next, changedAt }];
      const latest = history[history.length - 1]!;
      const updated: VerificationReport = {
        ...report,
        state: latest.state,
        version: latest.version,
        history,
      };
      reports.set(reportId, updated);
      audit.push({ ...auditEvent, createdAt: changedAt });
      return view(updated);
    },
    async findAssignment(id) {
      return assignments.get(id) ?? null;
    },
    async getAssignment(id) {
      return assignments.get(id) ?? null;
    },
    async listAssignmentsForProgramme(programmeId) {
      return [...assignments.values()].filter(
        (assignment) => assignment.programmeId === programmeId,
      );
    },
    async findActiveAssignment(assignmentId, reviewerWallet, programmeId, organizationWallet) {
      const assignment = assignments.get(assignmentId);
      if (
        !assignment ||
        assignment.reviewerWallet !== reviewerWallet ||
        assignment.programmeId !== programmeId ||
        assignment.organizationWallet !== organizationWallet ||
        assignment.state !== 'active'
      ) {
        return null;
      }
      return assignment;
    },
    async isOrganizationMember(wallet, organizationWallet) {
      return members.has(organizationWallet + '|' + wallet);
    },
    async findProgramme(programmeId) {
      const assignment = [...assignments.values()].find(
        (candidate) => candidate.programmeId === programmeId,
      );
      return assignment
        ? {
            id: programmeId,
            organizationWallet: assignment.organizationWallet,
            name: '',
            createdAt: '',
          }
        : null;
    },
    async hasActiveAssignment(reviewerWallet, programmeId) {
      return [...assignments.values()].some(
        (assignment) =>
          assignment.programmeId === programmeId &&
          assignment.reviewerWallet === reviewerWallet &&
          assignment.state === 'active',
      );
    },
    audit,
  };

  return store;
}

export const createInMemoryVerificationReportStore = createMemoryVerificationReportStore;

export type AuthenticateVerificationReportRequest = (
  request: Request,
  response: Response,
  write: boolean,
) => Promise<VerificationReportActor | null>;

function requestBody(request: Request): Record<string, unknown> {
  return isObject(request.body) ? request.body : {};
}

export const authenticateVerificationReportRequest: AuthenticateVerificationReportRequest = async (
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

export type VerificationReportRouterDependencies = {
  service: VerificationReportService;
  authenticate?: AuthenticateVerificationReportRequest;
};

export function createVerificationReportRouter(dependencies: VerificationReportRouterDependencies) {
  const { service } = dependencies;
  const authenticate = dependencies.authenticate ?? authenticateVerificationReportRequest;
  const router = Router();

  function route(
    write: boolean,
    handle: (actor: VerificationReportActor, request: Request, response: Response) => Promise<void>,
  ) {
    return async (request: Request, response: Response) => {
      const actor = await authenticate(request, response, write);
      if (!actor) return;
      try {
        await handle(actor, request, response);
      } catch (failure) {
        if (failure instanceof VerificationReportError) {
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
    '/api/verification-reports',
    noStore,
    route(false, async (actor, request, response) => {
      const programmeId = request.query.programmeId;
      const reports =
        typeof programmeId === 'string' && programmeId.length > 0
          ? await service.listForProgramme(actor, programmeId)
          : await service.listForReviewer(actor);
      response.json({ reports });
    }),
  );

  router.get(
    '/api/verification-reports/:reportId',
    noStore,
    route(false, async (actor, request, response) => {
      const report = await service.get(actor, request.params.reportId);
      response.json({ report });
    }),
  );

  router.get(
    '/api/verification-reports/:reportId/versions',
    noStore,
    route(false, async (actor, request, response) => {
      const report = await service.get(actor, request.params.reportId);
      response.json({ report, versions: report.history, history: report.history });
    }),
  );

  router.get(
    '/api/verification-reports/:reportId/history',
    noStore,
    route(false, async (actor, request, response) => {
      const report = await service.get(actor, request.params.reportId);
      response.json({ report, history: report.history, versions: report.history });
    }),
  );

  router.post(
    '/api/verification-reports',
    noStore,
    route(true, async (actor, request, response) => {
      const report = await service.submit(actor, requestBody(request));
      response.status(201).json({ report });
    }),
  );

  router.post(
    '/api/programmes/:programmeId/verification-reports',
    noStore,
    route(true, async (actor, request, response) => {
      const report = await service.submit(actor, {
        ...requestBody(request),
        programmeId: request.params.programmeId,
      });
      response.status(201).json({ report });
    }),
  );

  router.post(
    '/api/assignments/:assignmentId/verification-reports',
    noStore,
    route(true, async (actor, request, response) => {
      const report = await service.submit(actor, {
        ...requestBody(request),
        assignmentId: request.params.assignmentId,
      });
      response.status(201).json({ report });
    }),
  );

  for (const [suffix, mode] of [
    ['finalize', 'finalize'],
    ['accept', 'finalize'],
    ['reject', 'finalize'],
  ] as const) {
    router.post(
      `/api/verification-reports/:reportId/${suffix}`,
      noStore,
      route(true, async (actor, request, response) => {
        const report =
          mode === 'finalize'
            ? await service.finalize(actor, request.params.reportId, requestBody(request))
            : await service.finalize(actor, request.params.reportId, {
                state: suffix === 'accept' ? 'accepted' : 'rejected',
                ...requestBody(request),
              });
        response.json({ report });
      }),
    );
  }

  for (const suffix of ['corrections', 'correct', 'versions']) {
    router.post(
      `/api/verification-reports/:reportId/${suffix}`,
      noStore,
      route(true, async (actor, request, response) => {
        const report = await service.correct(actor, request.params.reportId, requestBody(request));
        response.json({ report });
      }),
    );
  }

  router.get(
    '/api/programmes/:programmeId/verification-reports',
    noStore,
    route(false, async (actor, request, response) => {
      const reports = await service.listForProgramme(actor, request.params.programmeId);
      response.json({ reports });
    }),
  );

  router.get(
    '/api/programmes/:programmeId/reports',
    noStore,
    route(false, async (actor, request, response) => {
      const reports = await service.listForProgramme(actor, request.params.programmeId);
      response.json({ reports });
    }),
  );

  router.get(
    '/api/auditor-assignments/:assignmentId/verification-reports',
    noStore,
    route(false, async (actor, request, response) => {
      const reports = await service.listForAssignment(actor, request.params.assignmentId);
      response.json({ reports });
    }),
  );

  router.get(
    '/api/assignments/:assignmentId/verification-reports',
    noStore,
    route(false, async (actor, request, response) => {
      const reports = await service.listForAssignment(actor, request.params.assignmentId);
      response.json({ reports });
    }),
  );

  return router;
}

export const verificationReportRouter = createVerificationReportRouter({
  service: createVerificationReportService({ store: createPostgresVerificationReportStore() }),
});
