import { createHash, randomBytes } from 'node:crypto';
import { Router, type Response } from 'express';
import type { Pool } from 'pg';
import { pool, withTransaction } from './db.js';
import { getSession, rateLimit } from './auth.js';
import { noStore, requireAllowedOrigin } from './http-security.js';

const redemptionRateLimitMax = 20;
const redemptionRateLimitWindowMs = 60 * 60 * 1000;
const notFoundError = {
  status: 404 as const,
  message: 'Acknowledgement code was not found.',
} as const;

export type AcknowledgementCode = Readonly<{
  id: string;
  codeHash: string;
  organizationWallet: string;
  recipientWallet: string;
  aidRecordId: string | null;
  expiresAt: string;
  redeemedAt: string | null;
  createdAt: string;
}>;

export type RedeemResult = Readonly<{
  acknowledged: true;
  codeId: string;
  recipientWallet: string;
  redeemedAt: string;
}>;

export class AcknowledgementRedeemError extends Error {
  constructor(
    readonly status: 404 | 409 | 429,
    message: string,
  ) {
    super(message);
    this.name = 'AcknowledgementRedeemError';
  }
}

function codeHash(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/**
 * Redeems a single-use acknowledgement code exactly once.
 *
 * The raw code is never stored or logged: only its sha256 digest is compared
 * against the stored `code_hash`. Missing, expired and already-redeemed codes
 * all produce the same 404 so a guessed code reveals nothing about whether it
 * existed, expired, or was already redeemed. Redemption is audited with the
 * code digest, never the raw code.
 *
 * `database` defaults to the shared pool and is overridable for tests.
 */
export async function redeemAcknowledgementCode(
  input: { code: string; actorWallet: string; recordId?: string | null },
  database: Pool = pool,
): Promise<RedeemResult> {
  const hash = codeHash(input.code);
  const now = new Date();

  const result = await withTransaction(async (client) => {
    const existing = await client.query<{
      id: string;
      redeemed_at: Date | null;
      expires_at: Date;
      recipient_wallet: string;
    }>(
      `SELECT id, redeemed_at, expires_at, recipient_wallet
       FROM acknowledgement_codes
       WHERE code_hash = $1
       FOR UPDATE`,
      [hash],
    );
    const row = existing.rows[0];
    if (!row) {
      throw new AcknowledgementRedeemError(404, notFoundError.message);
    }
    if (row.redeemed_at !== null) {
      throw new AcknowledgementRedeemError(404, notFoundError.message);
    }
    if (row.expires_at.getTime() <= now.getTime()) {
      throw new AcknowledgementRedeemError(404, notFoundError.message);
    }

    const redeemedAt = new Date();
    const updated = await client.query(
      `UPDATE acknowledgement_codes
       SET redeemed_at = $2
       WHERE id = $1 AND redeemed_at IS NULL
       RETURNING id, recipient_wallet`,
      [row.id, redeemedAt],
    );
    if (updated.rowCount !== 1) {
      throw new AcknowledgementRedeemError(404, notFoundError.message);
    }

    await client.query(
      `INSERT INTO audit_events (id, action, actor_wallet, summary, metadata_json)
       VALUES ($1, 'acknowledgement_redeemed', $2, $3, $4::jsonb)`,
      [
        randomBytes(16).toString('hex'),
        input.actorWallet,
        'Redeemed acknowledgement code.',
        JSON.stringify({ codeHash: hash, codeId: row.id, redeemedAt: redeemedAt.toISOString() }),
      ],
    );
    return { codeId: row.id, recipientWallet: row.recipient_wallet, redeemedAt };
  }, database);

  return {
    acknowledged: true,
    codeId: result.codeId,
    recipientWallet: result.recipientWallet,
    redeemedAt: result.redeemedAt.toISOString(),
  };
}

function error(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

const router = Router();

router.post('/api/acknowledgements/redeem', noStore, async (request, response) => {
  if (!requireAllowedOrigin(request, response)) return;
  const body = request.body as { code?: string; recordId?: string | null } | undefined;
  if (!body || typeof body.code !== 'string' || body.code.length === 0) {
    error(response, 400, 'Acknowledgement code is required.');
    return;
  }
  if (body.code.length > 256) {
    error(response, 400, 'Acknowledgement code is too long.');
    return;
  }

  const current = await getSession(request);
  if (!current) {
    error(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return;
  }

  if (
    !(await rateLimit(
      'ack-redeem:' + current.session.address,
      redemptionRateLimitMax,
      redemptionRateLimitWindowMs,
    ))
  ) {
    error(response, 429, 'Too many redemption attempts. Wait a minute and retry.');
    return;
  }

  try {
    const result = await redeemAcknowledgementCode({
      code: body.code,
      actorWallet: current.session.address,
      recordId: body.recordId ?? null,
    });
    response.status(200).json(result);
  } catch (err) {
    if (err instanceof AcknowledgementRedeemError) {
      error(response, err.status, err.message);
      return;
    }
    throw err;
  }
});

export { router as acknowledgementRouter };
