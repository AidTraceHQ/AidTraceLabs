import { describe, expect, it } from 'vitest';
import { RoleDeniedError, markIndependentlyVerified, submitDeliveryReport } from '../server/delivery-records.js';

const S = { organizationWallet: 'ORG_A' };
const input = { id: 'r1', programmeId: 'p1', beneficiaryPseudonym: 'pseudo', actor: 'G_MEMBER', at: '2026-01-01T00:00:00.000Z' };

describe('delivery records api (#271)', () => {
  it('records actor and time for an authorized report', () => {
    const r = submitDeliveryReport(S, 'organization', [], input);
    expect(r[0]).toMatchObject({ reportedBy: 'G_MEMBER', reportedAt: input.at, deliveryState: 'reported', organizationWallet: 'ORG_A' });
  });
  it('denies unauthorized roles', () => {
    expect(() => submitDeliveryReport(S, 'donor', [], input)).toThrow(RoleDeniedError);
  });
  it('does not let the organization verify its own report', () => {
    const r = submitDeliveryReport(S, 'organization', [], input);
    expect(markIndependentlyVerified(r, 'r1', 'ORG_A')[0].deliveryState).toBe('reported');
    expect(markIndependentlyVerified(r, 'r1', 'G_AUDITOR')[0].deliveryState).toBe('independently_verified');
  });
});
