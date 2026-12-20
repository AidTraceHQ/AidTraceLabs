/**
 * Flags disbursements that exceed the approved budget for the same
 * programme/currency. Explainable review prompt, never a fraud accusation;
 * prior evaluations are preserved and all reads/writes are org-scoped.
 */
import { RISK_INDICATOR_NOTICE } from './risk-indicators.js';

export const DISBURSEMENT_OVER_BUDGET_RULE_ID = 'disbursement-over-budget' as const;
export interface OrgScope { readonly organizationWallet: string }
export interface Disbursement {
  id: string; organizationWallet: string; programmeId: string;
  currency: string; amount: number; at: string;
}
export interface Budget {
  programmeId: string; currency: string; approvedAmount: number; organizationWallet: string;
}
export class OrganizationScopeError extends Error {}

export interface Indicator {
  ruleId: typeof DISBURSEMENT_OVER_BUDGET_RULE_ID;
  organizationWallet: string; disbursementId: string; programmeId: string; currency: string;
  explanation: string;
  measured: Readonly<{ recorded: number; approved: number; overage: number }>;
  evaluatedAt: string; notice: string;
}

export function evaluateDisbursementOverBudget(
  scope: OrgScope,
  disbursements: readonly Disbursement[],
  budgets: readonly Budget[],
  evaluatedAt: string,
): Indicator[] {
  const out: Indicator[] = [];
  for (const d of disbursements) {
    if (d.organizationWallet !== scope.organizationWallet) throw new OrganizationScopeError('organization scope violation');
    const budget = budgets.find((b) => b.organizationWallet === scope.organizationWallet && b.programmeId === d.programmeId && b.currency === d.currency);
    if (!budget) continue;
    if (d.amount <= budget.approvedAmount) continue;
    out.push({
      ruleId: DISBURSEMENT_OVER_BUDGET_RULE_ID,
      organizationWallet: scope.organizationWallet,
      disbursementId: d.id, programmeId: d.programmeId, currency: d.currency,
      explanation: `Recorded disbursement ${{ d.amount }} ${{ d.currency }} exceeds the approved budget ${{ budget.approvedAmount }} for programme ${{ d.programmeId }}.`,
      measured: { recorded: d.amount, approved: budget.approvedAmount, overage: d.amount - budget.approvedAmount },
      evaluatedAt, notice: RISK_INDICATOR_NOTICE,
    });
  }
  return out;
}
