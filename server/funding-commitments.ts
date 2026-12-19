import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { PoolClient, QueryResultRow } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import {
  appendFundingCommitmentAmendment,
  createFundingCommitmentHistory,
  fundingCommitmentAmountFields,
  getCurrentFundingCommitment,
  type FundingCommitmentAmounts,
} from './funding-commitment-history.js';

const router = Router();
const writeRateLimitMax = 60;
const writeRateLimitWindowMs = 60 * 1000;
const maxReasonLength = 500;

type CommitmentRow = QueryResultRow & {
  id: string;
  organization_wallet: string;
  committed_amount: string;
  approved_amount: string;
  allocated_amount: string;
  disbursed_amount: string;
  version: number;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string | null;
};

type VersionRow = QueryResultRow & {
  version: number;
  actor_wallet: string;
  amended_at: Date | string;
  changed_fields: Record<string, number>;
  reason: string;
  created_at: Date | string;
};

type SessionResult = Awaited<ReturnType<typeof getSession>>;
type Session = NonNullable<SessionResult>['session'];

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown, maximum: number): string {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
        .trim()
        .slice(0, maximum)
    : '';
}

function validAddress(value: unknown): value is string {
  return typeof value === 'string' && /^G[A-Z2-7]{55}$/.test(value);
}

function isSafeAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validateAmounts(body: unknown): FundingCommitmentAmounts | null {
  if (!isObject(body)) return null;
  const amounts: Partial<Record<keyof FundingCommitmentAmounts, number>> = {};
  for (const field of fundingCommitmentAmountFields) {
    const value = body[field];
    if (!isSafeAmount(value)) return null;
    amounts[field] = value;
  }
  return amounts as FundingCommitmentAmounts;
}

function validateReason(value: unknown): string | null {
  const reason = cleanText(value, maxReasonLength);
  return reason.length >= 1 ? reason : null;
}

function error(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

function timestamp(value: Date | string | null): string | undefined {
  if (value === null) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.valueOf()) ? undefined : parsed.toISOString();
}

function mapCommitment(row: CommitmentRow) {
  return {
    id: row.id,
    organizationWallet: row.organization_wallet,
    committedAmount: Number(row.committed_amount),
    approvedAmount: Number(row.approved_amount),
    allocatedAmount: Number(row.allocated_amount),
    disbursedAmount: Number(row.disbursed_amount),
    version: row.version,
    createdBy: row.created_by,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function mapVersion(row: VersionRow) {
  return {
    version: row.version,
    actorWallet: row.actor_wallet,
    amendedAt: timestamp(row.amended_at),
    changedFields: row.changed_fields,
    reason: row.reason,
    createdAt: timestamp(row.created_at),
  };
}

async function authorize(
  request: Request,
  response: Response,
  write = false,
): Promise<Session | null> {
  const current = await getSession(request);
  if (!current) {
    error(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return null;
  }
  if (current.session.role !== 'organization' && current.session.role !== 'admin') {
    error(response, 403, 'Your wallet role is not permitted to perform this action.');
    return null;
  }
  if (
    write &&
    (!requireAllowedOrigin(request, response) ||
      !csrfMatches(request.body?.csrfToken, current.session.csrfTokenHash))
  ) {
    if (!response.headersSent)
      error(response, 403, 'CSRF check failed. Refresh the app and retry.');
    return null;
  }
  if (
    write &&
    !(await rateLimit(
      'write:' + current.session.address,
      writeRateLimitMax,
      writeRateLimitWindowMs,
    ))
  ) {
    error(response, 429, 'Write rate limit reached. Retry in a minute.');
    return null;
  }
  return current.session;
}

async function resolveOrganization(
  session: Session,
  body: unknown,
  response: Response,
): Promise<string | null> {
  const requested = isObject(body) ? body.organizationWallet : undefined;
  let organizationWallet: string | null;
  if (typeof requested === 'string' && requested.length > 0) {
    if (!validAddress(requested)) {
      error(response, 400, 'Invalid organization wallet address.');
      return null;
    }
    organizationWallet = requested;
  } else {
    organizationWallet = session.activeOrganization ?? null;
  }
  if (!organizationWallet) {
    error(response, 403, 'Select an active organization before creating commitments.');
    return null;
  }
  if (session.role !== 'admin' && organizationWallet !== session.activeOrganization) {
    error(response, 403, 'Organization context does not match an authorized membership.');
    return null;
  }
  const organization = await pool.query<{ wallet_address: string }>(
    'SELECT wallet_address FROM organizations WHERE wallet_address = $1',
    [organizationWallet],
  );
  if (organization.rowCount !== 1) {
    error(response, 404, 'Organization not found.');
    return null;
  }
  return organizationWallet;
}

type LoadedCommitment = {
  commitment: CommitmentRow;
  versions: VersionRow[];
} | null;

async function loadCommitment(client: PoolClient, id: string): Promise<LoadedCommitment> {
  const commitmentResult = await client.query<CommitmentRow>(
    `SELECT id, organization_wallet, committed_amount, approved_amount, allocated_amount,
            disbursed_amount, version, created_by, created_at, updated_at
     FROM funding_commitments WHERE id = $1`,
    [id],
  );
  const commitment = commitmentResult.rows[0];
  if (!commitment) return null;
  const versionsResult = await client.query<VersionRow>(
    `SELECT version, actor_wallet, amended_at, changed_fields, reason, created_at
     FROM funding_commitment_versions
     WHERE commitment_id = $1
     ORDER BY version ASC, id ASC`,
    [id],
  );
  return { commitment, versions: versionsResult.rows };
}

async function assertInScope(
  session: Session,
  organizationWallet: string,
  response: Response,
): Promise<boolean> {
  if (session.role === 'admin') return true;
  if (organizationWallet === session.activeOrganization) return true;
  error(response, 403, 'Commitments are scoped to your active organization.');
  return false;
}

function readPage(
  request: Request,
  response: Response,
): { limit: number; cursor: { createdAt: string; id: string } | null } | null {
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
    const envelope: unknown = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8'));
    if (
      !isObject(envelope) ||
      typeof envelope.payload !== 'string' ||
      typeof envelope.signature !== 'string'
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
    const parsed: unknown = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));
    if (
      !isObject(parsed) ||
      typeof parsed.createdAt !== 'string' ||
      typeof parsed.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(parsed.id) ||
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

async function listCommitments(request: Request, response: Response): Promise<void> {
  const session = await authorize(request, response);
  if (!session) return;
  const page = readPage(request, response);
  if (!page) return;
  const conditions: string[] = ['TRUE'];
  const values: unknown[] = [];
  if (session.role !== 'admin') {
    values.push(session.activeOrganization);
    conditions.push(`organization_wallet = $${values.length}`);
  }
  const organization = request.query.organization;
  if (session.role === 'admin' && typeof organization === 'string') {
    if (!validAddress(organization)) {
      error(response, 400, 'Invalid organization filter.');
      return;
    }
    values.push(organization);
    conditions.push(`organization_wallet = $${values.length}`);
  }
  const result = await pool.query<CommitmentRow>(
    `SELECT id, organization_wallet, committed_amount, approved_amount, allocated_amount,
            disbursed_amount, version, created_by, created_at, updated_at
     FROM funding_commitments
     WHERE ${conditions.join(' AND ')}
     ORDER BY created_at DESC, id DESC
     LIMIT $${values.length + 1}`,
    [...values, page.limit + 1],
  );
  const rows = result.rows.slice(0, page.limit);
  const hasMore = result.rows.length > page.limit;
  const cursorData =
    hasMore && rows.length
      ? {
          createdAt: new Date(rows[rows.length - 1]!.created_at).toISOString(),
          id: rows[rows.length - 1]!.id,
        }
      : null;
  const filterValues = Object.entries(request.query)
    .filter(([name]) => name !== 'cursor' && name !== 'limit' && name !== 'organization')
    .sort(([left], [right]) => left.localeCompare(right));
  const filtersDigest = createHmac('sha256', process.env.SESSION_SECRET || '')
    .update(JSON.stringify(filterValues))
    .digest('base64url');
  let nextCursor: string | null = null;
  if (cursorData) {
    const cursorPayload = Buffer.from(
      JSON.stringify({ ...cursorData, filters: filtersDigest }),
    ).toString('base64url');
    const signature = createHmac('sha256', process.env.SESSION_SECRET || '')
      .update(cursorPayload)
      .digest('base64url');
    nextCursor = Buffer.from(JSON.stringify({ payload: cursorPayload, signature })).toString(
      'base64url',
    );
    const next = new URL(request.originalUrl, 'http://localhost');
    next.searchParams.set('limit', String(page.limit));
    next.searchParams.set('cursor', nextCursor);
    response.set('Link', '<' + next.pathname + next.search + '>; rel="next"');
  }
  response.set('Cache-Control', 'no-store');
  response.set('X-Has-More', String(hasMore));
  if (nextCursor) response.set('X-Next-Cursor', nextCursor);
  response.json({
    commitments: rows.map(mapCommitment),
    nextCursor,
    hasMore,
  });
}

async function getCommitment(request: Request, response: Response): Promise<void> {
  const session = await authorize(request, response);
  if (!session) return;
  const id = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  const loaded = await withTransaction((client) => loadCommitment(client, id || ''));
  if (!loaded) {
    error(response, 404, 'Commitment not found.');
    return;
  }
  if (!(await assertInScope(session, loaded.commitment.organization_wallet, response))) return;
  response.set('Cache-Control', 'no-store');
  response.json({
    commitment: mapCommitment(loaded.commitment),
    versions: loaded.versions.map(mapVersion),
  });
}

async function createCommitment(request: Request, response: Response): Promise<void> {
  const session = await authorize(request, response, true);
  if (!session) return;
  const body = isObject(request.body) ? request.body : {};
  const organizationWallet = await resolveOrganization(session, body, response);
  if (!organizationWallet) return;
  const amounts = validateAmounts(body);
  if (!amounts) {
    error(
      response,
      400,
      'committedAmount, approvedAmount, allocatedAmount, and disbursedAmount must be non-negative whole numbers.',
    );
    return;
  }
  const reason = validateReason(body.reason);
  if (!reason) {
    error(response, 400, 'A reason is required.');
    return;
  }
  const id = randomBytes(16).toString('hex');
  const now = new Date();
  const amendedAt = now.toISOString();
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO funding_commitments
         (id, organization_wallet, committed_amount, approved_amount, allocated_amount,
          disbursed_amount, version, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        organizationWallet,
        amounts.committedAmount,
        amounts.approvedAmount,
        amounts.allocatedAmount,
        amounts.disbursedAmount,
        1,
        session.address,
        now,
        now,
      ],
    );
    const history = createFundingCommitmentHistory({
      amounts,
      actor: session.address,
      amendedAt,
      reason,
    });
    const initial = history[0]!;
    await client.query(
      `INSERT INTO funding_commitment_versions
         (id, commitment_id, version, actor_wallet, amended_at, changed_fields, reason, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [
        randomBytes(16).toString('hex'),
        id,
        initial.version,
        initial.actor,
        initial.amendedAt,
        JSON.stringify(initial.changedFields),
        initial.reason,
        now,
      ],
    );
    await client.query(
      `INSERT INTO audit_events (id, action, actor_wallet, summary, metadata_json)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        randomBytes(16).toString('hex'),
        'funding_commitment_created',
        session.address,
        'Created funding commitment ' + id + '.',
        undefined,
        JSON.stringify({ organizationWallet, amounts, version: 1 }),
      ],
    );
  });
  const loaded = await withTransaction((client) => loadCommitment(client, id));
  if (!loaded) throw new Error('Created funding commitment could not be reloaded.');
  response.status(201).json({
    commitment: mapCommitment(loaded.commitment),
    versions: loaded.versions.map(mapVersion),
  });
}

type AmendOutcome =
  | { kind: 'not-found' }
  | { kind: 'out-of-scope' }
  | { kind: 'conflict' }
  | { kind: 'updated'; commitment: CommitmentRow; versions: VersionRow[] };

async function amendCommitment(request: Request, response: Response): Promise<void> {
  const session = await authorize(request, response, true);
  if (!session) return;
  const id = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  const body = isObject(request.body) ? request.body : {};
  const changedFieldsRaw = body.changedFields;
  const reason = validateReason(body.reason);
  if (!reason) {
    error(response, 400, 'A reason is required.');
    return;
  }
  const changedFields: Partial<Record<keyof FundingCommitmentAmounts, number>> = {};
  for (const field of fundingCommitmentAmountFields) {
    if (isObject(changedFieldsRaw) && field in changedFieldsRaw) {
      if (!isSafeAmount(changedFieldsRaw[field])) {
        error(response, 400, field + ' must be a non-negative whole number.');
        return;
      }
      changedFields[field] = changedFieldsRaw[field]!;
    }
  }
  if (Object.keys(changedFields).length === 0) {
    error(response, 400, 'A funding commitment amendment must change at least one field.');
    return;
  }
  const amendedAt = new Date().toISOString();
  let outcome: AmendOutcome;
  try {
    outcome = await withTransaction(async (client): Promise<AmendOutcome> => {
      const loaded = await loadCommitment(client, id || '');
      if (!loaded) return { kind: 'not-found' };
      if (!(await assertInScope(session, loaded.commitment.organization_wallet, response))) {
        return { kind: 'out-of-scope' };
      }
      const history = loaded.versions.map((version) => ({
        version: version.version,
        actor: version.actor_wallet,
        amendedAt: timestamp(version.amended_at) || '',
        reason: version.reason,
        changedFields: version.changed_fields as Partial<FundingCommitmentAmounts>,
      }));
      const nextHistory: typeof history = appendFundingCommitmentAmendment(history as never, {
        actor: session.address,
        amendedAt,
        reason,
        changedFields,
      }) as unknown as typeof history;
      const currentCommitment = getCurrentFundingCommitment(nextHistory as never);
      const update = await client.query(
        `UPDATE funding_commitments
          SET committed_amount = $2, approved_amount = $3, allocated_amount = $4,
              disbursed_amount = $5, version = $6, updated_at = NOW()
         WHERE id = $1 AND organization_wallet = $7 AND version = $8`,
        [
          id,
          currentCommitment.committedAmount,
          currentCommitment.approvedAmount,
          currentCommitment.allocatedAmount,
          currentCommitment.disbursedAmount,
          currentCommitment.version,
          loaded.commitment.organization_wallet,
          loaded.commitment.version,
        ],
      );
      if (update.rowCount !== 1) return { kind: 'conflict' };
      const amendment = nextHistory[nextHistory.length - 1]!;
      await client.query(
        `INSERT INTO funding_commitment_versions
           (id, commitment_id, version, actor_wallet, amended_at, changed_fields, reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
        [
          randomBytes(16).toString('hex'),
          id,
          amendment.version,
          amendment.actor,
          amendment.amendedAt,
          JSON.stringify(amendment.changedFields),
          amendment.reason,
          new Date(),
        ],
      );
      await client.query(
        `INSERT INTO audit_events (id, action, actor_wallet, summary, metadata_json)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          randomBytes(16).toString('hex'),
          'funding_commitment_amended',
          session.address,
          'Amended funding commitment ' + id + ' to version ' + amendment.version + '.',
          undefined,
          JSON.stringify({
            commitmentId: id,
            organizationWallet: loaded.commitment.organization_wallet,
            version: amendment.version,
            changedFields: amendment.changedFields,
          }),
        ],
      );
      const refreshed = await loadCommitment(client, id);
      if (!refreshed) throw new Error('Amended funding commitment could not be reloaded.');
      return { kind: 'updated', commitment: refreshed.commitment, versions: refreshed.versions };
    });
  } catch (amendmentError) {
    if (amendmentError instanceof Error) {
      error(response, 400, amendmentError.message);
    } else {
      throw amendmentError;
    }
    return;
  }
  if (outcome.kind === 'not-found') {
    error(response, 404, 'Commitment not found.');
    return;
  }
  if (outcome.kind === 'out-of-scope') return;
  if (outcome.kind === 'conflict') {
    error(response, 409, 'Commitment changed concurrently. Refresh before amending.');
    return;
  }
  response.json({
    commitment: mapCommitment(outcome.commitment),
    versions: outcome.versions.map(mapVersion),
  });
}

router.get('/api/funding-commitments', noStore, listCommitments);
router.get('/api/funding-commitments/:id', noStore, getCommitment);
router.post('/api/funding-commitments', noStore, createCommitment);
router.post('/api/funding-commitments/:id/amend', noStore, amendCommitment);

export { router as fundingCommitmentsRouter };
