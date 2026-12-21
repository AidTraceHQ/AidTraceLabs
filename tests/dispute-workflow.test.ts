import express, { type Request, type Response } from 'express';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createMemoryDisputeStore,
  createDisputeRouter,
  createDisputeService,
  type DisputeActor,
  type DisputeMemoryStore,
  type DisputeStore,
} from '../server/disputes.js';

const organization = Keypair.random().publicKey();
const otherOrganization = Keypair.random().publicKey();
const opener = Keypair.random().publicKey();
const reviewer = Keypair.random().publicKey();
const secondReviewer = Keypair.random().publicKey();
const member = Keypair.random().publicKey();
const admin = Keypair.random().publicKey();
const outsider = Keypair.random().publicKey();

const actors = {
  owner: { address: organization, role: 'organization' },
  otherOwner: { address: otherOrganization, role: 'organization' },
  opener: { address: opener, role: 'donor' },
  reviewer: { address: reviewer, role: 'donor' },
  secondReviewer: { address: secondReviewer, role: 'donor' },
  member: { address: member, role: 'donor' },
  admin: { address: admin, role: 'admin' },
  outsider: { address: outsider, role: 'donor' },
} satisfies Record<string, DisputeActor>;

function dispute(
  overrides: Partial<{
    id: string;
    aidRecordId: string;
    claimType: 'payment' | 'delivery' | 'evidence';
    openedBy: string;
    reason: string;
    organizationWallet: string;
    state: import('../server/disputes.js').DisputeState;
    version: number;
  }> = {},
): import('../server/disputes.js').Dispute {
  const state = overrides.state ?? 'open';
  const version = overrides.version ?? (state === 'open' ? 1 : 2);
  const base: import('../server/disputes.js').Dispute = {
    id: overrides.id ?? 'dispute-1',
    aidRecordId: overrides.aidRecordId ?? 'record-water',
    claimType: overrides.claimType ?? 'payment',
    openedBy: overrides.openedBy ?? opener,
    reason: 'The amount does not match the receipt.',
    organizationWallet: overrides.organizationWallet ?? organization,
    state,
    stateNote: null,
    stateChangedBy: state === 'open' ? null : reviewer,
    stateChangedAt: state === 'open' ? null : '2026-12-01T00:01:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: state === 'open' ? '2026-12-01T00:00:00.000Z' : '2026-12-01T00:01:00.000Z',
    version,
    history:
      state === 'open'
        ? [
            {
              version: 1,
              state: 'open',
              stateNote: null,
              changedBy: opener,
              changedAt: '2026-12-01T00:00:00.000Z',
            },
          ]
        : [
            {
              version: 1,
              state: 'open',
              stateNote: null,
              changedBy: opener,
              changedAt: '2026-12-01T00:00:00.000Z',
            },
            {
              version: 2,
              state,
              stateNote: null,
              changedBy: reviewer,
              changedAt: '2026-12-01T00:01:00.000Z',
            },
          ],
  };
  return { ...base, ...overrides };
}

function createApp(store: DisputeStore, clock: () => Date) {
  let sequence = 0;
  const service = createDisputeService({
    store,
    now: clock,
    generateId: () => `dispute-${++sequence}`,
  });
  const headerAuthenticate = async (
    requestObject: Request,
    response: Response,
  ): Promise<DisputeActor | null> => {
    const address = requestObject.header('x-test-wallet');
    if (!address) {
      response.status(401).json({ error: 'Session expired. Reconnect Freighter to continue.' });
      return null;
    }
    return { address, role: requestObject.header('x-test-role') ?? 'donor' };
  };
  return express()
    .use(express.json())
    .use(createDisputeRouter({ service, authenticate: headerAuthenticate }));
}

function as(actor: DisputeActor) {
  return {
    get: (path: string) =>
      request(testApp).get(path).set('x-test-wallet', actor.address).set('x-test-role', actor.role),
    post: (path: string, body: Record<string, unknown> = {}) =>
      request(testApp)
        .post(path)
        .set('x-test-wallet', actor.address)
        .set('x-test-role', actor.role)
        .send(body),
  };
}

let testApp: express.Express;
let store: DisputeMemoryStore;
let clock: () => Date;
let minute = 0;

beforeEach(() => {
  minute = 0;
  clock = () => new Date(Date.UTC(2026, 11, 21, 9, minute++));
  store = createMemoryDisputeStore(
    [
      dispute({
        id: 'dispute-open',
        state: 'open',
        version: 1,
      }),
      dispute({
        id: 'dispute-under-review',
        state: 'under-review',
        version: 2,
      }),
    ],
    clock,
  );
  testApp = createApp(store, clock);
});

describe('dispute workflow API', () => {
  it('lets any authenticated actor open a dispute and audits the opening', async () => {
    const response = await as(actors.opener).post('/api/disputes', {
      aidRecordId: 'record-water',
      claimType: 'payment',
      reason: 'The amount does not match the receipt.',
    });

    expect(response.status).toBe(201);
    expect(response.body.dispute).toMatchObject({
      id: 'dispute-1',
      aidRecordId: 'record-water',
      claimType: 'payment',
      openedBy: opener,
      organizationWallet: organization,
      state: 'open',
      version: 1,
    });
    expect(response.body.dispute.history).toEqual([
      expect.objectContaining({ version: 1, state: 'open', changedBy: opener }),
    ]);
    expect(store.audit).toEqual([
      expect.objectContaining({
        action: 'dispute_opened',
        actor: opener,
        subject: opener,
      }),
    ]);
  });

  it.each([
    ['the record owner', actors.owner, 403],
    ['an unrelated wallet', actors.outsider, 404],
  ])(
    'does not let %s review a dispute without permission',
    async (_label, actor, expectedStatus) => {
      const response = await as(actor).post('/api/disputes/dispute-open/review', {
        stateNote: 'Looking into it.',
      });

      expect(response.status).toBe(expectedStatus);
    },
  );

  it('lets an assigned reviewer review a dispute and moves it to under-review', async () => {
    const reviewerStore = createMemoryDisputeStore(
      [
        dispute({
          id: 'dispute-review',
          state: 'open',
          version: 1,
          organizationWallet: organization,
        }),
      ],
      clock,
    );
    reviewerStore.hasActiveAssignment = async (wallet, org) =>
      wallet === reviewer && org === organization;
    const app = createApp(reviewerStore, clock);

    const response = await request(app)
      .post('/api/disputes/dispute-review/review')
      .set('x-test-wallet', reviewer)
      .set('x-test-role', 'donor')
      .send({ stateNote: 'Checking the receipts.', expectedVersion: 1 });

    expect(response.status).toBe(200);
    expect(response.body.dispute).toMatchObject({
      id: 'dispute-review',
      state: 'under-review',
      version: 2,
      stateNote: 'Checking the receipts.',
    });
    expect(
      response.body.dispute.history.map((entry: { version: number }) => entry.version),
    ).toEqual([1, 2]);
    expect(reviewerStore.audit.map((event) => event.action)).toEqual(['dispute_reviewed']);
  });

  it('lets an admin review a dispute without an assignment', async () => {
    const response = await as(actors.admin).post('/api/disputes/dispute-open/review', {
      stateNote: 'Admin review.',
    });

    expect(response.status).toBe(200);
    expect(response.body.dispute.state).toBe('under-review');
    expect(response.body.dispute.version).toBe(2);
  });

  it('rejects an invalid transition from open to resolved without review', async () => {
    const response = await as(actors.admin).post('/api/disputes/dispute-open/resolve', {
      stateNote: 'Resolved.',
    });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: 'A dispute that is open cannot be resolved.',
    });
  });

  it('lets an admin resolve a dispute that is under-review', async () => {
    const response = await as(actors.admin).post('/api/disputes/dispute-under-review/resolve', {
      stateNote: 'Issue corrected.',
    });

    expect(response.status).toBe(200);
    expect(response.body.dispute).toMatchObject({
      id: 'dispute-under-review',
      state: 'resolved',
      version: 3,
      stateNote: 'Issue corrected.',
    });
    expect(
      response.body.dispute.history.map((entry: { version: number }) => entry.version),
    ).toEqual([1, 2, 3]);
  });

  it('lets the record owner resolve a dispute', async () => {
    const response = await as(actors.owner).post('/api/disputes/dispute-under-review/resolve', {
      stateNote: 'Organization responds.',
    });

    expect(response.status).toBe(200);
    expect(response.body.dispute.state).toBe('resolved');
  });

  it('rejects a non-owner non-admin resolving a dispute', async () => {
    const response = await as(actors.outsider).post('/api/disputes/dispute-under-review/resolve', {
      stateNote: 'Not authorized.',
    });

    expect(response.status).toBe(404);
  });

  it('lets an admin dismiss a dispute', async () => {
    const response = await as(actors.admin).post('/api/disputes/dispute-open/dismiss', {
      stateNote: 'No merit.',
    });

    expect(response.status).toBe(200);
    expect(response.body.dispute.state).toBe('dismissed');
    expect(response.body.dispute.version).toBe(2);
  });

  it('rejects concurrent transitions with expectedVersion', async () => {
    const first = await as(actors.admin).post('/api/disputes/dispute-open/review', {
      stateNote: 'First review.',
      expectedVersion: 1,
    });
    expect(first.status).toBe(200);

    const second = await as(actors.admin).post('/api/disputes/dispute-open/resolve', {
      stateNote: 'Second resolution.',
      expectedVersion: 1,
    });
    expect(second.status).toBe(409);
    expect(second.body).toEqual({
      error: 'Dispute changed concurrently. Refresh and try again.',
    });
  });

  it('preserves earlier versions after transitions and does not erase the claim', async () => {
    await as(actors.admin).post('/api/disputes/dispute-open/review', {
      stateNote: 'Reviewing.',
      expectedVersion: 1,
    });
    await as(actors.admin).post('/api/disputes/dispute-open/resolve', {
      stateNote: 'Resolved.',
      expectedVersion: 2,
    });

    const fetched = await as(actors.owner).get('/api/disputes/dispute-open');
    expect(fetched.body.dispute.state).toBe('resolved');
    expect(fetched.body.dispute.version).toBe(3);
    expect(
      fetched.body.dispute.history.map((entry: { version: number; state: string }) => ({
        version: entry.version,
        state: entry.state,
      })),
    ).toEqual([
      { version: 1, state: 'open' },
      { version: 2, state: 'under-review' },
      { version: 3, state: 'resolved' },
    ]);
    expect(fetched.body.dispute.reason).toBe('The amount does not match the receipt.');
    expect(fetched.body.dispute.aidRecordId).toBe('record-water');
  });

  it('returns 404 for unknown disputes and records', async () => {
    const missing = await as(actors.owner).get('/api/disputes/dispute-missing');
    expect(missing.status).toBe(404);

    const missingRecord = await as(actors.owner).get('/api/records/record-missing/disputes');
    expect(missingRecord.status).toBe(404);
  });

  it('lists disputes for a record with access control', async () => {
    const reviewerStore = createMemoryDisputeStore(
      [
        dispute({
          id: 'dispute-list',
          state: 'open',
          version: 1,
          organizationWallet: organization,
        }),
      ],
      clock,
    );
    reviewerStore.hasActiveAssignment = async (wallet, org) =>
      wallet === reviewer && org === organization;
    const app = createApp(reviewerStore, clock);

    const response = await request(app)
      .get('/api/records/record-water/disputes')
      .set('x-test-wallet', reviewer)
      .set('x-test-role', 'donor');

    expect(response.status).toBe(200);
    expect(response.body.disputes.map((d: { id: string }) => d.id)).toEqual(['dispute-list']);

    const outsiderResponse = await request(app)
      .get('/api/records/record-water/disputes')
      .set('x-test-wallet', outsider)
      .set('x-test-role', 'donor');

    expect(outsiderResponse.status).toBe(404);
  });

  it('requires valid claim type and reason', async () => {
    const badClaim = await as(actors.opener).post('/api/disputes', {
      aidRecordId: 'record-water',
      claimType: 'fraud',
      reason: 'Bad claim type.',
    });
    expect(badClaim.status).toBe(400);

    const badReason = await as(actors.opener).post('/api/disputes', {
      aidRecordId: 'record-water',
      claimType: 'payment',
      reason: '',
    });
    expect(badReason.status).toBe(400);

    const missingRecord = await as(actors.opener).post('/api/disputes', {
      aidRecordId: 'record-missing',
      claimType: 'payment',
      reason: 'Missing record.',
    });
    expect(missingRecord.status).toBe(404);
  });

  it('supports the respond alias for review', async () => {
    const reviewerStore = createMemoryDisputeStore(
      [
        dispute({
          id: 'dispute-respond',
          state: 'open',
          version: 1,
          organizationWallet: organization,
        }),
      ],
      clock,
    );
    reviewerStore.hasActiveAssignment = async (wallet, org) =>
      wallet === reviewer && org === organization;
    const app = createApp(reviewerStore, clock);

    const response = await request(app)
      .post('/api/disputes/dispute-respond/respond')
      .set('x-test-wallet', reviewer)
      .set('x-test-role', 'donor')
      .send({ stateNote: 'Responding.', expectedVersion: 1 });

    expect(response.status).toBe(200);
    expect(response.body.dispute.state).toBe('under-review');
  });

  it('requires an active assignment for the reviewer and organization', async () => {
    const noAssignment = createMemoryDisputeStore(
      [
        dispute({
          id: 'dispute-no-assign',
          state: 'open',
          version: 1,
          organizationWallet: organization,
        }),
      ],
      clock,
    );
    noAssignment.hasActiveAssignment = async () => false;
    const app = createApp(noAssignment, clock);

    const response = await request(app)
      .post('/api/disputes/dispute-no-assign/review')
      .set('x-test-wallet', reviewer)
      .set('x-test-role', 'donor')
      .send({ stateNote: 'No assignment.', expectedVersion: 1 });

    expect(response.status).toBe(404);
    expect(noAssignment.audit.filter((event) => event.action === 'dispute_reviewed')).toHaveLength(
      0,
    );
  });
});
