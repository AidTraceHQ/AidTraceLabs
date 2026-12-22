import { Keypair } from '@stellar/stellar-sdk';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app, errorHandler } from '../server/app.js';
import type { AuthenticateAssignmentRequest } from '../server/auditor-assignments.js';
import { getSession } from '../server/auth.js';
import {
  createCommunityReportRouter,
  createCommunityReportService,
  createInMemoryCommunityReportStore,
  MAX_TRIAGE_NOTE_LENGTH,
} from '../server/community-reports.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

const origin = 'http://localhost:5173';

const orgA = Keypair.random().publicKey();
const orgB = Keypair.random().publicKey();
const triagerA1 = Keypair.random().publicKey();
const triagerA2 = Keypair.random().publicKey();
const triagerB = Keypair.random().publicKey();
const programmeMember = Keypair.random().publicKey();
const admin = Keypair.random().publicKey();
const outsider = Keypair.random().publicKey();

const secretReportText = 'CONFIDENTIAL_REPORT_TEXT_948271_WATER_POINT';
const otherOrgReportText = 'OTHER_ORG_PRIVATE_REPORT_771122';

const headerAuthenticate: AuthenticateAssignmentRequest = async (req, response) => {
  const address = req.header('x-test-wallet');
  if (!address) {
    response.status(401).json({ error: 'Session expired. Reconnect Freighter to continue.' });
    return null;
  }
  return { address, role: req.header('x-test-role') ?? 'donor' };
};

describe('community report triage queue', () => {
  let tick: number;
  let memory: ReturnType<typeof createInMemoryCommunityReportStore>;
  let testApp: express.Express;

  const as = (wallet: string, role = 'donor') => ({
    'x-test-wallet': wallet,
    'x-test-role': role,
  });

  beforeEach(() => {
    tick = 0;
    const now = () => new Date(Date.UTC(2026, 0, 15, 10, 0, tick++));
    memory = createInMemoryCommunityReportStore({
      now,
      triagers: [
        { wallet: triagerA1, organizationWallet: orgA },
        { wallet: triagerA2, organizationWallet: orgA },
        { wallet: triagerB, organizationWallet: orgB },
      ],
      reports: [
        {
          id: 'rep-a-1',
          organizationWallet: orgA,
          programmeId: 'prog-a-1',
          body: secretReportText,
          submittedAt: '2026-01-15T09:00:00.000Z',
        },
        {
          id: 'rep-a-2',
          organizationWallet: orgA,
          programmeId: 'prog-a-2',
          body: 'SECOND_PRIVATE_REPORT_A',
          submittedAt: '2026-01-15T09:30:00.000Z',
        },
        {
          id: 'rep-b-1',
          organizationWallet: orgB,
          programmeId: 'prog-b-1',
          body: otherOrgReportText,
          submittedAt: '2026-01-15T09:45:00.000Z',
        },
      ],
    });
    testApp = express();
    testApp.use(express.json());
    testApp.use(
      createCommunityReportRouter({
        service: createCommunityReportService({ store: memory.store, now }),
        authenticate: headerAuthenticate,
      }),
    );
    testApp.use(errorHandler);
  });

  it('denies unauthenticated access to every queue and triage route', async () => {
    expect(
      (await request(testApp).get(`/api/organizations/${orgA}/community-reports`)).status,
    ).toBe(401);
    expect(
      (await request(testApp).get(`/api/organizations/${orgA}/community-reports/rep-a-1`)).status,
    ).toBe(401);
    expect(
      (
        await request(testApp)
          .post(`/api/organizations/${orgA}/community-reports/rep-a-1/assign`)
          .send({ assigneeWallet: triagerA1 })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(testApp)
          .post(`/api/organizations/${orgA}/community-reports/rep-a-1/disposition`)
          .send({ disposition: 'triaging' })
      ).status,
    ).toBe(401);
    expect(memory.audit).toHaveLength(0);
  });

  it('denies public callers, programme members, and organization owners without triager authorization', async () => {
    for (const [wallet, role] of [
      [outsider, 'donor'],
      [programmeMember, 'donor'],
      [orgA, 'organization'],
      [triagerB, 'donor'],
    ] as const) {
      const list = await request(testApp)
        .get(`/api/organizations/${orgA}/community-reports`)
        .set(as(wallet, role));
      expect(list.status).toBe(403);

      const get = await request(testApp)
        .get(`/api/organizations/${orgA}/community-reports/rep-a-1`)
        .set(as(wallet, role));
      expect(get.status).toBe(404);
      expect(JSON.stringify(get.body)).not.toContain(secretReportText);

      const assign = await request(testApp)
        .post(`/api/organizations/${orgA}/community-reports/rep-a-1/assign`)
        .set(as(wallet, role))
        .send({ assigneeWallet: triagerA1 });
      expect(assign.status).toBe(404);

      const dispose = await request(testApp)
        .post(`/api/organizations/${orgA}/community-reports/rep-a-1/disposition`)
        .set(as(wallet, role))
        .send({ disposition: 'closed-no-action', rationale: 'Attempted unauthorized close' });
      expect(dispose.status).toBe(404);
    }
    expect(memory.audit).toHaveLength(0);
  });

  it('keeps reads and writes scoped to the requested organization', async () => {
    const crossOrgGet = await request(testApp)
      .get(`/api/organizations/${orgA}/community-reports/rep-b-1`)
      .set(as(triagerA1));
    expect(crossOrgGet.status).toBe(404);
    expect(JSON.stringify(crossOrgGet.body)).not.toContain(otherOrgReportText);

    const list = await request(testApp)
      .get(`/api/organizations/${orgA}/community-reports`)
      .set(as(triagerA1));
    expect(list.status).toBe(200);
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.body.reports.map((item: { id: string }) => item.id)).toEqual([
      'rep-a-2',
      'rep-a-1',
    ]);
    // Queue listings never include report body text.
    expect(JSON.stringify(list.body)).not.toContain(secretReportText);

    const filtered = await request(testApp)
      .get(`/api/organizations/${orgA}/community-reports`)
      .query({ programmeId: 'prog-a-1', state: 'received' })
      .set(as(triagerA1));
    expect(filtered.status).toBe(200);
    expect(filtered.body.reports.map((item: { id: string }) => item.id)).toEqual(['rep-a-1']);
  });

  it('assigns and records disposition changes as append-only history without copying report text to audit logs', async () => {
    const read = await request(testApp)
      .get(`/api/organizations/${orgA}/community-reports/rep-a-1`)
      .set(as(triagerA1));
    expect(read.status).toBe(200);
    expect(read.body.report.body).toBe(secretReportText);
    expect(read.body.report.version).toBe(1);
    expect(read.body.report.state).toBe('received');

    const assign = await request(testApp)
      .post(`/api/organizations/${orgA}/community-reports/rep-a-1/assign`)
      .set(as(triagerA1))
      .send({
        assigneeWallet: triagerA2,
        rationale: 'Assigned to queue lead for follow-up',
        expectedVersion: 1,
      });
    expect(assign.status).toBe(200);
    expect(assign.body.report.version).toBe(2);
    expect(assign.body.report.state).toBe('triaging');
    expect(assign.body.report.assigneeWallet).toBe(triagerA2);
    expect(assign.body.report.history).toHaveLength(2);
    expect(assign.body.report.history[0]).toMatchObject({
      version: 1,
      state: 'received',
      assigneeWallet: null,
    });

    const needsInfo = await request(testApp)
      .post(`/api/organizations/${orgA}/community-reports/rep-a-1/disposition`)
      .set(as(triagerA2))
      .send({
        disposition: 'needs-info',
        rationale: 'Follow-up details requested privately',
        expectedVersion: 2,
      });
    expect(needsInfo.status).toBe(200);
    expect(needsInfo.body.report.version).toBe(3);
    expect(needsInfo.body.report.state).toBe('needs-info');

    const closed = await request(testApp)
      .post(`/api/organizations/${orgA}/community-reports/rep-a-1/disposition`)
      .set(as(triagerA2))
      .send({
        disposition: 'closed-no-action',
        rationale: 'Reviewed submission; no further triage action needed',
        expectedVersion: 3,
      });
    expect(closed.status).toBe(200);
    expect(closed.body.report.version).toBe(4);
    expect(closed.body.report.state).toBe('closed-no-action');
    expect(closed.body.report.history.map((entry: { version: number }) => entry.version)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(closed.body.report.history.map((entry: { state: string }) => entry.state)).toEqual([
      'received',
      'triaging',
      'needs-info',
      'closed-no-action',
    ]);

    expect(memory.audit.map((entry) => entry.action)).toEqual([
      'community_report_viewed',
      'community_report_assigned',
      'community_report_disposition_changed',
      'community_report_disposition_changed',
    ]);

    // Audit records never copy private report text or free-text rationale.
    const serializedAudit = JSON.stringify(memory.audit);
    expect(serializedAudit).not.toContain(secretReportText);
    expect(serializedAudit).not.toContain('Follow-up details requested privately');
    expect(serializedAudit).not.toContain('Assigned to queue lead');
  });

  it('allows an admin to act scoped to one organization and records actingAs as admin', async () => {
    const read = await request(testApp)
      .get(`/api/organizations/${orgA}/community-reports/rep-a-1`)
      .set(as(admin, 'admin'));
    expect(read.status).toBe(200);
    expect(memory.audit[0]?.metadata.actingAs).toBe('admin');
    expect(memory.audit[0]?.organizationWallet).toBe(orgA);
    expect(JSON.stringify(memory.audit)).not.toContain(secretReportText);
  });

  it('validates inputs, org-scoped assignees, state transitions, and optimistic concurrency', async () => {
    expect(
      (
        await request(testApp)
          .get('/api/organizations/not-a-wallet/community-reports')
          .set(as(admin, 'admin'))
      ).status,
    ).toBe(400);

    expect(
      (
        await request(testApp)
          .get(`/api/organizations/${orgA}/community-reports`)
          .query({ state: 'fraud-confirmed' })
          .set(as(triagerA1))
      ).status,
    ).toBe(400);

    // Cannot assign to an outsider, programme member, or triager from another organization.
    for (const badAssignee of ['bad-key', outsider, programmeMember, triagerB]) {
      const result = await request(testApp)
        .post(`/api/organizations/${orgA}/community-reports/rep-a-1/assign`)
        .set(as(triagerA1))
        .send({ assigneeWallet: badAssignee });
      expect(result.status).toBe(400);
    }

    // Cannot reset to 'received' or pass an unknown disposition.
    expect(
      (
        await request(testApp)
          .post(`/api/organizations/${orgA}/community-reports/rep-a-1/disposition`)
          .set(as(triagerA1))
          .send({ disposition: 'received' })
      ).status,
    ).toBe(400);

    // Rationale is required for terminal / needs-info dispositions and bounded in length.
    expect(
      (
        await request(testApp)
          .post(`/api/organizations/${orgA}/community-reports/rep-a-1/disposition`)
          .set(as(triagerA1))
          .send({ disposition: 'escalated-to-dispute', rationale: '   ' })
      ).status,
    ).toBe(400);

    expect(
      (
        await request(testApp)
          .post(`/api/organizations/${orgA}/community-reports/rep-a-1/disposition`)
          .set(as(triagerA1))
          .send({ disposition: 'needs-info', rationale: 'x'.repeat(MAX_TRIAGE_NOTE_LENGTH + 1) })
      ).status,
    ).toBe(400);

    // Invalid expectedVersion -> 400; stale expectedVersion -> 409.
    expect(
      (
        await request(testApp)
          .post(`/api/organizations/${orgA}/community-reports/rep-a-1/assign`)
          .set(as(triagerA1))
          .send({ assigneeWallet: triagerA2, expectedVersion: 0 })
      ).status,
    ).toBe(400);

    expect(
      (
        await request(testApp)
          .post(`/api/organizations/${orgA}/community-reports/rep-a-1/assign`)
          .set(as(triagerA1))
          .send({ assigneeWallet: triagerA2, expectedVersion: 9 })
      ).status,
    ).toBe(409);

    // Terminal disposition prevents later transition or reassignment.
    const escalated = await request(testApp)
      .post(`/api/organizations/${orgA}/community-reports/rep-a-1/disposition`)
      .set(as(triagerA1))
      .send({
        disposition: 'escalated-to-dispute',
        rationale: 'Referred to separate dispute queue',
      });
    expect(escalated.status).toBe(200);

    expect(
      (
        await request(testApp)
          .post(`/api/organizations/${orgA}/community-reports/rep-a-1/disposition`)
          .set(as(triagerA1))
          .send({ disposition: 'closed-no-action', rationale: 'Try overwrite' })
      ).status,
    ).toBe(409);

    expect(
      (
        await request(testApp)
          .post(`/api/organizations/${orgA}/community-reports/rep-a-1/assign`)
          .set(as(triagerA1))
          .send({ assigneeWallet: triagerA2 })
      ).status,
    ).toBe(409);
  });

  it('mounts the restricted community report routes on the Express app with session protection', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);
    const unauthenticated = await request(app)
      .get(`/api/organizations/${orgA}/community-reports`)
      .set('Origin', origin);
    expect(unauthenticated.status).toBe(401);
  });
});
