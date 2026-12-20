/**
 * Audit entity links (issue #313).
 *
 * Validation and membership enforcement for audit rows that reference 2.0
 * entities. The allowlist is organization-scoped on purpose: beneficiary
 * identifiers must never appear in audit metadata. The public pseudonym
 * namespace ("Beneficiary-…") is rejected outright as an entity id.
 */

export const AUDIT_ENTITY_TYPES = [
  'programme',
  'programme_budget',
  'budget_allocation',
  'aid_record',
  'organization',
  'report',
] as const;

export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number];

export type AuditEntityReference = {
  type: AuditEntityType;
  id: string;
  organization?: string;
};

export class AuditEntityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditEntityError';
  }
}

export class OrganizationMembershipError extends Error {
  constructor(actor: string) {
    super(`Wallet ${actor} is not a member of the target organization.`);
    this.name = 'OrganizationMembershipError';
  }
}

const walletPattern = /^G[A-Z2-7]{55}$/;

/** Stable entity ids are opaque identifiers, never public pseudonyms. */
export function validateAuditEntityReference(entity: AuditEntityReference): void {
  if (!AUDIT_ENTITY_TYPES.includes(entity.type)) {
    throw new AuditEntityError(`Unsupported audit entity type: ${String(entity.type)}`);
  }
  if (!entity.id || !entity.id.trim()) {
    throw new AuditEntityError('Audit entity references require a stable id.');
  }
  if (entity.id.startsWith('Beneficiary-')) {
    throw new AuditEntityError('Audit entity references must not use beneficiary identifiers.');
  }
  if (entity.organization !== undefined && !walletPattern.test(entity.organization)) {
    throw new AuditEntityError('Audit entity organization must be a valid wallet address.');
  }
}

/**
 * Server-side membership enforcement. The organization wallet itself is an
 * implicit member; every other wallet must have a row in organization_members.
 */
export async function assertOrganizationMembership(
  client: { query: import('pg').PoolClient['query'] },
  actorWallet: string,
  organizationWallet: string,
): Promise<void> {
  if (actorWallet === organizationWallet) return;
  const result = await client.query(
    `SELECT 1 FROM organization_members
     WHERE wallet_address = $1 AND organization_wallet = $2`,
    [actorWallet, organizationWallet],
  );
  if (!result.rowCount) {
    throw new OrganizationMembershipError(actorWallet);
  }
}
