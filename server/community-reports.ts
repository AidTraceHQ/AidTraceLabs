/**
 * Restricted triage queue for private community reports (issue #407).
 *
 * Unverified community submissions stay separate from auditor assignments (#278) and disputes
 * (#285). Only authorized triagers (or an explicitly organization-scoped admin) can list, read,
 * assign, or change the triage disposition of reports for that organization.
 *
 * Every triage change appends a new numbered history entry rather than overwriting prior state.
 * Audit entries record access and state changes without copying report text, reporter details,
 * or free-text triage rationale. No automated finding of misconduct is ever produced.
 */
import { randomBytes } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import { Router, type Request, type Response } from 'express';
import {
  authenticateSession,
  type AssignmentActor,
  type AuthenticateAssignmentRequest,
} from './auditor-assignments.js';
import { noStore } from './http-security.js';

export const COMMUNITY_REPORT_STATES = [
  'received',
  'triaging',
  'needs-info',
  'escalated-to-dispute',
  'closed-no-action',
] as const;
export type CommunityReportState = (typeof COMMUNITY_REPORT_STATES)[number];

export const MAX_TRIAGE_NOTE_LENGTH = 500;
export const MAX_LISTED_COMMUNITY_REPORTS = 100;
const MAX_IDENTIFIER_LENGTH = 200;

const ALLOWED_TRANSITIONS: Readonly<Record<CommunityReportState, readonly CommunityReportState[]>> =
  {
    received: ['triaging', 'needs-info', 'escalated-to-dispute', 'closed-no-action'],
    triaging: ['needs-info', 'escalated-to-dispute', 'closed-no-action'],
    'needs-info': ['triaging', 'escalated-to-dispute', 'closed-no-action'],
    'escalated-to-dispute': [],
    'closed-no-action': [],
  };

const RATIONALE_REQUIRED_STATES = new Set<CommunityReportState>([
  'needs-info',
  'escalated-to-dispute',
  'closed-no-action',
]);

export type CommunityReportHistoryEntry = Readonly<{
  version: number;
  state: CommunityReportState;
  assigneeWallet: string | null;
  changedBy: string;
  rationale: string | null;
  changedAt: string;
}>;

export type CommunityReport = Readonly<{
  id: string;
  organizationWallet: string;
  programmeId: string;
  body: string;
  submittedAt: string;
  state: CommunityReportState;
  version: number;
  assigneeWallet: string | null;
  history: readonly CommunityReportHistoryEntry[];
}>;

export type CommunityReportQueueItem = Readonly<{
  id: string;
  organizationWallet: string;
  programmeId: string;
  submittedAt: string;
  state: CommunityReportState;
  version: number;
  assigneeWallet: string | null;
}>;

export type CommunityReportAuditEvent = Readonly<{
  action: string;
  actor: string;
  organizationWallet: string;
  reportId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}>;

export type CommunityReportVersionAppend = Readonly<{
  version: number;
  state: CommunityReportState;
  assigneeWallet: string | null;
  changedBy: string;
  rationale: string | null;
  changedAt: string;
}>;

export type CommunityReportListFilter = Readonly<{
  state?: CommunityReportState;
  programmeId?: string;
}>;

export interface CommunityReportStore {
  isAuthorizedTriager(wallet: string, organizationWallet: string): Promise<boolean>;
  findReport(id: string): Promise<CommunityReport | null>;
  listForOrganization(
    organizationWallet: string,
    filter: CommunityReportListFilter,
  ): Promise<CommunityReport[]>;
  appendVersion(
    reportId: string,
    next: CommunityReportVersionAppend,
    audit: CommunityReportAuditEvent,
  ): Promise<CommunityReport | null>;
  recordAudit(event: CommunityReportAuditEvent): Promise<void>;
}

export class CommunityReportError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = 'CommunityReportError';
  }
}

type StoredReport = {
  id: string;
  organizationWallet: string;
  programmeId: string;
  body: string;
  submittedAt: string;
  history: CommunityReportHistoryEntry[];
};

export type NewSeededCommunityReport = Readonly<{
  id: string;
  organizationWallet: string;
  programmeId: string;
  body: string;
  submittedAt?: string;
}>;

/** In-memory append-only store; starts empty unless seeded explicitly. */
export function createInMemoryCommunityReportStore(options?: {
  now?: () => Date;
  triagers?: ReadonlyArray<{ wallet: string; organizationWallet: string }>;
  reports?: ReadonlyArray<NewSeededCommunityReport>;
}) {
  const clock = options?.now ?? (() => new Date());
  const triagers = new Set<string>(
    (options?.triagers ?? []).map((entry) => `${entry.organizationWallet}|${entry.wallet}`),
  );
  const reports = new Map<string, StoredReport>();
  const audit: CommunityReportAuditEvent[] = [];

  const toView = (stored: StoredReport): CommunityReport => {
    const latest = stored.history[stored.history.length - 1]!;
    return {
      id: stored.id,
      organizationWallet: stored.organizationWallet,
      programmeId: stored.programmeId,
      body: stored.body,
      submittedAt: stored.submittedAt,
      state: latest.state,
      version: latest.version,
      assigneeWallet: latest.assigneeWallet,
      history: stored.history.map((entry) => ({ ...entry })),
    };
  };

  for (const seed of options?.reports ?? []) {
    const submittedAt = seed.submittedAt ?? clock().toISOString();
    reports.set(seed.id, {
      id: seed.id,
      organizationWallet: seed.organizationWallet,
      programmeId: seed.programmeId,
      body: seed.body,
      submittedAt,
      history: [
        {
          version: 1,
          state: 'received',
          assigneeWallet: null,
          changedBy: 'system-intake',
          rationale: null,
          changedAt: submittedAt,
        },
      ],
    });
  }

  const store: CommunityReportStore = {
    async isAuthorizedTriager(wallet, organizationWallet) {
      return triagers.has(`${organizationWallet}|${wallet}`);
    },
    async findReport(id) {
      const stored = reports.get(id);
      return stored ? toView(stored) : null;
    },
    async listForOrganization(organizationWallet, filter) {
      return [...reports.values()]
        .filter((stored) => stored.organizationWallet === organizationWallet)
        .filter((stored) => (filter.programmeId ? stored.programmeId === filter.programmeId : true))
        .map(toView)
        .filter((report) => (filter.state ? report.state === filter.state : true))
        .sort((left, right) => right.submittedAt.localeCompare(left.submittedAt))
        .slice(0, MAX_LISTED_COMMUNITY_REPORTS);
    },
    async appendVersion(reportId, next, event) {
      const stored = reports.get(reportId);
      if (!stored || stored.history.some((entry) => entry.version === next.version)) {
        return null;
      }
      stored.history.push({ ...next });
      audit.push({ ...event, metadata: { ...event.metadata } });
      return toView(stored);
    },
    async recordAudit(event) {
      audit.push({ ...event, metadata: { ...event.metadata } });
    },
  };

  return { store, triagers, reports, audit };
}

// Missing and out-of-scope reports share one response so a guessed ID reveals nothing.
const reportNotFound = () => new CommunityReportError(404, 'Community report was not found.');
const concurrentChange = () =>
  new CommunityReportError(409, 'Community report changed concurrently. Refresh and try again.');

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

function validState(value: unknown): value is CommunityReportState {
  return (
    typeof value === 'string' && (COMMUNITY_REPORT_STATES as readonly string[]).includes(value)
  );
}

function readRationale(value: unknown, required: boolean): string | null {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (value !== undefined && value !== null) {
    throw new CommunityReportError(400, 'Rationale must be text.');
  }
  const cleaned = [...text]
    .filter((character) => !isControlCharacter(character.charCodeAt(0), true))
    .join('')
    .trim();
  if (cleaned.length > MAX_TRIAGE_NOTE_LENGTH) {
    throw new CommunityReportError(
      400,
      `Rationale must be ${MAX_TRIAGE_NOTE_LENGTH} characters or fewer.`,
    );
  }
  if (!cleaned) {
    if (required) throw new CommunityReportError(400, 'Rationale is required.');
    return null;
  }
  return cleaned;
}

function readExpectedVersion(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new CommunityReportError(400, 'expectedVersion must be a positive integer.');
  }
  return value;
}

function toQueueItem(report: CommunityReport): CommunityReportQueueItem {
  return {
    id: report.id,
    organizationWallet: report.organizationWallet,
    programmeId: report.programmeId,
    submittedAt: report.submittedAt,
    state: report.state,
    version: report.version,
    assigneeWallet: report.assigneeWallet,
  };
}

export type CommunityReportServiceDependencies = {
  store: CommunityReportStore;
  now?: () => Date;
};

export function createCommunityReportService(dependencies: CommunityReportServiceDependencies) {
  const { store } = dependencies;
  const now = dependencies.now ?? (() => new Date());

  async function resolveActingAs(
    actor: AssignmentActor,
    organizationWallet: string,
  ): Promise<'triager' | 'admin' | null> {
    if (await store.isAuthorizedTriager(actor.address, organizationWallet)) return 'triager';
    if (actor.role === 'admin') return 'admin';
    return null;
  }

  async function loadScopedReport(
    actor: AssignmentActor,
    organizationWallet: unknown,
    reportId: unknown,
  ): Promise<{ report: CommunityReport; actingAs: 'triager' | 'admin' }> {
    if (!validWallet(organizationWallet)) {
      throw new CommunityReportError(400, 'A valid organization wallet address is required.');
    }
    const actingAs = await resolveActingAs(actor, organizationWallet);
    if (!actingAs) throw reportNotFound();
    const report = validIdentifier(reportId) ? await store.findReport(reportId) : null;
    if (!report || report.organizationWallet !== organizationWallet) throw reportNotFound();
    return { report, actingAs };
  }

  return {
    /** Lists queue metadata for one organization; never includes report text. */
    async list(
      actor: AssignmentActor,
      organizationWallet: unknown,
      filter: { state?: unknown; programmeId?: unknown } = {},
    ): Promise<CommunityReportQueueItem[]> {
      if (!validWallet(organizationWallet)) {
        throw new CommunityReportError(400, 'A valid organization wallet address is required.');
      }
      const actingAs = await resolveActingAs(actor, organizationWallet);
      if (!actingAs) {
        throw new CommunityReportError(
          403,
          'Only authorized triagers can access the community report queue.',
        );
      }

      const parsedFilter: { state?: CommunityReportState; programmeId?: string } = {};
      if (filter.state !== undefined) {
        if (!validState(filter.state)) {
          throw new CommunityReportError(400, 'Invalid triage state filter.');
        }
        parsedFilter.state = filter.state;
      }
      if (filter.programmeId !== undefined) {
        if (!validIdentifier(filter.programmeId)) {
          throw new CommunityReportError(400, 'Invalid programmeId filter.');
        }
        parsedFilter.programmeId = filter.programmeId;
      }

      const items = (await store.listForOrganization(organizationWallet, parsedFilter)).map(
        toQueueItem,
      );
      await store.recordAudit({
        action: 'community_report_queue_viewed',
        actor: actor.address,
        organizationWallet,
        reportId: null,
        metadata: {
          actingAs,
          count: items.length,
          stateFilter: parsedFilter.state ?? null,
          programmeIdFilter: parsedFilter.programmeId ?? null,
        },
        createdAt: now().toISOString(),
      });
      return items;
    },

    /** Reads one private report and its append-only triage history, auditing access without copying text. */
    async get(
      actor: AssignmentActor,
      organizationWallet: unknown,
      reportId: unknown,
    ): Promise<CommunityReport> {
      const { report, actingAs } = await loadScopedReport(actor, organizationWallet, reportId);
      await store.recordAudit({
        action: 'community_report_viewed',
        actor: actor.address,
        organizationWallet: report.organizationWallet,
        reportId: report.id,
        metadata: {
          actingAs,
          programmeId: report.programmeId,
          state: report.state,
          version: report.version,
        },
        createdAt: now().toISOString(),
      });
      return report;
    },

    /** Assigns a report to an authorized triager in the same organization. */
    async assign(
      actor: AssignmentActor,
      organizationWallet: unknown,
      reportId: unknown,
      input: { assigneeWallet?: unknown; rationale?: unknown; expectedVersion?: unknown },
    ): Promise<CommunityReport> {
      const { report, actingAs } = await loadScopedReport(actor, organizationWallet, reportId);
      const assigneeWallet = input.assigneeWallet;
      if (!validWallet(assigneeWallet)) {
        throw new CommunityReportError(400, 'A valid assignee wallet address is required.');
      }
      if (!(await store.isAuthorizedTriager(assigneeWallet, report.organizationWallet))) {
        throw new CommunityReportError(
          400,
          'Assignee must be an authorized triager for this organization.',
        );
      }
      if (report.state === 'escalated-to-dispute' || report.state === 'closed-no-action') {
        throw new CommunityReportError(
          409,
          `A report that is ${report.state} cannot be reassigned.`,
        );
      }

      const rationale = readRationale(input.rationale, false);
      const expectedVersion = readExpectedVersion(input.expectedVersion) ?? report.version;
      if (expectedVersion !== report.version) throw concurrentChange();

      const nextState: CommunityReportState =
        report.state === 'received' ? 'triaging' : report.state;
      const version = report.version + 1;
      const changedAt = now().toISOString();

      const updated = await store.appendVersion(
        report.id,
        {
          version,
          state: nextState,
          assigneeWallet,
          changedBy: actor.address,
          rationale,
          changedAt,
        },
        {
          action: 'community_report_assigned',
          actor: actor.address,
          organizationWallet: report.organizationWallet,
          reportId: report.id,
          metadata: {
            actingAs,
            programmeId: report.programmeId,
            assigneeWallet,
            fromState: report.state,
            state: nextState,
            version,
          },
          createdAt: changedAt,
        },
      );
      if (!updated) throw concurrentChange();
      return updated;
    },

    /** Appends a triage disposition change to the report's immutable history. */
    async changeDisposition(
      actor: AssignmentActor,
      organizationWallet: unknown,
      reportId: unknown,
      input: { disposition?: unknown; rationale?: unknown; expectedVersion?: unknown },
    ): Promise<CommunityReport> {
      const { report, actingAs } = await loadScopedReport(actor, organizationWallet, reportId);
      const disposition = input.disposition;
      if (!validState(disposition) || disposition === 'received') {
        throw new CommunityReportError(400, 'A valid triage disposition is required.');
      }

      const rationale = readRationale(input.rationale, RATIONALE_REQUIRED_STATES.has(disposition));
      const expectedVersion = readExpectedVersion(input.expectedVersion) ?? report.version;
      if (expectedVersion !== report.version) throw concurrentChange();

      if (!ALLOWED_TRANSITIONS[report.state].includes(disposition)) {
        throw new CommunityReportError(
          409,
          `A report that is ${report.state} cannot move to ${disposition}.`,
        );
      }

      const version = report.version + 1;
      const changedAt = now().toISOString();
      const updated = await store.appendVersion(
        report.id,
        {
          version,
          state: disposition,
          assigneeWallet: report.assigneeWallet,
          changedBy: actor.address,
          rationale,
          changedAt,
        },
        {
          action: 'community_report_disposition_changed',
          actor: actor.address,
          organizationWallet: report.organizationWallet,
          reportId: report.id,
          metadata: {
            actingAs,
            programmeId: report.programmeId,
            fromState: report.state,
            state: disposition,
            version,
            assigneeWallet: report.assigneeWallet,
          },
          createdAt: changedAt,
        },
      );
      if (!updated) throw concurrentChange();
      return updated;
    },
  };
}

export type CommunityReportService = ReturnType<typeof createCommunityReportService>;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function error(response: Response, status: number, message: string): void {
  response.status(status).json({ error: message });
}

function routeParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function requestBody(request: Request): Record<string, unknown> {
  return isObject(request.body) ? request.body : {};
}

export function generateCommunityReportId(): string {
  return randomBytes(16).toString('hex');
}

export type CommunityReportRouterDependencies = {
  service: CommunityReportService;
  authenticate?: AuthenticateAssignmentRequest;
};

export function createCommunityReportRouter(dependencies: CommunityReportRouterDependencies) {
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
        if (failure instanceof CommunityReportError) {
          error(response, failure.status, failure.message);
          return;
        }
        throw failure;
      }
    };
  }

  router.get(
    '/api/organizations/:organizationWallet/community-reports',
    noStore,
    route(false, async (actor, request, response) => {
      const reports = await service.list(actor, routeParam(request.params.organizationWallet), {
        state: request.query.state,
        programmeId: request.query.programmeId,
      });
      response.json({ reports });
    }),
  );

  router.get(
    '/api/organizations/:organizationWallet/community-reports/:reportId',
    noStore,
    route(false, async (actor, request, response) => {
      const report = await service.get(
        actor,
        routeParam(request.params.organizationWallet),
        routeParam(request.params.reportId),
      );
      response.json({ report });
    }),
  );

  router.post(
    '/api/organizations/:organizationWallet/community-reports/:reportId/assign',
    noStore,
    route(true, async (actor, request, response) => {
      const body = requestBody(request);
      const report = await service.assign(
        actor,
        routeParam(request.params.organizationWallet),
        routeParam(request.params.reportId),
        {
          assigneeWallet: body.assigneeWallet,
          rationale: body.rationale,
          expectedVersion: body.expectedVersion,
        },
      );
      response.json({ report });
    }),
  );

  router.post(
    '/api/organizations/:organizationWallet/community-reports/:reportId/disposition',
    noStore,
    route(true, async (actor, request, response) => {
      const body = requestBody(request);
      const report = await service.changeDisposition(
        actor,
        routeParam(request.params.organizationWallet),
        routeParam(request.params.reportId),
        {
          disposition: body.disposition,
          rationale: body.rationale,
          expectedVersion: body.expectedVersion,
        },
      );
      response.json({ report });
    }),
  );

  return router;
}

export const communityReportRouter = createCommunityReportRouter({
  service: createCommunityReportService({ store: createInMemoryCommunityReportStore().store }),
});
