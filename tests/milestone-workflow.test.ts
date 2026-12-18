import { createHash, randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import express from 'express';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../scripts/migrate.js';
import { app, errorHandler } from '../server/app.js';
import {
  MILESTONE_STATES,
  MILESTONE_TRANSITIONS,
  capacityDenial,
  createMilestoneService,
  createMilestonesRouter,
  createPostgresMilestoneStore,
  deliveryClaimStatus,
  evaluateMilestoneTransition,
  findMilestoneTransition,
  type Milestone,
  type MilestoneActor,
  type MilestoneAuditEvent,
  type MilestoneState,
  type MilestoneStore,
} from '../server/milestones.js';
import { installFakeStorage, type FakeStorage } from './helpers/fake-storage.js';

const origin = 'http://localhost:5173';

// The full table, written out so any change to the workflow has to change this test too.
const expectedTransitions: [MilestoneState, MilestoneState, 'organization' | 'reviewer'][] = [
  ['planned', 'in-progress', 'organization'],
  ['planned', 'cancelled', 'organization'],
  ['in-progress', 'reported', 'organization'],
  ['in-progress', 'cancelled', 'organization'],
  ['reported', 'in-progress', 'organization'],
  ['reported', 'under-review', 'reviewer'],
  ['under-review', 'verified', 'reviewer'],
  ['under-review', 'rejected', 'reviewer'],
  ['rejected', 'in-progress', 'organization'],
];

function wallet(): string {
  return Keypair.random().publicKey();
}

function milestoneIn(
  state: MilestoneState,
  overrides: Partial<Milestone> & { organizationWallet: string; createdBy: string },
): Milestone {
  const at = '2026-12-01T10:00:00.000Z';
  return {
    id: 'a'.repeat(32),
    title: 'Water point repaired',
    description: '',
    asset: 'XLM',
    state,
    createdAt: at,
    updatedAt: at,
    stateChanges: [
      {
        sequence: 1,
        fromState: null,
        toState: 'planned',
        actor: overrides.createdBy,
        capacity: 'organization',
        note: null,
        changedAt: at,
      },
    ],
    fundingHistory: [
      {
        version: 1,
        actor: overrides.createdBy,
        amendedAt: at,
        reason: 'Initial commitment',
        changedFields: {
          committedAmount: 1_000_000_000,
          approvedAmount: 0,
          allocatedAmount: 0,
          disbursedAmount: 0,
        },
      },
    ],
    ...overrides,
  };
}

describe('milestone transition table', () => {
  it('allows exactly the listed transitions and nothing else', () => {
    expect(MILESTONE_TRANSITIONS.map((entry) => [entry.from, entry.to, entry.capacity])).toEqual(
      expectedTransitions,
    );

    for (const from of MILESTONE_STATES) {
      for (const to of MILESTONE_STATES) {
        const expected = expectedTransitions.find(([a, b]) => a === from && b === to);
        expect(findMilestoneTransition(from, to)?.capacity, `${from} -> ${to}`).toBe(expected?.[2]);
      }
    }
  });

  it('treats verified and cancelled as final states', () => {
    for (const state of ['verified', 'cancelled'] as const) {
      expect(MILESTONE_TRANSITIONS.filter((entry) => entry.from === state)).toEqual([]);
    }
  });

  it('rejects every unlisted transition with 409, even for a fully permitted reviewer', () => {
    const organization = wallet();
    const reviewer: MilestoneActor = { address: wallet(), role: 'admin', activeOrganization: null };
    for (const from of MILESTONE_STATES) {
      const milestone = milestoneIn(from, {
        organizationWallet: organization,
        createdBy: organization,
      });
      for (const to of MILESTONE_STATES) {
        if (findMilestoneTransition(from, to)) continue;
        const decision = evaluateMilestoneTransition(milestone, reviewer, { to }, false);
        expect(decision, `${from} -> ${to}`).toMatchObject({ ok: false, status: 409 });
      }
    }
  });

  it('never presents reported completion as independent verification', () => {
    expect(deliveryClaimStatus('reported')).toBe('reported-unverified');
    expect(deliveryClaimStatus('under-review')).toBe('under-independent-review');
    expect(deliveryClaimStatus('verified')).toBe('independently-verified');
    expect(deliveryClaimStatus('rejected')).toBe('rejected-on-review');
    for (const state of ['planned', 'in-progress', 'cancelled'] as const) {
      expect(deliveryClaimStatus(state)).toBe('not-reported');
    }
  });
});

describe('milestone permissions', () => {
  const organization = wallet();
  const organizationActor: MilestoneActor = {
    address: organization,
    role: 'organization',
    activeOrganization: organization,
  };
  const reviewer: MilestoneActor = { address: wallet(), role: 'admin', activeOrganization: null };
  const reported = milestoneIn('reported', {
    organizationWallet: organization,
    createdBy: organization,
  });

  it('lets the owning organization act in the organization capacity only', () => {
    expect(capacityDenial(reported, organizationActor, 'organization', false)).toBeNull();
    expect(capacityDenial(reported, organizationActor, 'reviewer', false)).toMatch(
      /independent reviewer/,
    );
    expect(
      evaluateMilestoneTransition(reported, organizationActor, { to: 'under-review' }, false),
    ).toMatchObject({ ok: false, status: 403 });
  });

  it('requires reviewers to be independent of the organization and of this milestone', () => {
    expect(capacityDenial(reported, reviewer, 'reviewer', false)).toBeNull();
    // A member of the organization is not independent, even with the admin role.
    expect(capacityDenial(reported, reviewer, 'reviewer', true)).toMatch(/independent/);
    // The organization's own wallet with an admin role is not independent.
    expect(
      capacityDenial(
        reported,
        { address: organization, role: 'admin', activeOrganization: null },
        'reviewer',
        false,
      ),
    ).toMatch(/independent/);
    // An admin who reported the work cannot review it.
    const reportedByAdmin = milestoneIn('reported', {
      organizationWallet: organization,
      createdBy: organization,
      stateChanges: [
        ...reported.stateChanges,
        {
          sequence: 2,
          fromState: 'planned',
          toState: 'in-progress',
          actor: organization,
          capacity: 'organization',
          note: null,
          changedAt: '2026-12-01T11:00:00.000Z',
        },
        {
          sequence: 3,
          fromState: 'in-progress',
          toState: 'reported',
          actor: reviewer.address,
          capacity: 'organization',
          note: null,
          changedAt: '2026-12-01T12:00:00.000Z',
        },
      ],
    });
    expect(capacityDenial(reportedByAdmin, reviewer, 'reviewer', false)).toMatch(
      /cannot review a milestone they created, changed or reported/,
    );
  });

  it('hides milestones from wallets outside the organization', () => {
    const outsider: MilestoneActor = {
      address: wallet(),
      role: 'organization',
      activeOrganization: wallet(),
    };
    expect(
      evaluateMilestoneTransition(
        reported,
        outsider,
        { to: 'in-progress', note: 'Withdraw' },
        false,
      ),
    ).toMatchObject({ ok: false, status: 404 });
  });
});

// In-memory store with the same contract as the Postgres store: appends inside `update` are kept
// only when the work finishes, and sequences must be contiguous.
function createMemoryStore() {
  const milestones = new Map<string, Milestone>();
  const audit: MilestoneAuditEvent[] = [];
  const members = new Set<string>();
  const store: MilestoneStore = {
    async create(milestone, initialChange, initialFunding, event) {
      milestones.set(milestone.id, {
        ...milestone,
        state: initialChange.toState,
        updatedAt: milestone.createdAt,
        stateChanges: [initialChange],
        fundingHistory: [initialFunding],
      });
      audit.push(event);
    },
    async find(id) {
      return milestones.get(id) ?? null;
    },
    async list(organizationWallet, limit) {
      return [...milestones.values()]
        .filter((entry) => !organizationWallet || entry.organizationWallet === organizationWallet)
        .reverse()
        .slice(0, limit);
    },
    async isOrganizationMember(organizationWallet, member) {
      return members.has(organizationWallet + '|' + member);
    },
    async update(id, work) {
      const original = milestones.get(id);
      if (!original) return null;
      let next = original;
      const pending: MilestoneAuditEvent[] = [];
      const result = await work(original, {
        async appendStateChange(change) {
          if (change.sequence !== next.stateChanges.length + 1) throw new Error('sequence gap');
          next = {
            ...next,
            state: change.toState,
            updatedAt: change.changedAt,
            stateChanges: [...next.stateChanges, change],
          };
        },
        async appendFundingAmendment(amendment) {
          if (amendment.version !== next.fundingHistory.length + 1) throw new Error('version gap');
          next = {
            ...next,
            updatedAt: amendment.amendedAt,
            fundingHistory: [...next.fundingHistory, amendment],
          };
        },
        async appendAudit(event) {
          pending.push(event);
        },
      });
      milestones.set(id, next);
      audit.push(...pending);
      return result;
    },
  };
  return { store, audit, members };
}

type Session = { address: string; cookie: string; csrfToken: string };

async function login(storage: FakeStorage, role: string): Promise<Session> {
  const keypair = Keypair.random();
  const address = keypair.publicKey();
  storage.setRole(address, role);
  const challenge = await request(app)
    .post('/api/auth/challenge')
    .set('Origin', origin)
    .send({ address, network: 'testnet' });
  expect(challenge.status).toBe(200);
  const digest = createHash('sha256')
    .update('Stellar Signed Message:\n')
    .update(challenge.body.message as string)
    .digest();
  const signature = Buffer.from(keypair.sign(digest)).toString('base64');
  const verified = await request(app)
    .post('/api/auth/verify')
    .set('Origin', origin)
    .send({ challengeId: challenge.body.challengeId, address, network: 'testnet', signature });
  expect(verified.status).toBe(200);
  const token = /aidtrace_session=([^;]+)/.exec(String(verified.headers['set-cookie']))![1];
  return {
    address,
    cookie: 'aidtrace_session=' + token,
    csrfToken: verified.body.session.csrfToken as string,
  };
}

describe('milestone workflow API', () => {
  let storage: FakeStorage;
  let memory: ReturnType<typeof createMemoryStore>;
  let api: express.Express;
  let organization: Session;
  let otherOrganization: Session;
  let reviewer: Session;
  let memberAdmin: Session;
  let donor: Session;
  let clock: number;

  beforeAll(async () => {
    storage = installFakeStorage();
    organization = await login(storage, 'organization');
    otherOrganization = await login(storage, 'organization');
    reviewer = await login(storage, 'admin');
    memberAdmin = await login(storage, 'admin');
    donor = await login(storage, 'donor');
  });
  afterAll(() => storage.restore());

  beforeEach(() => {
    memory = createMemoryStore();
    memory.members.add(organization.address + '|' + memberAdmin.address);
    clock = Date.UTC(2026, 11, 1, 10, 0, 0);
    const service = createMilestoneService({
      store: memory.store,
      now: () => new Date((clock += 60_000)),
    });
    api = express();
    api.use(express.json());
    api.use(createMilestonesRouter(service));
    api.use(errorHandler);
  });

  function post(session: Session, path: string, body: Record<string, unknown> = {}) {
    return request(api)
      .post(path)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, ...body });
  }

  async function createMilestone(body: Record<string, unknown> = {}): Promise<string> {
    const created = await post(organization, '/api/milestones', {
      title: 'Clinic water point repaired',
      description: 'Borehole pump replaced and tested.',
      asset: 'USDC',
      committedAmount: '1500',
      ...body,
    });
    expect(created.status).toBe(201);
    return created.body.milestone.id as string;
  }

  function transition(session: Session, id: string, to: string, note?: string) {
    return post(session, `/api/milestones/${id}/transitions`, note ? { to, note } : { to });
  }

  it('walks the full lifecycle, recording actor, time and state change at every step', async () => {
    const id = await createMilestone();
    const steps: [Session, MilestoneState, string?][] = [
      [organization, 'in-progress'],
      [organization, 'reported', 'Pump replaced; photos attached to field report.'],
      [reviewer, 'under-review'],
      [reviewer, 'verified', 'Site visit confirmed flow.'],
    ];
    for (const [session, to, note] of steps) {
      const response = await transition(session, id, to, note);
      expect(response.status, `${to}: ${JSON.stringify(response.body)}`).toBe(200);
      expect(response.body.milestone.state).toBe(to);
    }

    const final = await request(api).get(`/api/milestones/${id}`).set('Cookie', reviewer.cookie);
    expect(final.status).toBe(200);
    const history = final.body.milestone.stateHistory;
    expect(
      history.map((entry: { fromState: string | null; toState: string }) => [
        entry.fromState,
        entry.toState,
      ]),
    ).toEqual([
      [null, 'planned'],
      ['planned', 'in-progress'],
      ['in-progress', 'reported'],
      ['reported', 'under-review'],
      ['under-review', 'verified'],
    ]);
    expect(history.map((entry: { actor: string }) => entry.actor)).toEqual([
      organization.address,
      organization.address,
      organization.address,
      reviewer.address,
      reviewer.address,
    ]);
    expect(history.map((entry: { capacity: string }) => entry.capacity)).toEqual([
      'organization',
      'organization',
      'organization',
      'reviewer',
      'reviewer',
    ]);
    expect(history.map((entry: { sequence: number }) => entry.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(history.map((entry: { changedAt: string }) => entry.changedAt)).toEqual([
      '2026-12-01T10:01:00.000Z',
      '2026-12-01T10:02:00.000Z',
      '2026-12-01T10:03:00.000Z',
      '2026-12-01T10:04:00.000Z',
      '2026-12-01T10:05:00.000Z',
    ]);
    expect(final.body.milestone.delivery).toMatchObject({
      status: 'independently-verified',
      independentlyVerified: true,
      latestReport: { by: organization.address, at: '2026-12-01T10:03:00.000Z' },
      review: { outcome: 'verified', by: reviewer.address, at: '2026-12-01T10:05:00.000Z' },
    });
    expect(final.body.milestone.allowedTransitions).toEqual([]);

    expect(
      memory.audit.map((event) => [
        event.action,
        event.actor,
        event.occurredAt,
        event.metadata.toState,
      ]),
    ).toEqual([
      ['milestone_created', organization.address, '2026-12-01T10:01:00.000Z', 'planned'],
      ['milestone_state_changed', organization.address, '2026-12-01T10:02:00.000Z', 'in-progress'],
      ['milestone_state_changed', organization.address, '2026-12-01T10:03:00.000Z', 'reported'],
      ['milestone_state_changed', reviewer.address, '2026-12-01T10:04:00.000Z', 'under-review'],
      ['milestone_state_changed', reviewer.address, '2026-12-01T10:05:00.000Z', 'verified'],
    ]);
    expect(memory.audit.every((event) => event.milestoneId === id)).toBe(true);
  });

  it('keeps a reported completion distinct from independent verification', async () => {
    const id = await createMilestone();
    await transition(organization, id, 'in-progress');
    const reported = await transition(organization, id, 'reported', 'Work finished on site.');
    expect(reported.status).toBe(200);
    expect(reported.body.milestone.delivery).toEqual({
      status: 'reported-unverified',
      independentlyVerified: false,
      latestReport: {
        by: organization.address,
        at: '2026-12-01T10:03:00.000Z',
        note: 'Work finished on site.',
      },
      review: null,
    });

    // The organization cannot confirm its own report.
    const selfReview = await transition(organization, id, 'under-review');
    expect(selfReview.status).toBe(403);
    const skipReview = await transition(reviewer, id, 'verified');
    expect(skipReview.status).toBe(409);
  });

  it('returns 409 for transitions outside the table and appends nothing', async () => {
    const id = await createMilestone();
    const auditBefore = memory.audit.length;

    for (const to of ['verified', 'reported', 'under-review', 'rejected', 'planned']) {
      const response = await transition(organization, id, to);
      expect(response.status, to).toBe(409);
      expect(response.body.error).toMatch(/cannot move from planned/);
    }
    const unknown = await transition(organization, id, 'done');
    expect(unknown.status).toBe(400);

    const unchanged = await request(api)
      .get(`/api/milestones/${id}`)
      .set('Cookie', organization.cookie);
    expect(unchanged.body.milestone.state).toBe('planned');
    expect(unchanged.body.milestone.stateHistory).toHaveLength(1);
    expect(memory.audit).toHaveLength(auditBefore);
  });

  it('rejects any change once a milestone reaches a final state', async () => {
    const id = await createMilestone();
    const cancelled = await transition(organization, id, 'cancelled', 'Programme closed early.');
    expect(cancelled.status).toBe(200);
    for (const to of ['planned', 'in-progress', 'reported']) {
      const response = await transition(organization, id, to, 'Trying to reopen it.');
      expect(response.status).toBe(409);
      expect(response.body.error).toMatch(/final/);
    }
  });

  it('enforces permissions on every route', async () => {
    const id = await createMilestone();
    await transition(organization, id, 'in-progress');
    await transition(organization, id, 'reported');

    // No session, no CSRF token.
    expect((await request(api).get('/api/milestones')).status).toBe(401);
    const noCsrf = await request(api)
      .post(`/api/milestones/${id}/transitions`)
      .set('Origin', origin)
      .set('Cookie', reviewer.cookie)
      .send({ to: 'under-review' });
    expect(noCsrf.status).toBe(403);

    // Wallets outside the organization cannot see or move it.
    expect(
      (await request(api).get(`/api/milestones/${id}`).set('Cookie', otherOrganization.cookie))
        .status,
    ).toBe(404);
    expect((await transition(otherOrganization, id, 'in-progress', 'Withdraw it')).status).toBe(
      404,
    );
    expect((await transition(donor, id, 'under-review')).status).toBe(404);
    expect((await post(donor, '/api/milestones', { title: 'x', asset: 'XLM' })).status).toBe(403);
    expect((await request(api).get('/api/milestones').set('Cookie', donor.cookie)).status).toBe(
      403,
    );

    // An admin who is a member of the organization is not an independent reviewer.
    const memberReview = await transition(memberAdmin, id, 'under-review');
    expect(memberReview.status).toBe(403);
    expect(memberReview.body.error).toMatch(/independent/);

    const review = await transition(reviewer, id, 'under-review');
    expect(review.status).toBe(200);

    const rejectWithoutNote = await transition(reviewer, id, 'rejected');
    expect(rejectWithoutNote.status).toBe(400);
    const rejected = await transition(reviewer, id, 'rejected', 'No evidence of pump testing.');
    expect(rejected.status).toBe(200);
    expect(rejected.body.milestone.delivery).toMatchObject({
      status: 'rejected-on-review',
      independentlyVerified: false,
      review: { outcome: 'rejected', by: reviewer.address },
    });

    // After rework, the organization reports again and a reviewer decides again.
    expect((await transition(organization, id, 'in-progress')).status).toBe(200);
    expect((await transition(organization, id, 'reported', 'Pump tested.')).status).toBe(200);
    expect((await transition(reviewer, id, 'under-review')).status).toBe(200);
    const verified = await transition(reviewer, id, 'verified');
    expect(verified.status).toBe(200);
    // planned, in-progress, reported, under-review, rejected, in-progress, reported,
    // under-review, verified: earlier entries, including the rejection, are all retained.
    expect(
      verified.body.milestone.stateHistory.map((entry: { toState: string }) => entry.toState),
    ).toEqual([
      'planned',
      'in-progress',
      'reported',
      'under-review',
      'rejected',
      'in-progress',
      'reported',
      'under-review',
      'verified',
    ]);
  });

  it('lists milestones only for the active organization, or every one for admins', async () => {
    await createMilestone();
    const mine = await request(api).get('/api/milestones').set('Cookie', organization.cookie);
    expect(mine.status).toBe(200);
    expect(mine.body.milestones).toHaveLength(1);
    const theirs = await request(api)
      .get('/api/milestones')
      .set('Cookie', otherOrganization.cookie);
    expect(theirs.body.milestones).toHaveLength(0);
    const forbidden = await request(api)
      .get('/api/milestones')
      .query({ organization: organization.address })
      .set('Cookie', otherOrganization.cookie);
    expect(forbidden.status).toBe(403);
    const admin = await request(api).get('/api/milestones').set('Cookie', reviewer.cookie);
    expect(admin.body.milestones).toHaveLength(1);
  });

  it('keeps committed, approved, allocated and disbursed amounts separate and append-only', async () => {
    const early = await post(organization, '/api/milestones', {
      title: 'Seed distribution',
      asset: 'USDC',
      committedAmount: '1500',
      approvedAmount: '1500',
    });
    expect(early.status).toBe(400);
    expect(early.body.error).toMatch(/funding amendment/);

    const id = await createMilestone();
    const amend = (session: Session, changes: Record<string, string>, reason: string) =>
      post(session, `/api/milestones/${id}/funding-amendments`, { changes, reason });

    // Approval belongs to the independent reviewer, not the organization.
    expect((await amend(organization, { approvedAmount: '1200' }, 'Self-approval')).status).toBe(
      403,
    );
    expect((await amend(memberAdmin, { approvedAmount: '1200' }, 'Member approval')).status).toBe(
      403,
    );
    const approved = await amend(reviewer, { approvedAmount: '1200' }, 'Board approved 1200');
    expect(approved.status).toBe(201);

    const allocated = await amend(
      organization,
      { allocatedAmount: '1000', disbursedAmount: '400.5' },
      'First tranche allocated and sent',
    );
    expect(allocated.status).toBe(201);

    const corrected = await amend(organization, { committedAmount: '1450' }, 'Corrected pledge');
    expect(corrected.status).toBe(201);

    const noChange = await amend(organization, { committedAmount: '1450' }, 'Same figure again');
    expect(noChange.status).toBe(409);
    expect((await amend(organization, { spentAmount: '1' }, 'Unknown field')).status).toBe(400);
    expect((await amend(organization, { allocatedAmount: '-1' }, 'Negative')).status).toBe(400);
    expect((await amend(organization, { allocatedAmount: '5' }, '')).status).toBe(400);

    const milestone = corrected.body.milestone;
    expect(milestone.funding).toEqual({
      version: 4,
      committedAmount: '1450',
      approvedAmount: '1200',
      allocatedAmount: '1000',
      disbursedAmount: '400.5',
    });
    expect(milestone.fundingHistory).toEqual([
      {
        version: 1,
        actor: organization.address,
        amendedAt: '2026-12-01T10:01:00.000Z',
        reason: 'Initial commitment',
        changedFields: {
          committedAmount: '1500',
          approvedAmount: '0',
          allocatedAmount: '0',
          disbursedAmount: '0',
        },
      },
      {
        version: 2,
        actor: reviewer.address,
        amendedAt: '2026-12-01T10:02:00.000Z',
        reason: 'Board approved 1200',
        changedFields: { approvedAmount: '1200' },
      },
      {
        version: 3,
        actor: organization.address,
        amendedAt: '2026-12-01T10:03:00.000Z',
        reason: 'First tranche allocated and sent',
        changedFields: { allocatedAmount: '1000', disbursedAmount: '400.5' },
      },
      {
        version: 4,
        actor: organization.address,
        amendedAt: '2026-12-01T10:04:00.000Z',
        reason: 'Corrected pledge',
        changedFields: { committedAmount: '1450' },
      },
    ]);
    // Funding changes do not move the delivery state.
    expect(milestone.state).toBe('planned');
    expect(
      memory.audit
        .filter((event) => event.action === 'milestone_funding_amended')
        .map((event) => [event.actor, event.metadata.version, event.metadata.changedFields]),
    ).toEqual([
      [reviewer.address, 2, { approvedAmount: '1200' }],
      [organization.address, 3, { allocatedAmount: '1000', disbursedAmount: '400.5' }],
      [organization.address, 4, { committedAmount: '1450' }],
    ]);
  });

  it('does not let a reviewer who acted for the organization review the same milestone', async () => {
    const id = await createMilestone();
    // The admin corrects the commitment for the organization, which makes it a party to the work.
    expect(
      (
        await post(reviewer, `/api/milestones/${id}/funding-amendments`, {
          changes: { committedAmount: '1600' },
          reason: 'Recorded for the organization',
        })
      ).status,
    ).toBe(201);
    await transition(organization, id, 'in-progress');
    await transition(organization, id, 'reported');
    const review = await transition(reviewer, id, 'under-review');
    expect(review.status).toBe(403);
    expect(review.body.error).toMatch(/created, changed or reported/);
  });
});

describe('milestone routes in the application', () => {
  it('are mounted behind session authentication', async () => {
    expect((await request(app).get('/api/milestones')).status).toBe(401);
    const id = 'b'.repeat(32);
    for (const path of [
      '/api/milestones',
      `/api/milestones/${id}/transitions`,
      `/api/milestones/${id}/funding-amendments`,
    ]) {
      const response = await request(app).post(path).set('Origin', origin).send({});
      expect(response.status, path).toBe(401);
    }
  });
});

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('milestone workflow in PostgreSQL', () => {
  const schema = 'aidtrace_milestones_test_' + randomBytes(6).toString('hex');
  const organization = wallet();
  const reviewer = wallet();
  let owner: Pool;
  let runtime: Pool;
  let maintenance: Pool;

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
      max: 1,
    });
    await runMigrations(owner);
    for (const address of [organization, reviewer]) {
      await owner.query('INSERT INTO users (wallet_address) VALUES ($1)', [address]);
    }
    await owner.query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, 'Relief Org', 'relief org')`,
      [organization],
    );
    // Migrations 005 and 028 grant the runtime role its audit and milestone privileges; the
    // reviewer-independence check also reads memberships, which the base schema leaves to setup.
    await owner.query('GRANT SELECT ON organization_memberships TO aidtrace_runtime');
  });

  afterAll(async () => {
    await runtime?.end();
    await owner?.end();
    await maintenance?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance?.end();
  });

  it('persists transitions, funding amendments and audit events, and keeps history append-only', async () => {
    let tick = Date.UTC(2026, 11, 2, 9, 0, 0);
    const service = createMilestoneService({
      store: createPostgresMilestoneStore(runtime),
      now: () => new Date((tick += 60_000)),
    });
    const org: MilestoneActor = {
      address: organization,
      role: 'organization',
      activeOrganization: organization,
    };
    const independent: MilestoneActor = {
      address: reviewer,
      role: 'admin',
      activeOrganization: null,
    };

    const created = await service.create(org, {
      title: 'Latrines built',
      asset: 'XLM',
      committedAmount: '250',
    });
    expect(created.ok).toBe(true);
    const id = (created as { value: Milestone }).value.id;

    expect(await service.transition(org, id, { to: 'in-progress' })).toMatchObject({ ok: true });
    expect(await service.transition(org, id, { to: 'verified' })).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(await service.transition(org, id, { to: 'reported' })).toMatchObject({ ok: true });
    expect(await service.transition(org, id, { to: 'under-review' })).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await service.transition(independent, id, { to: 'under-review' })).toMatchObject({
      ok: true,
    });
    expect(
      await service.amendFunding(independent, id, {
        changes: { approvedAmount: '200' },
        reason: 'Approved by panel',
      }),
    ).toMatchObject({ ok: true });
    const verified = await service.transition(independent, id, { to: 'verified' });
    expect(verified.ok).toBe(true);
    const milestone = (verified as { value: Milestone }).value;
    expect(milestone.state).toBe('verified');
    expect(milestone.stateChanges.map((change) => change.toState)).toEqual([
      'planned',
      'in-progress',
      'reported',
      'under-review',
      'verified',
    ]);
    expect(milestone.fundingHistory.map((amendment) => amendment.changedFields)).toEqual([
      { committedAmount: 2_500_000_000, approvedAmount: 0, allocatedAmount: 0, disbursedAmount: 0 },
      { approvedAmount: 2_000_000_000 },
    ]);

    const audit = await owner.query<{ action: string; actor_wallet: string }>(
      `SELECT action, actor_wallet FROM audit_events
       WHERE metadata_json->>'milestoneId' = $1 ORDER BY created_at, id`,
      [id],
    );
    expect(audit.rows.map((row) => [row.action, row.actor_wallet])).toEqual([
      ['milestone_created', organization],
      ['milestone_state_changed', organization],
      ['milestone_state_changed', organization],
      ['milestone_state_changed', reviewer],
      ['milestone_funding_amended', reviewer],
      ['milestone_state_changed', reviewer],
    ]);

    // The runtime role can only append history; it cannot rewrite or remove it.
    for (const statement of [
      `UPDATE milestone_state_changes SET actor_wallet = actor_wallet WHERE milestone_id = $1`,
      `DELETE FROM milestone_state_changes WHERE milestone_id = $1`,
      `UPDATE milestone_funding_amendments SET reason = 'changed' WHERE milestone_id = $1`,
      `DELETE FROM milestone_funding_amendments WHERE milestone_id = $1`,
      `UPDATE milestones SET title = 'changed' WHERE id = $1`,
      `DELETE FROM milestones WHERE id = $1`,
    ]) {
      await expect(runtime.query(statement, [id]), statement).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('rejects inconsistent history rows at the database', async () => {
    const id = 'c'.repeat(32);
    await owner.query(
      `INSERT INTO milestones (id, organization_wallet, title, asset_code, created_by)
       VALUES ($1, $2, 'Boundary checks', 'XLM', $2)`,
      [id, organization],
    );
    const insertChange = (sequence: number, from: string | null, to: string) =>
      owner.query(
        `INSERT INTO milestone_state_changes
           (id, milestone_id, sequence, from_state, to_state, actor_wallet, actor_capacity, changed_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'organization', NOW())`,
        [randomBytes(16).toString('hex'), id, sequence, from, to, organization],
      );
    await insertChange(1, null, 'planned');
    await expect(insertChange(1, 'planned', 'in-progress')).rejects.toMatchObject({
      code: '23505',
    });
    await expect(insertChange(2, 'planned', 'planned')).rejects.toMatchObject({ code: '23514' });
    await expect(insertChange(2, null, 'in-progress')).rejects.toMatchObject({ code: '23514' });
    await expect(
      owner.query(
        `INSERT INTO milestone_funding_amendments
           (id, milestone_id, version, actor_wallet, reason, committed_stroops, amended_at)
         VALUES ($1, $2, 1, $3, 'Partial initial version', 10, NOW())`,
        [randomBytes(16).toString('hex'), id, organization],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
