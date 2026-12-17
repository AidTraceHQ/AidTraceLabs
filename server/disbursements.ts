/**
 * disbursements.ts
 *
 * Batch payment recording endpoints.
 *
 * Scope
 * -----
 * A batch groups aid records that finance members report as payments under one approved
 * programme and budget line (allocation). The API stores references only:
 *
 *   - It never builds, signs, submits, or broadcasts a Stellar transaction.
 *   - It never calls Horizon from these routes; nothing here can execute or release funds.
 *   - A record's verification status is read from verification_results — the existing
 *     verifier's output — so a transaction hash alone can never produce VERIFIED.
 *
 * Tenant bounds
 * -------------
 * Every batch belongs to exactly one organization. Record attachment requires the record's
 * organization_wallet to equal the batch's, and the session must be a DB-confirmed member
 * of that organization (isMemberOf) or an admin. Reads are scoped the same way.
 *
 * Audit
 * -----
 * Each state change appends one audit_events row (append-only) carrying the actor wallet
 * and NOW(); earlier history is retained because the table forbids UPDATE/DELETE.
 */

import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import type { PoolClient } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import { isMemberOf } from './organization-context.js';

type Role = 'donor' | 'organization' | 'beneficiary' | 'admin';
type Network = 'testnet' | 'mainnet';
type BatchStatus = 'open' | 'closed';

type BatchRow = {
  id: string;
  organization_wallet: string;
  organization_name: string;
  label: string;
  allocation: string;
  network: Network;
  status: BatchStatus;
  created_by: string;
  created_at: Date | string;
  closed_at: Date | string | null;
};

type BatchRecordSummaryRow = {
  id: string;
  organization_wallet: string;
  voided_at: Date | string | null;
  record_status: string;
  verification_status: string | null;
  tx_hash: string | null;
};

type Batch = {
  id: string;
  organization: string;
  organizationName: string;
  label: string;
  allocation: string;
  network: Network;
  status: BatchStatus;
  createdBy: string;
  createdAt: string;
  closedAt?: string;
};

const router = Router();
const maxAttachPerRequest = 100;
const batchIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const recordIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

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
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
}

function validNetwork(value: unknown): value is Network {
  return value === 'testnet' || value === 'mainnet';
}

function timestamp(value: Date | string | null): string | undefined {
  if (value === null) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.valueOf()) ? undefined : parsed.toISOString();
}

function error(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

const forbiddenRoleMessage = 'Your wallet role is not permitted to perform this action.';

/** Mirrors authorize() in records.ts: session, role, origin, CSRF, and write rate limit. */
async function authorizeBatch(
  request: Request,
  response: Response,
  allowedRoles: Role[],
  write: boolean,
) {
  const current = await getSession(request);
  if (!current) {
    error(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return null;
  }
  if (!allowedRoles.includes(current.session.role)) {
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
  if (write && !(await rateLimit('batch-write:' + current.session.address, 60, 60 * 1000))) {
    error(response, 429, 'Write rate limit reached. Retry in a minute.');
    return null;
  }
  return current;
}

async function writeAudit(
  client: PoolClient,
  action: 'batch_created' | 'batch_record_attached' | 'batch_closed',
  summary: string,
  actor: string,
  recordId: string | null,
  metadata: Record<string, unknown>,
) {
  await client.query(
    `INSERT INTO audit_events (id, action, actor_wallet, subject_wallet, record_id, summary, metadata_json)
     VALUES ($1, $2, $3, NULL, $4, $5, $6::jsonb)`,
    [
      randomBytes(16).toString('hex'),
      action,
      actor,
      recordId,
      summary.slice(0, 1000),
      JSON.stringify(metadata),
    ],
  );
}

async function ensureOrganizationRow(client: PoolClient, address: string) {
  const normalizedName = 'wallet-' + address.toLowerCase();
  await client.query(
    `INSERT INTO organizations (wallet_address, display_name, normalized_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (wallet_address) DO NOTHING`,
    [address, 'Organization ' + address.slice(-4), normalizedName],
  );
}

function mapBatch(row: BatchRow): Batch {
  return {
    id: row.id,
    organization: row.organization_wallet,
    organizationName: row.organization_name,
    label: row.label,
    allocation: row.allocation,
    network: row.network,
    status: row.status,
    createdBy: row.created_by,
    createdAt: timestamp(row.created_at)!,
    closedAt: timestamp(row.closed_at),
  };
}

async function loadBatch(id: string): Promise<BatchRow | null> {
  const result = await pool.query<BatchRow>(
    `SELECT b.id, b.organization_wallet, o.display_name AS organization_name, b.label,
            b.allocation, b.network, b.status, b.created_by, b.created_at, b.closed_at
     FROM disbursement_batches b
     JOIN organizations o ON o.wallet_address = b.organization_wallet
     WHERE b.id = $1`,
    [id],
  );
  return result.rows[0] ?? null;
}

/** Tenant gate for one batch: admin bypasses; an org session must be a DB-confirmed member. */
async function mayAccessBatch(
  role: Role,
  sessionAddress: string,
  batch: BatchRow,
): Promise<boolean> {
  if (role === 'admin') return true;
  return isMemberOf(sessionAddress, batch.organization_wallet, pool);
}

async function attachedRecordSummaries(batchId: string): Promise<
  {
    recordId: string;
    status: string;
    verificationStatus: string | null;
    // Never set from the hash: true only when the existing verifier stored 'verified'.
    verified: boolean;
    hasReference: boolean;
  }[]
> {
  const result = await pool.query<BatchRecordSummaryRow>(
    `SELECT r.id, r.organization_wallet, r.voided_at, r.status AS record_status,
            v.status AS verification_status, r.tx_hash
     FROM batch_records br
     JOIN aid_records r ON r.id = br.record_id
     LEFT JOIN LATERAL (
       SELECT vr.status FROM verification_results vr
       WHERE vr.aid_record_id = r.id
       ORDER BY vr.checked_at DESC, vr.id DESC LIMIT 1
     ) v ON TRUE
     WHERE br.batch_id = $1
     ORDER BY r.created_at DESC, r.id DESC`,
    [batchId],
  );
  return result.rows.map((row) => ({
    recordId: row.id,
    status: row.record_status,
    verificationStatus: row.verification_status ?? null,
    verified: row.verification_status === 'verified',
    hasReference: Boolean(row.tx_hash),
  }));
}

function readLimit(request: Request): number | null {
  const raw = request.query.limit;
  const limit = raw === undefined ? 20 : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : null;
}

// ---------------------------------------------------------------------------
// POST /api/batches — finance member records a new payment batch (storage only)
// ---------------------------------------------------------------------------

router.post('/api/batches', noStore, async (request, response) => {
  const current = await authorizeBatch(request, response, ['organization', 'admin'], true);
  if (!current) return;
  const body = isObject(request.body) ? request.body : {};
  const label = cleanText(body.label, 160);
  const allocation = cleanText(body.allocation, 200);
  const network = body.network;
  if (label.length < 3) {
    error(response, 400, 'Provide a batch label of at least three characters.');
    return;
  }
  // The allocation is the approved budget line this batch is charged against.
  if (allocation.length < 3) {
    error(response, 400, 'Provide an allocation (budget line) of at least three characters.');
    return;
  }
  if (!validNetwork(network)) {
    error(response, 400, 'A valid network (testnet or mainnet) is required.');
    return;
  }

  let organizationWallet: string;
  if (current.session.role === 'admin') {
    if (!validAddress(body.organization)) {
      error(response, 400, 'Admins must supply the organization wallet for the batch.');
      return;
    }
    organizationWallet = body.organization;
  } else {
    // Organization sessions act as their own tenant; membership is confirmed in the DB.
    organizationWallet = current.session.address;
    if (!(await isMemberOf(current.session.address, organizationWallet, pool))) {
      error(response, 403, 'Wallet is not an active organization member.');
      return;
    }
  }

  const id = randomBytes(16).toString('hex');
  await withTransaction(async (client) => {
    await ensureOrganizationRow(client, organizationWallet);
    await client.query(
      `INSERT INTO disbursement_batches
         (id, organization_wallet, label, allocation, network, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 'open', $6)`,
      [id, organizationWallet, label, allocation, network, current.session.address],
    );
    await writeAudit(
      client,
      'batch_created',
      'Created batch ' + id + '.',
      current.session.address,
      null,
      {
        network,
        allocation,
        status: 'open',
      },
    );
  });

  response.status(201).json({
    batch: {
      id,
      organization: organizationWallet,
      label,
      allocation,
      network,
      status: 'open',
      createdBy: current.session.address,
      createdAt: new Date().toISOString(),
    },
  });
});

// ---------------------------------------------------------------------------
// GET /api/batches — tenant-bounded list
// ---------------------------------------------------------------------------

router.get('/api/batches', noStore, async (request, response) => {
  const current = await authorizeBatch(request, response, ['organization', 'admin'], false);
  if (!current) return;
  const limit = readLimit(request);
  if (limit === null) {
    error(response, 400, 'limit must be an integer between 1 and 100.');
    return;
  }
  const tenantBounded = current.session.role !== 'admin';
  const values: unknown[] = tenantBounded ? [current.session.address] : [];
  const tenantClause = tenantBounded ? 'WHERE b.organization_wallet = $1' : '';
  const list = await pool.query<BatchRow>(
    `SELECT b.id, b.organization_wallet, o.display_name AS organization_name, b.label,
            b.allocation, b.network, b.status, b.created_by, b.created_at, b.closed_at
     FROM disbursement_batches b
     JOIN organizations o ON o.wallet_address = b.organization_wallet
     ${tenantClause}
     ORDER BY b.created_at DESC, b.id DESC
     LIMIT ${limit + 1}`,
    values,
  );
  const count = await pool.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM disbursement_batches b ${tenantClause}`,
    values,
  );
  const hasMore = list.rows.length > limit;
  response.json({
    batches: list.rows.slice(0, limit).map(mapBatch),
    total: count.rows[0]?.total ?? 0,
    hasMore,
  });
});

// ---------------------------------------------------------------------------
// GET /api/batches/:id — tenant-bounded detail with attached record statuses
// ---------------------------------------------------------------------------

router.get('/api/batches/:id', noStore, async (request, response) => {
  const current = await authorizeBatch(request, response, ['organization', 'admin'], false);
  if (!current) return;
  const batchId = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  if (!batchId || !batchIdPattern.test(batchId)) {
    error(response, 400, 'Invalid batch ID.');
    return;
  }
  const batch = await loadBatch(batchId);
  if (!batch) {
    error(response, 404, 'Batch not found.');
    return;
  }
  if (!(await mayAccessBatch(current.session.role, current.session.address, batch))) {
    error(response, 403, 'Batches are visible only to their own organization.');
    return;
  }
  response.json({ batch: mapBatch(batch), records: await attachedRecordSummaries(batchId) });
});

// ---------------------------------------------------------------------------
// POST /api/batches/:id/records — attach valid records of the same organization
// ---------------------------------------------------------------------------

router.post('/api/batches/:id/records', noStore, async (request, response) => {
  const current = await authorizeBatch(request, response, ['organization', 'admin'], true);
  if (!current) return;
  const batchId = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  if (!batchId || !batchIdPattern.test(batchId)) {
    error(response, 400, 'Invalid batch ID.');
    return;
  }
  const batch = await loadBatch(batchId);
  if (!batch) {
    error(response, 404, 'Batch not found.');
    return;
  }
  if (!(await mayAccessBatch(current.session.role, current.session.address, batch))) {
    error(response, 403, "Records can only be attached to your own organization's batch.");
    return;
  }
  if (batch.status === 'closed') {
    error(response, 409, 'Closed batches cannot receive additional records.');
    return;
  }

  const body = isObject(request.body) ? request.body : {};
  const recordIdsInput = body.recordIds;
  if (
    !Array.isArray(recordIdsInput) ||
    recordIdsInput.length < 1 ||
    recordIdsInput.length > maxAttachPerRequest ||
    recordIdsInput.some((value) => typeof value !== 'string' || !recordIdPattern.test(value))
  ) {
    error(response, 400, 'recordIds must be an array of 1 to 100 existing record identifiers.');
    return;
  }
  const recordIds = [...new Set(recordIdsInput as string[])];

  const records = await pool.query<BatchRecordSummaryRow>(
    `SELECT r.id, r.organization_wallet, r.voided_at, r.status AS record_status,
            v.status AS verification_status, r.tx_hash
     FROM aid_records r
     LEFT JOIN LATERAL (
       SELECT vr.status FROM verification_results vr
       WHERE vr.aid_record_id = r.id
       ORDER BY vr.checked_at DESC, vr.id DESC LIMIT 1
     ) v ON TRUE
     WHERE r.id = ANY($1::text[])`,
    [recordIds],
  );
  const byId = new Map(records.rows.map((row) => [row.id, row]));
  for (const recordId of recordIds) {
    const row = byId.get(recordId);
    if (!row) {
      error(response, 404, 'Record not found: ' + recordId + '.');
      return;
    }
    // Tenant bound: the record must belong to the batch's organization.
    if (row.organization_wallet !== batch.organization_wallet) {
      error(response, 403, "Records can only be attached to their own organization's batch.");
      return;
    }
    if (row.voided_at !== null) {
      error(response, 409, 'Voided records cannot be attached to a batch.');
      return;
    }
  }

  let attachedIds: string[] = [];
  await withTransaction(async (client) => {
    const insert = await client.query<{ record_id: string }>(
      `INSERT INTO batch_records (batch_id, record_id, attached_by)
       SELECT $1, unnest($2::text[]), $3
       ON CONFLICT (batch_id, record_id) DO NOTHING
       RETURNING record_id`,
      [batchId, recordIds, current.session.address],
    );
    attachedIds = insert.rows.map((row) => row.record_id);
    for (const recordId of attachedIds) {
      await writeAudit(
        client,
        'batch_record_attached',
        'Attached aid record ' + recordId + ' to batch ' + batchId + '.',
        current.session.address,
        recordId,
        { batchId, allocation: batch.allocation },
      );
    }
  });

  response.json({
    batch: mapBatch(batch),
    attached: attachedIds.length,
    records: await attachedRecordSummaries(batchId),
  });
});

// ---------------------------------------------------------------------------
// POST /api/batches/:id/close — state change with audit; history retained
// ---------------------------------------------------------------------------

router.post('/api/batches/:id/close', noStore, async (request, response) => {
  const current = await authorizeBatch(request, response, ['organization', 'admin'], true);
  if (!current) return;
  const batchId = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  if (!batchId || !batchIdPattern.test(batchId)) {
    error(response, 400, 'Invalid batch ID.');
    return;
  }
  const batch = await loadBatch(batchId);
  if (!batch) {
    error(response, 404, 'Batch not found.');
    return;
  }
  if (!(await mayAccessBatch(current.session.role, current.session.address, batch))) {
    error(response, 403, 'Batches can be closed only by their own organization.');
    return;
  }
  if (batch.status === 'closed') {
    error(response, 409, 'Batch is already closed.');
    return;
  }
  const closedAt = new Date();
  const count = await pool.query<{ count: string }>(
    'SELECT COUNT(*) AS count FROM batch_records WHERE batch_id = $1',
    [batchId],
  );
  const update = await withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE disbursement_batches
       SET status = 'closed', closed_at = $2
       WHERE id = $1 AND status = 'open'`,
      [batchId, closedAt],
    );
    if (result.rowCount === 1) {
      await writeAudit(
        client,
        'batch_closed',
        'Closed batch ' + batchId + '.',
        current.session.address,
        null,
        { batchId, recordCount: Number(count.rows[0]?.count ?? 0) },
      );
    }
    return result;
  });
  if (update.rowCount !== 1) {
    error(response, 409, 'Batch changed or was already closed.');
    return;
  }
  response.json({
    batch: { ...mapBatch(batch), status: 'closed', closedAt: closedAt.toISOString() },
  });
});

export { router as disbursementsRouter };
