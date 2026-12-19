import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import {
  MAX_PAYMENT_IMPORT_BYTES,
  MAX_PAYMENT_IMPORT_ROWS,
  PAYMENT_IMPORT_OPTIONAL_COLUMNS,
  PAYMENT_IMPORT_REQUIRED_COLUMNS,
} from '../server/payment-import.js';
import { installFakeStorage, type FakeStorage } from './helpers/fake-storage.js';

const docPath = fileURLToPath(
  new URL('../docs/payment-import-and-reconciliation-export.md', import.meta.url),
);
const doc = readFileSync(docPath, 'utf8');
const csvExample = /```csv\n([\s\S]*?)\n```/.exec(doc)![1]!;
const origin = 'http://localhost:5173';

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

describe('payment import and reconciliation export documentation', () => {
  let storage: FakeStorage;

  beforeAll(() => {
    storage = installFakeStorage();
  });

  beforeEach(() => {
    storage.records.length = 0;
    storage.paymentImports.clear();
    storage.audit.length = 0;
    storage.auditDetails.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    storage.restore();
  });

  it('resolves every relative markdown link to an existing repository file', () => {
    const links = [...doc.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)]
      .map((match) => match[1]!)
      .filter((target) => !/^https?:\/\//.test(target));

    expect(links.length).toBeGreaterThan(0);
    for (const target of links) {
      expect(existsSync(resolve(dirname(docPath), target)), `missing link target: ${target}`).toBe(
        true,
      );
    }
  });

  it('documents CSV headers, limits, import boundaries, asset precision, and formula-safe CSV', () => {
    for (const column of [...PAYMENT_IMPORT_REQUIRED_COLUMNS, ...PAYMENT_IMPORT_OPTIONAL_COLUMNS]) {
      expect(doc).toContain('| `' + column + '`');
    }
    expect(doc).toContain(String(MAX_PAYMENT_IMPORT_ROWS));
    expect(doc).toContain(String(MAX_PAYMENT_IMPORT_BYTES));
    expect(doc).toMatch(/do not execute or verify payments/i);
    expect(doc).toMatch(/status: "unverified"/i);
    expect(doc).toMatch(/10,000,000 stroops/i);
    expect(doc).toMatch(/formula-safe csv/i);
    expect(doc).toMatch(/not yet implemented on `main`/i);
  });

  it('matches preview and commit acceptance behavior and denied/boundary cases', async () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error('Import must not call Horizon')));
    vi.stubGlobal('fetch', fetchMock);

    const organization = Keypair.random();
    const session = await login(organization);

    // Accepted case: synthetic CSV example previews cleanly and commits as unverified without Horizon calls.
    const preview = await request(app)
      .post('/api/payment-imports/preview')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ csv: csvExample });
    expect(preview.status).toBe(200);
    expect(preview.body.valid).toBe(true);
    expect(preview.body.rowCount).toBe(1);
    expect(preview.body.validRowCount).toBe(1);
    expect(preview.body.invalidRowCount).toBe(0);

    const commit = await request(app)
      .post('/api/payment-imports/commit')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .set('Idempotency-Key', 'docs-example-key-1')
      .send({ csv: csvExample });
    expect(commit.status).toBe(201);
    expect(commit.body.records).toHaveLength(1);
    expect(commit.body.records[0].status).toBe('unverified');
    expect(fetchMock).not.toHaveBeenCalled();

    // Denied/boundary case 1: missing required column fails preview with 400.
    const missingColumn = await request(app)
      .post('/api/payment-imports/preview')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ csv: 'recipient,purpose\nSynthetic Household,Food' });
    expect(missingColumn.status).toBe(400);
    expect(missingColumn.body.error).toMatch(/Missing required CSV column/i);

    // Denied/boundary case 2: CSV exceeding 64 KB fails with 413.
    const oversizedCsv =
      'recipient,recipientAddress,purpose,amount,asset,network,date\n' +
      'a'.repeat(MAX_PAYMENT_IMPORT_BYTES + 1);
    const oversized = await request(app)
      .post('/api/payment-imports/preview')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ csv: oversizedCsv });
    expect(oversized.status).toBe(413);
    expect(oversized.body.error).toBe('CSV file exceeds the 64 KB limit.');

    // Denied/boundary case 3: commit without retry key fails with 400.
    const missingKey = await request(app)
      .post('/api/payment-imports/commit')
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ csv: csvExample });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error).toMatch(/retry key is required/i);
  });
});
