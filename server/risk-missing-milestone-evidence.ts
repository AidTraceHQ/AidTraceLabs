/**
 * Flags completed milestones whose required evidence is missing. Optional
 * evidence never triggers; corrections recompute status and preserve history.
 * This is an explainable prompt for review, never a finding of fraud.
 * All reads/writes are scoped to the authorized organization.
 */
import { RISK_INDICATOR_NOTICE } from './risk-indicators.js';

export const MISSING_MILESTONE_EVIDENCE_RULE_ID = 'missing-milestone-evidence' as const;
export type OrgScope = { readonly organizationWallet: string };

export interface Milestone {
  id: string; organizationWallet: string; programmeId: string;
  state: 'planned' | 'completed'; requiresEvidence: boolean;
  evidenceLink: string | null; version: number; correctedAt: string | null;
}

export class OrganizationScopeError extends Error {}

function assertScope(scope: OrgScope, wallet: string): void {
  if (scope.organizationWallet !== wallet) throw new OrganizationScopeError('organization scope violation');
}

export interface Indicator {
  ruleId: typeof MISSING_MILESTONE_EVIDENCE_RULE_ID;
  organizationWallet: string; milestoneId: string;
  explanation: string; measured: Readonly<{ state: string; requiresEvidence: boolean; hasEvidenceLink: boolean; version: number }>;
  evaluatedAt: string; notice: string;
}

export function evaluateMissingMilestoneEvidence(scope: OrgScope, milestones: readonly Milestone[], evaluatedAt: string): Indicator[] {
  const out: Indicator[] = [];
  for (const m of milestones) {
    assertScope(scope, m.organizationWallet);
    if (m.state !== 'completed' || !m.requiresEvidence || m.evidenceLink) continue;
    out.push({
      ruleId: MISSING_MILESTONE_EVIDENCE_RULE_ID,
      organizationWallet: scope.organizationWallet,
      milestoneId: m.id,
      explanation: `Completed milestone ${m.id} requires evidence but has no linked evidence document (version ${m.version}).`,
      measured: { state: m.state, requiresEvidence: m.requiresEvidence, hasEvidenceLink: false, version: m.version },
      evaluatedAt,
      notice: RISK_INDICATOR_NOTICE,
    });
  }
  return out;
}

/** Corrections append a new version and never mutate the prior row. */
export function correctMilestone(scope: OrgScope, history: readonly Milestone[], patch: Partial<Milestone> & { id: string; organizationWallet: string }): Milestone[] {
  assertScope(scope, patch.organizationWallet);
  const prior = history.filter((m) => m.id === patch.id);
  const latest = prior[prior.length - 1];
  const next: Milestone = { ...(latest ?? { programmeId: '', state: 'planned', requiresEvidence: false, evidenceLink: null, version: 0, correctedAt: null }), ...patch, version: (latest?.version ?? 0) + 1, correctedAt: new Date().toISOString() };
  return [...history, next];
}
