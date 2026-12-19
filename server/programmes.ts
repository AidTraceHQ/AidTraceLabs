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
const maxNameLength = 160;
const maxReasonLength = 500;

type ProgrammeRow = QueryResultRow & {
  id: string;
  organization_wallet: string;
  name: string;
  start_date: Date | string | null;
  end_date: Date | string | null;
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

type Session = NonNullable<Awaited<ReturnType<typeof getSession>>>['session'];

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

function validateName(value: unknown): string | null {
  const name = cleanText(value, maxNameLength);
  return name.length >= 1 ? name : null;
}

function validateDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(value + 'T00:00:00Z');
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) return null;
  return value;
}

function validateDateRange(
  start: unknown,
  end: unknown,
): { start: string | null; end: string | null } | null {
  const parsedStart = start === null || start === undefined ? null : validateDate(start);
  const parsedEnd = end === null || end === undefined ? null : validateDate(end);
  if (
    (start !== null && start !== undefined && parsedStart === null) ||
    (end !== null && end !== undefined && parsedEnd === null)
  ) {
    return null;
  }
  if (parsedStart !== null && parsedEnd !== null && parsedStart > parsedEnd) return null;
  return { start: parsedStart, end: parsedEnd };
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

function mapProgramme(row: ProgrammeRow) {
  return {
    id: row.id,
    organizationWallet: row.organization_wallet,
    name: row.name,
    startDate: timestamp(row.start_date),
    endDate: timestamp(row.end_date),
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
    error(response, 403, 'Select an active organization before managing programmes.');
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

type LoadedProgramme = {
  programme: ProgrammeRow;
  versions: VersionRow[];
} | null;

async function loadProgramme(client: PoolClient, id: string): Promise<LoadedProgramme> {
  const programmeResult = await client.query<ProgrammeRow>(
    `SELECT id, organization_wallet, name, start_date, end_date, committed_amount,
            approved_amount, allocated_amount, disbursed_amount, version, created_by,
            created_at, updated_at
     FROM programmes WHERE id = $1`,
    [id],
  );
  const programme = programmeResult.rows[0];
  if (!programme) return null;
  const versionsResult = await client.query<VersionRow>(
    `SELECT version, actor_wallet, amended_at, changed_fields, reason, created_at
     FROM programme_versions
     WHERE programme_id = $1
     ORDER BY version ASC, id ASC`,
    [id],
  );
  return { programme, versions: versionsResult.rows };
}

async function assertInScope(
  session: Session,
  organizationWallet: string,
  response: Response,
): Promise<boolean> {
  if (session.role === 'admin') return true;
  if (organizationWallet === session.activeOrganization) return true;
  error(response, 403, 'Programmes are scoped to your active organization.');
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

async function listProgrammes(request: Request, response: Response): Promise<void> {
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
  const result = await pool.query<ProgrammeRow>(
    `SELECT id, organization_wallet, name, start_date, end_date, committed_amount,
            approved_amount, allocated_amount, disbursed_amount, version, created_by,
            created_at, updated_at
     FROM programmes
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
    programmes: rows.map(mapProgramme),
    nextCursor,
    hasMore,
  });
}

async function getProgramme(request: Request, response: Response): Promise<void> {
  const session = await authorize(request, response);
  if (!session) return;
  const id = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  const loaded = await withTransaction((client) => loadProgramme(client, id || ''));
  if (!loaded) {
    error(response, 404, 'Programme not found.');
    return;
  }
  if (!(await assertInScope(session, loaded.programme.organization_wallet, response))) return;
  response.set('Cache-Control', 'no-store');
  response.json({
    programme: mapProgramme(loaded.programme),
    versions: loaded.versions.map(mapVersion),
  });
}

async function createProgramme(request: Request, response: Response): Promise<void> {
  const session = await authorize(request, response, true);
  if (!session) return;
  const body = isObject(request.body) ? request.body : {};
  const organizationWallet = await resolveOrganization(session, body, response);
  if (!organizationWallet) return;
  const name = validateName(body.name);
  if (!name) {
    error(response, 400, 'A programme name is required.');
    return;
  }
  const dateRange = validateDateRange(body.startDate, body.endDate);
  if (dateRange === null) {
    error(
      response,
      400,
      'startDate and endDate must be valid dates, and startDate must be on or before endDate.',
    );
    return;
  }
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
      `INSERT INTO programmes
         (id, organization_wallet, name, start_date, end_date, committed_amount,
          approved_amount, allocated_amount, disbursed_amount, version, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        id,
        organizationWallet,
        name,
        dateRange.start ?? null,
        dateRange.end ?? null,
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
      `INSERT INTO programme_versions
         (id, programme_id, version, actor_wallet, amended_at, changed_fields, reason, created_at)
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
        'programme_created',
        session.address,
        'Created programme ' + id + '.',
        undefined,
        JSON.stringify({
          organizationWallet,
          name,
          startDate: dateRange.start,
          endDate: dateRange.end,
          amounts,
          version: 1,
        }),
      ],
    );
  });
  const loaded = await withTransaction((client) => loadProgramme(client, id));
  if (!loaded) throw new Error('Created programme could not be reloaded.');
  response.status(201).json({
    programme: mapProgramme(loaded.programme),
    versions: loaded.versions.map(mapVersion),
  });
}

type UpdateOutcome =
  | { kind: 'not-found' }
  | { kind: 'out-of-scope' }
  | { kind: 'nothing-changed' }
  | { kind: 'conflict' }
  | { kind: 'updated'; programme: ProgrammeRow; versions: VersionRow[] };

async function updateProgramme(request: Request, response: Response): Promise<void> {
  const session = await authorize(request, response, true);
  if (!session) return;
  const id = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  const body = isObject(request.body) ? request.body : {};
  const nameInput = body.name;
  const dateRange = validateDateRange(body.startDate, body.endDate);
  if (dateRange === null) {
    error(
      response,
      400,
      'startDate and endDate must be valid dates, and startDate must be on or before endDate.',
    );
    return;
  }
  const changedFields: Partial<Record<keyof FundingCommitmentAmounts, number>> = {};
  const changedFieldsRaw = body.changedFields;
  for (const field of fundingCommitmentAmountFields) {
    if (isObject(changedFieldsRaw) && field in changedFieldsRaw) {
      if (!isSafeAmount(changedFieldsRaw[field])) {
        error(response, 400, field + ' must be a non-negative whole number.');
        return;
      }
      changedFields[field] = changedFieldsRaw[field]!;
    }
  }
  let outcome: UpdateOutcome;
  try {
    outcome = await withTransaction(async (client): Promise<UpdateOutcome> => {
      const loaded = await loadProgramme(client, id || '');
      if (!loaded) return { kind: 'not-found' };
      if (!(await assertInScope(session, loaded.programme.organization_wallet, response))) {
        return { kind: 'out-of-scope' };
      }
      const existing = loaded.programme;
      const normalizedName =
        typeof nameInput === 'string' ? cleanText(nameInput, maxNameLength) : existing.name;
      const nameChanged = normalizedName !== existing.name && normalizedName.length >= 1;
      const startChanged =
        dateRange.start !== null && dateRange.start !== timestamp(existing.start_date);
      const endChanged = dateRange.end !== null && dateRange.end !== timestamp(existing.end_date);
      const amountsChanged = Object.keys(changedFields).length > 0;
      if (!nameChanged && !startChanged && !endChanged && !amountsChanged) {
        return { kind: 'nothing-changed' };
      }
      let nextHistory: {
        version: number;
        actor: string;
        amendedAt: string;
        reason: string;
        changedFields: Partial<FundingCommitmentAmounts>;
      }[] = [];
      if (amountsChanged) {
        const history = loaded.versions.map((version) => ({
          version: version.version,
          actor: version.actor_wallet,
          amendedAt: timestamp(version.amended_at) || '',
          reason: version.reason,
          changedFields: version.changed_fields as Partial<FundingCommitmentAmounts>,
        }));
        nextHistory = appendFundingCommitmentAmendment(history as never, {
          actor: session.address,
          amendedAt: new Date().toISOString(),
          reason: typeof body.reason === 'string' ? body.reason : 'Programme updated.',
          changedFields,
        }) as unknown as typeof history;
      }
      const currentCommitment = amountsChanged
        ? getCurrentFundingCommitment(nextHistory as never)
        : null;
      const update = await client.query(
        `UPDATE programmes
          SET name = $2, start_date = $3, end_date = $4,
              committed_amount = COALESCE($5, committed_amount),
              approved_amount = COALESCE($6, approved_amount),
              allocated_amount = COALESCE($7, allocated_amount),
              disbursed_amount = COALESCE($8, disbursed_amount),
              version = version + 1, updated_at = NOW()
         WHERE id = $1 AND organization_wallet = $9 AND version = $10
         RETURNING version`,
        [
          id,
          normalizedName,
          dateRange.start ?? null,
          dateRange.end ?? null,
          amountsChanged ? currentCommitment!.committedAmount : null,
          amountsChanged ? currentCommitment!.approvedAmount : null,
          amountsChanged ? currentCommitment!.allocatedAmount : null,
          amountsChanged ? currentCommitment!.disbursedAmount : null,
          existing.organization_wallet,
          existing.version,
        ],
      );
      if (update.rowCount !== 1) return { kind: 'conflict' };
      const newVersion = Number(update.rows[0]!.version);
      if (amountsChanged) {
        const amendment = nextHistory[nextHistory.length - 1]!;
        await client.query(
          `INSERT INTO programme_versions
             (id, programme_id, version, actor_wallet, amended_at, changed_fields, reason, created_at)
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
      }
      await client.query(
        `INSERT INTO audit_events (id, action, actor_wallet, summary, metadata_json)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          randomBytes(16).toString('hex'),
          'programme_updated',
          session.address,
          'Updated programme ' + id + ' to version ' + newVersion + '.',
          undefined,
          JSON.stringify({
            programmeId: id,
            organizationWallet: existing.organization_wallet,
            version: newVersion,
            name: normalizedName,
            startDate: dateRange.start,
            endDate: dateRange.end,
            changedFields: amountsChanged ? changedFields : {},
          }),
        ],
      );
      const refreshed = await loadProgramme(client, id);
      if (!refreshed) throw new Error('Updated programme could not be reloaded.');
      return { kind: 'updated', programme: refreshed.programme, versions: refreshed.versions };
    });
  } catch (updateError) {
    if (updateError instanceof Error) {
      error(response, 400, updateError.message);
    } else {
      throw updateError;
    }
    return;
  }
  if (outcome.kind === 'not-found') {
    error(response, 404, 'Programme not found.');
    return;
  }
  if (outcome.kind === 'out-of-scope') return;
  if (outcome.kind === 'nothing-changed') {
    error(response, 400, 'A programme update must change at least one field.');
    return;
  }
  if (outcome.kind === 'conflict') {
    error(response, 409, 'Programme changed concurrently. Refresh before updating.');
    return;
  }
  response.json({
    programme: mapProgramme(outcome.programme),
    versions: outcome.versions.map(mapVersion),
  });
}

router.get('/api/programmes', noStore, listProgrammes);
router.get('/api/programmes/:id', noStore, getProgramme);
router.post('/api/programmes', noStore, createProgramme);
router.put('/api/programmes/:id', noStore, updateProgramme);

export { router as programmesRouter };
