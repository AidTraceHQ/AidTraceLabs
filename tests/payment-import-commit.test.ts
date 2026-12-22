import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { MAX_PAYMENT_IMPORT_BYTES, MAX_PAYMENT_IMPORT_ROWS } from '../server/payment-import.js';
import { installFakeStorage, type FakeStorage } from './helpers/fake-storage.js';

const origin = 'http://localhost:5173';
const csvHeader =
  'recipient,recipientAddress,purpose,amount,asset,assetIssuer,network,txHash,date,note,recipientConsent';

type WalletSession = { cookie: string; csrfToken: string };

async function login(wallet: Keypair): Promise<WalletSession> {
  const address = wallet.publicKey();
  const challenge = await request(app)
    .post('/api/auth/challenge')
    .set('Origin', origin)
    .send({ address, network: 'testnet' });
  expect(challenge.status).toBe(200);

  const digest = createHash('sha256')
    .update('Stellar Signed Message:\n')
    .update(challenge.body.message as string)
    .digest();
  const signature = Buffer.from(wallet.sign(digest)).toString('base64');
  const verified = await request(app)
    .post('/api/auth/verify')
    .set('Origin', origin)
    .send({ challengeId: challenge.body.challengeId, address, network: 'testnet', signature });
  expect(verified.status).toBe(200);

  const token = /aidtrace_session=([^;]+)/.exec(String(verified.headers['set-cookie']))![1];
  return {
    cookie: 'aidtrace_session=' + token,
    csrfToken: verified.body.session.csrfToken as string,
  };
}

function csvRow(
  recipientAddress: string,
  overrides: Partial<
    Record<'purpose' | 'amount' | 'network' | 'txHash' | 'recipientConsent', string>
  > = {},
): string {
  return [
    'Payment recipient',
    recipientAddress,
    overrides.purpose ?? 'Emergency supplies',
    overrides.amount ?? '10',
    'XLM',
    '',
    overrides.network ?? 'testnet',
    overrides.txHash ?? '',
    '2026-12-01',
    'Imported row',
    overrides.recipientConsent ?? 'false',
  ]
    .map((value) => '"' + value.replace(/"/g, '""') + '"')
    .join(',');
}

function previewCsv(session: WalletSession, csv: string) {
  return request(app)
    .post('/api/payment-imports/preview')
    .set('Origin', origin)
    .set('Cookie', session.cookie)
    .send({ csrfToken: session.csrfToken, csv });
}

function commitImport(
  session: WalletSession,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const req = request(app)
    .post('/api/payment-imports/commit')
    .set('Origin', origin)
    .set('Cookie', session.cookie);
  for (const [key, value] of Object.entries(headers)) req.set(key, value);
  return req.send({ csrfToken: session.csrfToken, ...body });
}

describe('payment import preview and atomic commit', () => {
  let storage: FakeStorage;
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    storage = installFakeStorage();
  });

  beforeEach(() => {
    storage.records.length = 0;
    storage.paymentImports.clear();
    storage.audit.length = 0;
    storage.auditDetails.length = 0;
    globalThis.fetch = vi.fn(async () => {
      throw new Error('Payment import must not call Horizon or execute payments.');
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterAll(() => {
    storage.restore();
  });

  it('previews, then commits all valid rows as unverified records with one audit per import', async () => {
    const organization = Keypair.random();
    const recipient = Keypair.random();
    const otherRecipient = Keypair.random();
    storage.setRole(organization.publicKey(), 'organization');
    const session = await login(organization);
    const csv = [
      csvHeader,
      csvRow(recipient.publicKey(), { txHash: 'a'.repeat(64) }),
      csvRow(otherRecipient.publicKey(), { txHash: 'b'.repeat(64), amount: '12.5' }),
    ].join('\n');

    const preview = await previewCsv(session, csv);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      valid: true,
      rowCount: 2,
      validRowCount: 2,
      invalidRowCount: 0,
      errors: [],
    });
    expect(storage.records).toHaveLength(0);
    expect(storage.paymentImports.size).toBe(0);

    const committed = await commitImport(session, {
      preview: preview.body,
      retryKey: 'import-retry-1',
    });
    expect(committed.status).toBe(201);
    expect(committed.body.import).toMatchObject({
      organizationWallet: organization.publicKey(),
      idempotencyKey: 'import-retry-1',
      rowCount: 2,
    });
    expect(committed.body.records).toHaveLength(2);
    expect(
      (committed.body.records as Array<{ status: string }>).every(
        (record) => record.status === 'unverified',
      ),
    ).toBe(true);
    expect(storage.records).toHaveLength(2);
    expect(storage.records.every((record) => record.status === 'unverified')).toBe(true);
    expect(
      storage.statements.some((statement) =>
        statement.startsWith('INSERT INTO verification_results'),
      ),
    ).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    const actions = storage.audit.map((entry) => entry.action);
    expect(actions.filter((action) => action === 'payment_import_committed')).toHaveLength(1);
    expect(actions.filter((action) => action === 'record_created')).toHaveLength(2);
    expect(
      storage.auditDetails.find((entry) => entry.action === 'payment_import_committed')?.metadata,
    ).toMatchObject({
      organizationWallet: organization.publicKey(),
      rowCount: 2,
      status: 'committed',
    });

    const replay = await commitImport(session, {
      preview: preview.body,
      retryKey: 'import-retry-1',
    });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.import).toEqual(committed.body.import);
    expect(storage.records).toHaveLength(2);
    expect(storage.paymentImports.size).toBe(1);
    expect(
      storage.audit.filter((entry) => entry.action === 'payment_import_committed'),
    ).toHaveLength(1);

    const conflicting = await commitImport(session, {
      rows: preview.body.rows.slice(0, 1),
      retryKey: 'import-retry-1',
    });
    expect(conflicting.status).toBe(409);
  });

  it('rejects an invalid preview and commits no rows when any row is invalid', async () => {
    const organization = Keypair.random();
    const validRecipient = Keypair.random();
    const invalidRecipient = Keypair.random();
    storage.setRole(organization.publicKey(), 'organization');
    const session = await login(organization);
    const csv = [
      csvHeader,
      csvRow(validRecipient.publicKey(), { txHash: 'c'.repeat(64) }),
      csvRow(invalidRecipient.publicKey(), { amount: '-5' }),
    ].join('\n');

    const preview = await previewCsv(session, csv);
    expect(preview.status).toBe(200);
    expect(preview.body.valid).toBe(false);
    expect(preview.body.validRowCount).toBe(1);
    expect(preview.body.invalidRowCount).toBe(1);
    expect(preview.body.errors[0]).toMatchObject({ rowNumber: 3 });

    const committed = await commitImport(session, {
      preview: preview.body,
      retryKey: 'invalid-retry',
    });
    expect(committed.status).toBe(400);
    expect(storage.records).toHaveLength(0);
    expect(storage.paymentImports.size).toBe(0);

    const csvCommitted = await commitImport(session, {
      csv,
      retryKey: 'invalid-retry-csv',
    });
    expect(csvCommitted.status).toBe(400);
    expect(storage.records).toHaveLength(0);
  });

  it('identifies duplicate network/reference rows and existing organization duplicates', async () => {
    const organization = Keypair.random();
    const recipient = Keypair.random();
    storage.setRole(organization.publicKey(), 'organization');
    const session = await login(organization);
    const txHash = 'd'.repeat(64);
    const duplicateCsv = [
      csvHeader,
      csvRow(recipient.publicKey(), { txHash }),
      csvRow(recipient.publicKey(), { txHash }),
    ].join('\n');

    const duplicatePreview = await previewCsv(session, duplicateCsv);
    expect(duplicatePreview.body.valid).toBe(false);
    expect(duplicatePreview.body.errors).toEqual([
      expect.objectContaining({ rowNumber: 3, message: expect.stringContaining('Duplicate') }),
    ]);
    expect(storage.records).toHaveLength(0);

    const first = await commitImport(session, {
      csv: [csvHeader, csvRow(recipient.publicKey(), { txHash })].join('\n'),
      retryKey: 'first-import',
    });
    expect(first.status).toBe(201);

    const existingPreview = await previewCsv(
      session,
      [csvHeader, csvRow(recipient.publicKey(), { txHash })].join('\n'),
    );
    expect(existingPreview.body.valid).toBe(false);
    expect(existingPreview.body.errors[0].message).toContain('already exists');
  });

  it('keeps preview and commit scoped to the authorized organization', async () => {
    const organizationA = Keypair.random();
    const organizationB = Keypair.random();
    const donor = Keypair.random();
    const recipient = Keypair.random();
    storage.setRole(organizationA.publicKey(), 'organization');
    storage.setRole(organizationB.publicKey(), 'organization');
    const sessionA = await login(organizationA);
    const sessionB = await login(organizationB);
    const donorSession = await login(donor);
    const txHash = 'e'.repeat(64);

    const committed = await commitImport(sessionA, {
      csv: [csvHeader, csvRow(recipient.publicKey(), { txHash })].join('\n'),
      retryKey: 'org-a-import',
    });
    expect(committed.status).toBe(201);

    const previewB = await previewCsv(
      sessionB,
      [csvHeader, csvRow(recipient.publicKey(), { txHash })].join('\n'),
    );
    expect(previewB.status).toBe(200);
    expect(previewB.body.valid).toBe(true);

    const crossOrg = await commitImport(sessionB, {
      rows: previewB.body.rows,
      retryKey: 'org-b-import',
      organizationWallet: organizationA.publicKey(),
    });
    expect(crossOrg.status).toBe(403);

    const donorPreview = await previewCsv(
      donorSession,
      [csvHeader, csvRow(recipient.publicKey())].join('\n'),
    );
    expect(donorPreview.status).toBe(403);

    const unauthenticated = await request(app)
      .post('/api/payment-imports/commit')
      .set('Origin', origin)
      .send({ retryKey: 'no-session' });
    expect(unauthenticated.status).toBe(401);

    const noCsrf = await request(app)
      .post('/api/payment-imports/commit')
      .set('Origin', origin)
      .set('Cookie', sessionA.cookie)
      .send({ retryKey: 'no-csrf', csv: csvHeader });
    expect(noCsrf.status).toBe(403);
  });

  it('enforces file and row limits and requires a retry key', async () => {
    const organization = Keypair.random();
    const recipient = Keypair.random();
    storage.setRole(organization.publicKey(), 'organization');
    const session = await login(organization);

    const oversized = await previewCsv(
      session,
      csvHeader + '\n' + 'x'.repeat(MAX_PAYMENT_IMPORT_BYTES + 1),
    );
    expect(oversized.status).toBe(413);

    const tooManyRows = [
      csvHeader,
      ...Array.from({ length: MAX_PAYMENT_IMPORT_ROWS + 1 }, () => csvRow(recipient.publicKey())),
    ].join('\n');
    const tooMany = await previewCsv(session, tooManyRows);
    expect(tooMany.status).toBe(400);

    const missingKey = await commitImport(session, {
      rows: [{ recipient: 'Test' }],
    });
    expect(missingKey.status).toBe(400);

    const formulaLike = await previewCsv(
      session,
      [
        csvHeader,
        csvRow(recipient.publicKey()).replace(
          '"Payment recipient"',
          '"=HYPERLINK(""https://evil.example"",""click"")"',
        ),
      ].join('\n'),
    );
    expect(formulaLike.status).toBe(200);
    expect(formulaLike.body.rows[0].record.recipient).toBe(
      '=HYPERLINK("https://evil.example","click")',
    );
  });
});
