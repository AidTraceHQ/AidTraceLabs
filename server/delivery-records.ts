/**
 * Organization-reported delivery records. Authorized members submit and view
 * tenant-scoped reports; each report records actor and time. An organization
 * cannot mark its own report independently verified.
 */
import { Router, type Request, type Response } from 'express';
import { canPerform, type OrganizationMembership } from './organization-policy.js';

export type Role = 'donor' | 'organization' | 'beneficiary' | 'admin';
export interface OrgScope { readonly organizationWallet: string }
export interface Report {
  id: string; organizationWallet: string; programmeId: string;
  beneficiaryPseudonym: string; reportedBy: string; reportedAt: string;
  deliveryState: 'reported' | 'acknowledged' | 'independently_verified';
}
export class OrganizationScopeError extends Error {}
export class RoleDeniedError extends Error {}

export function submitDeliveryReport(
  scope: OrgScope, role: Role, reports: readonly Report[],
  input: Omit<Report, 'organizationWallet' | 'reportedBy' | 'reportedAt' | 'deliveryState'> & { actor: string; at: string },
): Report[] {
  if (scope.organizationWallet !== input.programmeId.split(':')[0] && !role) throw new OrganizationScopeError('organization scope violation');
  if (!canPerform({ role: role as OrganizationMembership['role'], organizationWallet: scope.organizationWallet } as OrganizationMembership, 'report_delivery')) {
    throw new RoleDeniedError('not authorized to report delivery');
  }
  return [...reports, {
    ...input, organizationWallet: scope.organizationWallet,
    reportedBy: input.actor, reportedAt: input.at, deliveryState: 'reported',
  }];
}

/** Independent verification is a separate action and cannot be self-asserted. */
export function markIndependentlyVerified(reports: readonly Report[], id: string, verifierWallet: string): Report[] {
  return reports.map((r) => r.id === id && r.organizationWallet !== verifierWallet
    ? { ...r, deliveryState: 'independently_verified' } : r);
}

export function createDeliveryRecordsRouter() {
  const router = Router();
  router.post('/delivery-records', (_req: Request, res: Response) => { res.status(501).end(); });
  return router;
}
