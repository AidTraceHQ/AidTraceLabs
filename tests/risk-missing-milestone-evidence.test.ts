import { describe, expect, it } from 'vitest';
import { OrganizationScopeError, evaluateMissingMilestoneEvidence, correctMilestone } from '../server/risk-missing-milestone-evidence.js';

const SCOPE = { organizationWallet: 'ORG_A' };
const m = (o = {}) => ({ id: 'm1', organizationWallet: 'ORG_A', programmeId: 'p1', state: 'completed', requiresEvidence: true, evidenceLink: null, version: 1, correctedAt: null, ...o });

describe('risk-missing-milestone-evidence (#350)', () => {
  it('flags only completed, required-evidence milestones with no link', () => {
    const r = evaluateMissingMilestoneEvidence(SCOPE, [m(), m({ id: 'm2', requiresEvidence: false }), m({ id: 'm3', state: 'planned' }), m({ id: 'm4', evidenceLink: 'ipfs://x' })], '2026-01-01T00:00:00.000Z');
    expect(r.map((x) => x.milestoneId)).toEqual(['m1']);
    expect(r[0].explanation).toMatch(/evidence/i);
    expect(r[0].explanation).not.toMatch(/fraud/i);
  });
  it('is organization-scoped', () => {
    expect(() => evaluateMissingMilestoneEvidence(SCOPE, [m({ organizationWallet: 'ORG_B' })], 'x')).toThrow(OrganizationScopeError);
  });
  it('append-only correction preserves history and recomputes status', () => {
    const h = correctMilestone(SCOPE, [m()], { id: 'm1', organizationWallet: 'ORG_A', evidenceLink: 'ipfs://y' });
    expect(h).toHaveLength(2);
    expect(h[0].evidenceLink).toBeNull();
    expect(h[1].version).toBe(2);
    expect(evaluateMissingMilestoneEvidence(SCOPE, h, 'x')).toHaveLength(0);
  });
});
