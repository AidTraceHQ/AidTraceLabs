// Evidence integrity checks (issue: evidence integrity before review).
//
// Evidence (downloaded payment/receipt bytes) is stored OFF-CHAIN and PRIVATE.
// Only a SHA-256 hex digest, its byte size, and an opaque off-chain storage
// reference are recorded here, so beneficiary personal data never enters the
// database. A hash proves the bytes are unchanged since they were hashed; it
// does NOT prove the payment is truthful, verified, delivered, or acknowledged.
//
// evidence_digests is immutable (no UPDATE/DELETE; see migration 030), so a
// verification mismatch can never replace the original hash. Each
// download-and-hash attempt appends a row to evidence_integrity_checks that
// records the checker, the time, the computed hash/size, and a match/mismatch
// result. These are strictly separate from payment verification
// (verification_results), delivery reporting, acknowledgement, and independent
// verification; this module never modifies aid_records.status or any
// verification/delivery state.
import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { PoolClient, QueryResultRow } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';

type Role = 'donor' | 'organization' | 'beneficiary' | 'admin';
type Network = 'testnet' | 'mainnet';

type EvidenceDigest = {
  id: string;
  aidRecordId: string;
  organizationWallet: string;
  network: Network;
  evidenceHash: string;
  evidenceSize: number;
  storageReference: string;
  recordedBy: string;
  recordedAt: string;
  metadata: Record<string, unknown>;
};

type IntegrityCheck = {
  id: string;
  evidenceId: string;
  checkerWallet: string;
  checkedAt: string;
  computedHash: string;
  computedSize: number;
  result: 'match' | 'mismatch';
  metadata: Record<string, unknown>;
};

type EvidenceDigestRow = QueryResultRow & {
  id: string;
  aid_record_id: string;
  organization_wallet: string;
  network: Network;
  evidence_hash: string;
  evidence_size: string;
  storage_reference: string;
  recorded_by: string;
  recorded_at: Date;
  metadata_json: Record<string, unknown> | string;
};

type IntegrityCheckRow = QueryResultRow & {
  id: string;
  evidence_id: string;
  checker_wallet: string;
  checked_at: Date;
  computed_hash: string;
  computed_size: string;
  result: 'match' | 'mismatch';
  metadata_json: Record<string, unknown> | string;
};

type AuditMetadata = Record<string, unknown>;

const MAX_STORAGE_REFERENCE_LENGTH = 500;
const router = Router();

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

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 200 &&
    /^[\x20-\x7E]+$/.test(value)
  );
}

// Lowercase a SHA-256 hex digest, or return null when the input is not 64 hex chars.
function normalizeHex64(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  return /^[0-9a-f]{64}$/.test(lower) ? lower : null;
}

function validPositiveSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseMetadata(value: unknown): { ok: true; metadata: AuditMetadata } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, metadata: {} };
  if (isObject(value)) return { ok: true, metadata: value };
  return { ok: false };
}

function timestamp(value: Date | string | null): string | undefined {
  if (value === null) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.valueOf()) ? undefined : parsed.toISOString();
}

function parseJsonMetadata(value: Record<string, unknown> | string): AuditMetadata {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return isObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isObject(value) ? value : {};
}

function mapDigest(row: EvidenceDigestRow): EvidenceDigest {
  return {
    id: row.id,
    aidRecordId: row.aid_record_id,
    organizationWallet: row.organization_wallet,
    network: row.network,
    evidenceHash: row.evidence_hash,
    evidenceSize: Number(row.evidence_size),
    storageReference: row.storage_reference,
    recordedBy: row.recorded_by,
    recordedAt: timestamp(row.recorded_at)!,
    metadata: parseJsonMetadata(row.metadata_json),
  };
}

function mapCheck(row: IntegrityCheckRow): IntegrityCheck {
  return {
    id: row.id,
    evidenceId: row.evidence_id,
    checkerWallet: row.checker_wallet,
    checkedAt: timestamp(row.checked_at)!,
    computedHash: row.computed_hash,
    computedSize: Number(row.computed_size),
    result: row.result,
    metadata: parseJsonMetadata(row.metadata_json),
  };
}

const digestSelect = `
  SELECT id, aid_record_id, organization_wallet, network, evidence_hash, evidence_size,
         storage_reference, recorded_by, recorded_at, metadata_json
  FROM evidence_digests`;

const checkSelect = `
  SELECT id, evidence_id, checker_wallet, checked_at, computed_hash, computed_size,
         result, metadata_json
  FROM evidence_integrity_checks`;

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

async function writeAudit(
  client: PoolClient,
  action: string,
  summary: string,
  actor: string,
  evidenceId?: string,
  metadata: AuditMetadata = {},
) {
  await client.query(
    `INSERT INTO audit_events (id, action, actor_wallet, subject_wallet, record_id, summary, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      randomBytes(16).toString('hex'),
      action,
      actor,
      null,
      evidenceId ?? null,
      summary.slice(0, 1000),
      JSON.stringify(metadata),
    ],
  );
}

export function createEvidenceService(deps: { generateId?: () => string } = {}) {
  const generateId = deps.generateId ?? (() => randomBytes(16).toString('hex'));

  async function recordDigest(
    client: PoolClient,
    input: {
      aidRecordId: string;
      organizationWallet: string;
      network: Network;
      evidenceHash: string;
      evidenceSize: number;
      storageReference: string;
      metadata: AuditMetadata;
    },
    actor: string,
  ): Promise<EvidenceDigest> {
    const id = generateId();
    const inserted = await client.query<EvidenceDigestRow>(
      `INSERT INTO evidence_digests
         (id, aid_record_id, organization_wallet, network, evidence_hash, evidence_size,
          storage_reference, recorded_by, metadata_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       RETURNING id, aid_record_id, organization_wallet, network, evidence_hash, evidence_size,
                 storage_reference, recorded_by, recorded_at, metadata_json`,
      [
        id,
        input.aidRecordId,
        input.organizationWallet,
        input.network,
        input.evidenceHash,
        input.evidenceSize,
        input.storageReference,
        actor,
        JSON.stringify(input.metadata),
      ],
    );
    const digest = mapDigest(inserted.rows[0]!);
    await writeAudit(
      client,
      'evidence_registered',
      `Evidence digest recorded for aid record ${input.aidRecordId}.`,
      actor,
      id,
      { aidRecordId: input.aidRecordId, network: input.network },
    );
    return digest;
  }

  async function getDigest(client: PoolClient, evidenceId: string): Promise<EvidenceDigest | null> {
    const result = await client.query<EvidenceDigestRow>(`${digestSelect} WHERE id = $1`, [
      evidenceId,
    ]);
    return result.rowCount === 1 ? mapDigest(result.rows[0]!) : null;
  }

  async function getLatestCheck(
    client: PoolClient,
    evidenceId: string,
  ): Promise<IntegrityCheck | null> {
    const result = await client.query<IntegrityCheckRow>(
      `${checkSelect} WHERE evidence_id = $1 ORDER BY checked_at DESC, id DESC LIMIT 1`,
      [evidenceId],
    );
    return result.rowCount === 1 ? mapCheck(result.rows[0]!) : null;
  }

  async function verifyIntegrity(
    client: PoolClient,
    input: {
      evidenceId: string;
      computedHash: string;
      computedSize: number;
      metadata: AuditMetadata;
    },
    actor: string,
  ): Promise<{ check: IntegrityCheck; storedHash: string; storedSize: number }> {
    const digest = await getDigest(client, input.evidenceId);
    if (!digest) throw new Error('Evidence was not found.');
    const match =
      digest.evidenceHash === input.computedHash && digest.evidenceSize === input.computedSize;
    const id = generateId();
    const inserted = await client.query<IntegrityCheckRow>(
      `INSERT INTO evidence_integrity_checks
         (id, evidence_id, checker_wallet, computed_hash, computed_size, result, metadata_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING id, evidence_id, checker_wallet, checked_at, computed_hash, computed_size,
                 result, metadata_json`,
      [
        id,
        input.evidenceId,
        actor,
        input.computedHash,
        input.computedSize,
        match ? 'match' : 'mismatch',
        JSON.stringify(input.metadata),
      ],
    );
    // Never UPDATE evidence_digests here: the original hash is immutable.
    const check = mapCheck(inserted.rows[0]!);
    await writeAudit(
      client,
      'evidence_integrity_checked',
      `Evidence integrity ${match ? 'verified' : 'mismatch detected'} for ${input.evidenceId}.`,
      actor,
      input.evidenceId,
      { result: match ? 'match' : 'mismatch' },
    );
    return { check, storedHash: digest.evidenceHash, storedSize: digest.evidenceSize };
  }

  return { recordDigest, getDigest, getLatestCheck, verifyIntegrity };
}

function error(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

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
    error(response, 403, 'Your wallet role is not permitted to perform this action.');
    return null;
  }
  if (
    write &&
    (!requireAllowedOrigin(request, response) ||
      !csrfMatches(request.body?.csrfToken, current.session.csrfTokenHash))
  ) {
    if (!response.headersSent) {
      error(response, 403, 'CSRF check failed. Refresh the app and retry.');
    }
    return null;
  }
  if (write && !(await rateLimit('write:' + current.session.address, 60, 60 * 1000))) {
    error(response, 429, 'Write rate limit reached. Retry in a minute.');
    return null;
  }
  return current;
}

router.post('/api/evidence', noStore, async (request, response) => {
  const current = await authorize(request, response, undefined, true);
  if (!current) return;
  const body = isObject(request.body) ? request.body : {};
  const aidRecordId = body.aidRecordId;
  const evidenceHash = normalizeHex64(body.evidenceHash);
  const evidenceSize = body.evidenceSize;
  const storageReference = cleanText(body.storageReference, MAX_STORAGE_REFERENCE_LENGTH);
  const parsedMetadata = parseMetadata(body.metadata);
  if (
    !validId(aidRecordId) ||
    !evidenceHash ||
    !validPositiveSize(evidenceSize) ||
    !storageReference ||
    !parsedMetadata.ok
  ) {
    error(
      response,
      400,
      'Provide aidRecordId, a 64-character SHA-256 evidenceHash, a positive evidenceSize, ' +
        'and a non-empty storageReference.',
    );
    return;
  }
  try {
    const digest = await withTransaction(async (client) => {
      const service = createEvidenceService();
      const aidRecord = await client.query<{
        id: string;
        organization_wallet: string;
        network: Network;
      }>(`SELECT id, organization_wallet, network FROM aid_records WHERE id = $1`, [aidRecordId]);
      if (aidRecord.rowCount !== 1) throw new Error('Record was not found.');
      const organizationWallet = aidRecord.rows[0]!.organization_wallet;
      if (
        !(await organizationAccess(
          client,
          organizationWallet,
          current.session.address,
          current.session.role,
        ))
      ) {
        throw new Error('You are not a member of that organization.');
      }
      return service.recordDigest(
        client,
        {
          aidRecordId,
          organizationWallet,
          network: aidRecord.rows[0]!.network,
          evidenceHash,
          evidenceSize,
          storageReference,
          metadata: parsedMetadata.metadata,
        },
        current.session.address,
      );
    });
    response.status(201).json({ digest });
  } catch (writeError) {
    if (writeError instanceof Error) {
      const message = writeError.message;
      if (message === 'Record was not found.') {
        error(response, 404, message);
        return;
      }
      if (message === 'You are not a member of that organization.') {
        error(response, 403, message);
        return;
      }
    }
    throw writeError;
  }
});

router.get('/api/evidence/:evidenceId', noStore, async (request, response) => {
  const current = await authorize(request, response);
  if (!current) return;
  const evidenceId = Array.isArray(request.params.evidenceId)
    ? request.params.evidenceId[0]
    : request.params.evidenceId;
  if (!validId(evidenceId)) {
    error(response, 404, 'Evidence was not found.');
    return;
  }
  try {
    const result = await withTransaction(async (client) => {
      const service = createEvidenceService();
      const digest = await service.getDigest(client, evidenceId);
      if (!digest) throw new Error('Evidence was not found.');
      if (
        !(await organizationAccess(
          client,
          digest.organizationWallet,
          current.session.address,
          current.session.role,
        ))
      ) {
        throw new Error('You are not a member of that organization.');
      }
      const latestCheck = await service.getLatestCheck(client, evidenceId);
      return { digest, latestCheck };
    });
    response.json(result);
  } catch (errorValue) {
    if (errorValue instanceof Error) {
      const message = errorValue.message;
      if (message === 'Evidence was not found.') {
        error(response, 404, message);
        return;
      }
      if (message === 'You are not a member of that organization.') {
        error(response, 403, message);
        return;
      }
    }
    throw errorValue;
  }
});

router.post('/api/evidence/:evidenceId/verify', noStore, async (request, response) => {
  const current = await authorize(request, response, undefined, true);
  if (!current) return;
  const evidenceId = Array.isArray(request.params.evidenceId)
    ? request.params.evidenceId[0]
    : request.params.evidenceId;
  const body = isObject(request.body) ? request.body : {};
  const computedHash = normalizeHex64(body.computedHash);
  const computedSize = body.computedSize;
  const parsedMetadata = parseMetadata(body.metadata);
  if (
    !validId(evidenceId) ||
    !computedHash ||
    !validPositiveSize(computedSize) ||
    !parsedMetadata.ok
  ) {
    error(
      response,
      400,
      'Provide evidenceId, a 64-character SHA-256 computedHash, and a positive computedSize.',
    );
    return;
  }
  try {
    const result = await withTransaction(async (client) => {
      const service = createEvidenceService();
      const digest = await service.getDigest(client, evidenceId);
      if (!digest) throw new Error('Evidence was not found.');
      if (
        !(await organizationAccess(
          client,
          digest.organizationWallet,
          current.session.address,
          current.session.role,
        ))
      ) {
        throw new Error('You are not a member of that organization.');
      }
      return service.verifyIntegrity(
        client,
        {
          evidenceId,
          computedHash,
          computedSize,
          metadata: parsedMetadata.metadata,
        },
        current.session.address,
      );
    });
    response.status(201).json({
      check: result.check,
      evidenceHash: result.storedHash,
      evidenceSize: result.storedSize,
    });
  } catch (writeError) {
    if (writeError instanceof Error) {
      const message = writeError.message;
      if (message === 'Evidence was not found.') {
        error(response, 404, message);
        return;
      }
      if (message === 'You are not a member of that organization.') {
        error(response, 403, message);
        return;
      }
    }
    throw writeError;
  }
});

export { router as evidenceIntegrityRouter };
