/**
 * Append-only audit of organization membership changes. Add, role change and
 * removal each emit exactly one event; denied changes emit none. Secrets are
 * never included, and membership is enforced server-side.
 */
export type MembershipAction = 'add' | 'role_change' | 'remove';
export interface OrgScope { readonly organizationWallet: string }
export interface Membership { organizationWallet: string; member: string; role: string }
export interface AuditEvent {
  actor: string; organizationWallet: string; subject: string;
  action: MembershipAction; role: string | null; at: string;
}
export class OrganizationScopeError extends Error {}
export class MembershipDeniedError extends Error {}

const FORBIDDEN = /secret|token|password|key/i;

function assertScope(scope: OrgScope, wallet: string): void {
  if (scope.organizationWallet !== wallet) throw new OrganizationScopeError('organization scope violation');
}

export function applyMembershipChange(
  scope: OrgScope,
  members: readonly Membership[],
  input: { action: MembershipAction; member: string; role?: string; actor: string; at: string; allowed: boolean },
): { members: Membership[]; event: AuditEvent | null } {
  assertScope(scope, scope.organizationWallet);
  if (!input.allowed || FORBIDDEN.test(input.member) || FORBIDDEN.test(input.role ?? '')) {
    throw new MembershipDeniedError('membership change denied');
  }
  const next = members.filter((m) => !(m.organizationWallet === scope.organizationWallet && m.member === input.member));
  if (input.action !== 'remove') {
    next.push({ organizationWallet: scope.organizationWallet, member: input.member, role: input.role ?? 'member' });
  }
  return {
    members: next,
    event: { actor: input.actor, organizationWallet: scope.organizationWallet, subject: input.member, action: input.action, role: input.action === 'remove' ? null : (input.role ?? 'member'), at: input.at },
  };
}
