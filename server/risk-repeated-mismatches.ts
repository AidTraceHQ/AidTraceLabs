/**
 * Risk signal: repeated payment mismatches within a programme (issue #351).
 *
 * A flag is raised when at least MISMATCH_THRESHOLD distinct aid records whose
 * latest verification result is MISMATCH fall within a WINDOW_DAYS rolling
 * window for one organisation. Repeated verification checks on the same record
 * do not inflate the count — only the most-recent result per record is examined.
 * Beneficiary identity (recipient_wallet) is never included in flag payloads.
 *
 * Endpoints
 * ---------
 *   POST /api/orgs/:organizationWallet/risk/repeated-mismatches/evaluate
 *     Re-evaluates the current window and, if the threshold is met, persists a
 *     new flag and returns it. Idempotent within the same window: if an open
 *     flag already covers the current window it is returned as-is without
 *     creating a duplicate. Requires organisation or admin role + CSRF.
 *
 *   GET  /api/orgs/:organizationWallet/risk/repeated-mismatches
 *     Returns the most recent open flag for the organisation (if any) together
 *     with the current live mismatch count so reviewers always see fresh data.
 *     Requires organisation or admin role; read-only so no CSRF needed.
 */

import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { QueryResultRow } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import { retryReadOnlyDatabase } from './database-errors.js';

export const MISMATCH_THRESHOLD = 3;
export const WINDOW_DAYS = 30;

const router = Router();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type MismatchRecord = {
  recordId: string;
  purpose: string;
  network: string;
  asset: string;
  checkedAt: string;
  differences: string[];
};

type MismatchFlag = {
  id: string;
  organizationWallet: string;
  windowStart: string;
  windowEnd: string;
  mismatchCount: number;
  records: MismatchRecord[];
  flaggedAt: string;
  resolvedAt: string | null;
};

type FlagRow = QueryResultRow & {
  id: string;
  organization_wallet: string;
  window_start: Date;
  window_end: Date;
  mismatch_count: number;
  record_ids: string[];
  flagged_at: Date;
  resolved_at: Date | null;
};

type LiveMismatchRow = QueryResultRow & {
  record_id: string;
  purpose: string;
  network: string;
  asset_code: string;
  checked_at: Date;
  differences_json: string[];
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function err(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

/**
 * Returns the distinct aid records for the organisation whose latest
 * verification result is MISMATCH and whose result was checked within the
 * last WINDOW_DAYS days.  Beneficiary identity is excluded from the result.
 *
 * "Repeated checks do not increase count" is enforced by the LATERAL subquery
 * that picks only the single most-recent verification result per record before
 * filtering on status.
 */
async function fetchLiveMismatches(
  organizationWallet: string,
  windowStart: Date,
  windowEnd: Date,
): Promise<LiveMismatchRow[]> {
  const result = await pool.query<LiveMismatchRow>(
    `SELECT
       r.id               AS record_id,
       r.purpose,
       r.network,
       r.asset_code,
       latest.checked_at,
       latest.differences_json
     FROM aid_records r
     JOIN LATERAL (
       SELECT vr.status, vr.checked_at, vr.differences_json
       FROM verification_results vr
       WHERE vr.aid_record_id = r.id
       ORDER BY vr.checked_at DESC, vr.id DESC
       LIMIT 1
     ) latest ON latest.status = 'mismatch'
     WHERE r.organization_wallet = $1
       AND latest.checked_at >= $2
       AND latest.checked_at <  $3
     ORDER BY latest.checked_at DESC, r.id DESC`,
    [organizationWallet, windowStart, windowEnd],
  );
  return result.rows;
}

function mapFlagRow(row: FlagRow, records: MismatchRecord[]): MismatchFlag {
  return {
    id: row.id,
    organizationWallet: row.organization_wallet,
    windowStart: row.window_start.toISOString(),
    windowEnd: row.window_end.toISOString(),
    mismatchCount: row.mismatch_count,
    records,
    flaggedAt: row.flagged_at.toISOString(),
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
  };
}

function mapMismatchRows(rows: LiveMismatchRow[]): MismatchRecord[] {
  return rows.map((row) => ({
    recordId: row.record_id,
    purpose: row.purpose,
    network: row.network,
    asset: row.asset_code,
    checkedAt: row.checked_at.toISOString(),
    differences: Array.isArray(row.differences_json) ? row.differences_json : [],
  }));
}

// ---------------------------------------------------------------------------
// Authorization — identical tenant boundary as notification inbox
// ---------------------------------------------------------------------------

type AuthResult = {
  session: NonNullable<Awaited<ReturnType<typeof getSession>>>;
  organizationWallet: string;
};

async function authorizeRisk(
  request: Request,
  response: Response,
  organizationWallet: string,
  write = false,
): Promise<AuthResult | null> {
  const current = await getSession(request);
  if (!current) {
    err(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return null;
  }

  const { role, address } = current.session;

  if (role !== 'organization' && role !== 'admin') {
    err(response, 403, 'Your wallet role is not permitted to access risk signals.');
    return null;
  }

  if (role === 'organization' && address !== organizationWallet) {
    err(response, 403, 'You may only access risk signals for your own organisation.');
    return null;
  }

  if (write) {
    if (
      !requireAllowedOrigin(request, response) ||
      !csrfMatches(request.body?.csrfToken, current.session.csrfTokenHash)
    ) {
      if (!response.headersSent)
        err(response, 403, 'CSRF check failed. Refresh the app and retry.');
      return null;
    }
    if (!(await rateLimit('write:' + address, 60, 60 * 1000))) {
      err(response, 429, 'Write rate limit reached. Retry in a minute.');
      return null;
    }
  }

  return { session: current, organizationWallet };
}

// ---------------------------------------------------------------------------
// GET /api/orgs/:organizationWallet/risk/repeated-mismatches
//
// Returns the most recent open flag (if any) plus the live mismatch count
// for the current 30-day window so reviewers always see up-to-date data.
//
// Response:
//   {
//     flag: MismatchFlag | null,   // most recent unresolved flag
//     live: {
//       windowStart: string,
//       windowEnd:   string,
//       mismatchCount: number,
//       records: MismatchRecord[],
//       triggered: boolean          // true when count >= MISMATCH_THRESHOLD
//     }
//   }
// ---------------------------------------------------------------------------

router.get(
  '/api/orgs/:organizationWallet/risk/repeated-mismatches',
  noStore,
  (request: Request, response: Response) =>
    retryReadOnlyDatabase('/api/orgs/:organizationWallet/risk/repeated-mismatches', async () => {
      const organizationWallet = Array.isArray(request.params.organizationWallet)
        ? request.params.organizationWallet[0]!
        : request.params.organizationWallet!;

      const auth = await authorizeRisk(request, response, organizationWallet);
      if (!auth) return;

      const windowEnd = new Date();
      const windowStart = new Date(windowEnd.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000);

      // Most recent open flag
      const flagResult = await pool.query<FlagRow>(
        `SELECT id, organization_wallet, window_start, window_end,
                mismatch_count, record_ids, flagged_at, resolved_at
         FROM programme_mismatch_flags
         WHERE organization_wallet = $1
           AND resolved_at IS NULL
         ORDER BY flagged_at DESC, id DESC
         LIMIT 1`,
        [organizationWallet],
      );

      // Live mismatch count — always fresh regardless of persisted flags
      const liveRows = await fetchLiveMismatches(organizationWallet, windowStart, windowEnd);
      const liveRecords = mapMismatchRows(liveRows);

      let flag: MismatchFlag | null = null;
      if (flagResult.rows.length) {
        const row = flagResult.rows[0]!;
        // Re-hydrate the contributing records from the live query so the response
        // reflects current state without a separate join.
        const flagRecords = liveRecords.filter((r) => row.record_ids.includes(r.recordId));
        flag = mapFlagRow(row, flagRecords);
      }

      response.json({
        flag,
        live: {
          windowStart: windowStart.toISOString(),
          windowEnd: windowEnd.toISOString(),
          mismatchCount: liveRecords.length,
          records: liveRecords,
          triggered: liveRecords.length >= MISMATCH_THRESHOLD,
        },
      });
    }),
);

// ---------------------------------------------------------------------------
// POST /api/orgs/:organizationWallet/risk/repeated-mismatches/evaluate
//
// Re-evaluates the current 30-day window. If the threshold is met and no open
// flag already covers an overlapping window, a new flag is persisted. If a
// suitable open flag already exists it is returned as-is (idempotent). If the
// threshold is not met, { flag: null, live: { ... } } is returned with 200.
//
// Request body: { csrfToken }
// Response body: same shape as the GET endpoint.
// ---------------------------------------------------------------------------

router.post(
  '/api/orgs/:organizationWallet/risk/repeated-mismatches/evaluate',
  noStore,
  async (request: Request, response: Response) => {
    const organizationWallet = Array.isArray(request.params.organizationWallet)
      ? request.params.organizationWallet[0]!
      : request.params.organizationWallet!;

    const auth = await authorizeRisk(request, response, organizationWallet, true);
    if (!auth) return;

    const windowEnd = new Date();
    const windowStart = new Date(windowEnd.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000);

    const liveRows = await fetchLiveMismatches(organizationWallet, windowStart, windowEnd);
    const liveRecords = mapMismatchRows(liveRows);
    const triggered = liveRecords.length >= MISMATCH_THRESHOLD;

    if (!triggered) {
      response.json({
        flag: null,
        live: {
          windowStart: windowStart.toISOString(),
          windowEnd: windowEnd.toISOString(),
          mismatchCount: liveRecords.length,
          records: liveRecords,
          triggered: false,
        },
      });
      return;
    }

    // Check whether an open flag already covers the current window to keep
    // the operation idempotent — repeated evaluate calls on the same data
    // must not create duplicate flags.
    const existing = await pool.query<FlagRow>(
      `SELECT id, organization_wallet, window_start, window_end,
              mismatch_count, record_ids, flagged_at, resolved_at
       FROM programme_mismatch_flags
       WHERE organization_wallet = $1
         AND resolved_at IS NULL
         AND window_start <= $3
         AND window_end   >= $2
       ORDER BY flagged_at DESC, id DESC
       LIMIT 1`,
      [organizationWallet, windowStart, windowEnd],
    );

    let flag: MismatchFlag;

    if (existing.rows.length) {
      const row = existing.rows[0]!;
      const flagRecords = liveRecords.filter((r) => row.record_ids.includes(r.recordId));
      flag = mapFlagRow(row, flagRecords);
    } else {
      const recordIds = liveRows.map((r) => r.record_id);
      const id = randomBytes(16).toString('hex');

      const inserted = await withTransaction(async (client) => {
        const result = await client.query<FlagRow>(
          `INSERT INTO programme_mismatch_flags
             (id, organization_wallet, window_start, window_end, mismatch_count, record_ids)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id, organization_wallet, window_start, window_end,
                     mismatch_count, record_ids, flagged_at, resolved_at`,
          [id, organizationWallet, windowStart, windowEnd, liveRecords.length, recordIds],
        );
        return result.rows[0]!;
      });

      flag = mapFlagRow(inserted, liveRecords);
    }

    response.json({
      flag,
      live: {
        windowStart: windowStart.toISOString(),
        windowEnd: windowEnd.toISOString(),
        mismatchCount: liveRecords.length,
        records: liveRecords,
        triggered: true,
      },
    });
  },
);

export { router as riskRepeatedMismatchesRouter };
