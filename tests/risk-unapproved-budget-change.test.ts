import { describe, expect, it } from 'vitest';
import { RISK_INDICATOR_NOTICE } from '../server/risk-indicators.js';
import {
  DEFAULT_UNAPPROVED_BUDGET_CHANGE_CONFIG,
  OrganizationScopeError,
  UNAPPROVED_BUDGET_CHANGE_RULE_ID,
  appendBudgetCorrection,
  evaluateUnapprovedBudgetChanges,
  listBudgetCorrectionHistory,
  type AuthorizedOrganizationScope,
  type BudgetAmendment,
  type BudgetCorrectionHistory,
  type BudgetCorrectionInput,
} from '../server/risk-unapproved-budget-change.js';

const ORG_A = 'GORGANIZATIONAEXAMPLEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ORG_B = 'GORGANIZATIONBEXAMPLEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const SCOPE_A: AuthorizedOrganizationScope = { organizationWallet: ORG_A };
const SCOPE_B: AuthorizedOrganizationScope = { organizationWallet: ORG_B };
const NOW = new Date('2026-07-01T12:00:00Z');

function correctionInput(overrides: Partial<BudgetCorrectionInput> = {}): BudgetCorrectionInput {
  return {
    budgetId: 'budget-2026-q3',
    organizationWallet: ORG_A,
    previousAmount: 100_000,
    newAmount: 125_000,
    actor: 'finance-reviewer',
    changedAt: '2026-07-01T10:00:00Z',
    reason: 'Updated procurement estimate',
    ...overrides,
  };
}

function amendment(overrides: Partial<BudgetAmendment> = {}): BudgetAmendment {
  return {
    id: 'amend-001',
    organizationWallet: ORG_A,
    budgetId: 'budget-2026-q3',
    approvedAmount: 125_000,
    status: 'approved',
    approvedAt: '2026-06-30T15:00:00Z',
    ...overrides,
  };
}

describe('risk-unapproved-budget-change', () => {
  describe('trigger behavior and threshold reporting', () => {
    it('flags a budget change above the documented threshold when no approved amendment covers it', () => {
      const history = appendBudgetCorrection(SCOPE_A, [], correctionInput());
      const indicators = evaluateUnapprovedBudgetChanges(SCOPE_A, history, [], NOW);

      expect(indicators).toHaveLength(1);
      expect(indicators[0]).toMatchObject({
        ruleId: UNAPPROVED_BUDGET_CHANGE_RULE_ID,
        organizationWallet: ORG_A,
        budgetId: 'budget-2026-q3',
        recordIds: ['budget-2026-q3:v1'],
        evaluatedAt: '2026-07-01T12:00:00.000Z',
        notice: RISK_INDICATOR_NOTICE,
        data: {
          budgetId: 'budget-2026-q3',
          version: 1,
          previousAmount: 100_000,
          newAmount: 125_000,
          absoluteChange: 25_000,
          changeBasisPoints: 2500,
          thresholdBasisPoints: DEFAULT_UNAPPROVED_BUDGET_CHANGE_CONFIG.thresholdBasisPoints,
          thresholdPercent: 10,
          thresholdAbsoluteAmount: null,
          amendmentId: null,
          coveredByApprovedAmendment: false,
        },
      });
      expect(indicators[0].explanation).toContain('10% (1000 bps)');
    });

    it('does not flag when an approved amendment covers the new amount', () => {
      const history = appendBudgetCorrection(
        SCOPE_A,
        [],
        correctionInput({ newAmount: 125_000, amendmentId: 'amend-001' }),
      );

      expect(
        evaluateUnapprovedBudgetChanges(
          SCOPE_A,
          history,
          [amendment({ approvedAmount: 125_000 })],
          NOW,
        ),
      ).toEqual([]);
      expect(
        evaluateUnapprovedBudgetChanges(
          SCOPE_A,
          history,
          [amendment({ approvedAmount: 130_000 })],
          NOW,
        ),
      ).toEqual([]);
    });

    it('flags when amendments are draft, pending, rejected, or do not cover the new amount', () => {
      const history = appendBudgetCorrection(SCOPE_A, [], correctionInput({ newAmount: 125_000 }));
      const nonCoveringAmendments: BudgetAmendment[] = [
        amendment({ id: 'a1', status: 'draft', approvedAmount: 150_000 }),
        amendment({ id: 'a2', status: 'pending', approvedAmount: 150_000 }),
        amendment({ id: 'a3', status: 'rejected', approvedAmount: 150_000 }),
        amendment({ id: 'a4', status: 'approved', approvedAmount: 120_000 }),
      ];

      const indicators = evaluateUnapprovedBudgetChanges(
        SCOPE_A,
        history,
        nonCoveringAmendments,
        NOW,
      );
      expect(indicators).toHaveLength(1);
      expect(indicators[0].data.coveredByApprovedAmendment).toBe(false);
    });

    it('never infers intent or fraud in its wording', () => {
      const history = appendBudgetCorrection(SCOPE_A, [], correctionInput({ newAmount: 250_000 }));
      const indicators = evaluateUnapprovedBudgetChanges(SCOPE_A, history, [], NOW);
      const serialized = JSON.stringify(indicators);

      expect(serialized).not.toMatch(
        /fraud|scam|steal|stole|theft|corrupt|criminal|guilty|illegal|malicious|intent/i,
      );
      expect(indicators[0].notice).toBe(RISK_INDICATOR_NOTICE);
    });
  });

  describe('boundary and configuration cases', () => {
    it('does not trigger at or below the documented threshold, and triggers just above it', () => {
      let history: BudgetCorrectionHistory = [];
      history = appendBudgetCorrection(
        SCOPE_A,
        history,
        correctionInput({ budgetId: 'at-threshold', previousAmount: 100_000, newAmount: 110_000 }),
      );
      history = appendBudgetCorrection(
        SCOPE_A,
        history,
        correctionInput({
          budgetId: 'below-threshold',
          previousAmount: 100_000,
          newAmount: 105_000,
        }),
      );
      history = appendBudgetCorrection(
        SCOPE_A,
        history,
        correctionInput({
          budgetId: 'just-above-threshold',
          previousAmount: 100_000,
          newAmount: 110_010,
        }),
      );

      const indicators = evaluateUnapprovedBudgetChanges(SCOPE_A, history, [], NOW);
      expect(indicators.map((i) => i.budgetId)).toEqual(['just-above-threshold']);
      expect(indicators[0].data.changeBasisPoints).toBe(1001);
    });

    it('supports custom percentage and absolute thresholds and handles zero baseline', () => {
      const history = appendBudgetCorrection(
        SCOPE_A,
        [],
        correctionInput({ budgetId: 'from-zero', previousAmount: 0, newAmount: 5_000 }),
      );

      const indicators = evaluateUnapprovedBudgetChanges(SCOPE_A, history, [], NOW, {
        thresholdBasisPoints: 2000,
        thresholdAbsoluteAmount: 10_000,
      });

      expect(indicators).toHaveLength(1);
      expect(indicators[0].data.changeBasisPoints).toBeNull();
      expect(indicators[0].data.thresholdBasisPoints).toBe(2000);
      expect(indicators[0].data.thresholdAbsoluteAmount).toBe(10_000);
      expect(indicators[0].explanation).toContain('20% (2000 bps) or 10000 absolute units');
    });

    it('requires an exact approved amendment amount for large unapproved budget reductions', () => {
      const history = appendBudgetCorrection(
        SCOPE_A,
        [],
        correctionInput({ previousAmount: 100_000, newAmount: 50_000 }),
      );

      expect(
        evaluateUnapprovedBudgetChanges(
          SCOPE_A,
          history,
          [amendment({ approvedAmount: 100_000 })],
          NOW,
        ),
      ).toHaveLength(1);
      expect(
        evaluateUnapprovedBudgetChanges(
          SCOPE_A,
          history,
          [amendment({ approvedAmount: 50_000 })],
          NOW,
        ),
      ).toEqual([]);
    });
  });

  describe('append-only history without automatic rejection', () => {
    it('appends new revisions without mutating earlier history even when unapproved and large', () => {
      const v1 = appendBudgetCorrection(
        SCOPE_A,
        [],
        correctionInput({
          previousAmount: 100_000,
          newAmount: 150_000,
          reason: 'Initial revision',
        }),
      );
      const v1Snapshot = JSON.parse(JSON.stringify(v1));

      const v2 = appendBudgetCorrection(
        SCOPE_A,
        v1,
        correctionInput({
          previousAmount: 150_000,
          newAmount: 200_000,
          reason: 'Second revision',
        }),
      );

      expect(v1).toHaveLength(1);
      expect(JSON.parse(JSON.stringify(v1))).toEqual(v1Snapshot);
      expect(v2).toHaveLength(2);
      expect(v2.map((entry) => entry.version)).toEqual([1, 2]);
    });
  });

  describe('organization authorization scoping', () => {
    it('denies writes targeting another organization or containing another organization in history', () => {
      expect(() =>
        appendBudgetCorrection(SCOPE_A, [], correctionInput({ organizationWallet: ORG_B })),
      ).toThrow(OrganizationScopeError);

      const orgBHistory = appendBudgetCorrection(
        SCOPE_B,
        [],
        correctionInput({ organizationWallet: ORG_B }),
      );
      expect(() =>
        appendBudgetCorrection(
          SCOPE_A,
          orgBHistory,
          correctionInput({ organizationWallet: ORG_A }),
        ),
      ).toThrow(OrganizationScopeError);
    });

    it('rejects empty organization scope', () => {
      expect(() =>
        evaluateUnapprovedBudgetChanges({ organizationWallet: '   ' }, [], [], NOW),
      ).toThrow(OrganizationScopeError);
    });

    it('scopes reads and amendment coverage strictly to the authorized organization', () => {
      const orgAHistory = appendBudgetCorrection(
        SCOPE_A,
        [],
        correctionInput({ organizationWallet: ORG_A, budgetId: 'shared-id', newAmount: 150_000 }),
      );
      const orgBHistory = appendBudgetCorrection(
        SCOPE_B,
        [],
        correctionInput({ organizationWallet: ORG_B, budgetId: 'shared-id', newAmount: 150_000 }),
      );
      const combinedHistory = [...orgAHistory, ...orgBHistory];

      expect(listBudgetCorrectionHistory(SCOPE_A, combinedHistory)).toEqual(orgAHistory);

      // Org B's approved amendment must not cover Org A's budget change.
      const orgBAmendment = amendment({
        organizationWallet: ORG_B,
        budgetId: 'shared-id',
        approvedAmount: 200_000,
      });
      const indicators = evaluateUnapprovedBudgetChanges(
        SCOPE_A,
        combinedHistory,
        [orgBAmendment],
        NOW,
      );

      expect(indicators).toHaveLength(1);
      expect(indicators[0].organizationWallet).toBe(ORG_A);
    });
  });

  describe('validation and error handling', () => {
    it('rejects invalid evaluation timestamps, thresholds, and revision inputs', () => {
      expect(() =>
        evaluateUnapprovedBudgetChanges(SCOPE_A, [], [], new Date('invalid-date')),
      ).toThrow(RangeError);
      expect(() =>
        evaluateUnapprovedBudgetChanges(SCOPE_A, [], [], NOW, { thresholdBasisPoints: -1 }),
      ).toThrow(RangeError);
      expect(() =>
        evaluateUnapprovedBudgetChanges(SCOPE_A, [], [], NOW, { thresholdAbsoluteAmount: -5 }),
      ).toThrow(RangeError);
      expect(() =>
        appendBudgetCorrection(SCOPE_A, [], correctionInput({ newAmount: -10 })),
      ).toThrow(RangeError);
      expect(() =>
        appendBudgetCorrection(SCOPE_A, [], correctionInput({ changedAt: 'not-a-date' })),
      ).toThrow(RangeError);
    });
  });
});
