import { randomBytes } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import type { QueryResultRow } from 'pg';
import { withTransaction } from './db.js';
import {
  checkTransaction,
  isNetwork,
  type AidPayment,
  type Network,
  type Verification,
} from './stellar-verification.js';

/**
 * Verification for aid records linked to a disbursement batch.
 *
 * There is no second matching rule here: a batch-linked record is checked by the same Horizon
 * verifier as every other aid record (`checkTransaction`), with the full target: network,
 * transaction hash, sender, recipient, amount, asset and issuer. This module only refuses to
 * call it with an incomplete target, and stores the result as an append-only row in
 * `verification_results`. AidTrace records and verifies payments; it never executes or releases
 * funds.
 */

export const verificationTargetFields = [
  'network',
  'reference',
  'sender',
  'recipient',
  'amount',
  'asset',
  'issuer',
] as const;

export type VerificationTargetField = (typeof verificationTargetFields)[number];

/** What a batch-linked payment is checked against. Values come from storage and are untrusted. */
export type VerificationTarget = {
  network: Network | string | null;
  /** Stellar transaction hash. */
  reference: string | null;
  /** The organization wallet that made the payment. */
  sender: string | null;
  recipient: string | null;
  amountStroops: string | null;
  assetCode: string | null;
  assetIssuer: string | null;
};

export type BatchVerificationSnapshot = Readonly<{
  batchId: string;
  recordId: string;
  status: Verification['status'];
  network: Network | null;
  reference: string | null;
  checkedAt: string;
  differences: readonly string[];
  reason: string | null;
  ledger: number | null;
}>;

export type BatchVerificationOutcome =
  | Readonly<{ outcome: 'stored'; snapshot: BatchVerificationSnapshot }>
  /** The record is not linked to the batch. */
  | Readonly<{ outcome: 'not-linked' }>
  /** The record changed or was unlinked while Horizon was read; nothing was stored. */
  | Readonly<{ outcome: 'stale' }>;

/** The subset of a pg client this module uses, so tests can supply an in-memory double. */
export type Queryable = {
  query<Row extends QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
};

export type TransactionRunner = <T>(work: (client: Queryable) => Promise<T>) => Promise<T>;

export type BatchVerificationOptions = {
  /** Wallet recorded on the audit event; omit for system-initiated checks. */
  actor?: string | null;
  signal?: AbortSignal;
  transaction?: TransactionRunner;
};

const referencePattern = /^[0-9a-f]{64}$/i;
const amountPattern = /^[1-9]\d*$/;
const assetPattern = /^[A-Z0-9]{1,12}$/;
// Largest amount Stellar can represent (int64 stroops).
const maxStroops = 9_223_372_036_854_775_807n;

function isAddress(value: unknown): value is string {
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
}

function validAmount(value: unknown): value is string {
  return typeof value === 'string' && amountPattern.test(value) && BigInt(value) <= maxStroops;
}

/** Converts the verifier's decimal amount (up to 7 places) back to stroops. */
function observedStroops(amount: string | undefined): string | null {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount ?? '');
  if (!match) return null;
  const stroops = BigInt(match[1]) * 10_000_000n + BigInt((match[2] ?? '').padEnd(7, '0'));
  return stroops <= maxStroops ? stroops.toString() : null;
}

function assetCode(target: VerificationTarget): string {
  return typeof target.assetCode === 'string' ? target.assetCode.trim().toUpperCase() : '';
}

/**
 * Lists the target fields that are missing or unusable, in a fixed order. Empty only when every
 * field the verifier compares is present and well formed: a non-native asset needs an issuer,
 * and XLM must not have one.
 */
export function missingTargetFields(target: VerificationTarget): VerificationTargetField[] {
  const missing: VerificationTargetField[] = [];
  if (!isNetwork(target.network)) missing.push('network');
  if (typeof target.reference !== 'string' || !referencePattern.test(target.reference)) {
    missing.push('reference');
  }
  if (!isAddress(target.sender)) missing.push('sender');
  if (!isAddress(target.recipient)) missing.push('recipient');
  if (!validAmount(target.amountStroops)) missing.push('amount');
  const asset = assetCode(target);
  if (!assetPattern.test(asset)) missing.push('asset');
  else if (asset === 'XLM' ? target.assetIssuer : !isAddress(target.assetIssuer)) {
    missing.push('issuer');
  }
  return missing;
}

/**
 * Checks a target with the existing Horizon verifier. An incomplete target is never sent to
 * Horizon and is stored as `manual-review`, so missing fields, or a hash on its own, can never
 * produce `verified`. Every result carries the network and reference it was checked against
 * whenever those are valid.
 */
export async function verifyDisbursementTarget(
  target: VerificationTarget,
  options: { signal?: AbortSignal } = {},
): Promise<Verification> {
  const missing = missingTargetFields(target);
  if (missing.length) {
    const result: Verification = {
      status: 'manual-review',
      checkedAt: new Date().toISOString(),
      differences: [],
      reason:
        'Verification target is incomplete: missing or invalid ' +
        missing.join(', ') +
        '. The payment requires manual review.',
    };
    if (isNetwork(target.network)) result.network = target.network;
    if (!missing.includes('reference')) result.reference = target.reference!.toLowerCase();
    return result;
  }
  const payment: AidPayment = {
    network: target.network as Network,
    txHash: target.reference!.toLowerCase(),
    organizationWallet: target.sender!,
    recipientWallet: target.recipient!,
    amountStroops: target.amountStroops!,
    assetCode: assetCode(target),
    assetIssuer: assetCode(target) === 'XLM' ? null : target.assetIssuer,
  };
  return checkTransaction(payment, options);
}

type LinkedRecordRow = {
  record_id: string;
  version: number;
  batch_network: string;
  record_network: string;
  tx_hash: string | null;
  organization_wallet: string;
  recipient_wallet: string;
  amount_stroops: string;
  asset_code: string;
  asset_issuer: string | null;
};

const linkedRecordSelect = `
  SELECT r.id AS record_id, r.version, b.network AS batch_network, r.network AS record_network,
         r.tx_hash, r.organization_wallet, r.recipient_wallet,
         r.amount_stroops::text AS amount_stroops, r.asset_code, r.asset_issuer
  FROM disbursement_batch_records link
  JOIN disbursement_batches b
    ON b.id = link.batch_id
   AND b.organization_wallet = link.organization_wallet
   AND b.network = link.network
  JOIN aid_records r
    ON r.id = link.aid_record_id
   AND r.organization_wallet = link.organization_wallet
  WHERE link.batch_id = $1 AND link.aid_record_id = $2`;

function targetFromRow(row: LinkedRecordRow): VerificationTarget {
  return {
    // A record checked on another network than its batch would verify the wrong payment.
    network: row.batch_network === row.record_network ? row.record_network : null,
    reference: row.tx_hash,
    sender: row.organization_wallet,
    recipient: row.recipient_wallet,
    amountStroops: row.amount_stroops,
    assetCode: row.asset_code,
    assetIssuer: row.asset_issuer,
  };
}

function sameTarget(left: VerificationTarget, right: VerificationTarget): boolean {
  return verificationTargetFieldsKey(left) === verificationTargetFieldsKey(right);
}

function verificationTargetFieldsKey(target: VerificationTarget): string {
  return JSON.stringify([
    target.network,
    target.reference,
    target.sender,
    target.recipient,
    target.amountStroops,
    target.assetCode,
    target.assetIssuer,
  ]);
}

const defaultTransaction: TransactionRunner = (work) => withTransaction((client) => work(client));

/**
 * Verifies one batch-linked record and stores the result. Horizon is read outside any database
 * transaction; the result is only stored if the record is still linked to the batch and its
 * verification target is unchanged, so a concurrent edit is never overwritten by a stale check.
 */
export async function verifyBatchLinkedRecord(
  batchId: string,
  recordId: string,
  options: BatchVerificationOptions = {},
): Promise<BatchVerificationOutcome> {
  const transaction = options.transaction ?? defaultTransaction;
  const loaded = await transaction(async (client) => {
    const result = await client.query<LinkedRecordRow>(linkedRecordSelect, [batchId, recordId]);
    return result.rows[0];
  });
  if (!loaded) return { outcome: 'not-linked' };
  const target = targetFromRow(loaded);

  const verification = await verifyDisbursementTarget(target, { signal: options.signal });

  return transaction(async (client) => {
    const current = await client.query<LinkedRecordRow>(
      linkedRecordSelect + '\n  FOR UPDATE OF r',
      [batchId, recordId],
    );
    const row = current.rows[0];
    if (!row) return { outcome: 'not-linked' } as const;
    if (row.version !== loaded.version || !sameTarget(targetFromRow(row), target)) {
      return { outcome: 'stale' } as const;
    }

    await client.query(
      `INSERT INTO verification_results
         (id, aid_record_id, status, differences_json, reason, ledger,
          transaction_created_at, source_account, destination, amount_stroops,
          asset_code, asset_issuer, memo, memo_type, network, reference, checked_at,
          cache_expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
               $17::timestamptz,
               CASE WHEN $3 IN ('verified', 'mismatch')
                    THEN $17::timestamptz + INTERVAL '1 hour' END)`,
      [
        randomBytes(16).toString('hex'),
        recordId,
        verification.status,
        JSON.stringify(verification.differences),
        verification.reason || null,
        verification.ledger ?? null,
        verification.createdAt ? new Date(verification.createdAt) : null,
        verification.sourceAccount || null,
        verification.destination || null,
        // Observed amount of the matched (or closest) operation, as stored for other records.
        observedStroops(verification.amount),
        verification.asset || null,
        verification.assetIssuer || null,
        verification.memo && verification.memoType ? verification.memo : null,
        verification.memo && verification.memoType ? verification.memoType : null,
        verification.network ?? null,
        verification.reference ?? null,
        verification.checkedAt,
      ],
    );
    // Verification never bumps `version`, so it cannot invalidate an open edit.
    await client.query(
      `UPDATE aid_records
       SET status = CASE WHEN voided_at IS NULL THEN $2 ELSE 'voided' END, updated_at = NOW()
       WHERE id = $1`,
      [recordId, verification.status],
    );
    await client.query(
      `INSERT INTO audit_events (id, action, actor_wallet, record_id, summary, metadata_json)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        randomBytes(16).toString('hex'),
        'batch_record_verification_checked',
        options.actor ?? null,
        recordId,
        'Verification status ' +
          verification.status +
          ' for aid record ' +
          recordId +
          ' in disbursement batch ' +
          batchId +
          '.',
        JSON.stringify({
          batchId,
          status: verification.status,
          network: verification.network ?? null,
          ledger: verification.ledger ?? null,
        }),
      ],
    );

    return {
      outcome: 'stored',
      snapshot: Object.freeze({
        batchId,
        recordId,
        status: verification.status,
        network: verification.network ?? null,
        reference: verification.reference ?? null,
        checkedAt: verification.checkedAt,
        differences: Object.freeze([...verification.differences]),
        reason: verification.reason ?? null,
        ledger: verification.ledger ?? null,
      }),
    } as const;
  });
}
