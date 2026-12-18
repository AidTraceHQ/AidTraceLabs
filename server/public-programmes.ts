import { Router, type Request, type Response } from 'express';
import { pool } from './db.js';
import { noStore } from './http-security.js';
import { publicReadIpRateLimit } from './rate-limits.js';
import { retryReadOnlyDatabase } from './database-errors.js';

type Queryable = Pick<typeof pool, 'query'>;

type PublicMoneySent = {
  network: string;
  asset: string;
  assetIssuer: string | null;
  amount: string;
  paymentCount: number;
};

export type PublicProgramme = {
  id: string;
  name: string;
  organizationName: string;
  summary: string;
  publishedAt: string | null;
  moneySent: PublicMoneySent[];
  aidDelivered: null;
};

type ProgrammeRow = {
  id: string;
  name: string;
  organization_name: string;
  public_summary: string;
  is_public: boolean;
  published_at: Date | string | null;
};

type MoneySentRow = {
  network: string;
  asset_code: string;
  asset_issuer: string | null;
  amount: string;
  payment_count: string | number;
};

export const PUBLIC_PROGRAMME_FIELDS = [
  'id',
  'name',
  'organizationName',
  'summary',
  'publishedAt',
  'moneySent',
  'aidDelivered',
] as const;

export const PUBLIC_MONEY_SENT_FIELDS = [
  'network',
  'asset',
  'assetIssuer',
  'amount',
  'paymentCount',
] as const;

// Approved programme fields only. Beneficiary IDs, evidence keys, internal notes,
// and any funding/milestone/review record identifiers are never serialized here.
export function projectPublicProgramme(
  row: ProgrammeRow,
  moneySentRows: readonly MoneySentRow[],
): PublicProgramme {
  return {
    id: row.id,
    name: row.name,
    organizationName: row.organization_name,
    summary: row.public_summary,
    publishedAt: row.published_at ? new Date(row.published_at).toISOString() : null,
    moneySent: moneySentRows.map((entry) => ({
      network: entry.network,
      asset: entry.asset_code,
      assetIssuer: entry.asset_issuer,
      amount: entry.amount,
      paymentCount: Number(entry.payment_count),
    })),
    // Money sent is tracked from verified payments; aid delivered is a separate measure
    // and is not inferred from payment movement.
    aidDelivered: null,
  };
}

function programmeId(request: Request): string | null {
  const raw = Array.isArray(request.params.id) ? request.params.id[0] : request.params.id;
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 200 ? raw : null;
}

function notFound(response: Response) {
  response.status(404).json({ error: 'Programme not found.' });
}

const programmeSql = `
  SELECT p.id, p.name, p.public_summary, p.is_public, p.published_at,
         o.display_name AS organization_name
  FROM programmes p
  JOIN organizations o ON o.wallet_address = p.organization_wallet
  WHERE p.id = $1
`;

const moneySentSql = `
  SELECT r.network, r.asset_code, r.asset_issuer,
         (SUM(r.amount_stroops)::numeric / 10000000)::text AS amount,
         COUNT(*)::int AS payment_count
  FROM disbursement_batch_records link
  JOIN disbursement_batches b
    ON b.id = link.batch_id
   AND b.organization_wallet = link.organization_wallet
   AND b.network = link.network
  JOIN aid_records r
    ON r.id = link.aid_record_id
   AND r.organization_wallet = link.organization_wallet
   AND r.network = link.network
  JOIN programmes p ON p.id = b.programme_id AND p.organization_wallet = b.organization_wallet
  WHERE b.programme_id = $1
    AND p.is_public = TRUE
    AND b.state <> 'cancelled'
    AND r.status = 'verified'
    AND r.voided_at IS NULL
  GROUP BY r.network, r.asset_code, r.asset_issuer
  ORDER BY r.network, r.asset_code, r.asset_issuer NULLS FIRST
`;

export function createPublicProgrammesRouter(db: Queryable = pool) {
  const router = Router();

  router.get('/api/public/programmes/:id', noStore, publicReadIpRateLimit, (request, response) =>
    retryReadOnlyDatabase('/api/public/programmes/:id', async () => {
      const id = programmeId(request);
      if (!id) {
        notFound(response);
        return;
      }
      const result = await db.query<ProgrammeRow>(programmeSql, [id]);
      const row = result.rows[0];
      if (!row || !row.is_public) {
        // Private and missing programmes look the same to the public.
        notFound(response);
        return;
      }
      const moneySent = await db.query<MoneySentRow>(moneySentSql, [id]);
      response.json({ programme: projectPublicProgramme(row, moneySent.rows) });
    }),
  );

  return router;
}

export const publicProgrammesRouter = createPublicProgrammesRouter();
