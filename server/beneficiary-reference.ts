// Pseudonymous beneficiary references (issue: beneficiary references).
//
// A beneficiary reference is a pseudonymous public identifier for a beneficiary
// wallet that accountability tools can cite without exposing raw identifiers.
// The reference is an HMAC digest of the beneficiary wallet scoped to one
// organization, so the same beneficiary receives a different reference in every
// organization and the reference cannot be reversed to the raw wallet without
// the pseudonym secret.
//
// beneficiary_wallet is stored OFF-CHAIN and PRIVATE. Only the pseudonymous
// `reference` is safe to expose publicly. No personal data is written to
// Stellar; this module writes only to the database. References are strictly
// separate from payment verification, delivery reporting, acknowledgement, and
// independent verification; creating or reading a reference never modifies
// aid_records, verification_results, or any verification/delivery state.
import { createHmac, randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import type { PoolClient, QueryResultRow } from 'pg';
import { resolvePseudonymSecret } from './pseudonym.js';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';

type Role = 'donor' | 'organization' | 'beneficiary' | 'admin';

type BeneficiaryReference = {
  id: string;
  organizationWallet: string;
  reference: string;
  createdAt: string;
};

type BeneficiaryReferenceRow = QueryResultRow & {
  id: string;
  organization_wallet: string;
  beneficiary_wallet: string;
  reference: string;
  created_at: Date;
};

const MAX_REFERENCE_LENGTH = 64;
const REFERENCE_PREFIX = 'ref-';
const pseudonymSecret = resolvePseudonymSecret();
const router = Router();

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 200 &&
    /^[\x20-\x7E]+$/.test(value)
  );
}

function validAddress(value: unknown): value is string {
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
}

function timestamp(value: Date | string | null): string | undefined {
  if (value === null) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.valueOf()) ? undefined : parsed.toISOString();
}

// Derive an irreversible, organization-scoped pseudonymous reference for a
// beneficiary wallet. The same beneficiary gets a different reference in every
// organization, and the reference cannot be reversed without the pseudonym
// secret.
function deriveReference(organizationWallet: string, beneficiaryWallet: string): string {
  const digest = createHmac('sha256', pseudonymSecret)
    .update('aidtrace-beneficiary-reference:')
    .update(organizationWallet)
    .update('|')
    .update(beneficiaryWallet)
    .digest('hex');
  return REFERENCE_PREFIX + digest.slice(0, MAX_REFERENCE_LENGTH - REFERENCE_PREFIX.length);
}

function mapReference(row: BeneficiaryReferenceRow): BeneficiaryReference {
  return {
    id: row.id,
    organizationWallet: row.organization_wallet,
    reference: row.reference,
    createdAt: timestamp(row.created_at)!,
  };
}

const referenceSelect = `
  SELECT id, organization_wallet, beneficiary_wallet, reference, created_at
  FROM beneficiary_references`;

async function organizationAccess(
  client: Pick<PoolClient, 'query'>,
  organizationWallet: string,
  actorAddress: string,
  role: Role,
): Promise<boolean> {
  const result = await client.query<{ wallet_address: string }>(
    `SELECT o.wallet_address
     FROM organizations o
     WHERE o.wallet_address = $1
       AND ($2 = 'admin'
            OR ($2 = 'organization' AND o.wallet_address = $3)
            OR EXISTS (
              SELECT 1 FROM organization_memberships m
              WHERE m.organization_wallet = o.wallet_address AND m.member_wallet = $3
            ))`,
    [organizationWallet, role, actorAddress],
  );
  return result.rowCount === 1;
}

async function writeAudit(
  client: PoolClient,
  action: string,
  summary: string,
  actor: string,
  referenceId?: string,
) {
  await client.query(
    `INSERT INTO audit_events (id, action, actor_wallet, subject_wallet, record_id, summary, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      randomBytes(16).toString('hex'),
      action,
      actor,
      null,
      referenceId ?? null,
      summary.slice(0, 1000),
      JSON.stringify({}),
    ],
  );
}

export function createBeneficiaryReferenceService(deps: { generateId?: () => string } = {}) {
  const generateId = deps.generateId ?? (() => randomBytes(16).toString('hex'));

  async function createOrGetReference(
    client: PoolClient,
    input: {
      organizationWallet: string;
      beneficiaryWallet: string;
    },
    actor: string,
  ): Promise<BeneficiaryReference> {
    const reference = deriveReference(input.organizationWallet, input.beneficiaryWallet);
    const existing = await client.query<BeneficiaryReferenceRow>(
      `${referenceSelect} WHERE organization_wallet = $1 AND reference = $2`,
      [input.organizationWallet, reference],
    );
    if (existing.rowCount === 1) {
      return mapReference(existing.rows[0]!);
    }
    const id = generateId();
    const inserted = await client.query<BeneficiaryReferenceRow>(
      `INSERT INTO beneficiary_references
         (id, organization_wallet, beneficiary_wallet, reference)
       VALUES ($1, $2, $3, $4)
       RETURNING id, organization_wallet, beneficiary_wallet, reference, created_at`,
      [id, input.organizationWallet, input.beneficiaryWallet, reference],
    );
    const result = mapReference(inserted.rows[0]!);
    await writeAudit(
      client,
      'beneficiary_reference_created',
      `Beneficiary reference created.`,
      actor,
      id,
    );
    return result;
  }

  async function getReference(
    client: PoolClient,
    reference: string,
  ): Promise<BeneficiaryReference | null> {
    const result = await client.query<BeneficiaryReferenceRow>(
      `${referenceSelect} WHERE reference = $1`,
      [reference],
    );
    return result.rowCount === 1 ? mapReference(result.rows[0]!) : null;
  }

  return { createOrGetReference, getReference };
}

function error(response: Response, status: number, message: string) {
  response.status(status).json({ error: message });
}

async function authorize(
  request: Request,
  response: Response,
  allowedRoles?: Role[],
  write = false,
) {
  const current = await getSession(request);
  if (!current) {
    error(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return null;
  }
  if (allowedRoles && !allowedRoles.includes(current.session.role)) {
    error(response, 403, 'Your wallet role is not permitted to perform this action.');
    return null;
  }
  if (
    write &&
    (!requireAllowedOrigin(request, response) ||
      !csrfMatches(request.body?.csrfToken, current.session.csrfTokenHash))
  ) {
    if (!response.headersSent) {
      error(response, 403, 'CSRF check failed. Refresh the app and retry.');
    }
    return null;
  }
  if (write && !(await rateLimit('write:' + current.session.address, 60, 60 * 1000))) {
    error(response, 429, 'Write rate limit reached. Retry in a minute.');
    return null;
  }
  return current;
}

router.post('/api/beneficiary-references', noStore, async (request, response) => {
  const current = await authorize(request, response, undefined, true);
  if (!current) return;
  const body = isObject(request.body) ? request.body : {};
  const beneficiaryWallet = body.beneficiaryWallet;
  const organizationWallet =
    body.organizationWallet ??
    current.session.activeOrganization ??
    (current.session.role === 'admin' ? current.session.address : null);
  if (!validAddress(beneficiaryWallet)) {
    error(response, 400, 'Provide a valid Stellar beneficiary wallet.');
    return;
  }
  if (!organizationWallet || !validAddress(organizationWallet)) {
    error(response, 403, 'No active organization selected.');
    return;
  }
  try {
    const result = await withTransaction(async (client) => {
      if (
        !(await organizationAccess(
          client,
          organizationWallet,
          current.session.address,
          current.session.role,
        ))
      ) {
        throw new Error('You are not a member of that organization.');
      }
      const service = createBeneficiaryReferenceService();
      return service.createOrGetReference(
        client,
        {
          organizationWallet,
          beneficiaryWallet,
        },
        current.session.address,
      );
    });
    response.status(201).json({ reference: result.reference, createdAt: result.createdAt });
  } catch (writeError) {
    if (writeError instanceof Error) {
      const message = writeError.message;
      if (message === 'You are not a member of that organization.') {
        error(response, 403, message);
        return;
      }
    }
    throw writeError;
  }
});

router.get('/api/beneficiary-references/:reference', noStore, async (request, response) => {
  const current = await authorize(request, response);
  if (!current) return;
  const reference = Array.isArray(request.params.reference)
    ? request.params.reference[0]
    : request.params.reference;
  if (!validId(reference)) {
    error(response, 404, 'Beneficiary reference was not found.');
    return;
  }
  try {
    const result = await withTransaction(async (client) => {
      const service = createBeneficiaryReferenceService();
      const found = await service.getReference(client, reference);
      if (!found) throw new Error('Beneficiary reference was not found.');
      // The response is redacted: only the public reference and creation time
      // are returned; the private beneficiary wallet is never exposed.
      return { reference: found.reference, createdAt: found.createdAt };
    });
    response.json(result);
  } catch (errorValue) {
    if (
      errorValue instanceof Error &&
      errorValue.message === 'Beneficiary reference was not found.'
    ) {
      error(response, 404, errorValue.message);
      return;
    }
    throw errorValue;
  }
});

export { router as beneficiaryReferenceRouter };
