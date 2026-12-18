import type { Pool, PoolClient } from 'pg';
import type { ReferenceClaimCheck } from './stellar-verification.js';

type Queryable = Pick<Pool | PoolClient, 'query'>;

/**
 * Builds the duplicate-reference lookup the verifier requires for one record.
 *
 * It asks only whether another active (non-voided) record holds the same network and
 * transaction hash, and returns a boolean: the other record's id, organization and details are
 * never selected, so they cannot leak into a result or response. Equal hashes on different
 * networks are different references and never count as duplicates.
 */
export function referenceClaimedElsewhere(
  database: Queryable,
  recordId: string,
): ReferenceClaimCheck {
  return async ({ network, txHash }) => {
    const result = await database.query(
      `SELECT 1 FROM aid_records
       WHERE network = $1 AND tx_hash = $2 AND id <> $3 AND voided_at IS NULL
       LIMIT 1`,
      [network, txHash.toLowerCase(), recordId],
    );
    return (result.rowCount ?? 0) > 0;
  };
}
