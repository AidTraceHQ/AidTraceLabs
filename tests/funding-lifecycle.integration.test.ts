import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../scripts/migrate.js';
import {
  createMilestoneService,
  createPostgresMilestoneStore,
  serializeMilestone,
  type Milestone,
  type MilestoneActor,
  type MilestoneDecision,
  type MilestoneService,
} from '../server/milestones.js';

// Funding lifecycle contract, run against PostgreSQL in a schema of its own.
//
// A milestone's funding is four separate facts: what was committed (promised), what a reviewer
// approved, what the organization allocated, and what it disbursed. None of them is a payment
// record or a delivery claim. This suite pins that the stages stay separate, that each stage is
// capped by the one before it, and that a correction appends a version and an audit entry
// instead of rewriting either.

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

type Stage = 'committed' | 'approved' | 'allocated' | 'disbursed';
type Amounts = Readonly<{
  committedAmount: string;
  approvedAmount: string;
  allocatedAmount: string;
  disbursedAmount: string;
}>;
type FundingStep = Readonly<{
  by: 'organization' | 'reviewer';
  changes: Readonly<Partial<Amounts>>;
  reason: string;
}>;
type StageFixture = Readonly<{
  title: string;
  committedAmount: string;
  steps: readonly FundingStep[];
  expected: Amounts;
  /** The stroop column each step writes, in order; every other column of that row is NULL. */
  columns: readonly string[];
}>;

// One fixture per stage. Each is self-contained: its own milestone, figures and steps, so no
// stage's test depends on another stage's fixture or on test order.
const stageFixtures: Readonly<Record<Stage, StageFixture>> = {
  committed: {
    title: 'Committed: school kits',
    committedAmount: '1000',
    steps: [],
    expected: {
      committedAmount: '1000',
      approvedAmount: '0',
      allocatedAmount: '0',
      disbursedAmount: '0',
    },
    columns: [],
  },
  approved: {
    title: 'Approved: clinic roof',
    committedAmount: '2000',
    steps: [{ by: 'reviewer', changes: { approvedAmount: '1800' }, reason: 'Panel approved' }],
    expected: {
      committedAmount: '2000',
      approvedAmount: '1800',
      allocatedAmount: '0',
      disbursedAmount: '0',
    },
    columns: ['approved_stroops'],
  },
  allocated: {
    title: 'Allocated: water trucking',
    committedAmount: '3000',
    steps: [
      { by: 'reviewer', changes: { approvedAmount: '2500' }, reason: 'Panel approved' },
      { by: 'organization', changes: { allocatedAmount: '2400' }, reason: 'Allocated to vendor' },
    ],
    expected: {
      committedAmount: '3000',
      approvedAmount: '2500',
      allocatedAmount: '2400',
      disbursedAmount: '0',
    },
    columns: ['approved_stroops', 'allocated_stroops'],
  },
  disbursed: {
    title: 'Disbursed: seed vouchers',
    committedAmount: '4000',
    steps: [
      { by: 'reviewer', changes: { approvedAmount: '3600' }, reason: 'Panel approved' },
      { by: 'organization', changes: { allocatedAmount: '3000' }, reason: 'Allocated to field' },
      { by: 'organization', changes: { disbursedAmount: '1250.5' }, reason: 'First tranche sent' },
    ],
    expected: {
      committedAmount: '4000',
      approvedAmount: '3600',
      allocatedAmount: '3000',
      disbursedAmount: '1250.5',
    },
    columns: ['approved_stroops', 'allocated_stroops', 'disbursed_stroops'],
  },
};

const stages = Object.keys(stageFixtures) as Stage[];
const stroopColumns = [
  'committed_stroops',
  'approved_stroops',
  'allocated_stroops',
  'disbursed_stroops',
] as const;

type FundingRow = {
  version: number;
  actor_wallet: string;
  reason: string;
  committed_stroops: string | null;
  approved_stroops: string | null;
  allocated_stroops: string | null;
  disbursed_stroops: string | null;
  amended_at: Date;
};

type AuditRow = {
  id: string;
  action: string;
  actor_wallet: string;
  subject_wallet: string;
  summary: string;
  metadata_json: Record<string, unknown>;
  created_at: Date;
};

function unwrap<T>(decision: MilestoneDecision<T>): T {
  if (!decision.ok) throw new Error(`Expected success, got ${decision.status}: ${decision.error}`);
  return decision.value;
}

integration('funding lifecycle and budget invariants (PostgreSQL)', () => {
  const schema = 'aidtrace_funding_lifecycle_test_' + randomBytes(6).toString('hex');
  const organizationWallet = Keypair.random().publicKey();
  const reviewerWallet = Keypair.random().publicKey();
  const organization: MilestoneActor = {
    address: organizationWallet,
    role: 'organization',
    activeOrganization: organizationWallet,
  };
  const reviewer: MilestoneActor = {
    address: reviewerWallet,
    role: 'admin',
    activeOrganization: null,
  };
  let maintenance: Pool;
  let owner: Pool;
  let runtime: Pool;
  let service: MilestoneService;
  let clock = Date.UTC(2026, 11, 10, 9, 0, 0);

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
    for (const wallet of [organizationWallet, reviewerWallet]) {
      await owner.query('INSERT INTO users (wallet_address) VALUES ($1)', [wallet]);
    }
    await owner.query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, 'Relief Org', 'relief org')`,
      [organizationWallet],
    );
    // The reviewer-independence check reads memberships; the base schema leaves that grant to
    // deployment setup.
    await owner.query('GRANT SELECT ON organization_memberships TO aidtrace_runtime');
    // The application writes through the runtime role, as in production.
    service = createMilestoneService({
      store: createPostgresMilestoneStore(runtime),
      now: () => new Date((clock += 60_000)),
    });
  });

  afterAll(async () => {
    await runtime?.end();
    await owner?.end();
    await maintenance?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance?.end();
  });

  async function seed(stage: Stage): Promise<Milestone> {
    const fixture = stageFixtures[stage];
    let milestone = unwrap(
      await service.create(organization, {
        title: fixture.title,
        asset: 'USDC',
        committedAmount: fixture.committedAmount,
      }),
    );
    for (const step of fixture.steps) {
      milestone = unwrap(
        await service.amendFunding(step.by === 'reviewer' ? reviewer : organization, milestone.id, {
          changes: step.changes,
          reason: step.reason,
        }),
      );
    }
    return milestone;
  }

  async function fundingRows(milestoneId: string): Promise<FundingRow[]> {
    const result = await owner.query<FundingRow>(
      `SELECT version, actor_wallet, reason, committed_stroops, approved_stroops,
              allocated_stroops, disbursed_stroops, amended_at
       FROM milestone_funding_amendments
       WHERE milestone_id = $1
       ORDER BY version`,
      [milestoneId],
    );
    return result.rows;
  }

  async function auditRows(milestoneId: string): Promise<AuditRow[]> {
    const result = await owner.query<AuditRow>(
      `SELECT id, action, actor_wallet, subject_wallet, summary, metadata_json, created_at
       FROM audit_events
       WHERE metadata_json->>'milestoneId' = $1
       ORDER BY created_at, id`,
      [milestoneId],
    );
    return result.rows;
  }

  async function currentFunding(milestoneId: string) {
    return serializeMilestone(unwrap(await service.get(reviewer, milestoneId))).funding;
  }

  it('applies migration 029 in the isolated schema', async () => {
    const applied = await owner.query(
      `SELECT version FROM schema_migrations
       WHERE version IN ('028_milestone_workflow', '029_funding_budget_invariants')
       ORDER BY version`,
    );
    expect(applied.rows.map((row) => row.version)).toEqual([
      '028_milestone_workflow',
      '029_funding_budget_invariants',
    ]);
  });

  describe('independent stage fixtures', () => {
    it.each(stages)(
      'the %s fixture records each stage as its own figure and version',
      async (stage) => {
        const fixture = stageFixtures[stage];
        const milestone = await seed(stage);
        const { version, ...amounts } = await currentFunding(milestone.id);
        expect(amounts).toEqual(fixture.expected);
        expect(version).toBe(fixture.steps.length + 1);

        const rows = await fundingRows(milestone.id);
        expect(rows.map((row) => row.version)).toEqual(
          Array.from({ length: fixture.steps.length + 1 }, (_, index) => index + 1),
        );
        // Version 1 records all four stages; the commitment is the only non-zero one.
        expect(rows[0]).toMatchObject({
          actor_wallet: organizationWallet,
          committed_stroops: String(Number(fixture.committedAmount) * 10_000_000),
          approved_stroops: '0',
          allocated_stroops: '0',
          disbursed_stroops: '0',
        });
        // Every later version writes exactly one stage column and leaves the others NULL.
        rows.slice(1).forEach((row, index) => {
          const step = fixture.steps[index];
          const written = stroopColumns.filter((column) => row[column] !== null);
          expect(written).toEqual([fixture.columns[index]]);
          expect(row.actor_wallet).toBe(
            step.by === 'reviewer' ? reviewerWallet : organizationWallet,
          );
          expect(row.reason).toBe(step.reason);
        });

        const audit = await auditRows(milestone.id);
        expect(audit.map((row) => [row.action, row.actor_wallet])).toEqual([
          ['milestone_created', organizationWallet],
          ...fixture.steps.map((step) => [
            'milestone_funding_amended',
            step.by === 'reviewer' ? reviewerWallet : organizationWallet,
          ]),
        ]);
        expect(audit.every((row) => row.subject_wallet === organizationWallet)).toBe(true);

        // Funding figures are not delivery claims or payment records.
        const stored = unwrap(await service.get(reviewer, milestone.id));
        expect(stored.state).toBe('planned');
        expect(stored.stateChanges).toHaveLength(1);
        const payments = await owner.query('SELECT 1 FROM aid_records');
        expect(payments.rowCount).toBe(0);
      },
    );
  });

  describe('over-budget allocation', () => {
    it('rejects an allocation above the approved budget and writes nothing', async () => {
      const milestone = await seed('approved');
      const rowsBefore = await fundingRows(milestone.id);
      const auditBefore = await auditRows(milestone.id);

      const decision = await service.amendFunding(organization, milestone.id, {
        changes: { allocatedAmount: '1800.0000001' },
        reason: 'Allocate slightly over budget',
      });
      expect(decision).toEqual({
        ok: false,
        status: 409,
        error: 'Over budget: allocatedAmount 1800.0000001 exceeds approvedAmount 1800.',
      });
      expect(await fundingRows(milestone.id)).toEqual(rowsBefore);
      expect(await auditRows(milestone.id)).toEqual(auditBefore);

      // Exactly the approved budget is allowed.
      const atBudget = unwrap(
        await service.amendFunding(organization, milestone.id, {
          changes: { allocatedAmount: '1800' },
          reason: 'Allocate the full budget',
        }),
      );
      expect(serializeMilestone(atBudget).funding.allocatedAmount).toBe('1800');
    });

    it('rejects allocating anything before a budget is approved', async () => {
      const milestone = await seed('committed');
      expect(
        await service.amendFunding(organization, milestone.id, {
          changes: { allocatedAmount: '1' },
          reason: 'Allocate before approval',
        }),
      ).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/Over budget/) });
      expect(await fundingRows(milestone.id)).toHaveLength(1);
    });

    it('caps approval by the commitment and disbursement by the allocation', async () => {
      const committed = await seed('committed');
      expect(
        await service.amendFunding(reviewer, committed.id, {
          changes: { approvedAmount: '1000.5' },
          reason: 'Approve more than was promised',
        }),
      ).toMatchObject({
        ok: false,
        status: 409,
        error: 'Over budget: approvedAmount 1000.5 exceeds committedAmount 1000.',
      });

      const allocated = await seed('allocated');
      expect(
        await service.amendFunding(organization, allocated.id, {
          changes: { disbursedAmount: '2401' },
          reason: 'Send more than was allocated',
        }),
      ).toMatchObject({
        ok: false,
        status: 409,
        error: 'Over budget: disbursedAmount 2401 exceeds allocatedAmount 2400.',
      });
    });

    it('rejects a correction that would leave an existing allocation over budget', async () => {
      const milestone = await seed('allocated');
      expect(
        await service.amendFunding(reviewer, milestone.id, {
          changes: { approvedAmount: '2000' },
          reason: 'Cut the approved budget below the allocation',
        }),
      ).toMatchObject({
        ok: false,
        status: 409,
        error: 'Over budget: allocatedAmount 2400 exceeds approvedAmount 2000.',
      });
      expect(await currentFunding(milestone.id)).toMatchObject({
        approvedAmount: '2500',
        allocatedAmount: '2400',
      });
    });

    it('is enforced by the database even when the service is bypassed', async () => {
      const milestone = await seed('approved');
      const insert = (version: number, allocatedStroops: string) =>
        runtime.query(
          `INSERT INTO milestone_funding_amendments
             (id, milestone_id, version, actor_wallet, reason, allocated_stroops, amended_at)
           VALUES ($1, $2, $3, $4, 'Direct write', $5, NOW())`,
          [
            randomBytes(16).toString('hex'),
            milestone.id,
            version,
            organizationWallet,
            allocatedStroops,
          ],
        );

      await expect(insert(3, '18000000001')).rejects.toMatchObject({
        code: '23514',
        message: 'Allocated amount exceeds the approved budget.',
      });
      // A version that skips ahead is rejected too, so history cannot have gaps.
      await expect(insert(5, '1')).rejects.toMatchObject({
        code: '23514',
        message: 'Funding version 5 must follow version 2.',
      });
      expect(await fundingRows(milestone.id)).toHaveLength(2);
    });
  });

  describe('corrections', () => {
    it('append new versions and audit entries and leave earlier ones untouched', async () => {
      const milestone = await seed('disbursed');
      const rowsBefore = await fundingRows(milestone.id);
      const auditBefore = await auditRows(milestone.id);
      expect(rowsBefore).toHaveLength(4);
      expect(auditBefore).toHaveLength(4);

      unwrap(
        await service.amendFunding(organization, milestone.id, {
          changes: { disbursedAmount: '1200' },
          reason: 'Bank statement reconciliation',
        }),
      );
      unwrap(
        await service.amendFunding(reviewer, milestone.id, {
          changes: { approvedAmount: '3200' },
          reason: 'Approval reduced after budget review',
        }),
      );

      const rowsAfter = await fundingRows(milestone.id);
      const auditAfter = await auditRows(milestone.id);
      // Earlier versions and audit rows are byte-for-byte what they were.
      expect(rowsAfter.slice(0, 4)).toEqual(rowsBefore);
      expect(auditAfter.slice(0, 4)).toEqual(auditBefore);

      expect(rowsAfter.slice(4)).toEqual([
        expect.objectContaining({
          version: 5,
          actor_wallet: organizationWallet,
          reason: 'Bank statement reconciliation',
          committed_stroops: null,
          approved_stroops: null,
          allocated_stroops: null,
          disbursed_stroops: '12000000000',
        }),
        expect.objectContaining({
          version: 6,
          actor_wallet: reviewerWallet,
          reason: 'Approval reduced after budget review',
          committed_stroops: null,
          approved_stroops: '32000000000',
          allocated_stroops: null,
          disbursed_stroops: null,
        }),
      ]);
      // The corrected-away figure is still on record in its original version.
      expect(rowsAfter[3].disbursed_stroops).toBe('12505000000');

      expect(
        auditAfter.slice(4).map((row) => [row.action, row.actor_wallet, row.metadata_json]),
      ).toEqual([
        [
          'milestone_funding_amended',
          organizationWallet,
          {
            milestoneId: milestone.id,
            version: 5,
            reason: 'Bank statement reconciliation',
            changedFields: { disbursedAmount: '1200' },
          },
        ],
        [
          'milestone_funding_amended',
          reviewerWallet,
          {
            milestoneId: milestone.id,
            version: 6,
            reason: 'Approval reduced after budget review',
            changedFields: { approvedAmount: '3200' },
          },
        ],
      ]);
      // Each audit entry carries the same time as the version it describes.
      expect(auditAfter.slice(4).map((row) => row.created_at)).toEqual(
        rowsAfter.slice(4).map((row) => row.amended_at),
      );

      expect(await currentFunding(milestone.id)).toEqual({
        version: 6,
        committedAmount: '4000',
        approvedAmount: '3200',
        allocatedAmount: '3000',
        disbursedAmount: '1200',
      });
    });

    it('cannot rewrite or delete funding versions or their audit entries', async () => {
      const milestone = await seed('allocated');
      for (const statement of [
        `UPDATE milestone_funding_amendments SET allocated_stroops = 1 WHERE milestone_id = $1`,
        `DELETE FROM milestone_funding_amendments WHERE milestone_id = $1`,
        `UPDATE audit_events SET summary = 'changed' WHERE metadata_json->>'milestoneId' = $1`,
        `DELETE FROM audit_events WHERE metadata_json->>'milestoneId' = $1`,
      ]) {
        await expect(runtime.query(statement, [milestone.id]), statement).rejects.toMatchObject({
          code: '42501',
        });
      }
      expect(await fundingRows(milestone.id)).toHaveLength(3);
      expect(await auditRows(milestone.id)).toHaveLength(3);
    });

    it('rejects a correction that changes nothing', async () => {
      const milestone = await seed('approved');
      expect(
        await service.amendFunding(reviewer, milestone.id, {
          changes: { approvedAmount: '1800' },
          reason: 'Re-enter the same approval',
        }),
      ).toMatchObject({ ok: false, status: 409 });
      expect(await fundingRows(milestone.id)).toHaveLength(2);
    });
  });
});
