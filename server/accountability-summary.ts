// Accountability summary (issue: four-state summary).
//
// Exposes four named accountability states separately, never summed into a
// cumulative "aid delivered" total:
//   - paymentVerified   : aid records whose payment verification status is 'verified'
//   - deliveryReported  : aid records with a delivery report on file
//   - acknowledged      : aid records with a delivery acknowledgement on file
//   - independentlyVerified: programmes with an active independent reviewer assignment
//
// Delivery reports and acknowledgements are tracked in their own tables
// (migration 032), independent of payment verification (aid_records.status /
// verification_results) and independent verification (auditor assignments).
// This module only reads; it never writes to aid_records, verification_results,
// delivery_reports, delivery_acknowledgements, or auditor_assignments.
import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import type { PoolClient, QueryResultRow } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';

type Role = 'donor' | 'organization' | 'beneficiary' | 'admin';

type AccountabilitySummary = {
  paymentVerified: number;
  deliveryReported: number;
  acknowledged: number;
  independentlyVerified: number;
};

type SummaryRow = QueryResultRow & { count: string };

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
  recordId?: string,
) {
  await client.query(
    `INSERT INTO audit_events (id, action, actor_wallet, subject_wallet, record_id, summary, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      randomBytes(16).toString('hex'),
      action,
      actor,
      null,
      recordId ?? null,
      summary.slice(0, 1000),
      JSON.stringify({}),
    ],
  );
}

function createAccountabilityService(deps: { generateId?: () => string } = {}) {
  const generateId = deps.generateId ?? (() => randomBytes(16).toString('hex'));

  async function reportDelivery(
    client: PoolClient,
    input: { aidRecordId: string; metadata?: Record<string, unknown> },
    actor: string,
  ) {
    const record = await client.query<{ id: string; organization_wallet: string }>(
      `SELECT id, organization_wallet FROM aid_records WHERE id = $1`,
      [input.aidRecordId],
    );
    if (record.rowCount !== 1) throw new Error('Record was not found.');
    const aidRecord = record.rows[0]!;
    const id = generateId();
    const inserted = await client.query<QueryResultRow & { id: string }>(
      `INSERT INTO delivery_reports
         (id, aid_record_id, organization_wallet, reported_by, metadata_json)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING id`,
      [
        id,
        input.aidRecordId,
        aidRecord.organization_wallet,
        actor,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    await writeAudit(
      client,
      'delivery_reported',
      `Delivery reported for aid record ${input.aidRecordId}.`,
      actor,
      input.aidRecordId,
    );
    return {
      id: inserted.rows[0]!.id,
      aidRecordId: input.aidRecordId,
      organizationWallet: aidRecord.organization_wallet,
    };
  }

  async function acknowledgeDelivery(
    client: PoolClient,
    input: { aidRecordId: string; metadata?: Record<string, unknown> },
    actor: string,
  ) {
    const record = await client.query<{ id: string; organization_wallet: string }>(
      `SELECT id, organization_wallet FROM aid_records WHERE id = $1`,
      [input.aidRecordId],
    );
    if (record.rowCount !== 1) throw new Error('Record was not found.');
    const aidRecord = record.rows[0]!;
    const id = generateId();
    const inserted = await client.query<QueryResultRow & { id: string }>(
      `INSERT INTO delivery_acknowledgements
         (id, aid_record_id, organization_wallet, acknowledged_by, metadata_json)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING id`,
      [
        id,
        input.aidRecordId,
        aidRecord.organization_wallet,
        actor,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    await writeAudit(
      client,
      'delivery_acknowledged',
      `Delivery acknowledged for aid record ${input.aidRecordId}.`,
      actor,
      input.aidRecordId,
    );
    return {
      id: inserted.rows[0]!.id,
      aidRecordId: input.aidRecordId,
      organizationWallet: aidRecord.organization_wallet,
    };
  }

  async function getSummary(
    client: PoolClient,
    organizationWallet: string,
  ): Promise<AccountabilitySummary> {
    // Payment verified: distinct aid records with status 'verified' for the org.
    const paymentResult = await client.query<SummaryRow>(
      `SELECT COUNT(DISTINCT aid_records.id)::text AS count
       FROM aid_records
       WHERE aid_records.organization_wallet = $1
         AND aid_records.status = 'verified'`,
      [organizationWallet],
    );
    const paymentVerified = Number(paymentResult.rows[0]!.count);

    // Delivery reported: distinct aid records with a delivery report for the org.
    const deliveryResult = await client.query<SummaryRow>(
      `SELECT COUNT(DISTINCT delivery_reports.aid_record_id)::text AS count
       FROM delivery_reports
       WHERE delivery_reports.organization_wallet = $1`,
      [organizationWallet],
    );
    const deliveryReported = Number(deliveryResult.rows[0]!.count);

    // Acknowledged: distinct aid records with a delivery acknowledgement for the org.
    const acknowledgedResult = await client.query<SummaryRow>(
      `SELECT COUNT(DISTINCT delivery_acknowledgements.aid_record_id)::text AS count
       FROM delivery_acknowledgements
       WHERE delivery_acknowledgements.organization_wallet = $1`,
      [organizationWallet],
    );
    const acknowledged = Number(acknowledgedResult.rows[0]!.count);

    // Independently verified: distinct programmes with an active (latest version)
    // auditor assignment for the org.
    const independentResult = await client.query<SummaryRow>(
      `SELECT COUNT(DISTINCT aa.programme_id)::text AS count
       FROM auditor_assignments aa
       JOIN auditor_assignment_versions av ON av.assignment_id = aa.id
       WHERE aa.organization_wallet = $1
         AND av.state = 'active'
         AND av.version = (
           SELECT MAX(av2.version)
           FROM auditor_assignment_versions av2
           WHERE av2.assignment_id = aa.id
         )`,
      [organizationWallet],
    );
    const independentlyVerified = Number(independentResult.rows[0]!.count);

    return { paymentVerified, deliveryReported, acknowledged, independentlyVerified };
  }

  return { reportDelivery, acknowledgeDelivery, getSummary };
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

router.post('/api/accountability/delivery-reports', noStore, async (request, response) => {
  const current = await authorize(request, response, undefined, true);
  if (!current) return;
  const body = isObject(request.body) ? request.body : {};
  const aidRecordId = body.aidRecordId;
  const parsedMetadata = parseMetadata(body.metadata);
  if (!validId(aidRecordId) || !parsedMetadata.ok) {
    error(response, 400, 'Provide a valid aidRecordId and optional object metadata.');
    return;
  }
  try {
    const result = await withTransaction(async (client) => {
      const service = createAccountabilityService();
      const aidRecord = await client.query<{ id: string; organization_wallet: string }>(
        `SELECT id, organization_wallet FROM aid_records WHERE id = $1`,
        [aidRecordId],
      );
      if (aidRecord.rowCount !== 1) throw new Error('Record was not found.');
      const organizationWallet = aidRecord.rows[0]!.organization_wallet;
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
      return service.reportDelivery(
        client,
        {
          aidRecordId,
          metadata: parsedMetadata.metadata,
        },
        current.session.address,
      );
    });
    response.status(201).json({
      id: result.id,
      aidRecordId: result.aidRecordId,
      organizationWallet: result.organizationWallet,
    });
  } catch (writeError) {
    if (writeError instanceof Error) {
      const message = writeError.message;
      if (message === 'Record was not found.') {
        error(response, 404, message);
        return;
      }
      if (message === 'You are not a member of that organization.') {
        error(response, 403, message);
        return;
      }
    }
    throw writeError;
  }
});

router.post('/api/accountability/delivery-acknowledgements', noStore, async (request, response) => {
  const current = await authorize(request, response, undefined, true);
  if (!current) return;
  const body = isObject(request.body) ? request.body : {};
  const aidRecordId = body.aidRecordId;
  const parsedMetadata = parseMetadata(body.metadata);
  if (!validId(aidRecordId) || !parsedMetadata.ok) {
    error(response, 400, 'Provide a valid aidRecordId and optional object metadata.');
    return;
  }
  try {
    const result = await withTransaction(async (client) => {
      const service = createAccountabilityService();
      const aidRecord = await client.query<{ id: string; organization_wallet: string }>(
        `SELECT id, organization_wallet FROM aid_records WHERE id = $1`,
        [aidRecordId],
      );
      if (aidRecord.rowCount !== 1) throw new Error('Record was not found.');
      const organizationWallet = aidRecord.rows[0]!.organization_wallet;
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
      return service.acknowledgeDelivery(
        client,
        {
          aidRecordId,
          metadata: parsedMetadata.metadata,
        },
        current.session.address,
      );
    });
    response.status(201).json({
      id: result.id,
      aidRecordId: result.aidRecordId,
      organizationWallet: result.organizationWallet,
    });
  } catch (writeError) {
    if (writeError instanceof Error) {
      const message = writeError.message;
      if (message === 'Record was not found.') {
        error(response, 404, message);
        return;
      }
      if (message === 'You are not a member of that organization.') {
        error(response, 403, message);
        return;
      }
    }
    throw writeError;
  }
});

router.get('/api/accountability/summary', noStore, async (request, response) => {
  const current = await authorize(request, response);
  if (!current) return;
  const body = isObject(request.body) ? request.body : {};
  const organizationWallet =
    body.organizationWallet ??
    current.session.activeOrganization ??
    (current.session.role === 'admin' ? current.session.address : null);
  if (!organizationWallet || !validAddress(organizationWallet)) {
    error(response, 403, 'No active organization selected.');
    return;
  }
  try {
    const summary = await withTransaction(async (client) => {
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
      const service = createAccountabilityService();
      return service.getSummary(client, organizationWallet);
    });
    response.json(summary);
  } catch (errorValue) {
    if (
      errorValue instanceof Error &&
      errorValue.message === 'You are not a member of that organization.'
    ) {
      error(response, 403, errorValue.message);
      return;
    }
    throw errorValue;
  }
});

function parseMetadata(
  value: unknown,
): { ok: true; metadata: Record<string, unknown> } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, metadata: {} };
  if (isObject(value)) return { ok: true, metadata: value };
  return { ok: false };
}

export { router as accountabilitySummaryRouter, createAccountabilityService };
