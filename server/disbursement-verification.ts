/**
 * Reconciliation action for a recorded disbursement.
 *
 * An organization (or admin) submits the payment reference and the complete payment details it
 * is reconciling against. The request is schema-validated and bounded, rate limited through the
 * persistent limiter with pseudonymous keys, compared with the stored record, and only then
 * checked on the selected network by the existing verifier in `server/stellar-verification.ts`.
 *
 * AidTrace records and verifies payments. This module never signs, submits, holds or releases
 * funds, and a transaction hash alone can never produce `verified`.
 */
import { createHmac } from 'node:crypto';
import { Router, type Response } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import { csrfMatches, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import { referenceClaimedElsewhere } from './payment-references.js';
import { resolvePseudonymSecret } from './pseudonym.js';
import {
  amountToStroops,
  authorize,
  cachedVerification,
  getRecord,
  storeVerification,
  writeAudit,
  type AidRecord,
} from './records.js';
import {
  checkTransaction,
  isNetwork,
  type AidPayment,
  type Network,
  type Verification,
} from './stellar-verification.js';

/** Persistent per-wallet budget for reconciliation actions, counted before validation. */
export const WALLET_ACTION_LIMIT = { max: 10, windowMs: 60 * 1000 } as const;
/** Persistent per-record budget, counted only for authorized, well-formed requests. */
export const RECORD_ACTION_LIMIT = { max: 5, windowMs: 60 * 1000 } as const;

/** Fields a reconciliation request may carry. Anything else is rejected. */
export const ACTION_FIELDS = [
  'csrfToken',
  'network',
  'txHash',
  'recipientAddress',
  'amount',
  'asset',
  'assetIssuer',
] as const;
type ActionField = (typeof ACTION_FIELDS)[number];

/** Upper bound on every string field, checked before any parsing. */
export const FIELD_MAX_LENGTH: Readonly<Record<ActionField, number>> = {
  csrfToken: 128,
  network: 16,
  txHash: 64,
  recipientAddress: 56,
  amount: 27, // generous: the largest Stellar amount is 12 integer digits and 7 decimals
  asset: 12,
  assetIssuer: 56,
};

const recordIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const transactionHashPattern = /^[0-9a-f]{64}$/i;
const assetPattern = /^[A-Za-z0-9]{1,12}$/;
const allowedFields: ReadonlySet<string> = new Set(ACTION_FIELDS);
const rateLimitSecret = resolvePseudonymSecret();

export type VerificationActionInput = {
  network: Network;
  txHash: string;
  recipientAddress: string;
  amountStroops: string;
  asset: string;
  assetIssuer: string | null;
};

export type ParseResult =
  { ok: true; value: VerificationActionInput } | { ok: false; issues: string[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validAddress(value: unknown): value is string {
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
}

/**
 * Strict, bounded schema for a reconciliation request. Issues name fields and rules only; they
 * never echo submitted values back to the caller.
 */
export function parseVerificationAction(body: unknown): ParseResult {
  if (!isPlainObject(body)) return { ok: false, issues: ['Body must be a JSON object.'] };
  const issues: string[] = [];
  const keys = Object.keys(body);
  const unknown = keys.filter((key) => !allowedFields.has(key));
  if (unknown.length) {
    // Report how many, not which: unknown key names are attacker-chosen text.
    issues.push(`Body contains ${unknown.length} unsupported field(s).`);
  }
  for (const field of ACTION_FIELDS) {
    const value = body[field];
    if (typeof value === 'string' && value.length > FIELD_MAX_LENGTH[field]) {
      issues.push(`${field} exceeds ${FIELD_MAX_LENGTH[field]} characters.`);
    }
  }
  if (issues.length) return { ok: false, issues };

  const { network, txHash, recipientAddress, amount, asset } = body;
  const assetIssuerInput = body.assetIssuer === '' ? undefined : body.assetIssuer;

  if (!isNetwork(network)) issues.push('network must be "testnet" or "mainnet".');
  if (typeof txHash !== 'string' || !transactionHashPattern.test(txHash)) {
    issues.push('txHash must be a 64-character hexadecimal transaction hash.');
  }
  if (!validAddress(recipientAddress)) {
    issues.push('recipientAddress must be a Stellar public key.');
  }
  const amountStroops = amountToStroops(amount);
  if (!amountStroops) {
    issues.push('amount must be a positive decimal with at most 7 decimal places.');
  }
  const assetCode = typeof asset === 'string' ? asset.toUpperCase() : '';
  if (!assetPattern.test(assetCode)) issues.push('asset must be 1 to 12 letters or digits.');
  if (assetCode === 'XLM') {
    if (assetIssuerInput !== undefined && assetIssuerInput !== null) {
      issues.push('assetIssuer must be empty for XLM.');
    }
  } else if (assetCode && !validAddress(assetIssuerInput)) {
    issues.push('assetIssuer must be a Stellar public key for a non-XLM asset.');
  }
  if (issues.length) return { ok: false, issues };

  return {
    ok: true,
    value: {
      network: network as Network,
      txHash: (txHash as string).toLowerCase(),
      recipientAddress: recipientAddress as string,
      amountStroops: amountStroops!,
      asset: assetCode,
      assetIssuer: assetCode === 'XLM' ? null : (assetIssuerInput as string),
    },
  };
}

export function isValidRecordId(value: unknown): value is string {
  return typeof value === 'string' && recordIdPattern.test(value);
}

/**
 * Persistent limiter keys. The wallet key is a keyed HMAC pseudonym, so neither the limiter's
 * input nor its stored `key_hash` can be reversed to a wallet by hashing known addresses.
 */
export function verificationRateLimitKeys(wallet: string, recordId: string) {
  const walletPseudonym = createHmac('sha256', rateLimitSecret)
    .update('aidtrace-rate-limit:disbursement-verify:')
    .update(wallet)
    .digest('hex');
  return {
    wallet: 'disbursement-verify:wallet:' + walletPseudonym,
    record: 'disbursement-verify:record:' + recordId,
  };
}

/**
 * Names the fields where the submitted reference or payment details differ from the record.
 * The selected network is compared first: a reference is only meaningful on its own network.
 */
export function differencesFromRecord(input: VerificationActionInput, record: AidRecord): string[] {
  const differences: string[] = [];
  if (input.network !== record.network) differences.push('network');
  if (!record.txHash || input.txHash !== record.txHash.toLowerCase()) differences.push('txHash');
  if (input.recipientAddress !== record.recipientAddress) differences.push('recipientAddress');
  if (input.amountStroops !== amountToStroops(record.amount)) differences.push('amount');
  if (input.asset !== record.asset.toUpperCase()) differences.push('asset');
  if ((input.assetIssuer ?? '') !== (record.assetIssuer ?? '')) differences.push('assetIssuer');
  return differences;
}

export const INCOMPLETE_EVIDENCE_DIFFERENCE =
  'Verification evidence did not cover every payment detail; a transaction reference alone cannot verify a payment.';

/**
 * Defense in depth over the verifier: a `verified` result stands only when its evidence names
 * the same network, reference, source, destination, amount, asset and issuer as the payment.
 * Anything less is downgraded to `mismatch`, so a hash alone never yields `verified`.
 */
export function requireCompleteEvidence(result: Verification, payment: AidPayment): Verification {
  if (result.status !== 'verified') return result;
  const expectedAsset = payment.assetCode.toUpperCase();
  const complete =
    result.network === payment.network &&
    result.reference === payment.txHash &&
    !!payment.organizationWallet &&
    result.sourceAccount === payment.organizationWallet &&
    !!payment.recipientWallet &&
    result.destination === payment.recipientWallet &&
    /^[1-9]\d*$/.test(payment.amountStroops) &&
    typeof result.amount === 'string' &&
    amountToStroops(result.amount) === payment.amountStroops &&
    !!expectedAsset &&
    result.asset?.toUpperCase() === expectedAsset &&
    (expectedAsset === 'XLM'
      ? !result.assetIssuer && !payment.assetIssuer
      : !!payment.assetIssuer && result.assetIssuer === payment.assetIssuer);
  if (complete) return result;
  return {
    ...result,
    status: 'mismatch',
    differences: [...result.differences, INCOMPLETE_EVIDENCE_DIFFERENCE],
  };
}

function reject(response: Response, status: number, body: Record<string, unknown>) {
  response.status(status).json(body);
}

const router = Router();

router.post('/api/records/:id/reconcile', noStore, async (request, response) => {
  // Session comes from the records router. Origin and CSRF are checked here rather than through
  // its write mode, whose shared budget is keyed on the raw wallet address; this action is
  // budgeted only by the pseudonymous keys below.
  const current = await authorize(request, response);
  if (!current) return;
  if (!requireAllowedOrigin(request, response)) return;
  const csrfToken = isPlainObject(request.body) ? request.body.csrfToken : undefined;
  if (!csrfMatches(csrfToken, current.session.csrfTokenHash)) {
    reject(response, 403, { error: 'CSRF check failed. Refresh the app and retry.' });
    return;
  }

  const rawId = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  const keys = verificationRateLimitKeys(current.session.address, rawId ?? '');

  // Counted before validation so malformed floods spend the same budget as valid requests.
  if (!(await rateLimit(keys.wallet, WALLET_ACTION_LIMIT.max, WALLET_ACTION_LIMIT.windowMs))) {
    reject(response, 429, {
      error: 'Reconciliation rate limit reached. Retry in a minute.',
      code: 'rate_limit_exceeded',
    });
    return;
  }

  if (!isValidRecordId(rawId)) {
    reject(response, 400, { error: 'Invalid reconciliation request.', issues: ['Invalid id.'] });
    return;
  }
  const parsed = parseVerificationAction(request.body);
  if (!parsed.ok) {
    reject(response, 400, { error: 'Invalid reconciliation request.', issues: parsed.issues });
    return;
  }

  const existing = await getRecord(rawId);
  if (!existing) {
    reject(response, 404, { error: 'Record not found.' });
    return;
  }
  const record = existing.record;
  if (
    current.session.role !== 'admin' &&
    record.organization !== current.session.activeOrganization
  ) {
    reject(response, 403, { error: 'Organizations can reconcile only their own records.' });
    return;
  }
  if (record.voidedAt) {
    reject(response, 409, { error: 'Voided records cannot be reconciled.' });
    return;
  }
  if (!(await rateLimit(keys.record, RECORD_ACTION_LIMIT.max, RECORD_ACTION_LIMIT.windowMs))) {
    reject(response, 429, {
      error: 'This record was reconciled too often. Retry in a minute.',
      code: 'rate_limit_exceeded',
    });
    return;
  }

  const differences = differencesFromRecord(parsed.value, record);
  if (differences.length) {
    reject(response, 409, {
      error: 'Submitted payment reference or details differ from the record.',
      differences,
    });
    return;
  }

  if (await cachedVerification(record.id)) {
    response.json({ record, cached: true });
    return;
  }

  const payment: AidPayment = {
    network: record.network,
    txHash: parsed.value.txHash,
    organizationWallet: record.organization,
    recipientWallet: record.recipientAddress,
    amountStroops: parsed.value.amountStroops,
    assetCode: record.asset,
    assetIssuer: record.assetIssuer || null,
  };
  const result = requireCompleteEvidence(
    await checkTransaction(payment, {
      isReferenceClaimedElsewhere: referenceClaimedElsewhere(pool, record.id),
    }),
    payment,
  );

  await withTransaction(async (client) => {
    await storeVerification(
      client,
      record.id,
      result.status,
      result,
      result.amount ? amountToStroops(result.amount) : null,
      result.asset || null,
    );
    await writeAudit(
      client,
      'record_reconciliation_checked',
      'Reconciliation status ' + result.status + ' for aid record ' + record.id + '.',
      current.session.address,
      record.id,
      undefined,
      // No wallet identifiers in metadata: the actor column already names the session wallet.
      { status: result.status, network: record.network, ledger: result.ledger ?? null },
    );
  });

  const updated = await getRecord(record.id);
  if (!updated) throw new Error('Reconciled aid record could not be reloaded.');
  response.json({ record: updated.record, cached: false });
});

export { router as disbursementVerificationRouter };
