import { Router, type Request, type Response } from 'express';
import { randomBytes } from 'node:crypto';
import type { PoolClient, QueryResultRow } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import { retryReadOnlyDatabase } from './database-errors.js';
import { publicReadIpRateLimit } from './rate-limits.js';

type Role = 'donor' | 'organization' | 'beneficiary' | 'admin';

const router = Router();

interface AuditorAssignment {
  id: string;
  recordId: string;
  auditorWallet: string;
  assignedBy: string;
  assignedAt: string;
  declaredAt: string | undefined;
  conflictDeclared: boolean;
  conflictSummary: string | undefined;
  version: number;
}

interface AssignmentVersion {
  id: string;
  assignmentId: string;
  version: number;
  conflictDeclared: boolean;
  conflictSummary: string | undefined;
  changedBy: string;
  changedAt: string;
  metadataJson: Record<string, unknown>;
}

function timestamp(value: Date | string | null): string | undefined {
  if (value === null) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.valueOf()) ? undefined : parsed.toISOString();
}

function validAddress(value: unknown): value is string {
  return typeof value === 'string' && /^G[A-Z0-9]{55}$/.test(value);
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

function mapAssignment(
  row: QueryResultRow & {
    id: string;
    record_id: string;
    auditor_wallet: string;
    assigned_by: string;
    assigned_at: Date | string;
    declared_at: Date | string | null;
    conflict_declared: boolean;
    conflict_summary: string | null;
    version: number;
  },
): AuditorAssignment {
  return {
    id: row.id,
    recordId: row.record_id,
    auditorWallet: row.auditor_wallet,
    assignedBy: row.assigned_by,
    assignedAt: timestamp(row.assigned_at)!,
    declaredAt: timestamp(row.declared_at),
    conflictDeclared: row.conflict_declared,
    conflictSummary: row.conflict_summary || undefined,
    version: row.version,
  };
}

function mapVersion(
  row: QueryResultRow & {
    id: string;
    assignment_id: string;
    version: number;
    conflict_declared: boolean;
    conflict_summary: string | null;
    changed_by: string;
    changed_at: Date | string;
    metadata_json: Record<string, unknown>;
  },
): AssignmentVersion {
  return {
    id: row.id,
    assignmentId: row.assignment_id,
    version: row.version,
    conflictDeclared: row.conflict_declared,
    conflictSummary: row.conflict_summary || undefined,
    changedBy: row.changed_by,
    changedAt: timestamp(row.changed_at)!,
    metadataJson: row.metadata_json,
  };
}

router.post('/api/auditor/assign', noStore, async (request, response) => {
  const current = await authorize(request, response, ['admin'], true);
  if (!current) return;

  const body = request.body as Record<string, unknown> | undefined;
  const recordId = typeof body?.recordId === 'string' ? body.recordId : '';
  const auditorWallet = typeof body?.auditorWallet === 'string' ? body.auditorWallet : '';

  if (!recordId || !/^[A-Za-z0-9_-]{1,128}$/.test(recordId)) {
    response.status(400).json({ error: 'Valid recordId is required.' });
    return;
  }
  if (!validAddress(auditorWallet)) {
    response.status(400).json({ error: 'Valid auditor wallet address is required.' });
    return;
  }

  try {
    const result = await withTransaction(async (client) => {
      const record = await client.query(
        'SELECT id, organization_wallet FROM aid_records WHERE id = $1',
        [recordId],
      );
      if (record.rowCount === 0) {
        throw { status: 404, message: 'Record not found.' };
      }
      if (record.rows[0].organization_wallet === auditorWallet) {
        throw { status: 409, message: 'Auditor cannot be the record organization.' };
      }

      const existing = await client.query(
        'SELECT id FROM auditor_assignments WHERE record_id = $1 AND auditor_wallet = $2',
        [recordId, auditorWallet],
      );
      if ((existing.rowCount ?? 0) > 0) {
        throw { status: 409, message: 'Auditor already assigned to this record.' };
      }

      const assignmentId = randomBytes(16).toString('hex');
      await client.query(
        `INSERT INTO auditor_assignments (id, record_id, auditor_wallet, assigned_by, assigned_at, version)
         VALUES ($1, $2, $3, $4, NOW(), 1)`,
        [assignmentId, recordId, auditorWallet, current.session.address],
      );

      await writeAudit(
        client,
        'auditor_assigned',
        `Assigned auditor ${auditorWallet} to record ${recordId}.`,
        current.session.address,
        recordId,
        auditorWallet,
        { assignedBy: current.session.address },
      );

      const inserted = await client.query(
        `SELECT id, record_id, auditor_wallet, assigned_by, assigned_at, declared_at, conflict_declared, conflict_summary, version
         FROM auditor_assignments WHERE id = $1`,
        [assignmentId],
      );
      return mapAssignment(inserted.rows[0]);
    });
    response.status(201).json({ assignment: result });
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
  '/api/auditor/assignments',
  noStore,
  publicReadIpRateLimit,
  async (request, response) => {
    retryReadOnlyDatabase('/api/auditor/assignments', async () => {
      const current = await getSession(request);
      const recordId =
        typeof request.query.recordId === 'string' ? request.query.recordId : undefined;
      const auditorWallet =
        typeof request.query.auditorWallet === 'string' ? request.query.auditorWallet : undefined;

      const conditions = ['TRUE'];
      const values: unknown[] = [];

      if (recordId) {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(recordId)) {
          response.status(400).json({ error: 'Invalid recordId filter.' });
          return;
        }
        values.push(recordId);
        conditions.push(`aa.record_id = $${values.length}`);
      }
      if (auditorWallet) {
        if (!validAddress(auditorWallet)) {
          response.status(400).json({ error: 'Invalid auditorWallet filter.' });
          return;
        }
        values.push(auditorWallet);
        conditions.push(`aa.auditor_wallet = $${values.length}`);
      }

      if (current) {
        if (current.session.role === 'organization') {
          values.push(current.session.address);
          conditions.push(`r.organization_wallet = $${values.length}`);
        } else if (current.session.role === 'beneficiary') {
          values.push(current.session.address);
          conditions.push(`r.recipient_wallet = $${values.length}`);
        }
      } else {
        response.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const result = await pool.query<
        QueryResultRow & {
          id: string;
          record_id: string;
          auditor_wallet: string;
          assigned_by: string;
          assigned_at: Date | string;
          declared_at: Date | string | null;
          conflict_declared: boolean;
          conflict_summary: string | null;
          version: number;
        }
      >(
        `SELECT aa.id, aa.record_id, aa.auditor_wallet, aa.assigned_by, aa.assigned_at,
              aa.declared_at, aa.conflict_declared, aa.conflict_summary, aa.version
       FROM auditor_assignments aa
       JOIN aid_records r ON r.id = aa.record_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY aa.assigned_at DESC`,
        values,
      );

      response.json({ assignments: result.rows.map(mapAssignment) });
    });
  },
);

router.get(
  '/api/auditor/assignments/:id',
  noStore,
  publicReadIpRateLimit,
  async (request, response) => {
    retryReadOnlyDatabase('/api/auditor/assignments/:id', async () => {
      const current = await getSession(request);
      const assignmentId = Array.isArray(request.params.id)
        ? request.params.id[0]
        : request.params.id;

      if (!assignmentId || !/^[A-Za-z0-9_-]{1,128}$/.test(assignmentId)) {
        response.status(400).json({ error: 'Invalid assignment ID.' });
        return;
      }

      const result = await pool.query<
        QueryResultRow & {
          id: string;
          record_id: string;
          auditor_wallet: string;
          assigned_by: string;
          assigned_at: Date | string;
          declared_at: Date | string | null;
          conflict_declared: boolean;
          conflict_summary: string | null;
          version: number;
        }
      >(
        `SELECT aa.id, aa.record_id, aa.auditor_wallet, aa.assigned_by, aa.assigned_at,
              aa.declared_at, aa.conflict_declared, aa.conflict_summary, aa.version
       FROM auditor_assignments aa
       JOIN aid_records r ON r.id = aa.record_id
       WHERE aa.id = $1
         AND (r.organization_wallet = $2 OR r.recipient_wallet = $2 OR $3 = 'admin')`,
        [assignmentId, current?.session.address || '', current?.session.role || 'donor'],
      );

      if (result.rowCount === 0) {
        response.status(404).json({ error: 'Assignment not found.' });
        return;
      }

      response.json({ assignment: mapAssignment(result.rows[0]) });
    });
  },
);

router.get(
  '/api/auditor/assignments/:id/versions',
  noStore,
  publicReadIpRateLimit,
  async (request, response) => {
    retryReadOnlyDatabase('/api/auditor/assignments/:id/versions', async () => {
      const current = await getSession(request);
      const assignmentId = Array.isArray(request.params.id)
        ? request.params.id[0]
        : request.params.id;

      if (!assignmentId || !/^[A-Za-z0-9_-]{1,128}$/.test(assignmentId)) {
        response.status(400).json({ error: 'Invalid assignment ID.' });
        return;
      }

      const assignmentResult = await pool.query(
        `SELECT aa.id FROM auditor_assignments aa
       JOIN aid_records r ON r.id = aa.record_id
       WHERE aa.id = $1
         AND (r.organization_wallet = $2 OR r.recipient_wallet = $2 OR $3 = 'admin')`,
        [assignmentId, current?.session.address || '', current?.session.role || 'donor'],
      );

      if (assignmentResult.rowCount === 0) {
        response.status(404).json({ error: 'Assignment not found.' });
        return;
      }

      const result = await pool.query<
        QueryResultRow & {
          id: string;
          assignment_id: string;
          version: number;
          conflict_declared: boolean;
          conflict_summary: string | null;
          changed_by: string;
          changed_at: Date | string;
          metadata_json: Record<string, unknown>;
        }
      >(
        `SELECT id, assignment_id, version, conflict_declared, conflict_summary, changed_by, changed_at, metadata_json
       FROM auditor_assignment_versions
       WHERE assignment_id = $1
       ORDER BY version ASC`,
        [assignmentId],
      );

      response.json({ versions: result.rows.map(mapVersion) });
    });
  },
);

router.post('/api/auditor/declare', noStore, async (request, response) => {
  const current = await authorize(
    request,
    response,
    ['admin', 'organization', 'beneficiary'],
    true,
  );
  if (!current) return;

  const body = request.body as Record<string, unknown> | undefined;
  const assignmentId = typeof body?.assignmentId === 'string' ? body.assignmentId : '';
  const conflictDeclared = body?.conflictDeclared === true;
  const conflictSummary =
    typeof body?.conflictSummary === 'string' ? cleanText(body.conflictSummary, 1000) : '';

  if (!assignmentId || !/^[A-Za-z0-9_-]{1,128}$/.test(assignmentId)) {
    response.status(400).json({ error: 'Valid assignmentId is required.' });
    return;
  }

  if (conflictDeclared && (!conflictSummary || conflictSummary.length < 5)) {
    response
      .status(400)
      .json({ error: 'Conflict summary must be at least 5 characters when declaring a conflict.' });
    return;
  }

  if (!conflictDeclared) {
    if (conflictSummary) {
      response
        .status(400)
        .json({ error: 'Conflict summary must be empty when not declaring a conflict.' });
      return;
    }
  }

  try {
    const result = await withTransaction(async (client) => {
      const assignment = await client.query(
        `SELECT aa.id, aa.record_id, aa.auditor_wallet, aa.version, aa.conflict_declared, aa.conflict_summary
         FROM auditor_assignments aa
         JOIN aid_records r ON r.id = aa.record_id
         WHERE aa.id = $1
           AND (aa.auditor_wallet = $2 OR r.organization_wallet = $2 OR $3 = 'admin')`,
        [assignmentId, current.session.address, current.session.role],
      );

      if (assignment.rowCount === 0) {
        throw { status: 404, message: 'Assignment not found or not authorized.' };
      }

      const existing = assignment.rows[0];
      if (
        existing.conflict_declared === conflictDeclared &&
        existing.conflict_summary === conflictSummary
      ) {
        response.json({
          assignment: mapAssignment({
            ...existing,
            declared_at: new Date(),
          }),
        });
        return;
      }

      const newVersion = existing.version + 1;
      await client.query(
        `INSERT INTO auditor_assignment_versions (id, assignment_id, version, conflict_declared, conflict_summary, changed_by, metadata_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          randomBytes(16).toString('hex'),
          assignmentId,
          newVersion,
          conflictDeclared,
          conflictSummary || null,
          current.session.address,
          JSON.stringify({
            previousConflictDeclared: existing.conflict_declared,
            previousConflictSummary: existing.conflict_summary,
          }),
        ],
      );

      const declaredAt = new Date();
      await client.query(
        `UPDATE auditor_assignments
         SET conflict_declared = $2, conflict_summary = $3, declared_at = $4, version = $5
         WHERE id = $1`,
        [assignmentId, conflictDeclared, conflictSummary || null, declaredAt, newVersion],
      );

      await writeAudit(
        client,
        'auditor_conflict_declared',
        conflictDeclared
          ? `Auditor declared conflict of interest for assignment ${assignmentId}.`
          : `Auditor confirmed no conflict of interest for assignment ${assignmentId}.`,
        current.session.address,
        existing.record_id,
        existing.auditor_wallet,
        {
          conflictDeclared,
          conflictSummary,
          previousConflictDeclared: existing.conflict_declared,
          version: newVersion,
        },
      );

      const updated = await client.query(
        `SELECT id, record_id, auditor_wallet, assigned_by, assigned_at, declared_at, conflict_declared, conflict_summary, version
         FROM auditor_assignments WHERE id = $1`,
        [assignmentId],
      );
      return mapAssignment(updated.rows[0]);
    });
    response.json({ assignment: result });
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
  '/api/records/:id/review-status',
  noStore,
  publicReadIpRateLimit,
  async (request, response) => {
    retryReadOnlyDatabase('/api/records/:id/review-status', async () => {
      const recordId = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;

      if (!recordId || !/^[A-Za-z0-9_-]{1,128}$/.test(recordId)) {
        response.status(400).json({ error: 'Invalid record ID.' });
        return;
      }

      const assignments = await pool.query<
        QueryResultRow & {
          id: string;
          record_id: string;
          auditor_wallet: string;
          assigned_by: string;
          assigned_at: Date | string;
          declared_at: Date | string | null;
          conflict_declared: boolean;
          conflict_summary: string | null;
          version: number;
        }
      >(
        `SELECT aa.id, aa.record_id, aa.auditor_wallet, aa.assigned_by, aa.assigned_at,
              aa.declared_at, aa.conflict_declared, aa.conflict_summary, aa.version
       FROM auditor_assignments aa
       WHERE aa.record_id = $1`,
        [recordId],
      );

      if (assignments.rowCount === 0) {
        response.json({
          reviewStatus: 'no-auditor-assigned',
          canApprove: false,
          riskIndicators: [],
          assignments: [],
        });
        return;
      }

      const allDeclared = assignments.rows.every((a) => a.declared_at !== null);
      const anyConflict = assignments.rows.some((a) => a.conflict_declared === true);
      const undeclaredCount = assignments.rows.filter((a) => a.declared_at === null).length;

      const riskIndicators: string[] = [];

      let reviewStatus:
        'no-auditor-assigned' | 'pending-declaration' | 'conflict-declared' | 'ready-for-review';
      let canApprove: boolean;

      if (!allDeclared) {
        reviewStatus = 'pending-declaration';
        canApprove = false;
        if (undeclaredCount > 0) {
          riskIndicators.push(
            `${undeclaredCount} auditor(s) have not yet declared conflict of interest status.`,
          );
        }
      } else if (anyConflict) {
        reviewStatus = 'conflict-declared';
        canApprove = false;
        const conflictDetails = assignments.rows
          .filter((a) => a.conflict_declared)
          .map((a) => a.conflict_summary)
          .filter(Boolean);
        riskIndicators.push(
          `Conflict of interest declared by ${conflictDetails.length} auditor(s).`,
        );
        for (const detail of conflictDetails) {
          riskIndicators.push(`Conflict detail: ${detail}`);
        }
      } else {
        reviewStatus = 'ready-for-review';
        canApprove = true;
      }

      response.json({
        reviewStatus,
        canApprove,
        riskIndicators,
        assignments: assignments.rows.map(mapAssignment),
      });
    });
  },
);

export { router as auditorRouter };
