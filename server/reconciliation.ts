/**
 * Batch reconciliation summaries.
 *
 * Totals for the records linked to one disbursement batch, kept per asset (code and issuer) in
 * exact stroops. Recorded, verified and unresolved amounts are separate; voided records are
 * reported on their own and are not part of the recorded total. These are payment totals only:
 * a verified payment is not proof of delivery, and no delivery figure is reported.
 *
 * Statuses come from the existing verifier in `server/stellar-verification.ts`, as stored by
 * `server/records.ts`. This module only reads them; it never verifies, executes or releases
 * payments, and a record without a transaction reference never counts as verified.
 */
import { Router, type Request, type Response } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import type { Pool, PoolClient } from 'pg';
import { pool } from './db.js';
import { noStore } from './http-security.js';
import { authorize, stroopsToAmount } from './records.js';
import type { Network } from './stellar-verification.js';

/** Statuses that still need attention before a payment counts as reconciled. */
export const UNRESOLVED_STATUSES = [
  'mismatch',
  'not-found',
  'unverified',
  'pending',
  'duplicate',
] as const;
export type UnresolvedStatus = (typeof UNRESOLVED_STATUSES)[number];

export type SummaryRow = {
  assetCode: string;
  assetIssuer: string | null;
  status: string;
  /** Whether the grouped records carry a transaction reference. */
  hasReference: boolean;
  recordCount: number;
  /** Exact sum in stroops, as a decimal string. */
  amountStroops: string;
};

export type Total = { recordCount: number; amountStroops: string; amount: string };

export type AssetSummary = {
  assetCode: string;
  assetIssuer: string | null;
  /** Every non-voided record: verified plus unresolved. */
  recorded: Total;
  verified: Total;
  unresolved: Total & { byStatus: Record<UnresolvedStatus, Total> };
  /** Voided records, reported apart and excluded from `recorded`. */
  voided: Total;
};

export type ReconciliationScope = {
  batchId: string;
  organizationWallet: string;
  network: Network;
  assetCode?: string;
  /** Only with a non-XLM `assetCode`. XLM is matched with no issuer. */
  assetIssuer?: string;
};

const unresolvedSet: ReadonlySet<string> = new Set(UNRESOLVED_STATUSES);
const stroopsPattern = /^\d+$/;

type Bucket = { recordCount: number; stroops: bigint };
const emptyBucket = (): Bucket => ({ recordCount: 0, stroops: 0n });

function total(bucket: Bucket): Total {
  const amountStroops = bucket.stroops.toString();
  return { recordCount: bucket.recordCount, amountStroops, amount: stroopsToAmount(amountStroops) };
}

/**
 * Folds grouped rows into per-asset totals with BigInt arithmetic, so sums beyond 2^53 (and
 * beyond a single Stellar amount) stay exact. Different assets, including the same code from
 * different issuers, are never added together. A `verified` row without a transaction
 * reference, or with a status this module does not know, counts as unresolved, never verified.
 */
export function summarizeReconciliation(rows: readonly SummaryRow[]): AssetSummary[] {
  const assets = new Map<
    string,
    {
      assetCode: string;
      assetIssuer: string | null;
      verified: Bucket;
      voided: Bucket;
      byStatus: Record<UnresolvedStatus, Bucket>;
    }
  >();

  for (const row of rows) {
    if (!stroopsPattern.test(row.amountStroops)) {
      throw new Error('Reconciliation amounts must be non-negative integer stroops.');
    }
    if (!Number.isSafeInteger(row.recordCount) || row.recordCount < 0) {
      throw new Error('Reconciliation record counts must be non-negative integers.');
    }
    const assetCode = row.assetCode.toUpperCase();
    const assetIssuer = row.assetIssuer || null;
    const key = assetCode + '\u0000' + (assetIssuer ?? '');
    let asset = assets.get(key);
    if (!asset) {
      asset = {
        assetCode,
        assetIssuer,
        verified: emptyBucket(),
        voided: emptyBucket(),
        byStatus: Object.fromEntries(
          UNRESOLVED_STATUSES.map((status) => [status, emptyBucket()]),
        ) as Record<UnresolvedStatus, Bucket>,
      };
      assets.set(key, asset);
    }

    const bucket =
      row.status === 'voided'
        ? asset.voided
        : row.status === 'verified' && row.hasReference
          ? asset.verified
          : asset.byStatus[
              unresolvedSet.has(row.status) ? (row.status as UnresolvedStatus) : 'unverified'
            ];
    bucket.recordCount += row.recordCount;
    bucket.stroops += BigInt(row.amountStroops);
  }

  return [...assets.values()]
    .sort(
      (left, right) =>
        left.assetCode.localeCompare(right.assetCode) ||
        (left.assetIssuer ?? '').localeCompare(right.assetIssuer ?? ''),
    )
    .map((asset) => {
      const unresolved = emptyBucket();
      for (const status of UNRESOLVED_STATUSES) {
        unresolved.recordCount += asset.byStatus[status].recordCount;
        unresolved.stroops += asset.byStatus[status].stroops;
      }
      const recorded = {
        recordCount: asset.verified.recordCount + unresolved.recordCount,
        stroops: asset.verified.stroops + unresolved.stroops,
      };
      return {
        assetCode: asset.assetCode,
        assetIssuer: asset.assetIssuer,
        recorded: total(recorded),
        verified: total(asset.verified),
        unresolved: {
          ...total(unresolved),
          byStatus: Object.fromEntries(
            UNRESOLVED_STATUSES.map((status) => [status, total(asset.byStatus[status])]),
          ) as Record<UnresolvedStatus, Total>,
        },
        voided: total(asset.voided),
      };
    });
}

/**
 * The one definition of "records in this summary". Every query for a batch summary builds its
 * FROM/WHERE from here, so an asset filter always narrows the totals and the record set alike.
 * The batch, organization and network are all bound, so a link row can never pull in a record
 * from another tenant or network.
 */
export function reconciliationScope(scope: ReconciliationScope): {
  from: string;
  values: unknown[];
} {
  const values: unknown[] = [scope.batchId, scope.organizationWallet, scope.network];
  const conditions = ['link.batch_id = $1', 'link.organization_wallet = $2', 'link.network = $3'];
  if (scope.assetCode !== undefined) {
    values.push(scope.assetCode);
    conditions.push(`r.asset_code = $${values.length}`);
    if (scope.assetIssuer === undefined) {
      conditions.push('r.asset_issuer IS NULL');
    } else {
      values.push(scope.assetIssuer);
      conditions.push(`r.asset_issuer = $${values.length}`);
    }
  }
  return {
    from: `FROM disbursement_batch_records link
     JOIN aid_records r
       ON r.id = link.aid_record_id
      AND r.organization_wallet = link.organization_wallet
      AND r.network = link.network
     WHERE ${conditions.join(' AND ')}`,
    values,
  };
}

type Queryable = Pick<Pool | PoolClient, 'query'>;

export async function loadReconciliationRows(
  database: Queryable,
  scope: ReconciliationScope,
): Promise<SummaryRow[]> {
  const { from, values } = reconciliationScope(scope);
  const result = await database.query<{
    asset_code: string;
    asset_issuer: string | null;
    status: string;
    has_reference: boolean;
    record_count: number | string;
    amount_stroops: string;
  }>(
    `SELECT r.asset_code, r.asset_issuer, r.status, (r.tx_hash IS NOT NULL) AS has_reference,
            COUNT(*)::int AS record_count, SUM(r.amount_stroops)::text AS amount_stroops
     ${from}
     GROUP BY r.asset_code, r.asset_issuer, r.status, (r.tx_hash IS NOT NULL)`,
    values,
  );
  return result.rows.map((row) => ({
    assetCode: row.asset_code,
    assetIssuer: row.asset_issuer,
    status: row.status,
    hasReference: row.has_reference,
    recordCount: Number(row.record_count),
    amountStroops: row.amount_stroops,
  }));
}

const batchIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const assetPattern = /^[A-Za-z0-9]{1,12}$/;
const allowedQuery: ReadonlySet<string> = new Set(['asset', 'assetIssuer']);

type AssetFilter = { assetCode?: string; assetIssuer?: string };

/** Strict query parsing: unknown, repeated or malformed parameters are rejected. */
export function parseAssetFilter(query: Request['query']): AssetFilter | string {
  const keys = Object.keys(query);
  if (keys.some((key) => !allowedQuery.has(key))) return 'Unsupported query parameter.';
  const { asset, assetIssuer } = query;
  if (asset !== undefined && typeof asset !== 'string') return 'asset must be given once.';
  if (assetIssuer !== undefined && typeof assetIssuer !== 'string') {
    return 'assetIssuer must be given once.';
  }
  if (asset === undefined) {
    return assetIssuer === undefined ? {} : 'assetIssuer requires asset.';
  }
  const assetCode = asset.toUpperCase();
  if (!assetPattern.test(assetCode)) return 'asset must be 1 to 12 letters or digits.';
  if (assetCode === 'XLM') {
    return assetIssuer === undefined ? { assetCode } : 'assetIssuer must be omitted for XLM.';
  }
  if (assetIssuer === undefined || !StrKey.isValidEd25519PublicKey(assetIssuer)) {
    return 'assetIssuer must be a Stellar public key for a non-XLM asset.';
  }
  return { assetCode, assetIssuer };
}

function fail(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

const router = Router();

router.get('/api/batches/:id/reconciliation', noStore, async (request, response) => {
  const current = await authorize(request, response);
  if (!current) return;
  const batchId = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  if (typeof batchId !== 'string' || !batchIdPattern.test(batchId)) {
    fail(response, 400, 'Invalid batch id.');
    return;
  }
  const filter = parseAssetFilter(request.query);
  if (typeof filter === 'string') {
    fail(response, 400, filter);
    return;
  }

  const batchResult = await pool.query<{
    id: string;
    organization_wallet: string;
    network: Network;
    state: string;
  }>('SELECT id, organization_wallet, network, state FROM disbursement_batches WHERE id = $1', [
    batchId,
  ]);
  const batch = batchResult.rows[0];
  // Another organization's batch answers exactly like a missing one, so its existence is not
  // disclosed. Admins may read any batch.
  if (
    !batch ||
    (current.session.role !== 'admin' &&
      batch.organization_wallet !== current.session.activeOrganization)
  ) {
    fail(response, 404, 'Batch not found.');
    return;
  }

  const scope: ReconciliationScope = {
    batchId: batch.id,
    organizationWallet: batch.organization_wallet,
    network: batch.network,
    ...filter,
  };
  const assets = summarizeReconciliation(await loadReconciliationRows(pool, scope));
  response.json({
    batch: { id: batch.id, network: batch.network, state: batch.state },
    scope: { asset: filter.assetCode ?? null, assetIssuer: filter.assetIssuer ?? null },
    assets,
    basis: 'payment-verification',
    deliveryReported: false,
  });
});

export { router as reconciliationRouter };
