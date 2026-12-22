import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  AuditorAssignmentError,
  createAuditorAssignmentService,
  type AuditorAssignment,
  type AuditorAssignmentStore,
  type ProgrammeBatch,
  type ProgrammeSummary,
} from '../server/auditor-assignments.js';
import {
  evaluateRiskIndicators,
  RISK_INDICATOR_NOTICE,
  RISK_RULE_IDS,
  type RiskRecordInput,
} from '../server/risk-indicators.js';

const docPath = fileURLToPath(
  new URL('../docs/independent-review-and-disputes.md', import.meta.url),
);
const doc = readFileSync(docPath, 'utf8');

function createMemoryStore(
  programme: ProgrammeSummary,
  members: ReadonlySet<string>,
  batches: readonly ProgrammeBatch[] = [],
): AuditorAssignmentStore {
  const assignments = new Map<string, AuditorAssignment>();

  return {
    async findProgramme(id) {
      return id === programme.id ? programme : null;
    },
    async listProgrammeBatches(programmeId, organizationWallet) {
      return programmeId === programme.id && organizationWallet === programme.organizationWallet
        ? [...batches]
        : [];
    },
    async isOrganizationMember(wallet, organizationWallet) {
      return organizationWallet === programme.organizationWallet && members.has(wallet);
    },
    async findAssignment(id) {
      return assignments.get(id) ?? null;
    },
    async listForProgramme(programmeId) {
      return [...assignments.values()].filter((a) => a.programmeId === programmeId);
    },
    async listForReviewer(reviewerWallet) {
      return [...assignments.values()].filter((a) => a.reviewerWallet === reviewerWallet);
    },
    async hasActiveAssignment(reviewerWallet, programmeId) {
      return [...assignments.values()].some(
        (a) =>
          a.programmeId === programmeId &&
          a.reviewerWallet === reviewerWallet &&
          a.state === 'active',
      );
    },
    async createAssignment(input) {
      const open = [...assignments.values()].some(
        (a) =>
          a.programmeId === input.programmeId &&
          a.reviewerWallet === input.reviewerWallet &&
          (a.state === 'requested' || a.state === 'active'),
      );
      if (open) return null;
      const timestamp = '2026-01-15T10:00:00.000Z';
      const created: AuditorAssignment = {
        id: input.id,
        programmeId: input.programmeId,
        organizationWallet: input.organizationWallet,
        reviewerWallet: input.reviewerWallet,
        requestedBy: input.requestedBy,
        createdAt: timestamp,
        state: 'requested',
        version: 1,
        history: [
          {
            version: 1,
            state: 'requested',
            changedBy: input.requestedBy,
            note: input.note,
            changedAt: timestamp,
          },
        ],
      };
      assignments.set(created.id, created);
      return created;
    },
    async appendVersion(assignmentId, next) {
      const current = assignments.get(assignmentId);
      if (!current || current.history.some((entry) => entry.version === next.version)) return null;
      const updated: AuditorAssignment = {
        ...current,
        state: next.state,
        version: next.version,
        history: [
          ...current.history,
          {
            version: next.version,
            state: next.state,
            changedBy: next.changedBy,
            note: next.note,
            changedAt: '2026-01-15T10:05:00.000Z',
          },
        ],
      };
      assignments.set(assignmentId, updated);
      return updated;
    },
  };
}

describe('independent review and disputes documentation', () => {
  it('resolves every relative markdown link to an existing repository file', () => {
    const links = [...doc.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)]
      .map((match) => match[1]!)
      .filter((target) => !/^https?:\/\//.test(target));

    expect(links.length).toBeGreaterThan(0);
    for (const target of links) {
      expect(existsSync(resolve(dirname(docPath), target)), `missing link target: ${target}`).toBe(
        true,
      );
    }
  });

  it('documents eligibility, report permissions, disputes, append-only versions, and risk boundaries', () => {
    expect(doc).toMatch(/Risk indicators are signals, never findings of fraud/i);
    expect(doc).toMatch(/Corrections append versions/i);
    expect(doc).toMatch(/No public release of private reports/i);
    expect(doc).toMatch(/#278/);
    expect(doc).toMatch(/#288/);
    expect(doc).toMatch(/`migrations\/031_verification_report_safeguards\.sql`/);
    expect(doc).toMatch(/#279.*#280/);
    expect(doc).toMatch(/#283/);
    expect(doc).toMatch(/#285/);
    expect(doc).toMatch(/report HTTP/);
    for (const ruleId of RISK_RULE_IDS) {
      expect(doc).toContain('| `' + ruleId + '`');
    }
  });

  it('matches auditor assignment acceptance and denied/boundary cases', async () => {
    const orgWallet = Keypair.random().publicKey();
    const memberWallet = Keypair.random().publicKey();
    const reviewerWallet = Keypair.random().publicKey();
    const programme: ProgrammeSummary = {
      id: 'prog-1',
      organizationWallet: orgWallet,
      name: 'Winter Aid',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const service = createAuditorAssignmentService({
      store: createMemoryStore(programme, new Set([memberWallet])),
      generateId: () => 'asgn-1',
      now: () => new Date('2026-01-15T10:00:00.000Z'),
    });
    const owner = { address: orgWallet, role: 'organization' };
    const reviewer = { address: reviewerWallet, role: 'organization' };

    // Denied/boundary case 1: organization member cannot be assigned as independent reviewer.
    await expect(
      service.request(owner, programme.id, { reviewerWallet: memberWallet }),
    ).rejects.toMatchObject({
      status: 400,
      message: 'The reviewer must be independent of the organization that runs the programme.',
    });

    // Accepted case: independent reviewer is requested, then accepts, appending version 2.
    const requested = await service.request(owner, programme.id, {
      reviewerWallet,
      note: 'Q1 programme review',
    });
    expect(requested.version).toBe(1);
    expect(requested.state).toBe('requested');

    // Denied/boundary case 2: organization owner cannot accept its own request.
    await expect(service.decide(owner, requested.id, 'accept', {})).rejects.toBeInstanceOf(
      AuditorAssignmentError,
    );
    await expect(service.decide(owner, requested.id, 'accept', {})).rejects.toMatchObject({
      status: 403,
    });

    // Denied/boundary case 3: requested assignment does not grant programme review access.
    await expect(service.reviewProgramme(reviewer, programme.id)).rejects.toMatchObject({
      status: 404,
    });

    // Accepted case: reviewer accepts, version increments to 2, and review access opens.
    const active = await service.decide(reviewer, requested.id, 'accept', {
      note: 'Independent review accepted',
      expectedVersion: 1,
    });
    expect(active.version).toBe(2);
    expect(active.state).toBe('active');
    expect(active.history).toHaveLength(2);

    const review = await service.reviewProgramme(reviewer, programme.id);
    expect(review.accessBasis).toBe('reviewer');

    // Denied/boundary case 4: revoking without a reason is rejected.
    await expect(service.decide(owner, active.id, 'revoke', {})).rejects.toMatchObject({
      status: 400,
    });
  });

  it('matches risk indicator notice and boundary behavior', () => {
    const orgWallet = Keypair.random().publicKey();
    const recipientWallet = Keypair.random().publicKey();
    const records: RiskRecordInput[] = [
      {
        id: 'rec-1',
        organizationWallet: orgWallet,
        recipientWallet,
        amountStroops: '100000000',
        assetCode: 'XLM',
        assetIssuer: null,
        network: 'testnet',
        disbursementDate: '2026-01-10',
        status: 'mismatch',
        createdAt: '2026-01-10T00:00:00.000Z',
      },
      {
        id: 'rec-voided',
        organizationWallet: orgWallet,
        recipientWallet,
        amountStroops: '100000000',
        assetCode: 'XLM',
        assetIssuer: null,
        network: 'testnet',
        disbursementDate: '2026-02-01',
        status: 'voided',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    const indicators = evaluateRiskIndicators(records, new Date('2026-01-15T00:00:00.000Z'));
    expect(indicators).toHaveLength(1);
    expect(indicators[0]?.ruleId).toBe('verification-mismatch');
    expect(indicators[0]?.notice).toBe(RISK_INDICATOR_NOTICE);
    expect(doc).toContain(RISK_INDICATOR_NOTICE);
  });
});
