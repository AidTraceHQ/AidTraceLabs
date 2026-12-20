import { describe, expect, it } from 'vitest';
import { OrganizationScopeError, evaluateDisbursementOverBudget } from '../server/risk-disbursement-over-budget.js';

const S = { organizationWallet: 'ORG_A' };
const budget = { organizationWallet: 'ORG_A', programmeId: 'p1', currency: 'USD', approvedAmount: 1000.25 };
const d = (o = {}) => ({ id: 'd1', organizationWallet: 'ORG_A', programmeId: 'p1', currency: 'USD', amount: 1000.25, at: 'now', ...o });

describe('risk-disbursement-over-budget (#349)', () => {
  it('triggers only above the exact approved amount for the same programme/currency', () => {
    const r = evaluateDisbursementOverBudget(S, [d(), d({ id: 'd2', amount: 1000.26 }), d({ id: 'd3', currency: 'EUR', amount: 5000 })], [budget], 'now');
    expect(r.map((x) => x.disbursementId)).toEqual(['d2']);
    expect(r[0].measured.overage).toBeCloseTo(0.01);
    expect(r[0].explanation).not.toMatch(/fraud/i);
  });
  it('is organization-scoped', () => {
    expect(() => evaluateDisbursementOverBudget(S, [d({ organizationWallet: 'ORG_B' })], [budget], 'now')).toThrow(OrganizationScopeError);
  });
});
