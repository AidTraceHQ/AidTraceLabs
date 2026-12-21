/**
 * Organization-scoped membership policy.
 *
 * This module is a pure, default-deny policy. It does not read the database, the session, or the
 * global `wallet_roles` role. Callers load the acting wallet's membership for one organization on
 * the server and ask this module whether a capability is allowed. Global admin access and
 * Freighter authentication stay in `server/auth.ts` and are not affected by this policy.
 */

export const ORGANIZATION_ROLES = ['owner', 'manager', 'recorder', 'auditor'] as const;
export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

export const ORGANIZATION_CAPABILITIES = [
  'organization:read',
  'record:read',
  'record:create',
  'record:update',
  'record:verify',
  'record:void',
  'audit:read',
  'member:manage',
] as const;
export type OrganizationCapability = (typeof ORGANIZATION_CAPABILITIES)[number];

const ROLE_CAPABILITIES: Readonly<Record<OrganizationRole, readonly OrganizationCapability[]>> = {
  owner: [
    'organization:read',
    'record:read',
    'record:create',
    'record:update',
    'record:verify',
    'record:void',
    'audit:read',
    'member:manage',
  ],
  manager: [
    'organization:read',
    'record:read',
    'record:create',
    'record:update',
    'record:verify',
    'record:void',
    'audit:read',
  ],
  recorder: ['organization:read', 'record:read', 'record:create', 'record:update', 'record:verify'],
  auditor: ['organization:read', 'record:read', 'audit:read'],
};

/** A wallet's membership in one organization, as loaded server-side. */
export interface OrganizationMembership {
  organizationWallet: string;
  role: string;
}

export function isOrganizationRole(value: unknown): value is OrganizationRole {
  return typeof value === 'string' && Object.hasOwn(ROLE_CAPABILITIES, value);
}

/** Capabilities granted to a role. Unknown roles receive none. */
export function capabilitiesForRole(role: unknown): readonly OrganizationCapability[] {
  return isOrganizationRole(role) ? ROLE_CAPABILITIES[role] : [];
}

/**
 * Returns true only when the membership belongs to the target organization, its role is known,
 * and that role explicitly grants the capability. Everything else is denied.
 */
export function canPerform(
  membership: OrganizationMembership | null | undefined,
  organizationWallet: string,
  capability: OrganizationCapability,
): boolean {
  if (!membership || !organizationWallet) return false;
  if (membership.organizationWallet !== organizationWallet) return false;
  return capabilitiesForRole(membership.role).includes(capability);
}
