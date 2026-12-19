/**
 * Explainable risk indicator for large budget changes without an approved amendment.
 *
 * This rule helps reviewers prioritize budget revisions that exceed a documented threshold when no
 * approved amendment covers the new amount. It is an automated prompt for human review, never a
 * finding of wrongdoing, intent, or fraud, and it never automatically rejects a budget revision.
 *
 * All reads and writes are scoped to the authorized organization. Budget corrections append new
 * immutable entries to history rather than mutating earlier revisions.
 */

import { RISK_INDICATOR_NOTICE } from './risk-indicators.js';

export const UNAPPROVED_BUDGET_CHANGE_RULE_ID = 'unapproved-budget-change' as const;

export const UNAPPROVED_BUDGET_CHANGE_RULE_NAME =
  'Large budget change without an approved amendment' as const;

export type BudgetAmendmentStatus = 'draft' | 'pending' | 'approved' | 'rejected';

export interface AuthorizedOrganizationScope {
  readonly organizationWallet: string;
}

export interface BudgetAmendment {
  readonly id: string;
  readonly organizationWallet: string;
  readonly budgetId: string;
  readonly approvedAmount: number;
  readonly status: BudgetAmendmentStatus;
  readonly approvedAt: string | null;
}

export interface BudgetCorrectionInput {
  readonly budgetId: string;
  readonly organizationWallet: string;
  readonly previousAmount: number;
  readonly newAmount: number;
  readonly actor: string;
  readonly changedAt: string;
  readonly reason: string;
  readonly amendmentId?: string | null;
}

export interface BudgetRevision {
  readonly version: number;
  readonly budgetId: string;
  readonly organizationWallet: string;
  readonly previousAmount: number;
  readonly newAmount: number;
  readonly actor: string;
  readonly changedAt: string;
  readonly reason: string;
  readonly amendmentId: string | null;
}

export type BudgetCorrectionHistory = readonly BudgetRevision[];

export interface UnapprovedBudgetChangeConfig {
  /**
   * Documented percentage threshold in basis points (100 bps = 1%).
   * Changes strictly above this threshold trigger the indicator when no approved amendment covers
   * the new amount.
   */
  thresholdBasisPoints: number;
  /**
   * Optional absolute amount threshold. When set, changes strictly above this absolute difference
   * also trigger the indicator when no approved amendment covers the new amount.
   */
  thresholdAbsoluteAmount: number | null;
}

export const DEFAULT_UNAPPROVED_BUDGET_CHANGE_CONFIG: Readonly<UnapprovedBudgetChangeConfig> =
  Object.freeze({
    thresholdBasisPoints: 1000, // 10%
    thresholdAbsoluteAmount: null,
  });

export interface UnapprovedBudgetChangeIndicator {
  readonly ruleId: typeof UNAPPROVED_BUDGET_CHANGE_RULE_ID;
  readonly rule: typeof UNAPPROVED_BUDGET_CHANGE_RULE_NAME;
  readonly organizationWallet: string;
  readonly budgetId: string;
  readonly recordIds: readonly string[];
  readonly explanation: string;
  readonly data: Readonly<{
    budgetId: string;
    version: number;
    previousAmount: number;
    newAmount: number;
    absoluteChange: number;
    changeBasisPoints: number | null;
    thresholdBasisPoints: number;
    thresholdPercent: number;
    thresholdAbsoluteAmount: number | null;
    amendmentId: string | null;
    coveredByApprovedAmendment: boolean;
  }>;
  readonly evaluatedAt: string;
  readonly notice: string;
}

export class OrganizationScopeError extends Error {
  readonly status = 403 as const;

  constructor(message: string) {
    super(message);
    this.name = 'OrganizationScopeError';
  }
}

function normalizeRequiredText(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new RangeError(`${label} is required.`);
  }
  return value.trim();
}

function normalizeTimestamp(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new RangeError(`${label} must be a valid ISO 8601 timestamp.`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.valueOf())) {
    throw new RangeError(`${label} must be a valid ISO 8601 timestamp.`);
  }
  return parsed.toISOString();
}

function assertNonNegativeAmount(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer.`);
  }
}

function resolveOrganizationWallet(scope: AuthorizedOrganizationScope): string {
  const wallet = scope?.organizationWallet;
  if (typeof wallet !== 'string' || !wallet.trim()) {
    throw new OrganizationScopeError('Authorized organization scope is required.');
  }
  return wallet.trim();
}

function resolveConfig(
  overrides?: Partial<UnapprovedBudgetChangeConfig>,
): UnapprovedBudgetChangeConfig {
  const config: UnapprovedBudgetChangeConfig = {
    ...DEFAULT_UNAPPROVED_BUDGET_CHANGE_CONFIG,
    ...overrides,
  };
  if (
    !Number.isSafeInteger(config.thresholdBasisPoints) ||
    config.thresholdBasisPoints < 0 ||
    config.thresholdBasisPoints > 100_000
  ) {
    throw new RangeError('thresholdBasisPoints must be a safe integer between 0 and 100000.');
  }
  if (
    config.thresholdAbsoluteAmount !== null &&
    (!Number.isSafeInteger(config.thresholdAbsoluteAmount) || config.thresholdAbsoluteAmount < 0)
  ) {
    throw new RangeError('thresholdAbsoluteAmount must be null or a non-negative safe integer.');
  }
  return config;
}

function isCoveredByApprovedAmendment(
  revision: BudgetRevision,
  approvedAmendments: readonly BudgetAmendment[],
): boolean {
  for (const amendment of approvedAmendments) {
    if (amendment.status !== 'approved') continue;
    if (amendment.organizationWallet !== revision.organizationWallet) continue;
    if (amendment.budgetId !== revision.budgetId) continue;

    if (revision.newAmount >= revision.previousAmount) {
      if (amendment.approvedAmount >= revision.newAmount) {
        return true;
      }
    } else if (amendment.approvedAmount === revision.newAmount) {
      return true;
    }
  }
  return false;
}

/**
 * Appends a budget correction to history within the authorized organization scope.
 * Never mutates the existing history and never automatically rejects a budget revision.
 */
export function appendBudgetCorrection(
  scope: AuthorizedOrganizationScope,
  history: BudgetCorrectionHistory,
  input: BudgetCorrectionInput,
): BudgetCorrectionHistory {
  const authorizedOrg = resolveOrganizationWallet(scope);
  const inputOrg = normalizeRequiredText(input.organizationWallet, 'organizationWallet');
  if (inputOrg !== authorizedOrg) {
    throw new OrganizationScopeError(
      'Budget correction write denied: target organization does not match the authorized organization.',
    );
  }

  for (const existing of history) {
    if (existing.organizationWallet !== authorizedOrg) {
      throw new OrganizationScopeError(
        'Budget correction write denied: history contains entries outside the authorized organization.',
      );
    }
  }

  const budgetId = normalizeRequiredText(input.budgetId, 'budgetId');
  const actor = normalizeRequiredText(input.actor, 'actor');
  const reason = normalizeRequiredText(input.reason, 'reason');
  const changedAt = normalizeTimestamp(input.changedAt, 'changedAt');
  assertNonNegativeAmount(input.previousAmount, 'previousAmount');
  assertNonNegativeAmount(input.newAmount, 'newAmount');

  const amendmentId =
    input.amendmentId === undefined || input.amendmentId === null
      ? null
      : normalizeRequiredText(input.amendmentId, 'amendmentId');

  const nextVersion = history.length + 1;
  const entry: BudgetRevision = Object.freeze({
    version: nextVersion,
    budgetId,
    organizationWallet: authorizedOrg,
    previousAmount: input.previousAmount,
    newAmount: input.newAmount,
    actor,
    changedAt,
    reason,
    amendmentId,
  });

  return Object.freeze([...history, entry]);
}

/**
 * Reads budget correction history strictly scoped to the authorized organization.
 */
export function listBudgetCorrectionHistory(
  scope: AuthorizedOrganizationScope,
  history: BudgetCorrectionHistory,
  budgetId?: string,
): BudgetCorrectionHistory {
  const authorizedOrg = resolveOrganizationWallet(scope);
  const targetBudgetId =
    budgetId === undefined ? null : normalizeRequiredText(budgetId, 'budgetId');

  const scoped = history.filter(
    (entry) =>
      entry.organizationWallet === authorizedOrg &&
      (targetBudgetId === null || entry.budgetId === targetBudgetId),
  );
  return Object.freeze(scoped);
}

/**
 * Evaluates budget revisions within the authorized organization and flags changes strictly above
 * the documented threshold when no approved amendment from the same organization covers the new
 * amount.
 */
export function evaluateUnapprovedBudgetChanges(
  scope: AuthorizedOrganizationScope,
  revisions: BudgetCorrectionHistory,
  amendments: readonly BudgetAmendment[],
  evaluatedAt: Date,
  overrides?: Partial<UnapprovedBudgetChangeConfig>,
): UnapprovedBudgetChangeIndicator[] {
  const authorizedOrg = resolveOrganizationWallet(scope);
  if (!(evaluatedAt instanceof Date) || Number.isNaN(evaluatedAt.valueOf())) {
    throw new RangeError('evaluatedAt must be a valid Date.');
  }

  const config = resolveConfig(overrides);
  const evaluatedAtText = evaluatedAt.toISOString();
  const thresholdPercent = config.thresholdBasisPoints / 100;

  const scopedRevisions = revisions.filter((rev) => rev.organizationWallet === authorizedOrg);
  const scopedApprovedAmendments = amendments.filter(
    (amendment) =>
      amendment.organizationWallet === authorizedOrg && amendment.status === 'approved',
  );

  const indicators: UnapprovedBudgetChangeIndicator[] = [];

  for (const revision of [...scopedRevisions].sort(
    (a, b) =>
      (a.budgetId < b.budgetId ? -1 : a.budgetId > b.budgetId ? 1 : 0) || a.version - b.version,
  )) {
    const absoluteChange = Math.abs(revision.newAmount - revision.previousAmount);
    if (absoluteChange === 0) continue;

    const changeBasisPoints =
      revision.previousAmount === 0
        ? null
        : Math.floor((absoluteChange * 10_000) / revision.previousAmount);

    const exceedsPercentThreshold =
      changeBasisPoints === null ? true : changeBasisPoints > config.thresholdBasisPoints;
    const exceedsAbsoluteThreshold =
      config.thresholdAbsoluteAmount !== null && absoluteChange > config.thresholdAbsoluteAmount;

    if (!exceedsPercentThreshold && !exceedsAbsoluteThreshold) continue;

    const covered = isCoveredByApprovedAmendment(revision, scopedApprovedAmendments);
    if (covered) continue;

    const changeSummary =
      changeBasisPoints === null
        ? `from 0 to ${revision.newAmount} (absolute change ${absoluteChange})`
        : `by ${changeBasisPoints / 100}% (from ${revision.previousAmount} to ${revision.newAmount})`;

    const thresholdSummary =
      config.thresholdAbsoluteAmount === null
        ? `${thresholdPercent}% (${config.thresholdBasisPoints} bps)`
        : `${thresholdPercent}% (${config.thresholdBasisPoints} bps) or ${config.thresholdAbsoluteAmount} absolute units`;

    indicators.push(
      Object.freeze({
        ruleId: UNAPPROVED_BUDGET_CHANGE_RULE_ID,
        rule: UNAPPROVED_BUDGET_CHANGE_RULE_NAME,
        organizationWallet: authorizedOrg,
        budgetId: revision.budgetId,
        recordIds: Object.freeze([`${revision.budgetId}:v${revision.version}`]),
        explanation:
          `Budget "${revision.budgetId}" revision v${revision.version} changed ${changeSummary}, ` +
          `exceeding the documented threshold of ${thresholdSummary}, with no approved amendment covering the new amount. ` +
          'An amendment may still be pending approval or recorded under another reference.',
        data: Object.freeze({
          budgetId: revision.budgetId,
          version: revision.version,
          previousAmount: revision.previousAmount,
          newAmount: revision.newAmount,
          absoluteChange,
          changeBasisPoints,
          thresholdBasisPoints: config.thresholdBasisPoints,
          thresholdPercent,
          thresholdAbsoluteAmount: config.thresholdAbsoluteAmount,
          amendmentId: revision.amendmentId,
          coveredByApprovedAmendment: false,
        }),
        evaluatedAt: evaluatedAtText,
        notice: RISK_INDICATOR_NOTICE,
      }),
    );
  }

  return indicators;
}
