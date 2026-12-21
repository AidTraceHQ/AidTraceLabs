import express, { type Request, type Response } from 'express';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createMemoryVerificationReportStore,
  createVerificationReportRouter,
  createVerificationReportService,
  type VerificationReportActor,
  type VerificationReportStore,
} from '../server/verification-reports.js';
import type { AuditorAssignment } from '../server/auditor-assignments.js';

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
} satisfies Record<string, VerificationReportActor>;

function assignment(
  overrides: Partial<AuditorAssignment> = {},
  state: AuditorAssignment['state'] = 'active',
): AuditorAssignment {
  const base: AuditorAssignment = {
    id: 'assignment-1',
    programmeId: 'prog-water',
    organizationWallet: organization,
    reviewerWallet: reviewer,
    requestedBy: organization,
    createdAt: '2026-12-01T00:00:00.000Z',
    state,
    version: state === 'active' ? 2 : 1,
    history:
      state === 'active'
        ? [
            {
              version: 1,
              state: 'requested',
              changedBy: organization,
              note: null,
              changedAt: '2026-12-01T00:00:00.000Z',
            },
            {
              version: 2,
              state: 'active',
              changedBy: reviewer,
              note: null,
              changedAt: '2026-12-01T00:01:00.000Z',
            },
          ]
        : [
            {
              version: 1,
              state: 'requested',
              changedBy: organization,
              note: null,
              changedAt: '2026-12-01T00:00:00.000Z',
            },
            {
              version: 2,
              state,
              changedBy: reviewer,
              note: null,
              changedAt: '2026-12-01T00:01:00.000Z',
            },
          ],
  };
  return { ...base, ...overrides, history: overrides.history ?? base.history };
}

function createApp(store: VerificationReportStore, clock: () => Date) {
  let sequence = 0;
  const service = createVerificationReportService({
    store,
    now: clock,
    generateId: () => `report-${++sequence}`,
  });
  const headerAuthenticate = async (
    requestObject: Request,
    response: Response,
  ): Promise<VerificationReportActor | null> => {
    const address = requestObject.header('x-test-wallet');
    if (!address) {
      response.status(401).json({ error: 'Session expired. Reconnect Freighter to continue.' });
      return null;
    }
    return { address, role: requestObject.header('x-test-role') ?? 'donor' };
  };
  return express()
    .use(express.json())
    .use(createVerificationReportRouter({ service, authenticate: headerAuthenticate }));
}

let testApp: express.Express;
let store: ReturnType<typeof createMemoryVerificationReportStore>;
let clock: () => Date;
let minute = 0;

function as(actor: VerificationReportActor) {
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

beforeEach(() => {
  minute = 0;
  clock = () => new Date(Date.UTC(2026, 11, 21, 9, minute++));
  store = createMemoryVerificationReportStore(
    [],
    [assignment()],
    new Set([organization + '|' + member]),
    clock,
  );
  testApp = createApp(store, clock);
});

describe('verification report API', () => {
  it('lets the assigned reviewer submit a report and audits the submission', async () => {
    const response = await as(actors.reviewer).post('/api/verification-reports', {
      assignmentId: 'assignment-1',
      note: 'Receipts reconcile with the programme ledger.',
    });

    expect(response.status).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.report).toEqual({
      id: 'report-1',
      assignmentId: 'assignment-1',
      programmeId: 'prog-water',
      organizationWallet: organization,
      reviewerWallet: reviewer,
      submittedBy: reviewer,
      createdAt: expect.any(String),
      state: 'submitted',
      version: 1,
      history: [
        {
          version: 1,
          state: 'submitted',
          changedBy: reviewer,
          note: 'Receipts reconcile with the programme ledger.',
          changedAt: expect.any(String),
        },
      ],
    });
    expect(store.audit).toEqual([
      expect.objectContaining({
        action: 'verification_report_submitted',
        actor: reviewer,
        subject: reviewer,
        metadata: expect.objectContaining({
          reportId: 'report-1',
          assignmentId: 'assignment-1',
          programmeId: 'prog-water',
          organizationWallet: organization,
          reviewerWallet: reviewer,
          submittedBy: reviewer,
          state: 'submitted',
          version: 1,
          note: 'Receipts reconcile with the programme ledger.',
        }),
      }),
    ]);
  });

  it.each([
    ['the organization owner', actors.owner],
    ['an organization member', actors.member],
    ['an admin', actors.admin],
    ['an unrelated wallet', actors.outsider],
  ])('does not let %s submit a report', async (_label, actor) => {
    const response = await as(actor).post('/api/verification-reports', {
      assignmentId: 'assignment-1',
      note: 'Not independent.',
    });

    expect(response.status).toBe(403);
    expect(await store.listForReviewer!(reviewer)).toHaveLength(0);
    expect(store.audit).toHaveLength(0);
  });

  it('rejects an inactive assignment before creating a report', async () => {
    const declined = createMemoryVerificationReportStore(
      [],
      [assignment({ id: 'assignment-declined' }, 'declined')],
      new Set(),
    );
    const app = createApp(declined, clock);

    const response = await request(app)
      .post('/api/verification-reports')
      .set('x-test-wallet', reviewer)
      .set('x-test-role', 'donor')
      .send({ assignmentId: 'assignment-declined', note: 'Too late.' });

    expect(response.status).toBe(409);
    expect(declined.audit).toHaveLength(0);
  });

  it('rejects a reviewer who is a member of the organization', async () => {
    const dependent = createMemoryVerificationReportStore(
      [],
      [assignment({ reviewerWallet: member })],
      new Set([organization + '|' + member]),
    );
    const app = createApp(dependent, clock);

    const response = await request(app)
      .post('/api/verification-reports')
      .set('x-test-wallet', member)
      .set('x-test-role', 'donor')
      .send({ assignmentId: 'assignment-1', note: 'Not independent.' });

    expect(response.status).toBe(403);
    expect(dependent.audit).toHaveLength(0);
  });

  it('finalizes a report with an immutable new version and audit event', async () => {
    const submitted = await as(actors.reviewer).post('/api/verification-reports', {
      assignmentId: 'assignment-1',
      note: 'Initial findings.',
    });
    const reportId = submitted.body.report.id as string;

    const response = await as(actors.reviewer).post(
      `/api/verification-reports/${reportId}/finalize`,
      {
        state: 'accepted',
        expectedVersion: 1,
        note: 'Review complete.',
      },
    );

    expect(response.status).toBe(200);
    expect(response.body.report).toMatchObject({
      id: reportId,
      state: 'accepted',
      version: 2,
    });
    expect(response.body.report.history).toEqual([
      expect.objectContaining({ version: 1, state: 'submitted' }),
      expect.objectContaining({
        version: 2,
        state: 'accepted',
        changedBy: reviewer,
        note: 'Review complete.',
      }),
    ]);
    expect(store.audit.map((event) => event.action)).toEqual([
      'verification_report_submitted',
      'verification_report_finalized',
    ]);
    expect(store.audit[1]).toEqual(
      expect.objectContaining({
        actor: reviewer,
        metadata: expect.objectContaining({
          fromState: 'submitted',
          state: 'accepted',
          version: 2,
          expectedVersion: 1,
          note: 'Review complete.',
        }),
      }),
    );

    const again = await as(actors.reviewer).post(`/api/verification-reports/${reportId}/finalize`, {
      state: 'accepted',
    });
    expect(again.status).toBe(409);
    expect(
      (await as(actors.reviewer).get(`/api/verification-reports/${reportId}`)).body.report.version,
    ).toBe(2);
  });

  it('appends corrections without rewriting earlier versions and blocks the organization', async () => {
    const submitted = await as(actors.reviewer).post('/api/verification-reports', {
      assignmentId: 'assignment-1',
      note: 'Initial findings.',
    });
    const reportId = submitted.body.report.id as string;

    const correction = await as(actors.reviewer).post(
      `/api/verification-reports/${reportId}/corrections`,
      {
        note: 'Added the supporting invoice.',
        state: 'under-review',
      },
    );

    expect(correction.status).toBe(200);
    expect(correction.body.report).toMatchObject({
      id: reportId,
      state: 'under-review',
      version: 2,
    });
    expect(
      correction.body.report.history.map((entry: { version: number }) => entry.version),
    ).toEqual([1, 2]);

    const blocked = await as(actors.owner).post(
      `/api/verification-reports/${reportId}/corrections`,
      {
        note: 'Organization edit.',
      },
    );
    expect(blocked.status).toBe(403);
    expect(
      (await as(actors.owner).get(`/api/verification-reports/${reportId}`)).body.report.version,
    ).toBe(2);
    expect(store.audit.map((event) => event.action)).toEqual([
      'verification_report_submitted',
      'verification_report_corrected',
    ]);
  });

  it('keeps another organization and unrelated wallets out of programme reports', async () => {
    const submitted = await as(actors.reviewer).post('/api/verification-reports', {
      assignmentId: 'assignment-1',
      note: 'Findings.',
    });
    const reportId = submitted.body.report.id as string;

    const foreign = await as(actors.otherOwner).get(
      `/api/programmes/prog-water/verification-reports`,
    );
    expect(foreign.status).toBe(404);

    const reviewerList = await as(actors.reviewer).get(
      '/api/programmes/prog-water/verification-reports',
    );
    expect(reviewerList.status).toBe(200);
    expect(reviewerList.body.reports.map((report: { id: string }) => report.id)).toEqual([
      reportId,
    ]);

    const adminList = await as(actors.admin).get(`/api/programmes/prog-water/verification-reports`);
    expect(adminList.status).toBe(200);
    expect(adminList.body.reports.map((report: { id: string }) => report.id)).toEqual([reportId]);
  });

  it('returns 404 for unknown assignments and reports', async () => {
    const missingAssignment = await as(actors.reviewer).post('/api/verification-reports', {
      assignmentId: 'missing',
      note: 'Missing.',
    });
    expect(missingAssignment.status).toBe(404);

    const missingReport = await as(actors.reviewer).get('/api/verification-reports/missing');
    expect(missingReport.status).toBe(404);
  });

  it('requires an active assignment for the reviewer and programme before submission', async () => {
    const wrongProgramme = createMemoryVerificationReportStore(
      [],
      [assignment({ programmeId: 'prog-food' })],
      new Set(),
    );
    const app = createApp(wrongProgramme, clock);

    const response = await request(app)
      .post('/api/verification-reports')
      .set('x-test-wallet', reviewer)
      .set('x-test-role', 'donor')
      .send({ assignmentId: 'assignment-1', programmeId: 'prog-water', note: 'Wrong programme.' });

    expect(response.status).toBe(404);
    expect(wrongProgramme.audit).toHaveLength(0);
  });

  it('supports the other list route and assignment-specific listing', async () => {
    const submitted = await as(actors.reviewer).post('/api/verification-reports', {
      assignmentId: 'assignment-1',
      note: 'Findings.',
    });
    const reportId = submitted.body.report.id as string;

    const alias = await as(actors.owner).get('/api/programmes/prog-water/reports');
    expect(alias.status).toBe(200);
    expect(alias.body.reports.map((report: { id: string }) => report.id)).toEqual([reportId]);

    const assignmentList = await as(actors.reviewer).get(
      '/api/auditor-assignments/assignment-1/verification-reports',
    );
    expect(assignmentList.status).toBe(200);
    expect(assignmentList.body.reports.map((report: { id: string }) => report.id)).toEqual([
      reportId,
    ]);
  });
});
