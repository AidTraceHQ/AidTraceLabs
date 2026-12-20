import { createHash, randomBytes } from 'node:crypto';
import express, { Router, type Request, type Response } from 'express';
import type { PoolClient } from 'pg';
import { csrfMatches, getSession, rateLimit } from './auth.js';
import { pool, withTransaction } from './db.js';
import { noStore, requireAllowedOrigin } from './http-security.js';
import { stroopsToAmount, validateRecord } from './records.js';

export const MAX_PAYMENT_IMPORT_ROWS = 200;
export const MAX_PAYMENT_IMPORT_BYTES = 64 * 1024;
export const PAYMENT_IMPORT_REQUIRED_COLUMNS = [
  'recipient',
  'recipientAddress',
  'purpose',
  'amount',
  'asset',
  'network',
  'date',
] as const;
export const PAYMENT_IMPORT_OPTIONAL_COLUMNS = [
  'assetIssuer',
  'txHash',
  'note',
  'recipientConsent',
] as const;

type ImportRecordInput = NonNullable<ReturnType<typeof validateRecord>>;
type ImportRecordOutput = {
  recipient: string;
  recipientAddress: string;
  purpose: string;
  amount: string;
  asset: string;
  assetIssuer: string;
  network: 'testnet' | 'mainnet';
  txHash: string;
  date: string;
  note: string;
  recipientConsent: boolean;
};
type PreviewRow = {
  rowNumber: number;
  valid: boolean;
  errors: string[];
  record?: ImportRecordOutput;
};
export type PaymentImportPreview = {
  valid: boolean;
  rowCount: number;
  validRowCount: number;
  invalidRowCount: number;
  rows: PreviewRow[];
  errors: Array<{ rowNumber: number; message: string }>;
};

type PaymentImportRecord = {
  id: string;
  recipient: string;
  recipientAddress: string;
  purpose: string;
  amount: string;
  asset: string;
  assetIssuer: string;
  network: 'testnet' | 'mainnet';
  txHash: string;
  date: string;
  note: string;
  organization: string;
  status: 'unverified';
  createdBy: string;
  recipientConsent: boolean;
  version: number;
};
type PaymentImportResult = {
  import: {
    id: string;
    organizationWallet: string;
    idempotencyKey: string;
    rowCount: number;
    recordIds: string[];
    createdBy: string;
    createdAt: string;
  };
  records: PaymentImportRecord[];
};

type PaymentImportRow = {
  id: string;
  organization_wallet: string;
  idempotency_key: string;
  request_hash: string;
  row_count: number;
  record_ids_json: unknown;
  result_json: unknown;
  created_by: string;
  created_at: Date | string;
};

type ActiveSession = NonNullable<Awaited<ReturnType<typeof getSession>>>['session'];

class PaymentImportRequestError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'PaymentImportRequestError';
    this.status = status;
  }
}

const forbiddenRoleMessage = 'Your wallet role is not permitted to perform this action.';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function error(response: Response, status: number, message: string, extra = {}) {
  response.status(status).json({ error: message, ...extra });
}

function canonicalColumn(value: string): string | null {
  const normalized = value
    .replace(/^\uFEFF/, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
  switch (normalized) {
    case 'recipient':
      return 'recipient';
    case 'recipientaddress':
      return 'recipientAddress';
    case 'purpose':
      return 'purpose';
    case 'amount':
      return 'amount';
    case 'asset':
      return 'asset';
    case 'assetissuer':
      return 'assetIssuer';
    case 'network':
      return 'network';
    case 'txhash':
      return 'txHash';
    case 'date':
      return 'date';
    case 'note':
      return 'note';
    case 'recipientconsent':
      return 'recipientConsent';
    case 'organization':
      return 'organization';
    case 'status':
      return 'status';
    default:
      return null;
  }
}

export function parseCsvRows(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let index = 0; index < csv.length; index += 1) {
    const char = csv[index]!;
    if (inQuotes) {
      if (char === '"') {
        if (csv[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field.length === 0) {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && csv[index + 1] === '\n') index += 1;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }

  if (inQuotes) throw new PaymentImportRequestError(400, 'CSV has an unclosed quoted field.');
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((values) => values.some((value) => value.trim() !== ''));
}

function parseBooleanCell(value: string): { value: boolean; valid: boolean } {
  const normalized = value.trim().toLowerCase();
  if (normalized === '' || normalized === 'false' || normalized === '0') {
    return { value: false, valid: true };
  }
  if (normalized === 'true' || normalized === '1') return { value: true, valid: true };
  return { value: false, valid: false };
}

function toPublicRecord(input: ImportRecordInput): ImportRecordOutput {
  return {
    recipient: input.recipient,
    recipientAddress: input.recipientAddress,
    purpose: input.purpose,
    amount: stroopsToAmount(input.amountStroops),
    asset: input.asset,
    assetIssuer: input.assetIssuer ?? '',
    network: input.network,
    txHash: input.txHash ?? '',
    date: input.date,
    note: input.note,
    recipientConsent: input.recipientConsent,
  };
}

function summarizePreview(rows: PreviewRow[]): PaymentImportPreview {
  const errors = rows.flatMap((row) =>
    row.errors.map((message) => ({ rowNumber: row.rowNumber, message })),
  );
  const validRowCount = rows.filter((row) => row.valid).length;
  return {
    valid: rows.length > 0 && validRowCount === rows.length,
    rowCount: rows.length,
    validRowCount,
    invalidRowCount: rows.length - validRowCount,
    rows,
    errors,
  };
}

async function analyzePaymentImportCsv(
  organizationWallet: string,
  csv: string,
  { checkExistingRecords = true }: { checkExistingRecords?: boolean } = {},
): Promise<{ preview: PaymentImportPreview; inputs: ImportRecordInput[] }> {
  if (Buffer.byteLength(csv, 'utf8') > MAX_PAYMENT_IMPORT_BYTES) {
    throw new PaymentImportRequestError(413, 'CSV file exceeds the 64 KB limit.');
  }
  const rawRows = parseCsvRows(csv);
  if (rawRows.length === 0) throw new PaymentImportRequestError(400, 'CSV is empty.');

  const headerRow = rawRows[0]!;
  const headerIndex = new Map<string, number>();
  for (let index = 0; index < headerRow.length; index += 1) {
    const rawHeader = headerRow[index]!.trim();
    if (!rawHeader)
      throw new PaymentImportRequestError(400, 'CSV header contains an empty column.');
    const canonical = canonicalColumn(rawHeader);
    if (!canonical) {
      throw new PaymentImportRequestError(400, 'Unexpected CSV column: ' + rawHeader + '.');
    }
    if (headerIndex.has(canonical)) {
      throw new PaymentImportRequestError(400, 'Duplicate CSV column: ' + rawHeader + '.');
    }
    headerIndex.set(canonical, index);
  }
  const missingRequired = PAYMENT_IMPORT_REQUIRED_COLUMNS.filter(
    (column) => !headerIndex.has(column),
  );
  if (missingRequired.length > 0) {
    throw new PaymentImportRequestError(
      400,
      'Missing required CSV column(s): ' + missingRequired.join(', ') + '.',
    );
  }

  const dataRows = rawRows.slice(1);
  if (dataRows.length === 0) throw new PaymentImportRequestError(400, 'CSV has no data rows.');
  if (dataRows.length > MAX_PAYMENT_IMPORT_ROWS) {
    throw new PaymentImportRequestError(
      400,
      'CSV contains more than ' + MAX_PAYMENT_IMPORT_ROWS + ' data rows.',
    );
  }

  const cell = (row: string[], column: string) => {
    const index = headerIndex.get(column);
    return index === undefined ? '' : (row[index] ?? '');
  };

  const rowInputs: Array<ImportRecordInput | null> = [];
  const previewRows: PreviewRow[] = [];
  const seenReferences = new Map<string, number>();

  for (let index = 0; index < dataRows.length; index += 1) {
    const row = dataRows[index]!;
    const rowNumber = index + 2;
    const messages: string[] = [];
    if (row.length !== headerRow.length) {
      messages.push('Row has ' + row.length + ' columns; expected ' + headerRow.length + '.');
    }
    const consent = parseBooleanCell(cell(row, 'recipientConsent'));
    if (!consent.valid) messages.push('recipientConsent must be true or false.');

    const rawInput = {
      recipient: cell(row, 'recipient'),
      recipientAddress: cell(row, 'recipientAddress'),
      purpose: cell(row, 'purpose'),
      amount: cell(row, 'amount'),
      asset: cell(row, 'asset'),
      assetIssuer: cell(row, 'assetIssuer'),
      network: cell(row, 'network'),
      txHash: cell(row, 'txHash'),
      date: cell(row, 'date'),
      note: cell(row, 'note'),
      recipientConsent: consent.value,
    };
    const validated = validateRecord(rawInput);
    if (!validated) {
      messages.push(
        'Invalid record. Check address, positive amount, asset, network, date and transaction hash.',
      );
    }

    const reference = rawInput.txHash.trim().toLowerCase();
    if (
      (rawInput.network === 'testnet' || rawInput.network === 'mainnet') &&
      /^[0-9a-f]{64}$/.test(reference)
    ) {
      const key = rawInput.network + ':' + reference;
      const firstRow = seenReferences.get(key);
      if (firstRow) {
        messages.push(
          'Duplicate network/reference row in CSV (same network and transaction hash as row ' +
            firstRow +
            ').',
        );
      } else {
        seenReferences.set(key, rowNumber);
      }
    }

    rowInputs.push(validated);
    previewRows.push({
      rowNumber,
      valid: messages.length === 0 && validated !== null,
      errors: messages,
      ...(validated ? { record: toPublicRecord(validated) } : {}),
    });
  }

  const hashes = [
    ...new Set(
      rowInputs
        .map((input) => input?.txHash)
        .filter((hash): hash is string => typeof hash === 'string' && hash.length > 0),
    ),
  ];
  if (checkExistingRecords && hashes.length > 0) {
    const existing = await pool.query<{ network: string; tx_hash: string }>(
      `SELECT network, tx_hash
       FROM aid_records
       WHERE organization_wallet = $1 AND tx_hash = ANY($2::text[])`,
      [organizationWallet, hashes],
    );
    const existingPairs = new Set(
      existing.rows.map((row) => row.network + ':' + row.tx_hash.toLowerCase()),
    );
    for (let index = 0; index < previewRows.length; index += 1) {
      const input = rowInputs[index];
      const previewRow = previewRows[index]!;
      if (input?.txHash && existingPairs.has(input.network + ':' + input.txHash)) {
        previewRow.errors.push('A record already exists for this network and transaction hash.');
        previewRow.valid = false;
      }
    }
  }

  const preview = summarizePreview(previewRows);
  return {
    preview,
    inputs: preview.valid ? (rowInputs as ImportRecordInput[]) : [],
  };
}

function normalizeCommitRow(value: unknown): ImportRecordInput | null {
  if (!isObject(value)) return null;
  return validateRecord({
    recipient: value.recipient,
    recipientAddress: value.recipientAddress,
    purpose: value.purpose,
    amount: value.amount,
    asset: value.asset,
    assetIssuer: value.assetIssuer ?? '',
    network: value.network,
    txHash: value.txHash ?? '',
    date: value.date,
    note: value.note ?? '',
    recipientConsent: value.recipientConsent ?? false,
  });
}

function normalizeCommitRows(rawRows: unknown[]): {
  inputs: ImportRecordInput[];
  errors: string[];
} {
  const errors: string[] = [];
  const inputs: ImportRecordInput[] = [];
  if (rawRows.length === 0) errors.push('No rows to import.');
  if (rawRows.length > MAX_PAYMENT_IMPORT_ROWS) {
    errors.push('Import contains more than ' + MAX_PAYMENT_IMPORT_ROWS + ' rows.');
  }
  for (let index = 0; index < rawRows.length; index += 1) {
    const entry = rawRows[index];
    const rowNumber = index + 1;
    if (
      isObject(entry) &&
      (entry.valid === false || (Array.isArray(entry.errors) && entry.errors.length > 0))
    ) {
      errors.push('Row ' + rowNumber + ' came from an invalid preview.');
      continue;
    }
    const candidate = isObject(entry) && isObject(entry.record) ? entry.record : entry;
    const input = normalizeCommitRow(candidate);
    if (!input) {
      errors.push(
        'Row ' +
          rowNumber +
          ' is invalid. Check address, positive amount, asset, network, date and transaction hash.',
      );
      continue;
    }
    inputs.push(input);
  }

  const seen = new Map<string, number>();
  inputs.forEach((input, index) => {
    if (!input.txHash) return;
    const key = input.network + ':' + input.txHash;
    const firstIndex = seen.get(key);
    if (firstIndex !== undefined) {
      errors.push(
        'Row ' +
          (index + 1) +
          ' duplicates row ' +
          (firstIndex + 1) +
          ' on network and transaction hash.',
      );
    } else {
      seen.set(key, index);
    }
  });
  return { inputs, errors };
}

function readPreviewCsv(body: unknown): string | null {
  if (typeof body === 'string') return body;
  if (!isObject(body)) return null;
  for (const field of ['csv', 'content', 'csvContent', 'file'] as const) {
    if (typeof body[field] === 'string') return body[field];
  }
  return null;
}

function readCommitSource(body: unknown): { csv: string } | { rows: unknown[] } | null {
  if (typeof body === 'string') return { csv: body };
  if (!isObject(body)) return null;
  for (const field of ['csv', 'content', 'csvContent', 'file'] as const) {
    if (typeof body[field] === 'string') return { csv: body[field] };
  }
  if (Array.isArray(body.rows)) return { rows: body.rows };
  if (Array.isArray(body.records)) return { rows: body.records };
  if (isObject(body.preview) && Array.isArray(body.preview.rows)) {
    return { rows: body.preview.rows };
  }
  return null;
}

function readRetryKey(request: Request): string {
  const body = request.body;
  const fromBody = isObject(body) ? (body.retryKey ?? body.idempotencyKey) : undefined;
  const candidate =
    fromBody ?? request.header('idempotency-key') ?? request.header('x-idempotency-key') ?? '';
  return typeof candidate === 'string' ? candidate.trim() : '';
}

function requestHash(inputs: ImportRecordInput[]): string {
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}

function parseStoredJson(value: unknown): PaymentImportResult | null {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return isObject(parsed) ? (parsed as PaymentImportResult) : null;
    } catch {
      return null;
    }
  }
  return isObject(value) ? (value as PaymentImportResult) : null;
}

function uniqueViolation(errorValue: unknown): boolean {
  return isObject(errorValue) && errorValue.code === '23505';
}

async function ensureOrganization(client: PoolClient, address: string) {
  const normalizedName = 'wallet-' + address.toLowerCase();
  await client.query(
    `INSERT INTO organizations (wallet_address, display_name, normalized_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (wallet_address) DO NOTHING`,
    [address, 'Organization ' + address.slice(-4), normalizedName],
  );
}

async function writeImportAudit(
  client: PoolClient,
  action: string,
  summary: string,
  actor: string,
  recordId: string | undefined,
  subject: string | undefined,
  metadata: Record<string, unknown>,
) {
  await client.query(
    `INSERT INTO audit_events (id, action, actor_wallet, subject_wallet, record_id, summary, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      randomBytes(16).toString('hex'),
      action,
      actor,
      subject || null,
      recordId || null,
      summary.slice(0, 1000),
      JSON.stringify(metadata),
    ],
  );
}

async function authorizeImport(
  request: Request,
  response: Response,
): Promise<ActiveSession | null> {
  const current = await getSession(request);
  if (!current) {
    error(response, 401, 'Session expired. Reconnect Freighter to continue.');
    return null;
  }
  if (!requireAllowedOrigin(request, response)) return null;
  const csrfCandidate =
    isObject(request.body) && typeof request.body.csrfToken === 'string'
      ? request.body.csrfToken
      : request.header('x-csrf-token');
  if (!csrfMatches(csrfCandidate, current.session.csrfTokenHash)) {
    if (!response.headersSent) {
      error(response, 403, 'CSRF check failed. Refresh the app and retry.');
    }
    return null;
  }
  if (!(await rateLimit('write:' + current.session.address, 60, 60 * 1000))) {
    error(response, 429, 'Write rate limit reached. Retry in a minute.');
    return null;
  }
  return current.session;
}

function activeOrganization(session: ActiveSession): string | null {
  return session.activeOrganization ?? (session.role === 'admin' ? session.address : null);
}

const router = Router();
const bodyLimit = MAX_PAYMENT_IMPORT_BYTES + 8 * 1024;
const importBodyParsers = [
  express.json({ limit: bodyLimit }),
  express.text({ type: ['text/csv', 'text/plain'], limit: bodyLimit }),
];

const previewPaths = [
  '/api/payment-imports/preview',
  '/api/records/import/preview',
  '/api/payments/import/preview',
];
const commitPaths = [
  '/api/payment-imports/commit',
  '/api/records/import/commit',
  '/api/payments/import/commit',
];

router.post(previewPaths, noStore, ...importBodyParsers, async (request, response) => {
  const session = await authorizeImport(request, response);
  if (!session) return;
  const organizationWallet = activeOrganization(session);
  if (!organizationWallet) {
    error(response, 403, forbiddenRoleMessage);
    return;
  }
  if (
    isObject(request.body) &&
    typeof request.body.organizationWallet === 'string' &&
    request.body.organizationWallet !== organizationWallet
  ) {
    error(response, 403, 'You can only import records for your active organization.');
    return;
  }
  const csv = readPreviewCsv(request.body);
  if (csv === null) {
    error(response, 400, 'Provide a CSV body or a JSON body with a csv string.');
    return;
  }
  try {
    const { preview } = await analyzePaymentImportCsv(organizationWallet, csv);
    response.json(preview);
  } catch (parseError) {
    if (parseError instanceof PaymentImportRequestError) {
      error(response, parseError.status, parseError.message);
      return;
    }
    throw parseError;
  }
});

router.post(commitPaths, noStore, ...importBodyParsers, async (request, response) => {
  const session = await authorizeImport(request, response);
  if (!session) return;
  const organizationWallet = activeOrganization(session);
  if (!organizationWallet) {
    error(response, 403, forbiddenRoleMessage);
    return;
  }
  if (
    isObject(request.body) &&
    typeof request.body.organizationWallet === 'string' &&
    request.body.organizationWallet !== organizationWallet
  ) {
    error(response, 403, 'You can only import records for your active organization.');
    return;
  }

  const retryKey = readRetryKey(request);
  if (!retryKey || retryKey.length > 200) {
    error(response, 400, 'A retry key is required (retryKey, idempotencyKey, or Idempotency-Key).');
    return;
  }

  const source = readCommitSource(request.body);
  if (!source) {
    error(response, 400, 'Provide a CSV, previewed rows, or a preview with rows to commit.');
    return;
  }

  let inputs: ImportRecordInput[] = [];
  if ('csv' in source) {
    try {
      // Rows that already exist are rejected inside the transaction, after the retry-key
      // lookup; checking them here would turn a same-key retry into a 400 instead of a replay.
      const { preview, inputs: csvInputs } = await analyzePaymentImportCsv(
        organizationWallet,
        source.csv,
        { checkExistingRecords: false },
      );
      if (!preview.valid) {
        error(response, 400, 'Import contains invalid rows.', { errors: preview.errors });
        return;
      }
      inputs = csvInputs;
    } catch (parseError) {
      if (parseError instanceof PaymentImportRequestError) {
        error(response, parseError.status, parseError.message);
        return;
      }
      throw parseError;
    }
  } else {
    const normalized = normalizeCommitRows(source.rows);
    if (normalized.errors.length > 0) {
      error(response, 400, 'Import contains invalid rows.', { errors: normalized.errors });
      return;
    }
    inputs = normalized.inputs;
  }

  const payloadHash = requestHash(inputs);
  const importId = randomBytes(16).toString('hex');
  const createdAt = new Date();
  const preparedRecords = inputs.map((input, index) => {
    const id = randomBytes(16).toString('hex');
    return {
      id,
      rowNumber: index + 1,
      input,
      responseRecord: {
        id,
        recipient: input.recipient,
        recipientAddress: input.recipientAddress,
        purpose: input.purpose,
        amount: stroopsToAmount(input.amountStroops),
        asset: input.asset,
        assetIssuer: input.assetIssuer ?? '',
        network: input.network,
        txHash: input.txHash ?? '',
        date: input.date,
        note: input.note,
        organization: organizationWallet,
        status: 'unverified' as const,
        createdBy: session.address,
        recipientConsent: input.recipientConsent,
        version: 1,
      } satisfies PaymentImportRecord,
    };
  });
  const recordIds = preparedRecords.map((record) => record.id);
  const storedResult: PaymentImportResult = {
    import: {
      id: importId,
      organizationWallet,
      idempotencyKey: retryKey,
      rowCount: preparedRecords.length,
      recordIds,
      createdBy: session.address,
      createdAt: createdAt.toISOString(),
    },
    records: preparedRecords.map((record) => record.responseRecord),
  };

  let outcome:
    | { kind: 'committed'; result: PaymentImportResult }
    | { kind: 'replay'; result: PaymentImportResult }
    | { kind: 'conflict' }
    | { kind: 'duplicate'; errors: string[] };
  try {
    outcome = await withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
        organizationWallet,
        retryKey,
      ]);

      const existingImport = await client.query<PaymentImportRow>(
        `SELECT id, organization_wallet, idempotency_key, request_hash, row_count,
                record_ids_json, result_json, created_by, created_at
         FROM payment_imports
         WHERE organization_wallet = $1 AND idempotency_key = $2`,
        [organizationWallet, retryKey],
      );
      const existing = existingImport.rows[0];
      if (existing) {
        if (existing.request_hash !== payloadHash) return { kind: 'conflict' as const };
        const replay = parseStoredJson(existing.result_json);
        if (replay) return { kind: 'replay' as const, result: replay };
        return { kind: 'conflict' as const };
      }

      const hashes = [
        ...new Set(
          inputs
            .map((input) => input.txHash)
            .filter((hash): hash is string => typeof hash === 'string' && hash.length > 0),
        ),
      ];
      if (hashes.length > 0) {
        const duplicateRecords = await client.query<{ network: string; tx_hash: string }>(
          `SELECT network, tx_hash
           FROM aid_records
           WHERE organization_wallet = $1 AND tx_hash = ANY($2::text[])`,
          [organizationWallet, hashes],
        );
        const existingPairs = new Set(
          duplicateRecords.rows.map((row) => row.network + ':' + row.tx_hash.toLowerCase()),
        );
        const duplicateErrors: string[] = [];
        inputs.forEach((input, index) => {
          if (input.txHash && existingPairs.has(input.network + ':' + input.txHash)) {
            duplicateErrors.push(
              'Row ' + (index + 1) + ' already exists for this network and transaction hash.',
            );
          }
        });
        if (duplicateErrors.length > 0) {
          return { kind: 'duplicate' as const, errors: duplicateErrors };
        }
      }

      if (organizationWallet === session.address) {
        await ensureOrganization(client, organizationWallet);
      }

      for (const prepared of preparedRecords) {
        const { id, input, rowNumber } = prepared;
        await client.query(
          `INSERT INTO aid_records
             (id, organization_wallet, recipient_name, recipient_wallet, purpose, amount_stroops,
              asset_code, asset_issuer, network, tx_hash, disbursement_date, note,
              recipient_consent, status, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [
            id,
            organizationWallet,
            input.recipient,
            input.recipientAddress,
            input.purpose,
            input.amountStroops,
            input.asset,
            input.assetIssuer,
            input.network,
            input.txHash,
            input.date,
            input.note,
            input.recipientConsent,
            'unverified',
            session.address,
          ],
        );
        await writeImportAudit(
          client,
          'record_created',
          'Created aid record ' + id + ' via payment import ' + importId + '.',
          session.address,
          id,
          undefined,
          {
            network: input.network,
            status: 'unverified',
            organizationWallet,
            importId,
            idempotencyKey: retryKey,
            rowNumber,
          },
        );
      }

      await writeImportAudit(
        client,
        'payment_import_committed',
        'Committed payment import ' + importId + ' with ' + preparedRecords.length + ' records.',
        session.address,
        undefined,
        organizationWallet,
        {
          organizationWallet,
          importId,
          idempotencyKey: retryKey,
          rowCount: preparedRecords.length,
          recordIds,
          status: 'committed',
        },
      );

      await client.query(
        `INSERT INTO payment_imports
           (id, organization_wallet, idempotency_key, request_hash, row_count,
            record_ids_json, result_json, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
        [
          importId,
          organizationWallet,
          retryKey,
          payloadHash,
          preparedRecords.length,
          JSON.stringify(recordIds),
          JSON.stringify(storedResult),
          session.address,
          createdAt,
        ],
      );

      return { kind: 'committed' as const, result: storedResult };
    });
  } catch (writeError) {
    if (uniqueViolation(writeError)) {
      error(response, 409, 'A record already exists for this network and transaction hash.');
      return;
    }
    throw writeError;
  }

  if (outcome.kind === 'conflict') {
    error(response, 409, 'This retry key was already used for a different payment import.');
    return;
  }
  if (outcome.kind === 'duplicate') {
    error(response, 400, 'Import contains rows that already exist.', {
      errors: outcome.errors,
    });
    return;
  }
  if (outcome.kind === 'replay') {
    response.json({ ...outcome.result, idempotentReplay: true });
    return;
  }
  response.status(201).json(outcome.result);
});

export { router as paymentImportRouter };
