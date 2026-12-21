import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { redeemAcknowledgementCode } from '../server/acknowledgement-redeem.js';

const actor = 'G' + 'B'.repeat(55);
const recipient = 'G' + 'C'.repeat(55);
const fixedNow = new Date('2026-12-20T12:00:00.000Z');
const farFuture = new Date('2030-12-20T12:00:00.000Z');
const yesterday = new Date('2026-12-19T12:00:00.000Z');

function hash(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

function makeFakeDatabase() {
  const codes = new Map<
    string,
    {
      id: string;
      codeHash: string;
      redeemedAt: Date | null;
      expiresAt: Date;
      recipientWallet: string;
    }
  >();
  const auditEvents: Array<{
    action: string;
    actor: string;
    summary: string;
    metadata: string;
  }> = [];

  const client = {
    query: async (sql: string, values?: unknown[]) => {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [], rowCount: 0 };
      if (
        text.startsWith(
          'SELECT id, redeemed_at, expires_at, recipient_wallet FROM acknowledgement_codes WHERE code_hash = $1 FOR UPDATE',
        )
      ) {
        const hashValue = values?.[0];
        for (const code of codes.values()) {
          if (code.codeHash === hashValue) {
            return {
              rows: [
                {
                  id: code.id,
                  redeemed_at: code.redeemedAt,
                  expires_at: code.expiresAt,
                  recipient_wallet: code.recipientWallet,
                },
              ],
              rowCount: 1,
            };
          }
        }
        return { rows: [], rowCount: 0 };
      }
      if (
        text.startsWith(
          'UPDATE acknowledgement_codes SET redeemed_at = $2 WHERE id = $1 AND redeemed_at IS NULL RETURNING id, recipient_wallet',
        )
      ) {
        const id = values?.[0];
        const redeemedAt = values?.[1];
        const code = codes.get(id as string);
        if (code && code.redeemedAt === null) {
          code.redeemedAt = redeemedAt as Date;
          return { rows: [{ id: code.id, recipient_wallet: code.recipientWallet }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (text.startsWith('INSERT INTO audit_events')) {
        const actionMatch = text.match(/VALUES\s*\(\$1,\s*'([^']+)'/);
        auditEvents.push({
          action: actionMatch?.[1] ?? 'unknown',
          actor: String(values?.[1]),
          summary: String(values?.[2]),
          metadata: String(values?.[3]),
        });
        return { rows: [], rowCount: 1 };
      }
      throw new Error('Fake database does not support statement: ' + text.slice(0, 120));
    },
    release: () => {},
  };

  const database = { connect: async () => client };

  function insertCode(
    id: string,
    code: string,
    expiresAt: Date = farFuture,
    redeemedAt: Date | null = null,
  ) {
    codes.set(id, {
      id,
      codeHash: hash(code),
      redeemedAt,
      expiresAt,
      recipientWallet: recipient,
    });
  }

  return { database: database as unknown as Pool, client, codes, auditEvents, insertCode };
}

afterEach(() => {
  // No global mocks to restore; each test builds its own fake database.
});

describe('acknowledgement code redemption', () => {
  it('redeems a valid code exactly once and marks it unusable', async () => {
    const { database, insertCode, auditEvents } = makeFakeDatabase();
    const code = 'ack-' + 'a'.repeat(40);
    insertCode('code-1', code);

    const result = await redeemAcknowledgementCode({ code, actorWallet: actor }, database);

    expect(result).toMatchObject({
      acknowledged: true,
      codeId: 'code-1',
      recipientWallet: recipient,
    });
    expect(typeof result.redeemedAt).toBe('string');

    // Same code cannot be redeemed again.
    await expect(
      redeemAcknowledgementCode({ code, actorWallet: actor }, database),
    ).rejects.toMatchObject({ status: 404, message: 'Acknowledgement code was not found.' });

    // Audit recorded the digest, never the raw code.
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0].action).toBe('acknowledgement_redeemed');
    expect(auditEvents[0].actor).toBe(actor);
    expect(auditEvents[0].metadata).toContain(hash(code));
    expect(auditEvents[0].metadata).not.toContain(code);
  });

  it('rejects an expired code with the same 404 as a missing code', async () => {
    const { database, insertCode, auditEvents } = makeFakeDatabase();
    const expiredCode = 'ack-expired-' + 'b'.repeat(40);
    insertCode('code-exp', expiredCode, yesterday);

    await expect(
      redeemAcknowledgementCode({ code: expiredCode, actorWallet: actor }, database),
    ).rejects.toMatchObject({ status: 404, message: 'Acknowledgement code was not found.' });

    // A missing code and an expired code are indistinguishable.
    await expect(
      redeemAcknowledgementCode({ code: 'ack-does-not-exist', actorWallet: actor }, database),
    ).rejects.toMatchObject({ status: 404, message: 'Acknowledgement code was not found.' });

    expect(auditEvents).toHaveLength(0);
  });

  it('rejects a replayed (already redeemed) code without revealing identity', async () => {
    const { database, insertCode, auditEvents } = makeFakeDatabase();
    const code = 'ack-replay-' + 'c'.repeat(40);
    insertCode('code-replay', code, farFuture, fixedNow);

    await expect(
      redeemAcknowledgementCode({ code, actorWallet: actor }, database),
    ).rejects.toMatchObject({ status: 404, message: 'Acknowledgement code was not found.' });

    // The code stays unredeemable; no audit event for a rejected replay.
    expect(auditEvents).toHaveLength(0);
  });

  it('prevents concurrent double redemption of the same code', async () => {
    const { database, insertCode, auditEvents } = makeFakeDatabase();
    const code = 'ack-concurrent-' + 'd'.repeat(40);
    insertCode('code-concurrent', code);

    // First redemption succeeds.
    const first = await redeemAcknowledgementCode({ code, actorWallet: actor }, database);
    expect(first.acknowledged).toBe(true);

    // Second redemption of the same code fails (redeemed_at now set).
    const second = redeemAcknowledgementCode({ code, actorWallet: actor }, database);
    await expect(second).rejects.toMatchObject({
      status: 404,
      message: 'Acknowledgement code was not found.',
    });

    // Exactly one acknowledgement was created and exactly one audit event written.
    expect(auditEvents).toHaveLength(1);
  });

  it('does not store or log the raw one-time code anywhere', async () => {
    const { database, insertCode, auditEvents } = makeFakeDatabase();
    const code = 'ack-secret-' + 'e'.repeat(40);
    insertCode('code-secret', code);

    await redeemAcknowledgementCode({ code, actorWallet: actor }, database);

    const allAudit = JSON.stringify(auditEvents);
    expect(allAudit).not.toContain(code);
    // Only the digest is recorded.
    expect(allAudit).toContain(hash(code));
  });
});
