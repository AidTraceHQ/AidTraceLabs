/**
 * Organization-scoped disbursement batches.
 *
 * Finance members create batches under an approved programme and attach aid records to them.
 * Every batch is bound to one organization and one Stellar network, and every linked record
 * must belong to that same organization and network, so a record can never cross a tenant or
 * allocation boundary. This module only stores records and appends audit events: it never
 * reads Horizon, never signs or submits a transaction, and never releases funds.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { PoolClient, QueryResultRow } from 'pg';
import { StrKey } from '@stellar/stellar-sdk';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';

export type BatchState = 'draft' | 'open' | 'reconciled' | 'cancelled';

export const BATCH_STATES: readonly BatchState[] = ['draft', 'open', 'reconciled', 'cancelled'];

export type BatchStateTransition = Readonly<{
  from: readonly BatchState[];
  to: BatchState;
  action: string;
  pastTense: string;
}>;

export type DisbursementBatch = Readonly<{
  id: string;
  organizationWallet: string;
  programmeId: string;
  reference: string;
  batchDate: string;
  network: 'testnet' | 'mainnet';
  state: BatchState;
  createdAt: string;
}>;

export type LinkedBatchRecord = Readonly<{
  aidRecordId: string;
  organizationWallet: string;
  network: string;
  linkedAt: string;
}>;

export type BatchAssetTotal = Readonly<{
  assetCode: string;
  assetIssuer: string | null;
  recordCount: number;
  totalAmountStroops: string;
}>;

export type DisbursementBatchDetail = Readonly<{
  batch: DisbursementBatch;
  records: readonly LinkedBatchRecord[];
  totals: readonly BatchAssetTotal[];
}>;

export type NewDisbursementBatch = Readonly<{
  organizationWallet: string;
  programmeId: string;
  reference: string;
  batchDate: string;
  network: 'testnet' | 'mainnet';
}>;

export type Role = 'donor' | 'organization' | 'beneficiary' | 'admin';

type BatchRow = QueryResultRow & {
  id: string;
  organization_wallet: string;
  programme_id: string;
  reference: string;
  batch_date: Date | string;
  network: 'testnet' | 'mainnet';
  state: BatchState;
  created_at: Date | string;
};

const MAX_REFERENCE_LENGTH = 200;
const MAX_BATCHES_PER_PAGE = 100;
const DEFAULT_BATCHES_PER_PAGE = 20;

const batchStateTransitions: Readonly<Record<BatchState, readonly BatchStateTransition[]>> = {
  draft: [
    { from: ['draft'], to: 'open', action: 'disbursement_batch_opened', pastTense: 'opened' },
  ],
  open: [
    {
      from: ['open'],
      to: 'reconciled',
      action: 'disbursement_batch_reconciled',
      pastTense: 'reconciled',
    },
    {
      from: ['open'],
      to: 'cancelled',
      action: 'disbursement_batch_cancelled',
      pastTense: 'cancelled',
    },
  ],
  reconciled: [],
  cancelled: [
    {
      from: ['cancelled'],
      to: 'draft',
      action: 'disbursement_batch_reopened',
      pastTense: 'reopened',
    },
  ],
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown, maximum: number): string {
  return typeof value === 'string'
    ? value
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
        .trim()
        .slice(0, maximum)
    : '';
}

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function validNetwork(value: unknown): value is 'testnet' | 'mainnet' {
  return value === 'testnet' || value === 'mainnet';
}

function validAddress(value: unknown): value is string {
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
}

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 200 &&
    /^[\x20-\x7E]+$/.test(value)
  );
}

function timestamp(value: Date | string | null): string | undefined {
  if (value === null) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.valueOf()) ? undefined : parsed.toISOString();
}

function mapBatch(row: BatchRow): DisbursementBatch {
  return {
    id: row.id,
    organizationWallet: row.organization_wallet,
    programmeId: row.programme_id,
    reference: row.reference,
    batchDate: (typeof row.batch_date === 'string' ? row.batch_date : timestamp(row.batch_date))!,
    network: row.network,
    state: row.state,
    createdAt: timestamp(row.created_at)!,
  };
}

const batchSelect = `
  SELECT b.id, b.organization_wallet, b.programme_id, b.reference, b.batch_date, b.network,
         b.state, b.created_at
  FROM disbursement_batches b`;

async function organizationAccess(
  client: Pick<PoolClient, 'query'>,
  organizationWallet: string,
  actorAddress: string,
  role: Role,
): Promise<boolean> {
  const result = await client.query<{ wallet_address: string }>(
    `SELECT o.wallet_address
     FROM organizations o
     WHERE o.wallet_address = $1
       AND ($2 = 'admin'
            OR ($2 = 'organization' AND o.wallet_address = $3)
            OR EXISTS (
              SELECT 1 FROM organization_memberships m
              WHERE m.organization_wallet = o.wallet_address AND m.member_wallet = $3
            ))`,
    [organizationWallet, role, actorAddress],
  );
  return result.rowCount === 1;
}

type AuditMetadata = Record<string, unknown>;

async function writeAudit(
  client: PoolClient,
  action: string,
  summary: string,
  actor: string,
  recordId?: string,
  subject?: string,
  metadata: AuditMetadata = {},
) {
  await client.query(
    `INSERT INTO audit_events (id, action, actor_wallet, subject_wallet, record_id, summary, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      randomBytes(16).toString('hex'),
      action,
      actor,
      subject || null,
      recordId || null,
      summary.slice(0, 1000),
      JSON.stringify(metadata),
    ],
  );
}

export function createDisbursementService(
  dependencies: {
    now?: () => Date;
    generateId?: () => string;
  } = {},
) {
  const now = dependencies.now ?? (() => new Date());
  const generateId = dependencies.generateId ?? (() => randomBytes(16).toString('hex'));

  async function createBatch(
    client: PoolClient,
    input: NewDisbursementBatch,
    actor: string,
  ): Promise<DisbursementBatch> {
    const result = await client.query<BatchRow>(
      `INSERT INTO disbursement_batches
         (id, organization_wallet, programme_id, reference, batch_date, network, state)
       VALUES ($1, $2, $3, $4, $5, $6, 'draft')
       RETURNING id, organization_wallet, programme_id, reference, batch_date, network, state,
                 created_at`,
      [
        generateId(),
        input.organizationWallet,
        input.programmeId,
        input.reference,
        input.batchDate,
        input.network,
      ],
    );
    if (result.rowCount !== 1) throw new Error('Batch was not created.');
    const batch = mapBatch(result.rows[0]!);
    await writeAudit(
      client,
      'disbursement_batch_created',
      'Created disbursement batch ' + batch.id + ' for programme ' + batch.programmeId + '.',
      actor,
      undefined,
      batch.id,
      {
        batchId: batch.id,
        programmeId: batch.programmeId,
        organizationWallet: batch.organizationWallet,
        reference: batch.reference,
        network: batch.network,
        state: batch.state,
        occurredAt: now().toISOString(),
      },
    );
    return batch;
  }

  async function attachRecord(
    client: PoolClient,
    input: { batchId: string; recordId: string },
    actor: string,
  ): Promise<{ batchId: string; recordId: string }> {
    const result = await client.query<{ aid_record_id: string }>(
      `INSERT INTO disbursement_batch_records
         (batch_id, aid_record_id, organization_wallet, network)
       SELECT b.id, $2, b.organization_wallet, b.network
       FROM disbursement_batches b
       WHERE b.id = $1
       RETURNING aid_record_id`,
      [input.batchId, input.recordId],
    );
    if (result.rowCount !== 1) {
      throw new Error('Record could not be linked to the batch.');
    }
    await writeAudit(
      client,
      'disbursement_batch_record_attached',
      'Linked aid record ' + input.recordId + ' to disbursement batch ' + input.batchId + '.',
      actor,
      input.recordId,
      input.batchId,
      {
        batchId: input.batchId,
        recordId: input.recordId,
        occurredAt: now().toISOString(),
      },
    );
    return { batchId: input.batchId, recordId: input.recordId };
  }

  async function detachRecord(
    client: PoolClient,
    input: { batchId: string; recordId: string },
    actor: string,
  ): Promise<{ batchId: string; recordId: string }> {
    const result = await client.query<{ aid_record_id: string }>(
      `DELETE FROM disbursement_batch_records
       WHERE batch_id = $1 AND aid_record_id = $2
       RETURNING aid_record_id`,
      [input.batchId, input.recordId],
    );
    if (result.rowCount !== 1) {
      throw new Error('Record is not linked to the batch.');
    }
    await writeAudit(
      client,
      'disbursement_batch_record_detached',
      'Unlinked aid record ' + input.recordId + ' from disbursement batch ' + input.batchId + '.',
      actor,
      input.recordId,
      input.batchId,
      {
        batchId: input.batchId,
        recordId: input.recordId,
        occurredAt: now().toISOString(),
      },
    );
    return { batchId: input.batchId, recordId: input.recordId };
  }

  async function changeBatchState(
    client: PoolClient,
    input: { batchId: string; state: BatchState },
    actor: string,
  ): Promise<{ batchId: string; fromState: BatchState; toState: BatchState }> {
    const current = await client.query<BatchRow>(
      `SELECT id, organization_wallet, programme_id, reference, batch_date, network, state,
              created_at
       FROM disbursement_batches
       WHERE id = $1`,
      [input.batchId],
    );
    const row = current.rows[0];
    if (!row) throw new Error('Batch was not found.');
    const fromState = row.state;
    const transition = batchStateTransitions[fromState].find(
      (candidate) => candidate.to === input.state && candidate.from.includes(fromState),
    );
    if (!transition) {
      throw new Error('A batch that is ' + fromState + ' cannot be ' + input.state + '.');
    }
    const updated = await client.query<BatchRow>(
      `UPDATE disbursement_batches
       SET state = $2
       WHERE id = $1 AND organization_wallet = $3
       RETURNING id, organization_wallet, programme_id, reference, batch_date, network, state,
                 created_at`,
      [input.batchId, input.state, row.organization_wallet],
    );
    if (updated.rowCount !== 1) throw new Error('Batch changed concurrently.');
    const batch = mapBatch(updated.rows[0]!);
    await writeAudit(
      client,
      transition.action,
      'Disbursement batch ' + batch.id + ' was ' + transition.pastTense + '.',
      actor,
      undefined,
      batch.id,
      {
        batchId: batch.id,
        programmeId: batch.programmeId,
        organizationWallet: batch.organizationWallet,
        fromState,
        toState: batch.state,
        occurredAt: now().toISOString(),
      },
    );
    return { batchId: batch.id, fromState, toState: batch.state };
  }

  async function findBatch(
    client: Pick<PoolClient, 'query'>,
    batchId: string,
  ): Promise<DisbursementBatch | null> {
    const result = await client.query<BatchRow>(batchSelect + ' WHERE b.id = $1', [batchId]);
    return result.rows[0] ? mapBatch(result.rows[0]!) : null;
  }

  async function batchRecords(
    client: Pick<PoolClient, 'query'>,
    batchId: string,
  ): Promise<readonly LinkedBatchRecord[]> {
    const result = await client.query<LinkedBatchRecord & QueryResultRow>(
      `SELECT link.aid_record_id, link.organization_wallet, link.network, link.linked_at
       FROM disbursement_batch_records link
       WHERE link.batch_id = $1
       ORDER BY link.linked_at DESC, link.aid_record_id DESC`,
      [batchId],
    );
    return result.rows.map((row) => ({
      aidRecordId: row.aid_record_id,
      organizationWallet: row.organization_wallet,
      network: row.network,
      linkedAt: timestamp(row.linked_at)!,
    }));
  }

  async function batchTotals(
    client: Pick<PoolClient, 'query'>,
    batchId: string,
  ): Promise<readonly BatchAssetTotal[]> {
    const result = await client.query<{
      asset_code: string;
      asset_issuer: string | null;
      record_count: number;
      total_amount_stroops: string;
    }>(
      `SELECT asset_code, asset_issuer, record_count::int, total_amount_stroops::text
       FROM disbursement_batch_totals
       WHERE batch_id = $1
       ORDER BY asset_code, asset_issuer`,
      [batchId],
    );
    return result.rows.map((row) => ({
      assetCode: row.asset_code,
      assetIssuer: row.asset_issuer,
      recordCount: row.record_count,
      totalAmountStroops: row.total_amount_stroops,
    }));
  }

  async function listBatches(
    client: Pick<PoolClient, 'query'>,
    conditions: string[],
    values: unknown[],
    page: { limit: number; cursor: { createdAt: string; id: string } | null },
  ): Promise<{ rows: BatchRow[]; hasMore: boolean }> {
    if (page.cursor) {
      values.push(page.cursor.createdAt, page.cursor.id);
    }
    values.push(page.limit + 1);
    const cursorClause = page.cursor
      ? `(b.created_at, b.id) < ($${values.length - 2}, $${values.length - 1})`
      : 'TRUE';
    const result = await client.query<BatchRow>(
      `${batchSelect}
       WHERE ${conditions.length ? conditions.join(' AND ') : 'TRUE'}
         AND ${cursorClause}
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT $${values.length}`,
      values,
    );
    return { rows: result.rows, hasMore: result.rows.length > page.limit };
  }

  return {
    createBatch,
    attachRecord,
    detachRecord,
    changeBatchState,
    findBatch,
    listBatches,
    batchRecords,
    batchTotals,
  };
}

function error(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

const forbiddenRoleMessage = 'Your wallet role is not permitted to perform this action.';
const batchNotFoundMessage = 'Batch was not found.';
const recordNotFoundMessage = 'Record was not found.';

async function authorize(
  request: Request,
  response: Response,
  allowedRoles?: Role[],
  write = false,
) {
  const current = await getSession(request);
  if (!current) {
    error(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return null;
  }
  if (allowedRoles && !allowedRoles.includes(current.session.role)) {
    error(response, 403, forbiddenRoleMessage);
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
  if (write && !(await rateLimit('write:' + current.session.address, 60, 60 * 1000))) {
    error(response, 429, 'Write rate limit reached. Retry in a minute.');
    return null;
  }
  return current;
}

function readBatchPage(
  request: Request,
  response: Response,
): { limit: number; cursor: { createdAt: string; id: string } | null } | null {
  const rawLimit = request.query.limit;
  const limit =
    rawLimit === undefined
      ? DEFAULT_BATCHES_PER_PAGE
      : typeof rawLimit === 'string'
        ? Number(rawLimit)
        : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BATCHES_PER_PAGE) {
    error(response, 400, 'limit must be an integer between 1 and ' + MAX_BATCHES_PER_PAGE + '.');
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
    const expectedSignature = createHmacDigest(envelope.payload);
    const suppliedSignature = Buffer.from(envelope.signature, 'base64url');
    if (
      suppliedSignature.length !== expectedSignature.length ||
      !timingSafeEqual(suppliedSignature, expectedSignature)
    ) {
      throw new Error('Invalid cursor signature.');
    }
    const parsed: unknown = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));
    const filters = Object.entries(request.query)
      .filter(([key]) => key !== 'cursor' && key !== 'limit')
      .sort(([left], [right]) => left.localeCompare(right));
    const filterDigest = createHmacDigest(JSON.stringify(filters));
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

function createHmacDigest(payload: string): Buffer {
  return createHmac('sha256', process.env.SESSION_SECRET || '')
    .update(payload)
    .digest();
}

function batchListCursorFor(batch: DisbursementBatch): { createdAt: string; id: string } {
  return { createdAt: batch.createdAt, id: batch.id };
}

function sendBatchPage(
  request: Request,
  response: Response,
  batches: DisbursementBatch[],
  hasMore: boolean,
  limit: number,
  extra: Record<string, unknown> = {},
) {
  const cursorData =
    hasMore && batches.length ? batchListCursorFor(batches[batches.length - 1]!) : null;
  const filterValues = Object.entries(request.query)
    .filter(([name]) => name !== 'cursor' && name !== 'limit')
    .sort(([left], [right]) => left.localeCompare(right));
  const cursorPayload = cursorData
    ? Buffer.from(
        JSON.stringify({
          version: 1,
          ...cursorData,
          filters: createHmacDigest(JSON.stringify(filterValues)).toString('base64url'),
        }),
      ).toString('base64url')
    : null;
  const nextCursor = cursorPayload
    ? Buffer.from(
        JSON.stringify({
          payload: cursorPayload,
          signature: createHmacDigest(cursorPayload).toString('base64url'),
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
  response.json({ ...extra, batches, nextCursor, hasMore });
}

const router = Router();

router.get('/api/disbursement-batches', noStore, async (request, response) => {
  const current = await authorize(request, response);
  if (!current) return;
  const page = readBatchPage(request, response);
  if (!page) return;
  const conditions: string[] = [];
  const values: unknown[] = [];
  const organizationFilter =
    typeof request.query.organization === 'string' ? request.query.organization : undefined;
  if (organizationFilter !== undefined) {
    if (!validAddress(organizationFilter)) {
      error(response, 400, 'Invalid organization filter.');
      return;
    }
    if (
      current.session.role !== 'admin' &&
      current.session.activeOrganization !== organizationFilter
    ) {
      error(response, 403, 'Organizations can list only their own batches.');
      return;
    }
    conditions.push('b.organization_wallet = $' + (values.push(organizationFilter) as number));
  } else if (current.session.role !== 'admin') {
    if (!current.session.activeOrganization) {
      error(response, 403, 'Select an organization to list its batches.');
      return;
    }
    conditions.push(
      'b.organization_wallet = $' + (values.push(current.session.activeOrganization) as number),
    );
  }
  const service = createDisbursementService();
  const result = await withTransaction(async (client) =>
    service.listBatches(client, conditions, values, page),
  );
  const batches = result.rows.slice(0, page.limit).map(mapBatch);
  sendBatchPage(request, response, batches, result.hasMore, page.limit);
});

router.get('/api/disbursement-batches/:batchId', noStore, async (request, response) => {
  const current = await authorize(request, response);
  if (!current) return;
  const batchId = Array.isArray(request.params.batchId)
    ? request.params.batchId[0]
    : request.params.batchId;
  if (!validId(batchId)) {
    error(response, 404, batchNotFoundMessage);
    return;
  }
  const service = createDisbursementService();
  const detail = await withTransaction(async (client) => {
    const batch = await service.findBatch(client, batchId);
    if (!batch) return null;
    if (
      current.session.role !== 'admin' &&
      current.session.activeOrganization !== batch.organizationWallet &&
      !(await organizationAccess(
        client,
        batch.organizationWallet,
        current.session.address,
        current.session.role,
      ))
    ) {
      return null;
    }
    const [records, totals] = await Promise.all([
      service.batchRecords(client, batchId),
      service.batchTotals(client, batchId),
    ]);
    return { batch, records, totals };
  });
  if (!detail) {
    error(response, 404, batchNotFoundMessage);
    return;
  }
  response.json({ batch: detail.batch, records: detail.records, totals: detail.totals });
});

router.post('/api/disbursement-batches', noStore, async (request, response) => {
  const current = await authorize(request, response, undefined, true);
  if (!current) return;
  const body = isObject(request.body) ? request.body : {};
  const organizationWallet =
    body.organizationWallet ??
    current.session.activeOrganization ??
    (current.session.role === 'admin' ? current.session.address : null);
  if (!organizationWallet || !validAddress(organizationWallet)) {
    error(response, 403, forbiddenRoleMessage);
    return;
  }
  if (
    !(await withTransaction(async (client) =>
      organizationAccess(client, organizationWallet, current.session.address, current.session.role),
    ))
  ) {
    error(response, 403, 'You are not a member of that organization.');
    return;
  }
  const programmeId = body.programmeId;
  const reference = cleanText(body.reference, MAX_REFERENCE_LENGTH);
  const batchDate = body.batchDate;
  const network = body.network;
  if (!validId(programmeId) || !reference || !validDate(batchDate) || !validNetwork(network)) {
    error(response, 400, 'Invalid batch. Provide a programme, reference, batch date, and network.');
    return;
  }
  const programme = await pool.query<{ id: string }>(
    `SELECT id FROM programmes WHERE id = $1 AND organization_wallet = $2`,
    [programmeId, organizationWallet],
  );
  if (programme.rowCount !== 1) {
    error(response, 404, 'Programme was not found.');
    return;
  }
  const service = createDisbursementService();
  const batch = await withTransaction(async (client) =>
    service.createBatch(
      client,
      { organizationWallet, programmeId, reference, batchDate, network },
      current.session.address,
    ),
  );
  response.status(201).json({ batch });
});

router.post(
  '/api/disbursement-batches/:batchId/records/:recordId',
  noStore,
  async (request, response) => {
    const current = await authorize(request, response, undefined, true);
    if (!current) return;
    const batchId = Array.isArray(request.params.batchId)
      ? request.params.batchId[0]
      : request.params.batchId;
    const recordId = Array.isArray(request.params.recordId)
      ? request.params.recordId[0]
      : request.params.recordId;
    if (!validId(batchId) || !validId(recordId)) {
      error(response, 404, recordNotFoundMessage);
      return;
    }
    const service = createDisbursementService();
    let attached: { batchId: string; recordId: string } | null;
    try {
      attached = await withTransaction(async (client) => {
        const batch = await service.findBatch(client, batchId);
        if (!batch) throw new Error('Batch was not found.');
        if (
          current.session.role !== 'admin' &&
          current.session.activeOrganization !== batch.organizationWallet &&
          !(await organizationAccess(
            client,
            batch.organizationWallet,
            current.session.address,
            current.session.role,
          ))
        ) {
          throw new Error('You are not a member of that organization.');
        }
        if (batch.state !== 'draft' && batch.state !== 'open') {
          throw new Error('Only draft and open batches can be edited.');
        }
        const record = await client.query<{ id: string }>(
          `SELECT id FROM aid_records
           WHERE id = $1 AND organization_wallet = $2 AND network = $3`,
          [recordId, batch.organizationWallet, batch.network],
        );
        if (record.rowCount !== 1) throw new Error('Record was not found.');
        return service.attachRecord(client, { batchId, recordId }, current.session.address);
      });
    } catch (writeError) {
      if (isObject(writeError) && (writeError as { code?: string }).code === '23505') {
        error(response, 409, 'Record is already linked to a batch.');
        return;
      }
      if (isObject(writeError) && (writeError as { code?: string }).code === '23503') {
        error(response, 409, 'Record and batch must share the same organization and network.');
        return;
      }
      if (writeError instanceof Error) {
        const message = writeError.message;
        if (message === 'Batch was not found.' || message === 'Record was not found.') {
          error(response, 404, message);
          return;
        }
        if (message === 'You are not a member of that organization.') {
          error(response, 403, message);
          return;
        }
        if (message === 'Only draft and open batches can be edited.') {
          error(response, 409, message);
          return;
        }
      }
      throw writeError;
    }
    if (!attached) throw new Error('Record was not attached.');
    response.status(201).json({ batchId: attached.batchId, recordId: attached.recordId });
  },
);

router.delete(
  '/api/disbursement-batches/:batchId/records/:recordId',
  noStore,
  async (request, response) => {
    const current = await authorize(request, response, undefined, true);
    if (!current) return;
    const batchId = Array.isArray(request.params.batchId)
      ? request.params.batchId[0]
      : request.params.batchId;
    const recordId = Array.isArray(request.params.recordId)
      ? request.params.recordId[0]
      : request.params.recordId;
    if (!validId(batchId) || !validId(recordId)) {
      error(response, 404, recordNotFoundMessage);
      return;
    }
    const service = createDisbursementService();
    let detached: { batchId: string; recordId: string } | null;
    try {
      detached = await withTransaction(async (client) => {
        const batch = await service.findBatch(client, batchId);
        if (!batch) throw new Error('Batch was not found.');
        if (
          current.session.role !== 'admin' &&
          current.session.activeOrganization !== batch.organizationWallet &&
          !(await organizationAccess(
            client,
            batch.organizationWallet,
            current.session.address,
            current.session.role,
          ))
        ) {
          throw new Error('You are not a member of that organization.');
        }
        if (batch.state !== 'draft' && batch.state !== 'open') {
          throw new Error('Only draft and open batches can be edited.');
        }
        return service.detachRecord(client, { batchId, recordId }, current.session.address);
      });
    } catch (writeError) {
      if (writeError instanceof Error) {
        const message = writeError.message;
        if (
          message === 'Batch was not found.' ||
          message === 'Record is not linked to the batch.'
        ) {
          error(response, 404, message);
          return;
        }
        if (message === 'You are not a member of that organization.') {
          error(response, 403, message);
          return;
        }
        if (message === 'Only draft and open batches can be edited.') {
          error(response, 409, message);
          return;
        }
      }
      throw writeError;
    }
    if (!detached) throw new Error('Record was not detached.');
    response.json({ batchId: detached.batchId, recordId: detached.recordId });
  },
);

router.patch('/api/disbursement-batches/:batchId/state', noStore, async (request, response) => {
  const current = await authorize(request, response, undefined, true);
  if (!current) return;
  const batchId = Array.isArray(request.params.batchId)
    ? request.params.batchId[0]
    : request.params.batchId;
  if (!validId(batchId)) {
    error(response, 404, batchNotFoundMessage);
    return;
  }
  const body = isObject(request.body) ? request.body : {};
  const state = body.state;
  if (!BATCH_STATES.includes(state as BatchState)) {
    error(response, 400, 'Invalid batch state.');
    return;
  }
  const service = createDisbursementService();
  let changed: { batchId: string; fromState: BatchState; toState: BatchState } | null;
  try {
    changed = await withTransaction(async (client) => {
      const batch = await service.findBatch(client, batchId);
      if (!batch) throw new Error('Batch was not found.');
      if (
        current.session.role !== 'admin' &&
        current.session.activeOrganization !== batch.organizationWallet &&
        !(await organizationAccess(
          client,
          batch.organizationWallet,
          current.session.address,
          current.session.role,
        ))
      ) {
        throw new Error('You are not a member of that organization.');
      }
      return service.changeBatchState(
        client,
        { batchId, state: state as BatchState },
        current.session.address,
      );
    });
  } catch (writeError) {
    if (writeError instanceof Error) {
      const message = writeError.message;
      if (message === 'Batch was not found.') {
        error(response, 404, message);
        return;
      }
      if (message === 'You are not a member of that organization.') {
        error(response, 403, message);
        return;
      }
      if (message.startsWith('A batch that is ') || message === 'Batch changed concurrently.') {
        error(response, 409, message);
        return;
      }
    }
    throw writeError;
  }
  if (!changed) throw new Error('Batch state was not changed.');
  response.json({
    batchId: changed.batchId,
    fromState: changed.fromState,
    toState: changed.toState,
  });
});

export { router as disbursementsRouter };
