/**
 * organization-context.ts
 *
 * Resolves the active organization for a request made by an authenticated wallet,
 * and enforces tenant-scoped access to private record data.
 *
 * Problem statement
 * -----------------
 * `wallet_roles` is a wallet-wide role table: one wallet → one role. `organizations` is keyed
 * by wallet address. Today a wallet with role 'organization' IS exactly one organization (its
 * own wallet address). This module provides the scaffolding for the future case where a wallet
 * may be a member of multiple organizations, while keeping today's single-membership case free
 * of additional round-trips.
 *
 * Rules
 * -----
 * 1. Context does not grant access — authentication (session) and role checks happen first.
 *    This module only narrows *which* organization a write targets; it never elevates privilege.
 *
 * 2. Failure is closed — an unrecognized or forged organization ID is an immediate error, never
 *    a silent default.
 *
 * 3. Admins bypass context — an admin may act on behalf of any organization without supplying
 *    a context header; callers must skip this module for admin sessions.
 *
 * 4. No schema changes required — membership is derived from the existing wallet_roles and
 *    organizations tables.
 *
 * Usage (for route handlers)
 * --------------------------
 *   const ctx = await resolveOrganizationContext(session.address, requestedOrgId, pool);
 *   if (ctx.error) { error(response, ctx.status, ctx.message); return; }
 *   // ctx.organizationWallet is the verified org wallet to use as organization_wallet FK
 *
 * Tenant access check (for read/write ownership enforcement)
 * ----------------------------------------------------------
 *   const owns = await isMemberOf(session.address, record.organization, pool);
 *   // owns === true  → this wallet is a DB-confirmed member of that org tenant
 *   // owns === false → cross-tenant access; deny with 403
 */

import type { Pool } from 'pg';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A successfully resolved organization context. */
export type OrganizationContext = {
  readonly error: false;
  /** The wallet address of the resolved organization. Use as organization_wallet FK. */
  readonly organizationWallet: string;
  /** Display name from the organizations table. */
  readonly displayName: string;
};

/** A failed resolution. The caller should return the status and message to the client. */
export type OrganizationContextError = {
  readonly error: true;
  readonly status: 400 | 403 | 404;
  readonly message: string;
};

export type OrganizationContextResult = OrganizationContext | OrganizationContextError;

/** A single membership row returned by `listMemberships`. */
export type OrganizationMembership = {
  readonly organizationWallet: string;
  readonly displayName: string;
};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Validates that a value looks like a Stellar public key (G + 55 base32 chars). */
function isValidWalletAddress(value: unknown): value is string {
  return typeof value === 'string' && /^G[A-Z2-7]{55}$/.test(value);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Returns every organization the wallet is a direct member of.
 *
 * "Member" means the wallet has role = 'organization' in wallet_roles AND an entry in
 * organizations. This is the existing single-membership model; a future multi-membership
 * migration would add a join table and this query would change — callers are unaffected.
 *
 * Returns an empty array when the wallet holds no organization memberships (e.g. role is
 * 'donor'). Never throws for a missing wallet — the caller decides how to handle zero results.
 */
export async function listMemberships(
  walletAddress: string,
  db: Pool,
): Promise<OrganizationMembership[]> {
  if (!isValidWalletAddress(walletAddress)) return [];
  const result = await db.query<{ wallet_address: string; display_name: string }>(
    `SELECT o.wallet_address, o.display_name
     FROM organizations o
     JOIN wallet_roles wr ON wr.wallet_address = o.wallet_address
     WHERE wr.role = 'organization'
       AND wr.wallet_address = $1
     ORDER BY o.wallet_address`,
    [walletAddress],
  );
  return result.rows.map((row) => ({
    organizationWallet: row.wallet_address,
    displayName: row.display_name,
  }));
}

/**
 * Resolves the active organization context for a non-admin write request.
 *
 * @param walletAddress  The authenticated wallet (session.address).
 * @param requestedOrgId The organization wallet address supplied by the client
 *                       (e.g. from an `X-Organization-Id` header or request body field).
 *                       Pass `null` or `undefined` when the client did not supply one.
 * @param db             A pg Pool (or any object with a compatible `.query` method).
 *
 * Resolution logic:
 *   - If the wallet has no memberships → error 403 (not an organization member).
 *   - If the wallet has exactly one membership and no requestedOrgId is supplied
 *     → resolve to that membership (zero-friction single-org case).
 *   - If the wallet has exactly one membership but a requestedOrgId is supplied
 *     → it must match; a mismatch is error 403 (forged or stale context).
 *   - If the wallet has multiple memberships and no requestedOrgId is supplied
 *     → error 400 (ambiguous — the client must specify).
 *   - If the wallet has multiple memberships and a requestedOrgId is supplied
 *     → it must be one of the wallet's memberships; unknown IDs are error 403.
 *   - A requestedOrgId that is not a valid Stellar address → error 400.
 */
export async function resolveOrganizationContext(
  walletAddress: string,
  requestedOrgId: string | null | undefined,
  db: Pool,
): Promise<OrganizationContextResult> {
  // Validate the requested org ID format before hitting the DB.
  if (requestedOrgId !== null && requestedOrgId !== undefined) {
    if (!isValidWalletAddress(requestedOrgId)) {
      return {
        error: true,
        status: 400,
        message: 'Invalid organization ID format.',
      };
    }
  }

  const memberships = await listMemberships(walletAddress, db);

  if (memberships.length === 0) {
    return {
      error: true,
      status: 403,
      message: 'Wallet is not a member of any organization.',
    };
  }

  // Single-membership: auto-resolve unless a conflicting org ID was supplied.
  if (memberships.length === 1) {
    const only = memberships[0]!;
    if (requestedOrgId !== null && requestedOrgId !== undefined) {
      if (requestedOrgId !== only.organizationWallet) {
        return {
          error: true,
          status: 403,
          message: 'Organization context does not match an authorized membership.',
        };
      }
    }
    return {
      error: false,
      organizationWallet: only.organizationWallet,
      displayName: only.displayName,
    };
  }

  // Multiple memberships: the client must supply an explicit org ID.
  if (requestedOrgId === null || requestedOrgId === undefined) {
    return {
      error: true,
      status: 400,
      message:
        'Wallet belongs to multiple organizations. ' +
        'Supply an organization ID to identify which one to act as.',
    };
  }

  // Find the matching membership.
  const matched = memberships.find((m) => m.organizationWallet === requestedOrgId);
  if (!matched) {
    return {
      error: true,
      status: 403,
      message: 'Organization context does not match an authorized membership.',
    };
  }

  return {
    error: false,
    organizationWallet: matched.organizationWallet,
    displayName: matched.displayName,
  };
}

/**
 * Returns true when `walletAddress` is a DB-confirmed member of `organizationWallet`.
 *
 * "Member" in the current single-membership model means the wallet has
 * role = 'organization' in wallet_roles AND its wallet_address equals the
 * organization's wallet_address in organizations.
 *
 * This is the tenant ownership predicate used by route handlers to enforce
 * cross-tenant isolation: a non-admin session must pass this check before
 * reading private data or mutating records owned by an organization.
 *
 * Always returns false (not throws) for invalid addresses.
 */
export async function isMemberOf(
  walletAddress: string,
  organizationWallet: string,
  db: Pool,
): Promise<boolean> {
  if (!isValidWalletAddress(walletAddress) || !isValidWalletAddress(organizationWallet)) {
    return false;
  }
  const result = await db.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM organizations o
       JOIN wallet_roles wr ON wr.wallet_address = o.wallet_address
       WHERE wr.role = 'organization'
         AND wr.wallet_address = $1
         AND o.wallet_address = $2
     ) AS exists`,
    [walletAddress, organizationWallet],
  );
  return result.rows[0]?.exists === true;
}
