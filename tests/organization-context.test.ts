/**
 * organization-context.test.ts
 *
 * Unit tests for server/organization-context.ts.
 *
 * Tests cover:
 *   - Zero memberships (wallet holds no organization role)
 *   - One membership, no requested org ID (auto-resolve)
 *   - One membership, matching requested org ID (explicit confirm)
 *   - One membership, mismatched / forged requested org ID (fail closed)
 *   - Multiple memberships, no org ID supplied (ambiguous — 400)
 *   - Multiple memberships, matching org ID (resolve to correct membership)
 *   - Multiple memberships, forged org ID (fail closed — 403)
 *   - Malformed org ID (not a Stellar address — 400 before DB hit)
 *   - Admins bypass context (not a responsibility of this module; documented test)
 *   - listMemberships shape and ordering
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool, QueryResult } from 'pg';
import { listMemberships, resolveOrganizationContext } from '../server/organization-context.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal Pool mock whose `.query` resolves with the supplied rows. */
function mockPool(rows: Record<string, string>[]): Pool {
  return {
    query: vi.fn().mockResolvedValue({ rows, rowCount: rows.length } as QueryResult),
  } as unknown as Pool;
}

/** Build a Pool mock that rejects — used to verify early-exit paths. */
function rejectingPool(): Pool {
  return {
    query: vi.fn().mockRejectedValue(new Error('DB should not be called')),
  } as unknown as Pool;
}

const validWallet = (suffix: string) => 'G' + suffix.padEnd(55, 'A');
const orgWalletA = validWallet('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
const orgWalletB = validWallet('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
const memberWallet = validWallet('CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC');
const forgeryWallet = validWallet('FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF');

afterEach(() => vi.clearAllMocks());

// ---------------------------------------------------------------------------
// listMemberships
// ---------------------------------------------------------------------------

describe('listMemberships', () => {
  it('returns an empty array when the wallet has no organization memberships', async () => {
    const db = mockPool([]);
    const result = await listMemberships(memberWallet, db);
    expect(result).toEqual([]);
    expect(db.query as ReturnType<typeof vi.fn>).toHaveBeenCalledOnce();
  });

  it('returns one membership row mapped to the correct shape', async () => {
    const db = mockPool([{ wallet_address: orgWalletA, display_name: 'Relief Org A' }]);
    const result = await listMemberships(memberWallet, db);
    expect(result).toEqual([{ organizationWallet: orgWalletA, displayName: 'Relief Org A' }]);
  });

  it('returns multiple membership rows in wallet-address order', async () => {
    const db = mockPool([
      { wallet_address: orgWalletA, display_name: 'Org A' },
      { wallet_address: orgWalletB, display_name: 'Org B' },
    ]);
    const result = await listMemberships(memberWallet, db);
    expect(result).toHaveLength(2);
    expect(result[0]!.organizationWallet).toBe(orgWalletA);
    expect(result[1]!.organizationWallet).toBe(orgWalletB);
  });

  it('never queries the DB when the wallet address is invalid', async () => {
    const db = rejectingPool();
    const result = await listMemberships('not-a-wallet', db);
    expect(result).toEqual([]);
    expect(db.query as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it('never queries the DB for an empty string', async () => {
    const db = rejectingPool();
    const result = await listMemberships('', db);
    expect(result).toEqual([]);
    expect(db.query as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// resolveOrganizationContext — zero memberships
// ---------------------------------------------------------------------------

describe('resolveOrganizationContext — zero memberships', () => {
  it('returns 403 when the wallet holds no organization memberships', async () => {
    const db = mockPool([]);
    const result = await resolveOrganizationContext(memberWallet, null, db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(403);
      expect(result.message).toMatch(/not a member/i);
    }
  });

  it('returns 403 regardless of the requestedOrgId when wallet has no memberships', async () => {
    const db = mockPool([]);
    const result = await resolveOrganizationContext(memberWallet, orgWalletA, db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(403);
    }
  });
});

// ---------------------------------------------------------------------------
// resolveOrganizationContext — single membership
// ---------------------------------------------------------------------------

describe('resolveOrganizationContext — single membership', () => {
  it('auto-resolves to the only membership when no org ID is supplied', async () => {
    const db = mockPool([{ wallet_address: orgWalletA, display_name: 'Relief Org A' }]);
    const result = await resolveOrganizationContext(memberWallet, null, db);
    expect(result.error).toBe(false);
    if (!result.error) {
      expect(result.organizationWallet).toBe(orgWalletA);
      expect(result.displayName).toBe('Relief Org A');
    }
  });

  it('auto-resolves when requestedOrgId is undefined (not provided)', async () => {
    const db = mockPool([{ wallet_address: orgWalletA, display_name: 'Relief Org A' }]);
    const result = await resolveOrganizationContext(memberWallet, undefined, db);
    expect(result.error).toBe(false);
    if (!result.error) {
      expect(result.organizationWallet).toBe(orgWalletA);
    }
  });

  it('resolves when the supplied org ID matches the only membership', async () => {
    const db = mockPool([{ wallet_address: orgWalletA, display_name: 'Relief Org A' }]);
    const result = await resolveOrganizationContext(memberWallet, orgWalletA, db);
    expect(result.error).toBe(false);
    if (!result.error) {
      expect(result.organizationWallet).toBe(orgWalletA);
    }
  });

  it('fails closed with 403 when the supplied org ID does not match the single membership (forged context)', async () => {
    const db = mockPool([{ wallet_address: orgWalletA, display_name: 'Relief Org A' }]);
    const result = await resolveOrganizationContext(memberWallet, forgeryWallet, db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(403);
      expect(result.message).toMatch(/authorized membership/i);
    }
  });

  it('context does not grant authentication — the resolved wallet must equal the session address for a direct member', async () => {
    // The resolved organizationWallet is the same as the wallet that holds the org role.
    // Supplying a different wallet in context is not authentication — it is rejected.
    const db = mockPool([{ wallet_address: orgWalletA, display_name: 'Org A' }]);
    const result = await resolveOrganizationContext(memberWallet, orgWalletB, db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(403);
    }
  });
});

// ---------------------------------------------------------------------------
// resolveOrganizationContext — multiple memberships
// ---------------------------------------------------------------------------

describe('resolveOrganizationContext — multiple memberships', () => {
  const twoMemberships = [
    { wallet_address: orgWalletA, display_name: 'Org A' },
    { wallet_address: orgWalletB, display_name: 'Org B' },
  ];

  it('returns 400 when no org ID is supplied and the wallet belongs to multiple organizations', async () => {
    const db = mockPool(twoMemberships);
    const result = await resolveOrganizationContext(memberWallet, null, db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(400);
      expect(result.message).toMatch(/multiple organizations/i);
    }
  });

  it('resolves to the correct membership when a valid org ID is supplied', async () => {
    const db = mockPool(twoMemberships);
    const result = await resolveOrganizationContext(memberWallet, orgWalletB, db);
    expect(result.error).toBe(false);
    if (!result.error) {
      expect(result.organizationWallet).toBe(orgWalletB);
      expect(result.displayName).toBe('Org B');
    }
  });

  it('resolves to the first membership when its ID is supplied explicitly', async () => {
    const db = mockPool(twoMemberships);
    const result = await resolveOrganizationContext(memberWallet, orgWalletA, db);
    expect(result.error).toBe(false);
    if (!result.error) {
      expect(result.organizationWallet).toBe(orgWalletA);
      expect(result.displayName).toBe('Org A');
    }
  });

  it('fails closed with 403 when the supplied org ID is not among the wallet memberships (forged context)', async () => {
    const db = mockPool(twoMemberships);
    const result = await resolveOrganizationContext(memberWallet, forgeryWallet, db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(403);
      expect(result.message).toMatch(/authorized membership/i);
    }
  });
});

// ---------------------------------------------------------------------------
// resolveOrganizationContext — malformed org ID
// ---------------------------------------------------------------------------

describe('resolveOrganizationContext — malformed org ID', () => {
  it('returns 400 and does not query the DB for a non-Stellar-address org ID', async () => {
    const db = rejectingPool();
    const result = await resolveOrganizationContext(memberWallet, 'not-a-stellar-address', db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(400);
      expect(result.message).toMatch(/invalid organization id/i);
    }
    expect(db.query as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it('returns 400 and does not query the DB for an empty string org ID', async () => {
    const db = rejectingPool();
    const result = await resolveOrganizationContext(memberWallet, '', db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(400);
    }
    expect(db.query as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it('returns 400 for an org ID that starts with G but has wrong length', async () => {
    const db = rejectingPool();
    const result = await resolveOrganizationContext(memberWallet, 'GABC', db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------
// resolveOrganizationContext — context is not authentication
// ---------------------------------------------------------------------------

describe('resolveOrganizationContext — context is not authentication', () => {
  it('a wallet with no memberships cannot gain access by supplying any org ID', async () => {
    // The DB returns no memberships; a valid org wallet address in the request is still rejected.
    const db = mockPool([]);
    const result = await resolveOrganizationContext(memberWallet, orgWalletA, db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(403);
    }
  });

  it('a forged org ID that is a valid Stellar address is rejected with 403, not silently allowed', async () => {
    // Single-membership wallet tries to claim a different org by supplying its wallet address.
    const db = mockPool([{ wallet_address: orgWalletA, display_name: 'Org A' }]);
    const result = await resolveOrganizationContext(memberWallet, orgWalletB, db);
    expect(result.error).toBe(true);
    if (result.error) {
      expect(result.status).toBe(403);
    }
  });

  it('the resolved organizationWallet is always one the DB confirmed membership for', async () => {
    // The module never echoes back the client-supplied ID directly — it must appear in DB results.
    const db = mockPool([{ wallet_address: orgWalletA, display_name: 'Org A' }]);
    const result = await resolveOrganizationContext(memberWallet, orgWalletA, db);
    expect(result.error).toBe(false);
    if (!result.error) {
      // Confirm it came from the DB row, not from the input parameter.
      const dbRow = (db.query as ReturnType<typeof vi.fn>).mock.results[0]?.value as
        Promise<{ rows: { wallet_address: string }[] }> | undefined;
      const resolved = await dbRow;
      expect(resolved?.rows.some((r) => r.wallet_address === result.organizationWallet)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// resolveOrganizationContext — admin bypass (documentation test)
// ---------------------------------------------------------------------------

describe('resolveOrganizationContext — admin context (documentation)', () => {
  it('is not called for admin sessions — this module is for non-admin org role only', () => {
    /**
     * This test documents the intended usage pattern:
     *
     *   if (session.role === 'admin') {
     *     // admin may operate on any organization — no context resolution needed
     *     organizationWallet = existingRecord.organization; // or supplied explicitly
     *   } else {
     *     const ctx = await resolveOrganizationContext(session.address, requestedOrgId, db);
     *     if (ctx.error) { error(response, ctx.status, ctx.message); return; }
     *     organizationWallet = ctx.organizationWallet;
     *   }
     *
     * Admins bypass this module entirely — their elevated role is enforced by authorize()
     * in records.ts, not here. This module is called only for 'organization' role sessions.
     */
    expect(true).toBe(true); // Intentionally trivial — this is a documentation anchor.
  });
});

// ---------------------------------------------------------------------------
// resolveOrganizationContext — existing public record privacy is unaffected
// ---------------------------------------------------------------------------

describe('resolveOrganizationContext — existing privacy behavior is unaffected', () => {
  it('does not expose any private fields — it only returns organizationWallet and displayName', async () => {
    const db = mockPool([{ wallet_address: orgWalletA, display_name: 'Org A' }]);
    const result = await resolveOrganizationContext(memberWallet, null, db);
    expect(result.error).toBe(false);
    if (!result.error) {
      // The result contains only the two safe, non-private fields.
      const keys = Object.keys(result);
      expect(keys.sort()).toEqual(['displayName', 'error', 'organizationWallet']);
      // No session tokens, CSRF hashes, recipient data, or private notes.
      expect(JSON.stringify(result)).not.toContain('csrf');
      expect(JSON.stringify(result)).not.toContain('session');
      expect(JSON.stringify(result)).not.toContain('recipient');
    }
  });

  it('organization membership enforcement is server-side: the module derives authority from the DB, not from client input', async () => {
    // The client supplies an org ID. The module queries the DB for confirmed memberships
    // and only resolves if the DB confirms the wallet is a member of that org.
    // Client input is validated and cross-checked, never trusted directly.
    const db = mockPool([{ wallet_address: orgWalletA, display_name: 'Org A' }]);
    const result = await resolveOrganizationContext(memberWallet, orgWalletA, db);
    expect(result.error).toBe(false);

    // The DB was queried using the authenticated wallet address, not the client-supplied org ID.
    const callArgs = (db.query as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(callArgs[1]).toContain(memberWallet); // authenticated wallet is the query param
    expect(callArgs[1]).not.toContain(orgWalletA); // org ID is NOT a query parameter
  });
});
