/**
 * Programme publication control.
 *
 * An organization decides which version of a programme is safe to share. Publishing freezes an
 * allowlisted public snapshot; withdrawing hides it again. Every publish or withdraw appends a row
 * to `programme_publication_events` (append-only, migration 028) and an audit event, so earlier
 * versions and the reason for each change stay readable.
 *
 * Public responses are built only from `PUBLIC_PROGRAMME_FIELDS` and `PUBLIC_MONEY_SENT_FIELDS`.
 * Beneficiary names, wallets, transaction hashes, notes and evidence files are never part of a
 * snapshot. Money sent (verified payments) and aid delivered are separate measures: AidTrace does
 * not record delivery yet, so `aidDelivered` is always `null` and is never derived from payments.
 */

import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { PoolClient } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import { publicReadIpRateLimit } from './rate-limits.js';
import { stroopsToAmount } from './records.js';

type SessionResult = NonNullable<Awaited<ReturnType<typeof getSession>>>;
type Session = SessionResult['session'];

export type PublicationAction = 'published' | 'withdrawn';

export const PUBLIC_PROGRAMME_FIELDS = [
  'id',
  'name',
  'organizationWallet',
  'organizationName',
  'publicationVersion',
  'publishedAt',
  'moneySent',
  'aidDelivered',
] as const;

export const PUBLIC_MONEY_SENT_FIELDS = [
  'network',
  'asset',
  'assetIssuer',
  'amount',
  'paymentCount',
] as const;

export type PublicMoneySent = {
  network: string;
  asset: string;
  assetIssuer: string | null;
  amount: string;
  paymentCount: number;
};

export type PublicProgramme = {
  id: string;
  name: string;
  organizationWallet: string;
  organizationName: string;
  publicationVersion: number;
  publishedAt: string;
  moneySent: PublicMoneySent[];
  aidDelivered: null;
};

/** The snapshot stored with a publish event; the version and time come from the event row. */
export type PublicProgrammeSnapshot = Omit<PublicProgramme, 'publicationVersion' | 'publishedAt'>;

export type PublicationEvent = {
  version: number;
  action: PublicationAction;
  actor: string;
  reason: string | null;
  createdAt: string;
  snapshot: PublicProgrammeSnapshot | null;
};

type ProgrammeRow = {
  id: string;
  name: string;
  organization_wallet: string;
  organization_name: string;
};

type EventRow = {
  version: number;
  action: PublicationAction;
  actor_wallet: string;
  reason: string | null;
  created_at: Date | string;
  public_snapshot_json: unknown;
};

type MoneySentRow = {
  network: string;
  asset_code: string;
  asset_issuer: string | null;
  amount_stroops: string;
  payment_count: string | number;
};

/**
 * Publishing exposes data to everyone, so it is default-deny. Admins may act for any
 * organization. Otherwise only the organization's own wallet, acting as that organization, may
 * publish or withdraw. Wallets that hold a delegated membership can read the history but cannot
 * change what is public, because memberships carry no role that grants publication.
 */
export function canControlPublication(
  session: Pick<Session, 'role' | 'address' | 'activeOrganization'> | null | undefined,
  organizationWallet: string,
): boolean {
  if (!session || !organizationWallet) return false;
  if (session.role === 'admin') return true;
  return (
    session.role === 'organization' &&
    session.address === organizationWallet &&
    session.activeOrganization === organizationWallet
  );
}

/** Admins and any session acting for the organization may read its publication history. */
export function canReadPublicationHistory(
  session: Pick<Session, 'role' | 'activeOrganization'> | null | undefined,
  organizationWallet: string,
): boolean {
  if (!session || !organizationWallet) return false;
  return session.role === 'admin' || session.activeOrganization === organizationWallet;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function projectMoneySent(value: unknown): PublicMoneySent | null {
  if (!isObject(value)) return null;
  const { network, asset, assetIssuer, amount, paymentCount } = value;
  if (
    typeof network !== 'string' ||
    typeof asset !== 'string' ||
    (assetIssuer !== null && typeof assetIssuer !== 'string') ||
    typeof amount !== 'string' ||
    typeof paymentCount !== 'number' ||
    !Number.isSafeInteger(paymentCount)
  ) {
    return null;
  }
  return { network, asset, assetIssuer, amount, paymentCount };
}

/**
 * Copies allowlisted fields only from a stored snapshot. Any other field in the snapshot,
 * present now or added later, is dropped. Returns null when the snapshot does not have the
 * expected shape, so a malformed row is never served.
 */
export function projectSnapshot(snapshot: unknown): PublicProgrammeSnapshot | null {
  if (!isObject(snapshot) || !Array.isArray(snapshot.moneySent)) return null;
  const { id, name, organizationWallet, organizationName } = snapshot;
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    typeof organizationWallet !== 'string' ||
    typeof organizationName !== 'string'
  ) {
    return null;
  }
  const moneySent: PublicMoneySent[] = [];
  for (const entry of snapshot.moneySent) {
    const projected = projectMoneySent(entry);
    if (!projected) return null;
    moneySent.push(projected);
  }
  return { id, name, organizationWallet, organizationName, moneySent, aidDelivered: null };
}

/** The public response: an allowlisted snapshot plus the version and time it was published. */
export function projectPublicProgramme(
  snapshot: unknown,
  publicationVersion: number,
  publishedAt: string,
): PublicProgramme | null {
  const projected = projectSnapshot(snapshot);
  if (!projected) return null;
  const { id, name, organizationWallet, organizationName, moneySent } = projected;
  return {
    id,
    name,
    organizationWallet,
    organizationName,
    publicationVersion,
    publishedAt,
    moneySent,
    aidDelivered: null,
  };
}

export function buildPublicSnapshot(
  programme: ProgrammeRow,
  moneySentRows: readonly MoneySentRow[],
): PublicProgrammeSnapshot {
  return {
    id: programme.id,
    name: programme.name,
    organizationWallet: programme.organization_wallet,
    organizationName: programme.organization_name,
    moneySent: moneySentRows.map((row) => ({
      network: row.network,
      asset: row.asset_code,
      assetIssuer: row.asset_issuer,
      amount: stroopsToAmount(String(row.amount_stroops)),
      paymentCount: Number(row.payment_count),
    })),
    aidDelivered: null,
  };
}

function timestamp(value: Date | string): string {
  return new Date(value).toISOString();
}

function mapEvent(row: EventRow): PublicationEvent {
  return {
    version: row.version,
    action: row.action,
    actor: row.actor_wallet,
    reason: row.reason,
    createdAt: timestamp(row.created_at),
    snapshot: row.action === 'published' ? projectSnapshot(row.public_snapshot_json) : null,
  };
}

function cleanReason(value: unknown): string {
  return typeof value === 'string'
    ? value
        // eslint-disable-next-line no-control-regex -- strip control characters from free text
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
        .trim()
        .slice(0, 1000)
    : '';
}

function programmeId(request: Request): string | null {
  const raw = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 200 ? raw : null;
}

function error(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

async function authorizeWrite(request: Request, response: Response) {
  const current = await getSession(request);
  if (!current) {
    error(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return null;
  }
  if (
    !requireAllowedOrigin(request, response) ||
    !csrfMatches(request.body?.csrfToken, current.session.csrfTokenHash)
  ) {
    if (!response.headersSent)
      error(response, 403, 'CSRF check failed. Refresh the app and retry.');
    return null;
  }
  if (!(await rateLimit('write:' + current.session.address, 60, 60 * 1000))) {
    error(response, 429, 'Write rate limit reached. Retry in a minute.');
    return null;
  }
  return current;
}

const programmeSql = `SELECT p.id, p.name, p.organization_wallet, o.display_name AS organization_name
   FROM programmes p
   JOIN organizations o ON o.wallet_address = p.organization_wallet
   WHERE p.id = $1`;

const latestEventSql = `SELECT version, action, actor_wallet, reason, created_at, public_snapshot_json
   FROM programme_publication_events
   WHERE programme_id = $1
   ORDER BY version DESC
   LIMIT 1`;

// Money sent counts only verified, non-voided payments linked to the programme through a batch
// that was not cancelled. Delivery is not inferred from these payments.
const moneySentSql = `SELECT r.network, r.asset_code, r.asset_issuer,
          SUM(r.amount_stroops)::text AS amount_stroops, COUNT(*) AS payment_count
   FROM disbursement_batch_records link
   JOIN disbursement_batches b
     ON b.id = link.batch_id
    AND b.organization_wallet = link.organization_wallet
    AND b.network = link.network
   JOIN aid_records r
     ON r.id = link.aid_record_id
    AND r.organization_wallet = link.organization_wallet
    AND r.network = link.network
   WHERE b.programme_id = $1
     AND b.organization_wallet = $2
     AND b.state <> 'cancelled'
     AND r.status = 'verified'
     AND r.voided_at IS NULL
   GROUP BY r.network, r.asset_code, r.asset_issuer
   ORDER BY r.network, r.asset_code, r.asset_issuer NULLS FIRST`;

async function appendEvent(
  client: PoolClient,
  programme: ProgrammeRow,
  version: number,
  action: PublicationAction,
  actor: string,
  reason: string | null,
  snapshot: PublicProgrammeSnapshot | null,
): Promise<EventRow> {
  const inserted = await client.query<EventRow>(
    `INSERT INTO programme_publication_events
       (id, programme_id, organization_wallet, version, action, public_snapshot_json, reason,
        actor_wallet)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
     RETURNING version, action, actor_wallet, reason, created_at, public_snapshot_json`,
    [
      randomBytes(16).toString('hex'),
      programme.id,
      programme.organization_wallet,
      version,
      action,
      snapshot ? JSON.stringify(snapshot) : null,
      reason,
      actor,
    ],
  );
  await client.query(
    `INSERT INTO audit_events (id, action, actor_wallet, subject_wallet, record_id, summary, metadata_json)
     VALUES ($1, $2, $3, NULL, NULL, $4, $5::jsonb)`,
    [
      randomBytes(16).toString('hex'),
      action === 'published' ? 'programme_published' : 'programme_withdrawn',
      actor,
      (action === 'published' ? 'Published' : 'Withdrew') +
        ' programme ' +
        programme.id +
        ' (publication version ' +
        version +
        ').',
      JSON.stringify({
        programmeId: programme.id,
        organizationWallet: programme.organization_wallet,
        version,
        reason,
      }),
    ],
  );
  return inserted.rows[0]!;
}

type ChangeOutcome =
  { status: 201 | 200; event: EventRow } | { status: 403 | 404 | 409; message: string };

async function changePublication(
  current: SessionResult,
  id: string,
  action: PublicationAction,
  reason: string | null,
): Promise<ChangeOutcome> {
  return withTransaction(async (client) => {
    // Locking the programme row serializes publish and withdraw for one programme, so version
    // numbers are assigned in order and the "currently published" check cannot race.
    const programmeResult = await client.query<ProgrammeRow>(programmeSql + ' FOR UPDATE OF p', [
      id,
    ]);
    const programme = programmeResult.rows[0];
    if (!programme) return { status: 404, message: 'Programme not found.' };
    if (!canControlPublication(current.session, programme.organization_wallet)) {
      return {
        status: 403,
        message: 'Only the owning organization or an admin can change what is published.',
      };
    }
    const latest = (await client.query<EventRow>(latestEventSql, [id])).rows[0];
    if (action === 'withdrawn' && latest?.action !== 'published') {
      return { status: 409, message: 'Programme is not currently published.' };
    }
    let snapshot: PublicProgrammeSnapshot | null = null;
    if (action === 'published') {
      const moneySent = await client.query<MoneySentRow>(moneySentSql, [
        id,
        programme.organization_wallet,
      ]);
      snapshot = buildPublicSnapshot(programme, moneySent.rows);
    }
    const event = await appendEvent(
      client,
      programme,
      (latest?.version ?? 0) + 1,
      action,
      current.session.address,
      reason,
      snapshot,
    );
    return { status: action === 'published' ? 201 : 200, event };
  });
}

const router = Router();

router.post('/api/programmes/:id/publish', noStore, async (request, response) => {
  const current = await authorizeWrite(request, response);
  if (!current) return;
  const id = programmeId(request);
  if (!id) {
    error(response, 400, 'A valid programme id is required.');
    return;
  }
  const reason = cleanReason(isObject(request.body) ? request.body.reason : undefined);
  const outcome = await changePublication(current, id, 'published', reason || null);
  if ('message' in outcome) {
    error(response, outcome.status, outcome.message);
    return;
  }
  response.status(outcome.status).json({ publication: mapEvent(outcome.event) });
});

router.post('/api/programmes/:id/withdraw', noStore, async (request, response) => {
  const current = await authorizeWrite(request, response);
  if (!current) return;
  const id = programmeId(request);
  if (!id) {
    error(response, 400, 'A valid programme id is required.');
    return;
  }
  const reason = cleanReason(isObject(request.body) ? request.body.reason : undefined);
  if (reason.length < 5) {
    error(response, 400, 'Provide a meaningful withdrawal reason (at least five characters).');
    return;
  }
  const outcome = await changePublication(current, id, 'withdrawn', reason);
  if ('message' in outcome) {
    error(response, outcome.status, outcome.message);
    return;
  }
  response.status(outcome.status).json({ publication: mapEvent(outcome.event) });
});

router.get('/api/programmes/:id/publications', noStore, async (request, response) => {
  const current = await getSession(request);
  if (!current) {
    error(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return;
  }
  const id = programmeId(request);
  if (!id) {
    error(response, 400, 'A valid programme id is required.');
    return;
  }
  const programme = (await pool.query<ProgrammeRow>(programmeSql, [id])).rows[0];
  if (!programme) {
    error(response, 404, 'Programme not found.');
    return;
  }
  if (!canReadPublicationHistory(current.session, programme.organization_wallet)) {
    error(response, 403, 'Only the owning organization or an admin can read this history.');
    return;
  }
  const events = await pool.query<EventRow>(
    `SELECT version, action, actor_wallet, reason, created_at, public_snapshot_json
     FROM programme_publication_events
     WHERE programme_id = $1
     ORDER BY version ASC`,
    [id],
  );
  const mapped = events.rows.map(mapEvent);
  response.json({
    programmeId: id,
    published: mapped.at(-1)?.action === 'published',
    events: mapped,
  });
});

router.get(
  '/api/public/programmes/:id',
  noStore,
  publicReadIpRateLimit,
  async (request, response) => {
    const id = programmeId(request);
    if (!id) {
      error(response, 404, 'Programme is not published.');
      return;
    }
    const latest = (await pool.query<EventRow>(latestEventSql, [id])).rows[0];
    const programme =
      latest?.action === 'published'
        ? projectPublicProgramme(
            latest.public_snapshot_json,
            latest.version,
            timestamp(latest.created_at),
          )
        : null;
    if (!programme) {
      // Never published and withdrawn look the same to the public.
      error(response, 404, 'Programme is not published.');
      return;
    }
    response.json({ programme });
  },
);

export { router as programmePublicationRouter };
