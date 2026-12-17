import { Router, type Request, type Response } from 'express';
import { randomBytes } from 'node:crypto';
import type { PoolClient, QueryResultRow } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import { retryReadOnlyDatabase } from './database-errors.js';
import { publicReadIpRateLimit } from './rate-limits.js';
import { validateRecord } from './records.js';

type Role = 'donor' | 'organization' | 'beneficiary' | 'admin';
type RecordStatus = 'verified' | 'mismatch' | 'not-found' | 'unverified' | 'pending' | 'voided';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const router = Router();

interface RecordCorrection {
  id: string;
  recordId: string;
  correctionNumber: number;
  correctedBy: string;
  correctedAt: string;
  reason: string;
  previousValues: Record<string, unknown>;
  newValues: Record<string, unknown>;
  fieldsChanged: string[];
}

function timestamp(value: Date | string | null): string | undefined {
  if (value === null) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.valueOf()) ? undefined : parsed.toISOString();
}

function cleanText(value: unknown, maximum: number): string {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
        .trim()
        .slice(0, maximum)
    : '';
}

async function writeAudit(
  client: PoolClient,
  action: string,
  summary: string,
  actor: string,
  recordId?: string,
  subject?: string,
  metadata: Record<string, unknown> = {},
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

async function authorize(
  request: Request,
  response: Response,
  allowedRoles?: Role[],
  write = false,
) {
  const current = await getSession(request);
  if (!current) {
    response.status(401).json({ error: 'Session expired. Reconnect Freighter to continue.' });
    return null;
  }
  if (allowedRoles && !allowedRoles.includes(current.session.role)) {
    response
      .status(403)
      .json({ error: 'Your wallet role is not permitted to perform this action.' });
    return null;
  }
  if (
    write &&
    (!requireAllowedOrigin(request, response) ||
      !csrfMatches(request.body?.csrfToken, current.session.csrfTokenHash))
  ) {
    if (!response.headersSent)
      response.status(403).json({ error: 'CSRF check failed. Refresh the app and retry.' });
    return null;
  }
  if (write && !(await rateLimit('write:' + current.session.address, 60, 60 * 1000))) {
    response.status(429).json({ error: 'Write rate limit reached. Retry in a minute.' });
    return null;
  }
  return current;
}

function mapCorrection(
  row: QueryResultRow & {
    id: string;
    record_id: string;
    correction_number: number;
    corrected_by: string;
    corrected_at: Date | string;
    reason: string;
    previous_values_json: Record<string, unknown>;
    new_values_json: Record<string, unknown>;
    fields_changed: string[];
  },
): RecordCorrection {
  return {
    id: row.id,
    recordId: row.record_id,
    correctionNumber: row.correction_number,
    correctedBy: row.corrected_by,
    correctedAt: timestamp(row.corrected_at)!,
    reason: row.reason,
    previousValues: row.previous_values_json,
    newValues: row.new_values_json,
    fieldsChanged: row.fields_changed,
  };
}

router.post('/api/records/:id/corrections', noStore, async (request, response) => {
  const current = await authorize(request, response, ['organization', 'admin'], true);
  if (!current) return;

  const recordId = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  const body = request.body as Record<string, unknown> | undefined;
  const reason = typeof body?.reason === 'string' ? cleanText(body.reason, 500) : '';
  const expectedVersionInput = isObject(request.body) ? request.body.expectedVersion : undefined;

  if (!recordId || !/^[A-Za-z0-9_-]{1,128}$/.test(recordId)) {
    response.status(400).json({ error: 'Valid record ID is required.' });
    return;
  }
  if (reason.length < 5) {
    response
      .status(400)
      .json({ error: 'Provide a meaningful correction reason (at least five characters).' });
    return;
  }
  if (
    expectedVersionInput !== undefined &&
    (typeof expectedVersionInput !== 'number' ||
      !Number.isSafeInteger(expectedVersionInput) ||
      expectedVersionInput < 1)
  ) {
    response.status(400).json({ error: 'expectedVersion must be a positive integer.' });
    return;
  }

  try {
    const result = await withTransaction(async (client) => {
      const record = await client.query(
        `SELECT id, organization_wallet, recipient_name, recipient_wallet, purpose, amount_stroops,
                asset_code, asset_issuer, network, tx_hash, disbursement_date, note,
                recipient_consent, status, version
         FROM aid_records WHERE id = $1`,
        [recordId],
      );
      if (record.rowCount === 0) {
        throw { status: 404, message: 'Record not found.' };
      }
      const existingRecord = record.rows[0];
      if (existingRecord.voided_at) {
        throw { status: 409, message: 'Voided records cannot be corrected.' };
      }
      if (
        current.session.role !== 'admin' &&
        existingRecord.organization_wallet !== current.session.address
      ) {
        throw { status: 403, message: 'Organizations can correct only their own records.' };
      }

      const expectedVersion = expectedVersionInput ?? existingRecord.version;
      if (existingRecord.version !== expectedVersion) {
        throw { status: 409, message: 'Record changed concurrently. Refresh before correcting.' };
      }

      const nextCorrectionNumberResult = await client.query(
        `SELECT COALESCE(MAX(correction_number), 0) + 1 AS next_number FROM record_corrections WHERE record_id = $1`,
        [recordId],
      );
      const correctionNumber = Number(nextCorrectionNumberResult.rows[0].next_number);

      const previousValues: Record<string, unknown> = {
        recipientName: existingRecord.recipient_name,
        recipientWallet: existingRecord.recipient_wallet,
        purpose: existingRecord.purpose,
        amountStroops: existingRecord.amount_stroops,
        assetCode: existingRecord.asset_code,
        assetIssuer: existingRecord.asset_issuer,
        network: existingRecord.network,
        txHash: existingRecord.tx_hash,
        disbursementDate: existingRecord.disbursement_date,
        note: existingRecord.note,
        recipientConsent: existingRecord.recipient_consent,
        status: existingRecord.status,
      };

      const recordInput = validateRecord(request.body);
      if (!recordInput) {
        throw { status: 400, message: 'Invalid record fields.' };
      }

      const newValues: Record<string, unknown> = {
        recipientName: recordInput.recipient,
        recipientWallet: recordInput.recipientAddress,
        purpose: recordInput.purpose,
        amountStroops: recordInput.amountStroops,
        assetCode: recordInput.asset,
        assetIssuer: recordInput.assetIssuer,
        network: recordInput.network,
        txHash: recordInput.txHash,
        disbursementDate: recordInput.date,
        note: recordInput.note,
        recipientConsent: recordInput.recipientConsent,
        status: recordInput.txHash ? 'pending' : 'unverified',
      };

      const fieldsChanged: string[] = [];
      for (const key of Object.keys(previousValues)) {
        const prev = previousValues[key];
        const next = newValues[key];
        if (JSON.stringify(prev) !== JSON.stringify(next)) {
          fieldsChanged.push(key);
        }
      }
      if (fieldsChanged.length === 0) {
        throw {
          status: 400,
          message: 'No fields changed. Correction requires at least one field change.',
        };
      }

      const correctionId = randomBytes(16).toString('hex');
      await client.query(
        `INSERT INTO record_corrections (id, record_id, correction_number, corrected_by, reason, previous_values_json, new_values_json, fields_changed)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::text[])`,
        [
          correctionId,
          recordId,
          correctionNumber,
          current.session.address,
          reason,
          JSON.stringify(previousValues),
          JSON.stringify(newValues),
          fieldsChanged,
        ],
      );

      const initialStatus: RecordStatus = recordInput.txHash ? 'pending' : 'unverified';
      await client.query(
        `UPDATE aid_records
         SET recipient_name = $2, recipient_wallet = $3, purpose = $4, amount_stroops = $5,
             asset_code = $6, asset_issuer = $7, network = $8, tx_hash = $9,
             disbursement_date = $10, note = $11, recipient_consent = $12,
             status = $13, updated_at = NOW(), version = version + 1
         WHERE id = $1`,
        [
          recordId,
          recordInput.recipient,
          recordInput.recipientAddress,
          recordInput.purpose,
          recordInput.amountStroops,
          recordInput.asset,
          recordInput.assetIssuer,
          recordInput.network,
          recordInput.txHash,
          recordInput.date,
          recordInput.note,
          recordInput.recipientConsent,
          initialStatus,
        ],
      );

      await client.query(
        `INSERT INTO verification_results
           (id, aid_record_id, status, differences_json, reason, network, reference, checked_at)
         VALUES ($1, $2, $3, '[]'::jsonb, $4, $5, $6, NOW())`,
        [
          randomBytes(16).toString('hex'),
          recordId,
          initialStatus,
          'Record corrected; verification is pending.',
          recordInput.network,
          recordInput.txHash || null,
        ],
      );

      await writeAudit(
        client,
        'record_corrected',
        'Corrected aid record ' + recordId + ' (correction #' + correctionNumber + ').',
        current.session.address,
        recordId,
        undefined,
        { correctionNumber, fieldsChanged, reason, newVersion: existingRecord.version + 1 },
      );

      const inserted = await client.query(
        `SELECT id, record_id, correction_number, corrected_by, corrected_at, reason,
                previous_values_json, new_values_json, fields_changed
         FROM record_corrections WHERE id = $1`,
        [correctionId],
      );
      return mapCorrection(inserted.rows[0]);
    });
    response.status(201).json({ correction: result });
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && 'message' in error) {
      response
        .status((error as { status: number }).status)
        .json({ error: (error as { message: string }).message });
      return;
    }
    throw error;
  }
});

router.get(
  '/api/records/:id/corrections',
  noStore,
  publicReadIpRateLimit,
  async (request, response) => {
    retryReadOnlyDatabase('/api/records/:id/corrections', async () => {
      const current = await getSession(request);
      const recordId = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;

      if (!recordId || !/^[A-Za-z0-9_-]{1,128}$/.test(recordId)) {
        response.status(400).json({ error: 'Invalid record ID.' });
        return;
      }

      const recordResult = await pool.query(
        `SELECT organization_wallet, recipient_wallet FROM aid_records WHERE id = $1`,
        [recordId],
      );
      if (recordResult.rowCount === 0) {
        response.status(404).json({ error: 'Record not found.' });
        return;
      }

      const record = recordResult.rows[0];
      const isAuthorized =
        current &&
        (current.session.role === 'admin' ||
          current.session.address === record.organization_wallet ||
          current.session.address === record.recipient_wallet);

      if (!isAuthorized) {
        response.status(403).json({ error: 'Not authorized to view corrections for this record.' });
        return;
      }

      const result = await pool.query<
        QueryResultRow & {
          id: string;
          record_id: string;
          correction_number: number;
          corrected_by: string;
          corrected_at: Date | string;
          reason: string;
          previous_values_json: Record<string, unknown>;
          new_values_json: Record<string, unknown>;
          fields_changed: string[];
        }
      >(
        `SELECT id, record_id, correction_number, corrected_by, corrected_at, reason,
              previous_values_json, new_values_json, fields_changed
       FROM record_corrections
       WHERE record_id = $1
       ORDER BY correction_number ASC`,
        [recordId],
      );

      response.json({ corrections: result.rows.map(mapCorrection) });
    });
  },
);

router.get(
  '/api/records/:id/current-vs-history',
  noStore,
  publicReadIpRateLimit,
  async (request, response) => {
    retryReadOnlyDatabase('/api/records/:id/current-vs-history', async () => {
      const current = await getSession(request);
      const recordId = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;

      if (!recordId || !/^[A-Za-z0-9_-]{1,128}$/.test(recordId)) {
        response.status(400).json({ error: 'Invalid record ID.' });
        return;
      }

      const recordResult = await pool.query(
        `SELECT id, organization_wallet, recipient_wallet, recipient_name, recipient_wallet, purpose, amount_stroops,
              asset_code, asset_issuer, network, tx_hash, disbursement_date, note,
              recipient_consent, status, version, updated_at
       FROM aid_records WHERE id = $1`,
        [recordId],
      );
      if (recordResult.rowCount === 0) {
        response.status(404).json({ error: 'Record not found.' });
        return;
      }

      const record = recordResult.rows[0];
      const isAuthorized =
        current &&
        (current.session.role === 'admin' ||
          current.session.address === record.organization_wallet ||
          current.session.address === record.recipient_wallet);

      if (!isAuthorized) {
        response.status(403).json({ error: 'Not authorized to view history for this record.' });
        return;
      }

      const correctionsResult = await pool.query<
        QueryResultRow & {
          id: string;
          record_id: string;
          correction_number: number;
          corrected_by: string;
          corrected_at: Date | string;
          reason: string;
          previous_values_json: Record<string, unknown>;
          new_values_json: Record<string, unknown>;
          fields_changed: string[];
        }
      >(
        `SELECT id, record_id, correction_number, corrected_by, corrected_at, reason,
              previous_values_json, new_values_json, fields_changed
       FROM record_corrections
       WHERE record_id = $1
       ORDER BY correction_number ASC`,
        [recordId],
      );

      const currentValues = {
        recipientName: record.recipient_name,
        recipientWallet: record.recipient_wallet,
        purpose: record.purpose,
        amountStroops: record.amount_stroops,
        assetCode: record.asset_code,
        assetIssuer: record.asset_issuer,
        network: record.network,
        txHash: record.tx_hash,
        disbursementDate: record.disbursement_date,
        note: record.note,
        recipientConsent: record.recipient_consent,
        status: record.status,
        version: record.version,
        updatedAt: timestamp(record.updated_at),
      };

      const history = correctionsResult.rows.map(mapCorrection);

      const riskIndicators: string[] = [];
      if (history.length > 0) {
        riskIndicators.push(`Record has ${history.length} correction(s) applied.`);
        const lastCorrection = history[history.length - 1];
        riskIndicators.push(
          `Last correction (#${lastCorrection.correctionNumber}) by ${lastCorrection.correctedBy} on ${lastCorrection.correctedAt}: ${lastCorrection.reason}`,
        );
      }

      response.json({
        currentValues,
        history,
        riskIndicators,
      });
    });
  },
);

export { router as correctionsRouter };
