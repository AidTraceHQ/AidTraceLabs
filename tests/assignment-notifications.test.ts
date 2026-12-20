import { describe, expect, it } from 'vitest';
import { OrganizationScopeError, notifyOnActivation } from '../server/assignment-notifications.js';

const S = { organizationWallet: 'ORG_A' };
const a = (o = {}) => ({ id: 'a1', organizationWallet: 'ORG_A', assignee: 'G_REVIEWER', state: 'active', conflictOfInterest: false, ...o });

describe('assignment notifications (#348)', () => {
  it('creates one notification and no duplicates on retry', () => {
    const first = notifyOnActivation(S, [], a(), 'key-1', 'now');
    expect(first).toHaveLength(1);
    expect(first[0].label).toBe('review_assigned');
    expect(notifyOnActivation(S, first, a(), 'key-2', 'now')).toHaveLength(1);
  });
  it('ignores revoked or conflicted assignments', () => {
    expect(notifyOnActivation(S, [], a({ state: 'revoked' }), 'k', 'now')).toEqual([]);
    expect(notifyOnActivation(S, [], a({ conflictOfInterest: true }), 'k', 'now')).toEqual([]);
  });
  it('isolates recipients by organization', () => {
    expect(() => notifyOnActivation({ organizationWallet: 'ORG_B' }, [], a(), 'k', 'now')).toThrow(OrganizationScopeError);
  });
});
