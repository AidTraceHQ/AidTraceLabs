/**
 * In-app notifications when an auditor assignment becomes active. Activation
 * creates one notification; retries are idempotent; revoked or conflicted
 * assignments are not actionable. Content uses fixed, safe labels and all
 * reads/writes are scoped to the authorized organization.
 */
export interface OrgScope { readonly organizationWallet: string }
export interface Assignment {
  id: string; organizationWallet: string; assignee: string;
  state: 'requested' | 'active' | 'declined' | 'revoked'; conflictOfInterest: boolean;
}
export interface Notification {
  id: string; organizationWallet: string; recipient: string;
  label: 'review_assigned'; assignmentId: string; createdAt: string;
}
export class OrganizationScopeError extends Error {}

export function notifyOnActivation(
  scope: OrgScope,
  notifications: readonly Notification[],
  assignment: Assignment,
  key: string,
  now: string,
): Notification[] {
  if (scope.organizationWallet !== assignment.organizationWallet) throw new OrganizationScopeError('organization scope violation');
  if (assignment.state !== 'active' || assignment.conflictOfInterest) return [...notifications];
  if (notifications.some((n) => n.assignmentId === assignment.id)) return [...notifications]; // idempotent retry
  return [...notifications, {
    id: key, organizationWallet: scope.organizationWallet,
    recipient: assignment.assignee, label: 'review_assigned',
    assignmentId: assignment.id, createdAt: now,
  }];
}
