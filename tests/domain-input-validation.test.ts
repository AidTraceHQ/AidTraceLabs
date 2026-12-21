import { readFileSync } from 'node:fs';
import { StrKey } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { validateDisbursementInput } from '../server/validation/disbursements.js';
import { validateFundingInput } from '../server/validation/funding.js';
import {
  readAmount,
  validateOrganizationInput,
  type ValidationResult,
} from '../server/validation/organization.js';

// Deterministic synthetic accounts. They are not real wallets and hold no funds.
const RECIPIENT = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const ISSUER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const HASH = 'ab'.repeat(32);

const disbursement = (overrides: Record<string, unknown> = {}) => ({
  recipient: 'Example Recipient',
  recipientAddress: RECIPIENT,
  purpose: 'Synthetic test disbursement',
  amount: '10.5',
  asset: 'XLM',
  network: 'testnet',
  date: '2026-01-31',
  txHash: '',
  note: '',
  ...overrides,
});

const funding = (overrides: Record<string, unknown> = {}) => ({
  title: 'Example funding',
  amount: '100',
  asset: 'USDC',
  assetIssuer: ISSUER,
  network: 'testnet',
  ...overrides,
});

function rejected<T>(result: ValidationResult<T>): string {
  expect(result.ok).toBe(false);
  return result.ok ? '' : result.error;
}

describe('amount strings', () => {
  it.each([
    ['1', '10000000'],
    ['0.0000001', '1'],
    ['10.5', '105000000'],
    ['922337203685.4775807', '9223372036854775807'],
  ])('accepts %s', (amount, stroops) => {
    expect(readAmount(amount)).toEqual({ ok: true, value: stroops });
  });

  it.each([
    '',
    '0',
    '0.0000000',
    '-1',
    '+1',
    '1e3',
    '0x10',
    ' 1',
    '1 ',
    '1,000',
    '1.',
    '.5',
    '1.00000001',
    '922337203685.4775808',
    '99999999999999999999999',
    'NaN',
    'Infinity',
  ])('rejects %j', (amount) => {
    expect(readAmount(amount).ok).toBe(false);
  });

  it.each([1, 1.5, null, undefined, {}, [], true])('rejects non-string %j', (amount) => {
    expect(readAmount(amount).ok).toBe(false);
  });
});

describe('organization input', () => {
  it('accepts a valid body and trims text', () => {
    expect(validateOrganizationInput({ displayName: '  Example NGO  ' })).toEqual({
      ok: true,
      value: { displayName: 'Example NGO', description: '' },
    });
  });

  it('enforces length boundaries', () => {
    expect(validateOrganizationInput({ displayName: 'a'.repeat(120) }).ok).toBe(true);
    expect(validateOrganizationInput({ displayName: 'a'.repeat(121) }).ok).toBe(false);
    expect(validateOrganizationInput({ displayName: '   ' }).ok).toBe(false);
    expect(validateOrganizationInput({ displayName: 'x', description: 'a'.repeat(500) }).ok).toBe(
      true,
    );
    expect(validateOrganizationInput({ displayName: 'x', description: 'a'.repeat(501) }).ok).toBe(
      false,
    );
  });

  it('rejects unknown fields, including prototype keys', () => {
    expect(validateOrganizationInput({ displayName: 'x', role: 'admin' }).ok).toBe(false);
    expect(validateOrganizationInput(JSON.parse('{"displayName":"x","__proto__":{}}')).ok).toBe(
      false,
    );
    expect(validateOrganizationInput({ displayName: 'x', organization_wallet: RECIPIENT }).ok).toBe(
      false,
    );
  });

  it.each([null, undefined, 'text', 5, [], [{ displayName: 'x' }]])('rejects body %j', (body) => {
    expect(validateOrganizationInput(body).ok).toBe(false);
  });

  it.each(['a\u0000b', 'a\nb', 'a\tb', 'a\u001Bb', 'a\u007Fb', 'a\u0085b', 'a b'])(
    'rejects control character in %j',
    (name) => {
      expect(validateOrganizationInput({ displayName: name }).ok).toBe(false);
    },
  );

  it('rejects non-string text', () => {
    expect(validateOrganizationInput({ displayName: 5 }).ok).toBe(false);
    expect(validateOrganizationInput({ displayName: { $ne: '' } }).ok).toBe(false);
  });

  it('does not echo submitted values in errors', () => {
    const secret = "x'; DROP TABLE users; --\u0000";
    expect(rejected(validateOrganizationInput({ displayName: secret }))).not.toContain('DROP');
    expect(rejected(validateOrganizationInput({ [secret]: 1 }))).not.toContain('DROP');
  });
});

describe('funding input', () => {
  it('accepts a valid body', () => {
    expect(validateFundingInput(funding())).toEqual({
      ok: true,
      value: {
        title: 'Example funding',
        amountStroops: '1000000000',
        asset: 'USDC',
        assetIssuer: ISSUER,
        network: 'testnet',
        note: '',
      },
    });
  });

  it('bounds title and note', () => {
    expect(validateFundingInput(funding({ title: 'a'.repeat(160) })).ok).toBe(true);
    expect(validateFundingInput(funding({ title: 'a'.repeat(161) })).ok).toBe(false);
    expect(validateFundingInput(funding({ title: '' })).ok).toBe(false);
    expect(validateFundingInput(funding({ note: 'a'.repeat(500) })).ok).toBe(true);
    expect(validateFundingInput(funding({ note: 'a'.repeat(501) })).ok).toBe(false);
  });

  it('rejects unknown fields', () => {
    expect(validateFundingInput(funding({ organizationWallet: RECIPIENT })).ok).toBe(false);
    expect(validateFundingInput(funding({ status: 'verified' })).ok).toBe(false);
  });

  it('validates network, amount and asset', () => {
    expect(validateFundingInput(funding({ network: 'devnet' })).ok).toBe(false);
    expect(validateFundingInput(funding({ network: undefined })).ok).toBe(false);
    expect(validateFundingInput(funding({ amount: '0' })).ok).toBe(false);
    expect(validateFundingInput(funding({ amount: 100 })).ok).toBe(false);
    expect(validateFundingInput(funding({ asset: 'toolongassetcode' })).ok).toBe(false);
    expect(validateFundingInput(funding({ asset: 'US-D' })).ok).toBe(false);
    expect(validateFundingInput(funding({ assetIssuer: undefined })).ok).toBe(false);
    expect(validateFundingInput(funding({ assetIssuer: 'not-an-address' })).ok).toBe(false);
  });

  it('treats XLM as issuer-free', () => {
    expect(validateFundingInput(funding({ asset: 'xlm', assetIssuer: undefined }))).toMatchObject({
      ok: true,
      value: { asset: 'XLM', assetIssuer: null },
    });
    expect(validateFundingInput(funding({ asset: 'XLM', assetIssuer: ISSUER })).ok).toBe(false);
  });
});

describe('disbursement input', () => {
  it('accepts a valid body and normalizes values', () => {
    expect(
      validateDisbursementInput(
        disbursement({ txHash: HASH.toUpperCase(), recipientConsent: true }),
      ),
    ).toEqual({
      ok: true,
      value: {
        recipient: 'Example Recipient',
        recipientAddress: RECIPIENT,
        purpose: 'Synthetic test disbursement',
        amountStroops: '105000000',
        asset: 'XLM',
        assetIssuer: null,
        network: 'testnet',
        date: '2026-01-31',
        txHash: HASH,
        note: '',
        recipientConsent: true,
      },
    });
  });

  it('defaults consent to false and an empty hash to null', () => {
    expect(validateDisbursementInput(disbursement())).toMatchObject({
      ok: true,
      value: { recipientConsent: false, txHash: null },
    });
  });

  it('enforces length boundaries', () => {
    expect(validateDisbursementInput(disbursement({ recipient: 'a'.repeat(160) })).ok).toBe(true);
    expect(validateDisbursementInput(disbursement({ recipient: 'a'.repeat(161) })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ purpose: 'a'.repeat(240) })).ok).toBe(true);
    expect(validateDisbursementInput(disbursement({ purpose: 'a'.repeat(241) })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ note: 'a'.repeat(500) })).ok).toBe(true);
    expect(validateDisbursementInput(disbursement({ note: 'a'.repeat(501) })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ recipient: '' })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ purpose: ' ' })).ok).toBe(false);
  });

  it('rejects very long strings without scanning them', () => {
    expect(validateDisbursementInput(disbursement({ note: 'a'.repeat(1_000_000) })).ok).toBe(false);
  });

  it('rejects unknown fields', () => {
    expect(validateDisbursementInput(disbursement({ organizationWallet: RECIPIENT })).ok).toBe(
      false,
    );
    expect(validateDisbursementInput(disbursement({ status: 'verified' })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ id: 'abc' })).ok).toBe(false);
    // JSON.parse creates an own `__proto__` property, unlike an object literal.
    const withProto = JSON.parse(
      `{"__proto__":{"admin":true},${JSON.stringify(disbursement()).slice(1)}`,
    );
    expect(Object.keys(withProto)).toContain('__proto__');
    expect(validateDisbursementInput(withProto).ok).toBe(false);
  });

  it.each(['a\u0000b', 'a\nb', 'a\r\nb', 'a\u001Fb', 'a\u009Fb'])(
    'rejects control characters in text fields (%j)',
    (value) => {
      expect(validateDisbursementInput(disbursement({ recipient: value })).ok).toBe(false);
      expect(validateDisbursementInput(disbursement({ purpose: value })).ok).toBe(false);
      expect(validateDisbursementInput(disbursement({ note: value })).ok).toBe(false);
    },
  );

  it('rejects bad amounts', () => {
    for (const amount of ['0', '-5', '1e2', '1.00000001', '', 10.5, null]) {
      expect(validateDisbursementInput(disbursement({ amount })).ok).toBe(false);
    }
  });

  it('validates dates', () => {
    expect(validateDisbursementInput(disbursement({ date: '2024-02-29' })).ok).toBe(true);
    for (const date of [
      '2025-02-29',
      '2026-13-01',
      '2026-1-1',
      '2026-01-31T00:00:00Z',
      '',
      20260131,
    ]) {
      expect(validateDisbursementInput(disbursement({ date })).ok).toBe(false);
    }
  });

  it('validates addresses, hashes, network and consent', () => {
    expect(validateDisbursementInput(disbursement({ recipientAddress: 'G123' })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ recipientAddress: undefined })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ txHash: 'abc' })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ txHash: `${HASH}0` })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ network: 'mainnet ' })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ recipientConsent: 'true' })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ recipientConsent: 1 })).ok).toBe(false);
  });

  it('requires an issuer for non-XLM assets only', () => {
    expect(validateDisbursementInput(disbursement({ asset: 'USDC' })).ok).toBe(false);
    expect(validateDisbursementInput(disbursement({ asset: 'USDC', assetIssuer: ISSUER })).ok).toBe(
      true,
    );
    expect(validateDisbursementInput(disbursement({ asset: 'XLM', assetIssuer: ISSUER })).ok).toBe(
      false,
    );
  });
});

describe('error contract and SQL safety', () => {
  it('returns a plain string message suitable for { error: message }', () => {
    const result = validateDisbursementInput(disbursement({ amount: '0' }));
    expect(result).toEqual({ ok: false, error: expect.any(String) });
    expect(rejected(result).length).toBeGreaterThan(0);
  });

  it('never builds SQL in the validation modules', () => {
    for (const file of ['organization', 'funding', 'disbursements']) {
      const source = readFileSync(
        new URL(`../server/validation/${file}.ts`, import.meta.url),
        'utf8',
      );
      expect(source).not.toMatch(/\b(SELECT|INSERT|UPDATE|DELETE)\b\s/);
      expect(source).not.toMatch(/\.query\(|from 'pg'/);
    }
  });
});
