import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { integerEnvironmentVariable } from './environment.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import { createIpRateLimiter } from './rate-limits.js';

type MemberRole = 'owner' | 'manager' | 'viewer';
type Action =
  'organization_member_added' | 'organization_member_role_changed' | 'organization_member_removed';
type Result = 'success' | 'denied' | 'not_found' | 'conflict' | 'invalid';

const router = Router();
const memberRouteRateLimit = createIpRateLimiter(
  integerEnvironmentVariable('ORG_MEMBERS_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000),
  integerEnvironmentVariable('ORG_MEMBERS_RATE_LIMIT_MAX', 300),
);
const memberRoles = new Set<MemberRole>(['owner', 'manager', 'viewer']);
const forbiddenMessage = 'Only organization owners can manage members.';

const validAddress = (value: unknown): value is string =>
  typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const param = (request: Request, name: string): string => {
  const value = request.params[name];
  return Array.isArray(value) ? value[0] : value;
};
const fail = (response: Response, status: number, message: string) =>
  void response.status(status).json({ error: message });

type Query = Pick<typeof pool, 'query'>;

async function recordAudit(
  db: Query,
  action: Action,
  actor: string,
  organization: string,
  subject: string | null,
  result: Result,
  details: Record<string, unknown> = {},
) {
  await db.query(
    `INSERT INTO audit_events (id, action, actor_wallet, subject_wallet, summary, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      randomBytes(16).toString('hex'),
      action,
      actor,
      subject,
      `${action} for organization ${organization}: ${result}.`,
      JSON.stringify({ organization, result, ...details }),
    ],
  );
}

/** Resolves the session and whether it may manage the organization's members. */
async function authorize(
  request: Request,
  response: Response,
  organization: string,
  write: boolean,
) {
  const current = await getSession(request);
  if (!current) {
    fail(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return null;
  }
  if (write) {
    if (
      !requireAllowedOrigin(request, response) ||
      !csrfMatches(request.body?.csrfToken, current.session.csrfTokenHash)
    ) {
      if (!response.headersSent)
        fail(response, 403, 'CSRF check failed. Refresh the app and retry.');
      return null;
    }
    if (!(await rateLimit('write:' + current.session.address, 60, 60 * 1000))) {
      fail(response, 429, 'Write rate limit reached. Retry in a minute.');
      return null;
    }
  }
  const { address, role } = current.session;
  let isOwner = role === 'admin' || (role === 'organization' && address === organization);
  if (!isOwner) {
    const owner = await pool.query(
      `SELECT 1 FROM organization_members
       WHERE organization_wallet = $1 AND member_wallet = $2 AND role = 'owner'`,
      [organization, address],
    );
    isOwner = owner.rowCount === 1;
  }
  return { actor: address, isOwner };
}

async function organizationExists(db: Query, organization: string) {
  const result = await db.query('SELECT 1 FROM organizations WHERE wallet_address = $1', [
    organization,
  ]);
  return result.rowCount === 1;
}

const toMember = (row: {
  member_wallet: string;
  role: MemberRole;
  created_at: Date;
  updated_at: Date;
  added_by: string;
}) => ({
  address: row.member_wallet,
  role: row.role,
  addedBy: row.added_by,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

router.get(
  '/api/organizations/:organization/members',
  noStore,
  memberRouteRateLimit,
  async (request, response) => {
    const organization = param(request, 'organization');
    if (!validAddress(organization)) return fail(response, 400, 'Invalid organization address.');
    const access = await authorize(request, response, organization, false);
    if (!access) return;
    if (!access.isOwner) return fail(response, 403, forbiddenMessage);
    if (!(await organizationExists(pool, organization)))
      return fail(response, 404, 'Organization not found.');
    const result = await pool.query(
      `SELECT member_wallet, role, added_by, created_at, updated_at
     FROM organization_members WHERE organization_wallet = $1
     ORDER BY created_at, member_wallet`,
      [organization],
    );
    response.json({ members: result.rows.map(toMember) });
  },
);

/** Shared shell for the three mutations: auth, audit-on-reject and a transaction. */
function mutation(
  action: Action,
  handler: (ctx: {
    organization: string;
    actor: string;
    request: Request;
    response: Response;
    reject: (
      status: number,
      result: Result,
      message: string,
      subject?: string | null,
    ) => Promise<void>;
  }) => Promise<void>,
) {
  return async (request: Request, response: Response) => {
    const organization = param(request, 'organization');
    if (!validAddress(organization)) return fail(response, 400, 'Invalid organization address.');
    const access = await authorize(request, response, organization, true);
    if (!access) return;
    const reject = async (
      status: number,
      result: Result,
      message: string,
      subject: string | null = null,
    ) => {
      await recordAudit(pool, action, access.actor, organization, subject, result);
      fail(response, status, message);
    };
    if (!access.isOwner) {
      const subject = param(request, 'address') ?? request.body?.address;
      return reject(403, 'denied', forbiddenMessage, validAddress(subject) ? subject : null);
    }
    await handler({ organization, actor: access.actor, request, response, reject });
  };
}

router.post(
  '/api/organizations/:organization/members',
  noStore,
  memberRouteRateLimit,
  mutation(
    'organization_member_added',
    async ({ organization, actor, request, response, reject }) => {
      const body = isObject(request.body) ? request.body : {};
      const { address, role } = body;
      if (
        !validAddress(address) ||
        typeof role !== 'string' ||
        !memberRoles.has(role as MemberRole)
      )
        return reject(
          400,
          'invalid',
          'Valid wallet address and role (owner, manager, viewer) required.',
        );
      if (address === organization)
        return reject(409, 'conflict', 'The organization wallet is already its owner.', address);
      const outcome = await withTransaction(async (client) => {
        if (!(await organizationExists(client, organization))) return 'not_found' as const;
        await client.query(
          'INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT (wallet_address) DO NOTHING',
          [address],
        );
        const inserted = await client.query(
          `INSERT INTO organization_members (organization_wallet, member_wallet, role, added_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (organization_wallet, member_wallet) DO NOTHING`,
          [organization, address, role, actor],
        );
        if (inserted.rowCount !== 1) return 'conflict' as const;
        await recordAudit(
          client,
          'organization_member_added',
          actor,
          organization,
          address,
          'success',
          {
            role,
          },
        );
        return 'ok' as const;
      });
      if (outcome === 'not_found')
        return reject(404, 'not_found', 'Organization not found.', address);
      if (outcome === 'conflict')
        return reject(409, 'conflict', 'That wallet is already a member.', address);
      response.status(201).json({ ok: true });
    },
  ),
);

router.patch(
  '/api/organizations/:organization/members/:address',
  noStore,
  memberRouteRateLimit,
  mutation(
    'organization_member_role_changed',
    async ({ organization, actor, request, response, reject }) => {
      const address = param(request, 'address');
      const role = isObject(request.body) ? request.body.role : undefined;
      if (
        !validAddress(address) ||
        typeof role !== 'string' ||
        !memberRoles.has(role as MemberRole)
      )
        return reject(
          400,
          'invalid',
          'Valid wallet address and role (owner, manager, viewer) required.',
        );
      const previousRole = await withTransaction(async (client) => {
        const old = await client.query<{ role: MemberRole }>(
          `SELECT role FROM organization_members
         WHERE organization_wallet = $1 AND member_wallet = $2 FOR UPDATE`,
          [organization, address],
        );
        if (!old.rows[0]) return null;
        await client.query(
          `UPDATE organization_members SET role = $3, updated_at = NOW()
         WHERE organization_wallet = $1 AND member_wallet = $2`,
          [organization, address, role],
        );
        await recordAudit(
          client,
          'organization_member_role_changed',
          actor,
          organization,
          address,
          'success',
          {
            previousRole: old.rows[0].role,
            newRole: role,
          },
        );
        return old.rows[0].role;
      });
      if (!previousRole) return reject(404, 'not_found', 'Member not found.', address);
      response.json({ ok: true });
    },
  ),
);

router.delete(
  '/api/organizations/:organization/members/:address',
  noStore,
  memberRouteRateLimit,
  mutation(
    'organization_member_removed',
    async ({ organization, actor, request, response, reject }) => {
      const address = param(request, 'address');
      if (!validAddress(address)) return reject(400, 'invalid', 'Invalid wallet address.');
      const removedRole = await withTransaction(async (client) => {
        const removed = await client.query<{ role: MemberRole }>(
          `DELETE FROM organization_members
         WHERE organization_wallet = $1 AND member_wallet = $2 RETURNING role`,
          [organization, address],
        );
        if (!removed.rows[0]) return null;
        await recordAudit(
          client,
          'organization_member_removed',
          actor,
          organization,
          address,
          'success',
          {
            previousRole: removed.rows[0].role,
          },
        );
        return removed.rows[0].role;
      });
      if (!removedRole) return reject(404, 'not_found', 'Member not found.', address);
      response.json({ ok: true });
    },
  ),
);

export { router as organizationMembersRouter };
