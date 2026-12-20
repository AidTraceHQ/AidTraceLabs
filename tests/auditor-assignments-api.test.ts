import { createHash, randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import express from 'express';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../scripts/migrate.js';
import { app, errorHandler } from '../server/app.js';
import {
  createAuditorAssignmentRouter,
  createAuditorAssignmentService,
  createPostgresAuditorAssignmentStore,
  MAX_ASSIGNMENT_NOTE_LENGTH,
  type AssignmentActor,
  type AssignmentAuditEvent,
  type AuditorAssignment,
  type AuditorAssignmentService,
  type AuditorAssignmentStore,
  type AuditorAssignmentVersion,
  type AuthenticateAssignmentRequest,
  type ProgrammeBatch,
  type ProgrammeSummary,
} from '../server/auditor-assignments.js';
import { getSession } from '../server/auth.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

const origin = 'http://localhost:5173';

const organization = Keypair.random().publicKey();
const otherOrganization = Keypair.random().publicKey();
const reviewer = Keypair.random().publicKey();
const secondReviewer = Keypair.random().publicKey();
const member = Keypair.random().publicKey();
const admin = Keypair.random().publicKey();
const outsider = Keypair.random().publicKey();

const actors = {
  owner: { address: organization, role: 'organization' },
  otherOwner: { address: otherOrganization, role: 'organization' },
  reviewer: { address: reviewer, role: 'donor' },
  secondReviewer: { address: secondReviewer, role: 'donor' },
  member: { address: member, role: 'donor' },
  admin: { address: admin, role: 'admin' },
  outsider: { address: outsider, role: 'donor' },
} satisfies Record<string, AssignmentActor>;

type StoredBatch = ProgrammeBatch & { programmeId: string; organizationWallet: string };
type StoredAssignment = {
  details: Omit<AuditorAssignment, 'state' | 'version' | 'history'>;
  history: AuditorAssignmentVersion[];
};
type RecordedAuditEvent = AssignmentAuditEvent & { createdAt: string };

/** In-memory store with the same contract as the PostgreSQL one: it only ever appends. */
function createMemoryStore(clock: () => Date) {
  const programmes = new Map<string, ProgrammeSummary>();
  const batches: StoredBatch[] = [];
  const memberships = new Set<string>();
  const assignments = new Map<string, StoredAssignment>();
  const audit: RecordedAuditEvent[] = [];

  const view = ({ details, history }: StoredAssignment): AuditorAssignment => ({
    ...details,
    state: history[history.length - 1]!.state,
    version: history[history.length - 1]!.version,
    history: history.map((version) => ({ ...version })),
  });
  const newestFirst = (list: StoredAssignment[]) => list.reverse().map(view);

  const store: AuditorAssignmentStore = {
    async findProgramme(programmeId) {
      return programmes.get(programmeId) ?? null;
    },
    async listProgrammeBatches(programmeId, organizationWallet) {
      return batches
        .filter(
          (batch) =>
            batch.programmeId === programmeId && batch.organizationWallet === organizationWallet,
        )
        .map((batch) => ({
          id: batch.id,
          reference: batch.reference,
          batchDate: batch.batchDate,
          network: batch.network,
          state: batch.state,
          createdAt: batch.createdAt,
        }));
    },
    async isOrganizationMember(wallet, organizationWallet) {
      return memberships.has(organizationWallet + '|' + wallet);
    },
    async findAssignment(id) {
      const stored = assignments.get(id);
      return stored ? view(stored) : null;
    },
    async listForProgramme(programmeId) {
      return newestFirst(
        [...assignments.values()].filter((stored) => stored.details.programmeId === programmeId),
      );
    },
    async listForReviewer(reviewerWallet) {
      return newestFirst(
        [...assignments.values()].filter(
          (stored) => stored.details.reviewerWallet === reviewerWallet,
        ),
      );
    },
    async hasActiveAssignment(reviewerWallet, programmeId) {
      return [...assignments.values()].some(
        (stored) =>
          stored.details.reviewerWallet === reviewerWallet &&
          stored.details.programmeId === programmeId &&
          view(stored).state === 'active',
      );
    },
    async createAssignment(assignment, event) {
      const open = [...assignments.values()].some(
        (stored) =>
          stored.details.programmeId === assignment.programmeId &&
          stored.details.reviewerWallet === assignment.reviewerWallet &&
          ['requested', 'active'].includes(view(stored).state),
      );
      if (open) return null;
      const createdAt = clock().toISOString();
      const stored: StoredAssignment = {
        details: {
          id: assignment.id,
          programmeId: assignment.programmeId,
          organizationWallet: assignment.organizationWallet,
          reviewerWallet: assignment.reviewerWallet,
          requestedBy: assignment.requestedBy,
          createdAt,
        },
        history: [
          {
            version: 1,
            state: 'requested',
            changedBy: assignment.requestedBy,
            note: assignment.note,
            changedAt: createdAt,
          },
        ],
      };
      assignments.set(assignment.id, stored);
      audit.push({ ...event, createdAt });
      return view(stored);
    },
    async appendVersion(assignmentId, next, event) {
      const stored = assignments.get(assignmentId);
      if (!stored || stored.history.some((version) => version.version === next.version)) {
        return null;
      }
      const changedAt = clock().toISOString();
      stored.history.push({ ...next, changedAt });
      audit.push({ ...event, createdAt: changedAt });
      return view(stored);
    },
  };

  return { store, programmes, batches, memberships, assignments, audit };
}

// The test session is carried in headers; the real session, Origin and CSRF checks are covered
// against the application below.
const headerAuthenticate: AuthenticateAssignmentRequest = async (req, response) => {
  const address = req.header('x-test-wallet');
  if (!address) {
    response.status(401).json({ error: 'Session expired. Reconnect Freighter to continue.' });
    return null;
  }
  return { address, role: req.header('x-test-role') ?? 'donor' };
};

describe('auditor assignment API', () => {
  let memory: ReturnType<typeof createMemoryStore>;
  let testApp: express.Express;

  beforeEach(() => {
    let minute = 0;
    let sequence = 0;
    const clock = () => new Date(Date.UTC(2026, 11, 19, 9, minute++));
    memory = createMemoryStore(clock);
    memory.programmes.set('prog-water', {
      id: 'prog-water',
      organizationWallet: organization,
      name: 'Clean water',
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    memory.programmes.set('prog-food', {
      id: 'prog-food',
      organizationWallet: organization,
      name: 'Food parcels',
      createdAt: '2026-11-02T00:00:00.000Z',
    });
    memory.programmes.set('prog-other', {
      id: 'prog-other',
      organizationWallet: otherOrganization,
      name: 'Shelter',
      createdAt: '2026-11-03T00:00:00.000Z',
    });
    for (const [id, programmeId] of [
      ['batch-water', 'prog-water'],
      ['batch-food', 'prog-food'],
    ]) {
      memory.batches.push({
        id,
        programmeId,
        organizationWallet: organization,
        reference: id.toUpperCase(),
        batchDate: '2026-11-30',
        network: 'testnet',
        state: 'open',
        createdAt: '2026-11-30T10:00:00.000Z',
      });
    }
    memory.memberships.add(organization + '|' + member);

    const service = createAuditorAssignmentService({
      store: memory.store,
      now: clock,
      generateId: () => `assignment-${++sequence}`,
    });
    testApp = express()
      .use(express.json())
      .use(createAuditorAssignmentRouter({ service, authenticate: headerAuthenticate }))
      .use(errorHandler);
  });

  function as(actor: AssignmentActor) {
    return {
      get: (path: string) =>
        request(testApp)
          .get(path)
          .set('x-test-wallet', actor.address)
          .set('x-test-role', actor.role),
      post: (path: string, body: Record<string, unknown> = {}) =>
        request(testApp)
          .post(path)
          .set('x-test-wallet', actor.address)
          .set('x-test-role', actor.role)
          .send(body),
    };
  }

  async function requestReview(programmeId = 'prog-water', reviewerWallet = reviewer) {
    const response = await as(actors.owner).post(
      `/api/programmes/${programmeId}/auditor-assignments`,
      { reviewerWallet, note: 'Quarterly independent review.' },
    );
    expect(response.status).toBe(201);
    return response.body.assignment as AuditorAssignment;
  }

  async function acceptedReview(programmeId = 'prog-water') {
    const requested = await requestReview(programmeId);
    const accepted = await as(actors.reviewer).post(
      `/api/auditor-assignments/${requested.id}/accept`,
    );
    expect(accepted.status).toBe(200);
    return accepted.body.assignment as AuditorAssignment;
  }

  describe('authorization', () => {
    it('lets the organization owner request a review and audits the request', async () => {
      const response = await as(actors.owner).post(
        '/api/programmes/prog-water/auditor-assignments',
        {
          reviewerWallet: reviewer,
          note: '  Quarterly independent review.  ',
        },
      );

      expect(response.status).toBe(201);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body.assignment).toEqual({
        id: 'assignment-1',
        programmeId: 'prog-water',
        organizationWallet: organization,
        reviewerWallet: reviewer,
        requestedBy: organization,
        createdAt: expect.any(String),
        state: 'requested',
        version: 1,
        history: [
          {
            version: 1,
            state: 'requested',
            changedBy: organization,
            note: 'Quarterly independent review.',
            changedAt: expect.any(String),
          },
        ],
      });
      expect(memory.audit).toEqual([
        {
          action: 'auditor_assignment_requested',
          actor: organization,
          subject: reviewer,
          summary: `Requested an independent review of programme prog-water by ${reviewer}.`,
          metadata: {
            assignmentId: 'assignment-1',
            programmeId: 'prog-water',
            organizationWallet: organization,
            reviewerWallet: reviewer,
            state: 'requested',
            version: 1,
            note: 'Quarterly independent review.',
            occurredAt: expect.any(String),
          },
          createdAt: expect.any(String),
        },
      ]);
    });

    it.each([
      ['an admin', actors.admin],
      ['an organization member without the owner role', actors.member],
      ['the reviewer', actors.reviewer],
      ['an unrelated wallet', actors.outsider],
    ])('does not let %s request an assignment', async (_label, actor) => {
      const response = await as(actor).post('/api/programmes/prog-water/auditor-assignments', {
        reviewerWallet: secondReviewer,
      });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        error: 'Only an organization owner can request a reviewer assignment.',
      });
      expect(memory.assignments.size).toBe(0);
      expect(memory.audit).toHaveLength(0);
    });

    it("answers another organization's owner as if the programme did not exist", async () => {
      const foreign = await as(actors.otherOwner).post(
        '/api/programmes/prog-water/auditor-assignments',
        { reviewerWallet: reviewer },
      );
      const missing = await as(actors.otherOwner).post(
        '/api/programmes/prog-missing/auditor-assignments',
        { reviewerWallet: reviewer },
      );

      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(memory.audit).toHaveLength(0);
    });

    it.each([
      ['the organization wallet', organization],
      ['a member of the organization', member],
    ])('rejects %s as a reviewer because it is not independent', async (_label, wallet) => {
      const response = await as(actors.owner).post(
        '/api/programmes/prog-water/auditor-assignments',
        {
          reviewerWallet: wallet,
        },
      );

      expect(response.status).toBe(400);
      expect(response.body.error).toBe(
        'The reviewer must be independent of the organization that runs the programme.',
      );
      expect(memory.audit).toHaveLength(0);
    });

    it.each([
      ['a missing reviewer wallet', {}, 'A valid reviewer wallet address is required.'],
      [
        'a malformed reviewer wallet',
        { reviewerWallet: 'G-not-a-wallet' },
        'A valid reviewer wallet address is required.',
      ],
      ['a note that is not text', { reviewerWallet: reviewer, note: 42 }, 'Note must be text.'],
      [
        'an overlong note',
        { reviewerWallet: reviewer, note: 'x'.repeat(MAX_ASSIGNMENT_NOTE_LENGTH + 1) },
        `Note must be ${MAX_ASSIGNMENT_NOTE_LENGTH} characters or fewer.`,
      ],
    ])('rejects %s', async (_label, body, message) => {
      const response = await as(actors.owner).post(
        '/api/programmes/prog-water/auditor-assignments',
        body,
      );

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: message });
      expect(memory.assignments.size).toBe(0);
    });

    it('refuses a second open assignment for the same reviewer and programme', async () => {
      const first = await requestReview();

      const duplicate = await as(actors.owner).post(
        '/api/programmes/prog-water/auditor-assignments',
        { reviewerWallet: reviewer },
      );
      expect(duplicate.status).toBe(409);

      // A different programme, or the same one after a decline, is a new assignment.
      await requestReview('prog-food');
      await as(actors.reviewer).post(`/api/auditor-assignments/${first.id}/decline`);
      const again = await requestReview();
      expect(again.id).not.toBe(first.id);
      expect(memory.assignments.get(first.id)?.history.map((version) => version.state)).toEqual([
        'requested',
        'declined',
      ]);
    });

    it('lets only the named reviewer accept or decline', async () => {
      const assignment = await requestReview();

      for (const actor of [actors.owner, actors.admin]) {
        for (const decision of ['accept', 'decline']) {
          const response = await as(actor).post(
            `/api/auditor-assignments/${assignment.id}/${decision}`,
          );
          expect(response.status).toBe(403);
          expect(response.body.error).toBe(
            'Only the assigned reviewer can accept or decline this assignment.',
          );
        }
      }
      const stranger = await as(actors.secondReviewer).post(
        `/api/auditor-assignments/${assignment.id}/accept`,
      );
      expect(stranger.status).toBe(404);
      expect(memory.audit.map((event) => event.action)).toEqual(['auditor_assignment_requested']);

      const accepted = await as(actors.reviewer).post(
        `/api/auditor-assignments/${assignment.id}/accept`,
        { note: 'Starting fieldwork next week.' },
      );
      expect(accepted.status).toBe(200);
      expect(accepted.body.assignment).toMatchObject({ state: 'active', version: 2 });
    });

    it('requires a session', async () => {
      const response = await request(testApp).get('/api/auditor-assignments');

      expect(response.status).toBe(401);
    });
  });

  describe('scope', () => {
    it('opens only the assigned programme, and only once the reviewer accepts', async () => {
      const requested = await requestReview();
      const beforeAcceptance = await as(actors.reviewer).get('/api/programmes/prog-water/review');
      expect(beforeAcceptance.status).toBe(404);

      await as(actors.reviewer).post(`/api/auditor-assignments/${requested.id}/accept`);
      const review = await as(actors.reviewer).get('/api/programmes/prog-water/review');

      expect(review.status).toBe(200);
      expect(review.body).toEqual({
        programme: {
          id: 'prog-water',
          organizationWallet: organization,
          name: 'Clean water',
          createdAt: '2026-11-01T00:00:00.000Z',
        },
        accessBasis: 'reviewer',
        batches: [
          {
            id: 'batch-water',
            reference: 'BATCH-WATER',
            batchDate: '2026-11-30',
            network: 'testnet',
            state: 'open',
            createdAt: '2026-11-30T10:00:00.000Z',
          },
        ],
      });

      const notFound = { error: 'Programme was not found.' };
      for (const programmeId of ['prog-food', 'prog-other', 'prog-missing']) {
        const response = await as(actors.reviewer).get(`/api/programmes/${programmeId}/review`);
        expect(response.status).toBe(404);
        expect(response.body).toEqual(notFound);
      }
      const unassigned = await as(actors.secondReviewer).get('/api/programmes/prog-water/review');
      expect(unassigned.status).toBe(404);
    });

    it('keeps the owner and admins able to review their programmes', async () => {
      const owner = await as(actors.owner).get('/api/programmes/prog-water/review');
      const adminReview = await as(actors.admin).get('/api/programmes/prog-other/review');
      const otherOwner = await as(actors.otherOwner).get('/api/programmes/prog-water/review');

      expect(owner.body.accessBasis).toBe('organization');
      expect(adminReview.body.accessBasis).toBe('admin');
      expect(otherOwner.status).toBe(404);
    });

    it('shows an assignment only to its reviewer, the owner and admins', async () => {
      const assignment = await requestReview();
      await requestReview('prog-food', secondReviewer);

      for (const actor of [actors.reviewer, actors.owner, actors.admin]) {
        const response = await as(actor).get(`/api/auditor-assignments/${assignment.id}`);
        expect(response.status).toBe(200);
        expect(response.body.assignment.id).toBe(assignment.id);
      }
      for (const actor of [actors.secondReviewer, actors.otherOwner, actors.member]) {
        const response = await as(actor).get(`/api/auditor-assignments/${assignment.id}`);
        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: 'Assignment was not found.' });
      }
    });

    it('lists programme assignments for the owner and admins, and own assignments for reviewers', async () => {
      await requestReview();
      await requestReview('prog-food', secondReviewer);

      const ownerList = await as(actors.owner).get(
        '/api/programmes/prog-water/auditor-assignments',
      );
      const adminList = await as(actors.admin).get(
        '/api/programmes/prog-water/auditor-assignments',
      );
      expect(ownerList.body.assignments).toHaveLength(1);
      expect(adminList.body).toEqual(ownerList.body);

      for (const actor of [actors.reviewer, actors.otherOwner]) {
        const response = await as(actor).get('/api/programmes/prog-water/auditor-assignments');
        expect(response.status).toBe(404);
      }

      const mine = await as(actors.reviewer).get('/api/auditor-assignments');
      expect(mine.status).toBe(200);
      expect(
        mine.body.assignments.map((assignment: AuditorAssignment) => assignment.programmeId),
      ).toEqual(['prog-water']);
    });
  });

  describe('revocation', () => {
    it('removes access when the owner revokes, and keeps the reason', async () => {
      const accepted = await acceptedReview();

      const revoked = await as(actors.owner).post(
        `/api/auditor-assignments/${accepted.id}/revoke`,
        { reason: 'The review period has ended.' },
      );

      expect(revoked.status).toBe(200);
      expect(revoked.body.assignment).toMatchObject({ state: 'revoked', version: 3 });
      expect(revoked.body.assignment.history[2]).toMatchObject({
        state: 'revoked',
        changedBy: organization,
        note: 'The review period has ended.',
      });
      const review = await as(actors.reviewer).get('/api/programmes/prog-water/review');
      expect(review.status).toBe(404);
      expect(memory.audit.at(-1)).toMatchObject({
        action: 'auditor_assignment_revoked',
        actor: organization,
        metadata: { actingAs: 'organization', fromState: 'active', state: 'revoked', version: 3 },
      });
    });

    it('requires a reason to revoke', async () => {
      const accepted = await acceptedReview();

      const response = await as(actors.owner).post(
        `/api/auditor-assignments/${accepted.id}/revoke`,
        {
          reason: '   ',
        },
      );

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'Reason is required.' });
      expect((await as(actors.reviewer).get('/api/programmes/prog-water/review')).status).toBe(200);
    });

    it.each([
      ['the reviewer stepping down', actors.reviewer, 'reviewer'],
      ['an admin', actors.admin, 'admin'],
    ])('accepts a revocation by %s', async (_label, actor, actingAs) => {
      const accepted = await acceptedReview();

      const response = await as(actor).post(`/api/auditor-assignments/${accepted.id}/revoke`, {
        reason: 'Conflict of interest disclosed.',
      });

      expect(response.status).toBe(200);
      expect(memory.audit.at(-1)?.metadata).toMatchObject({ actingAs, state: 'revoked' });
    });

    it('lets the owner withdraw a request that was never accepted', async () => {
      const requested = await requestReview();

      const response = await as(actors.owner).post(
        `/api/auditor-assignments/${requested.id}/revoke`,
        { reason: 'Requested the wrong reviewer.' },
      );

      expect(response.body.assignment).toMatchObject({ state: 'revoked', version: 2 });
    });

    it('treats revoked and declined assignments as final', async () => {
      const accepted = await acceptedReview();
      await as(actors.owner).post(`/api/auditor-assignments/${accepted.id}/revoke`, {
        reason: 'Review complete.',
      });
      const auditCount = memory.audit.length;

      const reaccept = await as(actors.reviewer).post(
        `/api/auditor-assignments/${accepted.id}/accept`,
      );
      const revokeAgain = await as(actors.owner).post(
        `/api/auditor-assignments/${accepted.id}/revoke`,
        { reason: 'Again.' },
      );

      expect(reaccept.status).toBe(409);
      expect(reaccept.body.error).toBe('An assignment that is revoked cannot be accepted.');
      expect(revokeAgain.status).toBe(409);
      expect(memory.audit).toHaveLength(auditCount);

      const requested = await requestReview('prog-food');
      await as(actors.reviewer).post(`/api/auditor-assignments/${requested.id}/decline`);
      const acceptDeclined = await as(actors.reviewer).post(
        `/api/auditor-assignments/${requested.id}/accept`,
      );
      expect(acceptDeclined.status).toBe(409);
      expect(acceptDeclined.body.error).toBe('An assignment that is declined cannot be accepted.');
    });
  });

  describe('history', () => {
    it('appends a version and an audit event for every change and keeps earlier ones', async () => {
      const requested = await requestReview();
      const accepted = await as(actors.reviewer).post(
        `/api/auditor-assignments/${requested.id}/accept`,
        { expectedVersion: 1 },
      );
      const revoked = await as(actors.owner).post(
        `/api/auditor-assignments/${requested.id}/revoke`,
        { reason: 'Review complete.', expectedVersion: 2 },
      );

      const history = revoked.body.assignment.history as AuditorAssignmentVersion[];
      expect(
        history.map(({ version, state, changedBy }) => ({ version, state, changedBy })),
      ).toEqual([
        { version: 1, state: 'requested', changedBy: organization },
        { version: 2, state: 'active', changedBy: reviewer },
        { version: 3, state: 'revoked', changedBy: organization },
      ]);
      expect(history.slice(0, 1)).toEqual(requested.history);
      expect(history.slice(0, 2)).toEqual(accepted.body.assignment.history);
      const changedAt = history.map((version) => Date.parse(version.changedAt));
      expect(changedAt).toEqual([...changedAt].sort((left, right) => left - right));

      expect(
        memory.audit.map(({ action, actor, metadata }) => ({
          action,
          actor,
          version: metadata.version,
          occurredAt: typeof metadata.occurredAt,
        })),
      ).toEqual([
        {
          action: 'auditor_assignment_requested',
          actor: organization,
          version: 1,
          occurredAt: 'string',
        },
        {
          action: 'auditor_assignment_accepted',
          actor: reviewer,
          version: 2,
          occurredAt: 'string',
        },
        {
          action: 'auditor_assignment_revoked',
          actor: organization,
          version: 3,
          occurredAt: 'string',
        },
      ]);
    });

    it('rejects a stale expectedVersion without writing anything', async () => {
      const accepted = await acceptedReview();
      const auditCount = memory.audit.length;

      const response = await as(actors.owner).post(
        `/api/auditor-assignments/${accepted.id}/revoke`,
        { reason: 'Review complete.', expectedVersion: 1 },
      );

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        error: 'Assignment changed concurrently. Refresh and try again.',
      });
      expect(memory.assignments.get(accepted.id)?.history).toHaveLength(2);
      expect(memory.audit).toHaveLength(auditCount);
    });

    it('reports a conflict when another change claims the version first', async () => {
      const requested = await requestReview();
      vi.spyOn(memory.store, 'appendVersion').mockResolvedValueOnce(null);

      const response = await as(actors.reviewer).post(
        `/api/auditor-assignments/${requested.id}/accept`,
      );

      expect(response.status).toBe(409);
    });

    it.each([0, -1, 1.5, '2'])('rejects expectedVersion %j', async (expectedVersion) => {
      const requested = await requestReview();

      const response = await as(actors.reviewer).post(
        `/api/auditor-assignments/${requested.id}/accept`,
        { expectedVersion },
      );

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'expectedVersion must be a positive integer.' });
    });

    it('describes changes neutrally and makes no finding about the organization', async () => {
      const accepted = await acceptedReview();
      await as(actors.owner).post(`/api/auditor-assignments/${accepted.id}/revoke`, {
        reason: 'Review complete.',
      });

      const recorded = JSON.stringify(memory.audit);
      expect(recorded).not.toMatch(/fraud|guilty|misconduct/i);
    });
  });
});

describe('auditor assignment routes in the application', () => {
  const csrfToken = 'auditor-assignment-csrf-token';

  function signedIn(address: string) {
    vi.mocked(getSession).mockResolvedValueOnce({
      session: {
        sessionHash: 'session-hash',
        address,
        network: 'testnet',
        role: 'organization',
        activeOrganization: address,
        csrfTokenHash: createHash('sha256').update(csrfToken).digest('hex'),
        expiresAt: new Date(Date.now() + 60_000),
      },
      token: 't'.repeat(48),
      csrfToken,
    });
  }

  it.each([
    ['GET', '/api/auditor-assignments'],
    ['GET', '/api/auditor-assignments/assignment-1'],
    ['GET', '/api/programmes/prog-water/auditor-assignments'],
    ['GET', '/api/programmes/prog-water/review'],
    ['POST', '/api/programmes/prog-water/auditor-assignments'],
    ['POST', '/api/auditor-assignments/assignment-1/accept'],
    ['POST', '/api/auditor-assignments/assignment-1/decline'],
    ['POST', '/api/auditor-assignments/assignment-1/revoke'],
  ])('requires a session for %s %s', async (method, path) => {
    const response =
      method === 'GET'
        ? await request(app).get(path)
        : await request(app).post(path).set('Origin', origin).send({});

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'Session expired. Reconnect Freighter to continue.' });
  });

  it('rejects a write without an allowed Origin', async () => {
    signedIn(organization);

    const response = await request(app)
      .post('/api/programmes/prog-water/auditor-assignments')
      .send({ csrfToken, reviewerWallet: reviewer });

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: 'Cross-origin request rejected.' });
  });

  it('rejects a write without a valid CSRF token', async () => {
    signedIn(organization);

    const response = await request(app)
      .post('/api/programmes/prog-water/auditor-assignments')
      .set('Origin', origin)
      .send({ csrfToken: 'forged', reviewerWallet: reviewer });

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: 'CSRF check failed. Refresh the app and retry.' });
  });
});

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('auditor assignments in PostgreSQL', () => {
  const schema = 'aidtrace_auditor_test_' + randomBytes(6).toString('hex');
  const organizationWallet = Keypair.random().publicKey();
  const reviewerWallet = Keypair.random().publicKey();
  const memberWallet = Keypair.random().publicKey();
  const ownerActor: AssignmentActor = { address: organizationWallet, role: 'organization' };
  const reviewerActor: AssignmentActor = { address: reviewerWallet, role: 'donor' };
  let owner: Pool;
  let runtime: Pool;
  let maintenance: Pool;
  let store: AuditorAssignmentStore;
  let service: AuditorAssignmentService;

  async function auditFor(assignmentId: string) {
    const { rows } = await owner.query<{
      action: string;
      actor_wallet: string;
      subject_wallet: string;
      created_at: Date;
      metadata_json: Record<string, unknown>;
    }>(
      `SELECT action, actor_wallet, subject_wallet, created_at, metadata_json
       FROM audit_events
       WHERE metadata_json->>'assignmentId' = $1
       ORDER BY (metadata_json->>'version')::int`,
      [assignmentId],
    );
    return rows;
  }

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: process.env.TEST_DATABASE_URL_UNPOOLED });
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    await maintenance.query(`GRANT USAGE ON SCHEMA ${schema} TO aidtrace_runtime`);
    owner = new Pool({
      connectionString: process.env.TEST_DATABASE_URL_UNPOOLED,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    runtime = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
      max: 2,
    });
    await runMigrations(owner);
    // The public schema grants these through default privileges; this schema has none.
    await owner.query(
      `GRANT SELECT, INSERT
       ON users, programmes, organization_memberships, disbursement_batches
       TO aidtrace_runtime`,
    );
    for (const wallet of [organizationWallet, memberWallet]) {
      await owner.query('INSERT INTO users (wallet_address) VALUES ($1)', [wallet]);
    }
    await owner.query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, 'Relief Org', 'relief org')`,
      [organizationWallet],
    );
    await owner.query(
      `INSERT INTO organization_memberships (organization_wallet, member_wallet, granted_by)
       VALUES ($1, $2, $1)`,
      [organizationWallet, memberWallet],
    );
    await owner.query(
      `INSERT INTO programmes (id, organization_wallet, name)
       VALUES ('prog-water', $1, 'Clean water'), ('prog-food', $1, 'Food parcels'),
              ('prog-shelter', $1, 'Shelter')`,
      [organizationWallet],
    );
    await owner.query(
      `INSERT INTO disbursement_batches
         (id, organization_wallet, programme_id, reference, batch_date, network)
       VALUES ('batch-water', $1, 'prog-water', 'WATER-01', '2026-11-30', 'testnet'),
              ('batch-food', $1, 'prog-food', 'FOOD-01', '2026-11-29', 'testnet')`,
      [organizationWallet],
    );
    store = createPostgresAuditorAssignmentStore(runtime);
    service = createAuditorAssignmentService({ store });
  });

  afterAll(async () => {
    await runtime?.end();
    await owner?.end();
    await maintenance?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance?.end();
  });

  it('records the migration', async () => {
    const result = await owner.query(
      "SELECT 1 FROM schema_migrations WHERE version = '029_auditor_assignments'",
    );
    expect(result.rowCount).toBe(1);
  });

  it('stores each change as a new version with an audit event, scoped to one programme', async () => {
    const requested = await service.request(ownerActor, 'prog-water', {
      reviewerWallet,
      note: 'Quarterly review.',
    });
    expect(requested).toMatchObject({
      programmeId: 'prog-water',
      organizationWallet,
      reviewerWallet,
      requestedBy: organizationWallet,
      state: 'requested',
      version: 1,
    });
    await expect(service.reviewProgramme(reviewerActor, 'prog-water')).rejects.toMatchObject({
      status: 404,
    });

    const accepted = await service.decide(reviewerActor, requested.id, 'accept', {});
    const review = await service.reviewProgramme(reviewerActor, 'prog-water');
    expect(review.accessBasis).toBe('reviewer');
    expect(review.batches).toEqual([
      {
        id: 'batch-water',
        reference: 'WATER-01',
        batchDate: '2026-11-30',
        network: 'testnet',
        state: 'draft',
        createdAt: expect.any(String),
      },
    ]);
    await expect(service.reviewProgramme(reviewerActor, 'prog-food')).rejects.toMatchObject({
      status: 404,
    });

    const revoked = await service.decide(ownerActor, requested.id, 'revoke', {
      note: 'Review period ended.',
    });
    expect(
      revoked.history.map(({ version, state, changedBy }) => [version, state, changedBy]),
    ).toEqual([
      [1, 'requested', organizationWallet],
      [2, 'active', reviewerWallet],
      [3, 'revoked', organizationWallet],
    ]);
    expect(revoked.history.slice(0, 2)).toEqual(accepted.history);
    await expect(service.reviewProgramme(reviewerActor, 'prog-water')).rejects.toMatchObject({
      status: 404,
    });

    const events = await auditFor(requested.id);
    expect(events.map(({ action, actor_wallet }) => [action, actor_wallet])).toEqual([
      ['auditor_assignment_requested', organizationWallet],
      ['auditor_assignment_accepted', reviewerWallet],
      ['auditor_assignment_revoked', organizationWallet],
    ]);
    for (const event of events) {
      expect(event.subject_wallet).toBe(reviewerWallet);
      expect(event.created_at).toBeInstanceOf(Date);
    }
    expect(events[2]!.metadata_json).toMatchObject({
      fromState: 'active',
      state: 'revoked',
      note: 'Review period ended.',
    });
  });

  it('allows one open assignment per reviewer and programme, and one writer per version', async () => {
    const requested = await service.request(ownerActor, 'prog-food', { reviewerWallet });
    await expect(
      service.request(ownerActor, 'prog-food', { reviewerWallet }),
    ).rejects.toMatchObject({ status: 409 });

    const audit: AssignmentAuditEvent = {
      action: 'auditor_assignment_accepted',
      actor: reviewerWallet,
      subject: reviewerWallet,
      summary: 'Accepted.',
      metadata: { assignmentId: requested.id, version: 2 },
    };
    const next = { version: 2, state: 'active' as const, changedBy: reviewerWallet, note: null };
    await expect(store.appendVersion(requested.id, next, audit)).resolves.toMatchObject({
      version: 2,
    });
    await expect(store.appendVersion(requested.id, next, audit)).resolves.toBeNull();
    expect(await auditFor(requested.id)).toHaveLength(2);
  });

  it('rejects an organization member as reviewer', async () => {
    await expect(
      service.request(ownerActor, 'prog-shelter', { reviewerWallet: memberWallet }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('gives the application role read and append access only', async () => {
    const requested = await service.request(ownerActor, 'prog-shelter', { reviewerWallet });
    for (const statement of [
      'UPDATE auditor_assignments SET requested_by = reviewer_wallet WHERE id = $1',
      'DELETE FROM auditor_assignments WHERE id = $1',
      "UPDATE auditor_assignment_versions SET state = 'active' WHERE assignment_id = $1",
      'DELETE FROM auditor_assignment_versions WHERE assignment_id = $1',
    ]) {
      await expect(runtime.query(statement, [requested.id])).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('keeps history append-only even for the table owner', async () => {
    const [assignment] = await store.listForProgramme('prog-shelter');
    for (const statement of [
      "UPDATE auditor_assignment_versions SET note = 'Rewritten.' WHERE assignment_id = $1",
      'DELETE FROM auditor_assignment_versions WHERE assignment_id = $1',
      'DELETE FROM auditor_assignments WHERE id = $1',
    ]) {
      await expect(owner.query(statement, [assignment!.id])).rejects.toMatchObject({
        code: '23001',
        message: 'Auditor assignment history is append-only.',
      });
    }
  });

  it('only allows the request to be version 1', async () => {
    const [assignment] = await store.listForProgramme('prog-shelter');
    await expect(
      owner.query(
        `INSERT INTO auditor_assignment_versions (assignment_id, version, state, changed_by)
         VALUES ($1, 5, 'requested', $2)`,
        [assignment!.id, organizationWallet],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
