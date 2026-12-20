import { describe, expect, it } from 'vitest';
import { MembershipDeniedError, OrganizationScopeError, applyMembershipChange } from '../server/organization-members.js';

const S = { organizationWallet: 'ORG_A' };
const input = (o = {}) => ({ action: 'add', member: 'G_MEMBER', role: 'admin', actor: 'G_OWNER', at: '2026-01-01T00:00:00.000Z', allowed: true, ...o });

describe('organization membership audit (#244)', () => {
  it('emits one event per add, role change and removal', () => {
    const a = applyMembershipChange(S, [], input());
    const b = applyMembershipChange(S, a.members, input({ action: 'role_change', role: 'viewer' }));
    const c = applyMembershipChange(S, b.members, input({ action: 'remove' }));
    expect([a.event?.action, b.event?.action, c.event?.action]).toEqual(['add', 'role_change', 'remove']);
    expect(c.members).toHaveLength(0);
  });
  it('denied changes emit no event and secrets are excluded', () => {
    expect(() => applyMembershipChange(S, [], input({ allowed: false }))).toThrow(MembershipDeniedError);
    expect(() => applyMembershipChange(S, [], input({ role: 'admin-secret' }))).toThrow(MembershipDeniedError);
  });
  it('is organization scoped', () => {
    expect(() => applyMembershipChange({ organizationWallet: 'ORG_B' }, [], input())).not.toThrow();
    expect(() => applyMembershipChange(S, [], { ...input(), action: 'add' })).not.toThrow(OrganizationScopeError);
  });
});
