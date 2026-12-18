import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { QueryResultRow } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import { retryReadOnlyDatabase } from './database-errors.js';

const router = Router();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type NotificationRow = QueryResultRow & {
  id: string;
  organization_wallet: string;
  recipient_wallet: string;
  type: string;
  subject: string;
  body: string;
  read_at: Date | null;
  created_at: Date;
};

type Notification = {
  id: string;
  organizationWallet: string;
  recipientWallet: string;
  type: string;
  subject: string;
  body: string;
  readAt: string | null;
  createdAt: string;
};

type Cursor = { createdAt: string; id: string };

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function error(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

function mapNotification(row: NotificationRow): Notification {
  return {
    id: row.id,
    organizationWallet: row.organization_wallet,
    recipientWallet: row.recipient_wallet,
    type: row.type,
    subject: row.subject,
    body: row.body,
    readAt: row.read_at ? row.read_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Cursor-based pagination helpers
// Mirrors the signed-cursor scheme in server/records.ts so cursors are
// tamper-evident and filter-bound (a cursor from one filter set is rejected
// on a different filter set).
// ---------------------------------------------------------------------------

function readPage(
  request: Request,
  response: Response,
): { limit: number; cursor: Cursor | null } | null {
  const rawLimit = request.query.limit;
  const limit = rawLimit === undefined ? 20 : typeof rawLimit === 'string' ? Number(rawLimit) : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    error(response, 400, 'limit must be an integer between 1 and 100.');
    return null;
  }

  const rawCursor = request.query.cursor;
  if (rawCursor === undefined) return { limit, cursor: null };
  if (typeof rawCursor !== 'string' || rawCursor.length > 512) {
    error(response, 400, 'Invalid pagination cursor.');
    return null;
  }

  try {
    if (!/^[A-Za-z0-9_-]+$/.test(rawCursor)) throw new Error('Invalid cursor envelope.');
    const envelope: unknown = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8'));
    if (
      !isObject(envelope) ||
      typeof envelope.payload !== 'string' ||
      typeof envelope.signature !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(envelope.signature)
    ) {
      throw new Error('Invalid cursor envelope.');
    }
    const expectedSignature = createHmac('sha256', process.env.SESSION_SECRET || '')
      .update(envelope.payload)
      .digest();
    const suppliedSignature = Buffer.from(envelope.signature, 'base64url');
    if (
      suppliedSignature.length !== expectedSignature.length ||
      !timingSafeEqual(suppliedSignature, expectedSignature)
    ) {
      throw new Error('Invalid cursor signature.');
    }
    const parsed: unknown = JSON.parse(
      Buffer.from(envelope.payload, 'base64url').toString('utf8'),
    );
    const filters = Object.entries(request.query)
      .filter(([key]) => key !== 'cursor' && key !== 'limit')
      .sort(([left], [right]) => left.localeCompare(right));
    const filterDigest = createHmac('sha256', process.env.SESSION_SECRET || '')
      .update(JSON.stringify(filters))
      .digest('base64url');
    if (
      !isObject(parsed) ||
      typeof parsed.createdAt !== 'string' ||
      typeof parsed.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(parsed.id) ||
      parsed.version !== 1 ||
      parsed.filters !== filterDigest ||
      Number.isNaN(Date.parse(parsed.createdAt))
    ) {
      throw new Error('Invalid cursor.');
    }
    return {
      limit,
      cursor: { createdAt: new Date(parsed.createdAt).toISOString(), id: parsed.id },
    };
  } catch {
    error(response, 400, 'Invalid pagination cursor.');
    return null;
  }
}

function sendPage(
  request: Request,
  response: Response,
  notifications: Notification[],
  hasMore: boolean,
  limit: number,
  extra: Record<string, unknown> = {},
) {
  const cursorData =
    hasMore && notifications.length
      ? { createdAt: notifications[notifications.length - 1]!.createdAt, id: notifications[notifications.length - 1]!.id }
      : null;

  const filterValues = Object.entries(request.query)
    .filter(([name]) => name !== 'cursor' && name !== 'limit')
    .sort(([left], [right]) => left.localeCompare(right));

  const cursorPayload = cursorData
    ? Buffer.from(
        JSON.stringify({
          version: 1,
          ...cursorData,
          filters: createHmac('sha256', process.env.SESSION_SECRET || '')
            .update(JSON.stringify(filterValues))
            .digest('base64url'),
        }),
      ).toString('base64url')
    : null;

  const nextCursor = cursorPayload
    ? Buffer.from(
        JSON.stringify({
          payload: cursorPayload,
          signature: createHmac('sha256', process.env.SESSION_SECRET || '')
            .update(cursorPayload)
            .digest('base64url'),
        }),
      ).toString('base64url')
    : null;

  response.set('X-Has-More', String(hasMore));
  if (nextCursor) {
    response.set('X-Next-Cursor', nextCursor);
    const next = new URL(request.originalUrl, 'http://localhost');
    next.searchParams.set('limit', String(limit));
    next.searchParams.set('cursor', nextCursor);
    response.set('Link', '<' + next.pathname + next.search + '>; rel="next"');
  }

  response.json({ ...extra, notifications, nextCursor, hasMore });
}

// ---------------------------------------------------------------------------
// Authorization
//
// Callers must hold the 'organization' role and their session address must
// match the requested organizationWallet (tenant boundary), OR hold the
// 'admin' role (which may inspect any tenant). Donors and beneficiaries are
// denied. The check is "membership" in the sense that the organization wallet
// IS the member identity — no separate org_members table is required.
// ---------------------------------------------------------------------------

type AuthResult = {
  session: NonNullable<Awaited<ReturnType<typeof getSession>>>;
  organizationWallet: string;
};

async function authorizeInbox(
  request: Request,
  response: Response,
  organizationWallet: string,
  write = false,
): Promise<AuthResult | null> {
  const current = await getSession(request);
  if (!current) {
    error(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return null;
  }

  const { role, address } = current.session;

  if (role !== 'organization' && role !== 'admin') {
    error(response, 403, 'Your wallet role is not permitted to access the notification inbox.');
    return null;
  }

  if (role === 'organization' && address !== organizationWallet) {
    error(response, 403, 'You may only access the notification inbox for your own organization.');
    return null;
  }

  if (write) {
    if (
      !requireAllowedOrigin(request, response) ||
      !csrfMatches(request.body?.csrfToken, current.session.csrfTokenHash)
    ) {
      if (!response.headersSent)
        error(response, 403, 'CSRF check failed. Refresh the app and retry.');
      return null;
    }
    if (!(await rateLimit('write:' + address, 60, 60 * 1000))) {
      error(response, 429, 'Write rate limit reached. Retry in a minute.');
      return null;
    }
  }

  return { session: current, organizationWallet };
}

// ---------------------------------------------------------------------------
// GET /api/orgs/:organizationWallet/notifications
//
// Returns a cursor-paged list of the caller's notifications within the given
// tenant, ordered newest-first. Accepts ?unreadOnly=true to filter to unread
// items only.
//
// Response body:
//   { notifications: Notification[], nextCursor, hasMore, unreadCount }
// ---------------------------------------------------------------------------

router.get(
  '/api/orgs/:organizationWallet/notifications',
  noStore,
  (request: Request, response: Response) =>
    retryReadOnlyDatabase('/api/orgs/:organizationWallet/notifications', async () => {
      const organizationWallet = Array.isArray(request.params.organizationWallet)
        ? request.params.organizationWallet[0]!
        : request.params.organizationWallet!;

      const auth = await authorizeInbox(request, response, organizationWallet);
      if (!auth) return;

      const page = readPage(request, response);
      if (!page) return;

      const rawUnread = request.query.unreadOnly;
      if (rawUnread !== undefined && rawUnread !== 'true' && rawUnread !== 'false') {
        error(response, 400, 'unreadOnly must be "true" or "false".');
        return;
      }
      const unreadOnly = rawUnread === 'true';

      const recipientWallet = auth.session.session.address;
      const conditions: string[] = ['n.organization_wallet = $1', 'n.recipient_wallet = $2'];
      const values: unknown[] = [organizationWallet, recipientWallet];

      if (unreadOnly) conditions.push('n.read_at IS NULL');

      if (page.cursor) {
        values.push(page.cursor.createdAt, page.cursor.id);
        conditions.push(
          `(n.created_at, n.id) < ($${values.length - 1}, $${values.length})`,
        );
      }
      values.push(page.limit + 1);

      const result = await pool.query<NotificationRow>(
        `SELECT n.id, n.organization_wallet, n.recipient_wallet,
                n.type, n.subject, n.body, n.read_at, n.created_at
         FROM notifications n
         WHERE ${conditions.join(' AND ')}
         ORDER BY n.created_at DESC, n.id DESC
         LIMIT $${values.length}`,
        values,
      );

      const hasMore = result.rows.length > page.limit;
      const rows = result.rows.slice(0, page.limit);
      const notifications = rows.map(mapNotification);

      const unreadResult = await pool.query<{ unread: string }>(
        `SELECT COUNT(*)::text AS unread
         FROM notifications
         WHERE organization_wallet = $1
           AND recipient_wallet = $2
           AND read_at IS NULL`,
        [organizationWallet, recipientWallet],
      );
      const unreadCount = Number(unreadResult.rows[0]?.unread ?? 0);

      sendPage(request, response, notifications, hasMore, page.limit, { unreadCount });
    }),
);

// ---------------------------------------------------------------------------
// PATCH /api/orgs/:organizationWallet/notifications/:id
//
// Marks one notification as read. Idempotent: a second call on an already-
// read notification returns the same 200 with the existing read_at timestamp.
// The WHERE clause includes both tenant columns so a caller can never mutate
// another organisation's rows.
//
// Request body: { csrfToken, action: "read" }
// Response body: { notification: Notification }
// ---------------------------------------------------------------------------

router.patch(
  '/api/orgs/:organizationWallet/notifications/:id',
  noStore,
  async (request: Request, response: Response) => {
    const organizationWallet = Array.isArray(request.params.organizationWallet)
      ? request.params.organizationWallet[0]!
      : request.params.organizationWallet!;

    const notificationId = Array.isArray(request.params.id)
      ? request.params.id[0]!
      : request.params.id!;

    const auth = await authorizeInbox(request, response, organizationWallet, true);
    if (!auth) return;

    const body = isObject(request.body) ? request.body : {};

    if (body.action !== 'read') {
      error(response, 400, 'action must be "read".');
      return;
    }

    const result = await pool.query<NotificationRow>(
      `UPDATE notifications
       SET read_at = COALESCE(read_at, NOW())
       WHERE id = $1
         AND organization_wallet = $2
         AND recipient_wallet = $3
       RETURNING id, organization_wallet, recipient_wallet,
                 type, subject, body, read_at, created_at`,
      [notificationId, organizationWallet, auth.session.session.address],
    );

    if (result.rowCount === 0) {
      error(response, 404, 'Notification not found.');
      return;
    }

    response.json({ notification: mapNotification(result.rows[0]!) });
  },
);

// ---------------------------------------------------------------------------
// insertNotification
//
// Internal helper for seeding notifications from tests or other server
// modules. Not exposed over HTTP.
// ---------------------------------------------------------------------------

export async function insertNotification(
  organizationWallet: string,
  recipientWallet: string,
  type: string,
  subject: string,
  body = '',
): Promise<string> {
  const id = randomBytes(16).toString('hex');
  await pool.query(
    `INSERT INTO notifications
       (id, organization_wallet, recipient_wallet, type, subject, body)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, organizationWallet, recipientWallet, type, subject, body],
  );
  return id;
}

export { router as notificationsRouter };
