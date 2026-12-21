import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkPaymentReference,
  externalReferenceReason,
  findDuplicatePaymentReference,
  paymentReferenceKey,
  paymentReferenceStatus,
  publicPaymentReference,
  validatePaymentReference,
  PAYMENT_PROVIDER_NAME_MAX_LENGTH,
  PAYMENT_REFERENCE_VALUE_MAX_LENGTH,
  type PaymentDetails,
  type PaymentReference,
  type PaymentReferenceCheck,
} from '../server/external-payment-reference.js';
import { installHorizonMock } from './helpers/horizon-mock.js';

const organization = Keypair.random().publicKey();
const recipient = Keypair.random().publicKey();
const otherRecipient = Keypair.random().publicKey();
const txHash = 'ab'.repeat(32);

const details: PaymentDetails = {
  organizationWallet: organization,
  recipientWallet: recipient,
  amountStroops: '12500000',
  assetCode: 'XLM',
  assetIssuer: null,
};

const matchingOperation = {
  type: 'payment',
  from: organization,
  to: recipient,
  amount: '1.25',
  asset_type: 'native',
};

function valid(input: Record<string, unknown>): PaymentReference {
  const result = validatePaymentReference(input);
  if (!result.ok) throw new Error('Expected a valid reference: ' + result.errors.join(' '));
  return result.reference;
}

function errorsFor(input: unknown): readonly string[] {
  const result = validatePaymentReference(input);
  if (result.ok) throw new Error('Expected the reference to be rejected.');
  return result.errors;
}

const bankReference = (overrides: Record<string, unknown> = {}) =>
  valid({
    type: 'bank-transfer',
    value: 'TRF-2026-000481',
    network: 'testnet',
    providerName: 'Example Cooperative Bank',
    providerAccount: 'ACC 0042 7781',
    ...overrides,
  });

let horizon: ReturnType<typeof installHorizonMock> | undefined;
afterEach(() => {
  horizon?.restore();
  horizon = undefined;
});

describe('reference validation', () => {
  it('accepts a Stellar hash and stores it lowercase without provider details', () => {
    expect(
      valid({ type: 'stellar-transaction', value: txHash.toUpperCase(), network: 'mainnet' }),
    ).toEqual({ type: 'stellar-transaction', value: txHash, network: 'mainnet' });
  });

  it('accepts an external reference and normalizes spacing', () => {
    expect(
      bankReference({ value: '  TRF  2026   000481 ', providerName: ' Example  Bank ' }),
    ).toEqual({
      type: 'bank-transfer',
      value: 'TRF 2026 000481',
      network: 'testnet',
      provider: { name: 'Example Bank', account: 'ACC 0042 7781' },
    });
  });

  it.each([
    [null, 'Payment reference must be an object.'],
    [[], 'Payment reference must be an object.'],
    [{ type: 'wire', value: 'REF-1', network: 'testnet' }, 'Reference type must be one of'],
    [
      { type: 'bank-transfer', value: 'REF-1234', network: 'futurenet', providerName: 'Bank' },
      'Network must be testnet or mainnet.',
    ],
    [
      { type: 'stellar-transaction', value: 'ab'.repeat(31), network: 'testnet' },
      '64-character hexadecimal hash',
    ],
    [
      { type: 'stellar-transaction', value: 'zz'.repeat(32), network: 'testnet' },
      '64-character hexadecimal hash',
    ],
    [
      { type: 'stellar-transaction', value: txHash, network: 'testnet', providerName: 'Bank' },
      'does not take provider details',
    ],
    [
      { type: 'bank-transfer', value: 42, network: 'testnet', providerName: 'Bank' },
      'Reference value must be text.',
    ],
    [
      { type: 'bank-transfer', value: 'AB1', network: 'testnet', providerName: 'Bank' },
      'at least 4 characters',
    ],
    [
      { type: 'bank-transfer', value: 'REF;DROP', network: 'testnet', providerName: 'Bank' },
      'unsupported characters',
    ],
    [
      { type: 'bank-transfer', value: '-REF1234', network: 'testnet', providerName: 'Bank' },
      'unsupported characters',
    ],
    [
      { type: 'bank-transfer', value: 'REF\u00001234', network: 'testnet', providerName: 'Bank' },
      'control or invisible characters',
    ],
    [
      { type: 'bank-transfer', value: 'REF\u200B1234', network: 'testnet', providerName: 'Bank' },
      'control or invisible characters',
    ],
    [
      { type: 'bank-transfer', value: 'REF-1234', network: 'testnet' },
      'Provider name must be text.',
    ],
    [
      { type: 'bank-transfer', value: 'REF-1234', network: 'testnet', providerName: '   ' },
      'Provider name is required.',
    ],
    [
      { type: 'bank-transfer', value: 'REF-1234', network: 'testnet', providerName: '<b>Bank</b>' },
      'Provider name contains unsupported characters.',
    ],
    [
      {
        type: 'mobile-money',
        value: 'MM-1234',
        network: 'testnet',
        providerName: 'Wallet Co',
        providerAccount: 'x'.repeat(65),
      },
      'Provider account must be at most 64 characters.',
    ],
  ])('rejects %j', (input, message) => {
    expect(errorsFor(input).join(' ')).toContain(message);
  });

  it('bounds the reference value and provider name lengths', () => {
    const base = { type: 'cheque', network: 'testnet', providerName: 'Bank' };
    expect(
      valid({ ...base, value: 'R'.repeat(PAYMENT_REFERENCE_VALUE_MAX_LENGTH) }).value,
    ).toHaveLength(PAYMENT_REFERENCE_VALUE_MAX_LENGTH);
    expect(
      errorsFor({ ...base, value: 'R'.repeat(PAYMENT_REFERENCE_VALUE_MAX_LENGTH + 1) }),
    ).toEqual(['Reference value must be at most 64 characters.']);
    expect(errorsFor({ ...base, value: 'R'.repeat(100_000) })).toEqual([
      'Reference value must be at most 64 characters.',
    ]);
    expect(
      errorsFor({
        ...base,
        value: 'CHQ-1001',
        providerName: 'B'.repeat(PAYMENT_PROVIDER_NAME_MAX_LENGTH + 1),
      }),
    ).toEqual(['Provider name must be at most 80 characters.']);
  });

  it('refuses a Stellar hash recorded as an external reference', () => {
    expect(
      errorsFor({ type: 'other', value: txHash, network: 'testnet', providerName: 'Bank' }).join(
        ' ',
      ),
    ).toContain('record it as a stellar-transaction reference');
  });

  it('reports every problem at once', () => {
    expect(errorsFor({ type: 'bank-transfer', value: '', network: 'x' })).toHaveLength(3);
  });
});

describe('duplicate references', () => {
  it('treats the same Stellar hash on the same network as a duplicate, in any case', () => {
    const existing = valid({ type: 'stellar-transaction', value: txHash, network: 'testnet' });
    const candidate = valid({
      type: 'stellar-transaction',
      value: txHash.toUpperCase(),
      network: 'testnet',
    });
    expect(findDuplicatePaymentReference([existing], candidate)).toBe(existing);
  });

  it('allows the same Stellar hash on another network', () => {
    const existing = valid({ type: 'stellar-transaction', value: txHash, network: 'testnet' });
    const candidate = valid({ type: 'stellar-transaction', value: txHash, network: 'mainnet' });
    expect(findDuplicatePaymentReference([existing], candidate)).toBeNull();
  });

  it('ignores case and spacing within one provider', () => {
    const existing = bankReference({ value: 'TRF 2026 000481' });
    const candidate = bankReference({
      value: 'trf2026000481',
      providerName: 'example cooperative  BANK',
    });
    expect(findDuplicatePaymentReference([existing], candidate)).toBe(existing);
  });

  it('keeps references with another provider, type or value distinct', () => {
    const existing = [bankReference()];
    expect(
      findDuplicatePaymentReference(existing, bankReference({ providerName: 'Other Bank' })),
    ).toBeNull();
    expect(
      findDuplicatePaymentReference(existing, bankReference({ type: 'mobile-money' })),
    ).toBeNull();
    expect(
      findDuplicatePaymentReference(existing, bankReference({ value: 'TRF-2026-000482' })),
    ).toBeNull();
  });

  it('never matches a Stellar key against an external key', () => {
    const stellar = valid({ type: 'stellar-transaction', value: txHash, network: 'testnet' });
    expect(paymentReferenceKey(stellar)).not.toBe(paymentReferenceKey(bankReference()));
  });
});

describe('status mapping', () => {
  it('verifies a Stellar reference only when the payment details match on the selected network', async () => {
    horizon = installHorizonMock();
    horizon.settle(txHash, {
      sourceAccount: organization,
      ledger: 41,
      operations: [matchingOperation],
    });
    const reference = valid({ type: 'stellar-transaction', value: txHash, network: 'testnet' });

    const check = await checkPaymentReference(reference, details);
    expect(check).toMatchObject({ basis: 'stellar-lookup', status: 'verified' });
    expect(check.verification).toMatchObject({ network: 'testnet', reference: txHash, ledger: 41 });
    expect(horizon.calls.every((url) => url.host === 'horizon-testnet.stellar.org')).toBe(true);
  });

  it('reports a mismatch when the hash exists but the payment differs', async () => {
    horizon = installHorizonMock();
    horizon.settle(txHash, {
      sourceAccount: organization,
      ledger: 41,
      operations: [matchingOperation],
    });
    const reference = valid({ type: 'stellar-transaction', value: txHash, network: 'testnet' });

    const check = await checkPaymentReference(reference, {
      ...details,
      recipientWallet: otherRecipient,
    });
    expect(check.status).toBe('mismatch');
    expect(check.verification.differences).toContain(
      'Destination differs from the recorded beneficiary.',
    );
  });

  it('looks the hash up only on the selected network', async () => {
    horizon = installHorizonMock('horizon.stellar.org');
    horizon.settle(txHash, {
      sourceAccount: organization,
      ledger: 41,
      operations: [matchingOperation],
    });
    const reference = valid({ type: 'stellar-transaction', value: txHash, network: 'mainnet' });

    expect((await checkPaymentReference(reference, details)).status).toBe('verified');
    expect(horizon.calls.map((url) => url.host)).toEqual([
      'horizon.stellar.org',
      'horizon.stellar.org',
    ]);
  });

  it('returns not-found for a hash absent from the selected network', async () => {
    horizon = installHorizonMock();
    const reference = valid({ type: 'stellar-transaction', value: txHash, network: 'testnet' });
    expect((await checkPaymentReference(reference, details)).status).toBe('not-found');
  });

  it.each([
    ['no organization wallet', { organizationWallet: '' }],
    ['an invalid recipient wallet', { recipientWallet: 'GNOTANADDRESS' }],
    ['no amount', { amountStroops: '' }],
    ['a zero amount', { amountStroops: '0' }],
    ['no asset', { assetCode: '' }],
    ['a non-native asset without an issuer', { assetCode: 'USDC', assetIssuer: null }],
    ['XLM with an issuer', { assetIssuer: organization }],
  ])('never verifies a hash alone: %s', async (_case, override) => {
    horizon = installHorizonMock();
    horizon.settle(txHash, {
      sourceAccount: organization,
      ledger: 41,
      operations: [matchingOperation],
    });
    const reference = valid({ type: 'stellar-transaction', value: txHash, network: 'testnet' });

    const check = await checkPaymentReference(reference, { ...details, ...override });
    expect(check.status).toBe('manual-review');
    expect(check.verification.reason).toBeTruthy();
    expect(horizon.fetchMock).not.toHaveBeenCalled();
  });

  it.each(['bank-transfer', 'mobile-money', 'cheque', 'other'])(
    'never looks up or verifies a %s reference',
    async (type) => {
      horizon = installHorizonMock();
      const reference = bankReference({ type });

      const check = await checkPaymentReference(reference, details);
      expect(check).toMatchObject({ basis: 'external-record', status: 'unverified' });
      expect(check.verification.reason).toBe(externalReferenceReason);
      expect(check.verification.reference).toBeUndefined();
      expect(horizon.fetchMock).not.toHaveBeenCalled();
    },
  );

  it('maps a verified Stellar result to unverified for an external reference', () => {
    const verified = { status: 'verified', network: 'testnet', reference: txHash } as const;
    expect(paymentReferenceStatus(bankReference(), verified)).toBe('unverified');
  });

  it('does not count a verified result checked against another hash or network', () => {
    const reference = valid({ type: 'stellar-transaction', value: txHash, network: 'testnet' });
    expect(
      paymentReferenceStatus(reference, {
        status: 'verified',
        network: 'testnet',
        reference: txHash.toUpperCase(),
      }),
    ).toBe('verified');
    expect(
      paymentReferenceStatus(reference, {
        status: 'verified',
        network: 'mainnet',
        reference: txHash,
      }),
    ).toBe('unverified');
    expect(
      paymentReferenceStatus(reference, {
        status: 'verified',
        network: 'testnet',
        reference: 'cd'.repeat(32),
      }),
    ).toBe('unverified');
    expect(paymentReferenceStatus(reference, { status: 'verified' })).toBe('unverified');
  });

  it('passes non-verified Stellar statuses through unchanged', () => {
    const reference = valid({ type: 'stellar-transaction', value: txHash, network: 'testnet' });
    for (const status of ['mismatch', 'not-found', 'unverified', 'pending'] as const) {
      expect(paymentReferenceStatus(reference, { status })).toBe(status);
    }
  });
});

describe('public projection', () => {
  it('omits the reference value and provider details of an external reference', async () => {
    horizon = installHorizonMock();
    const reference = bankReference();
    const projection = publicPaymentReference(
      reference,
      await checkPaymentReference(reference, details),
    );

    expect(projection).toEqual({
      type: 'bank-transfer',
      basis: 'external-record',
      status: 'unverified',
      checkedAt: expect.any(String),
      reason: externalReferenceReason,
    });
    const serialized = JSON.stringify(projection);
    for (const secret of ['TRF-2026-000481', 'Example Cooperative Bank', 'ACC 0042 7781']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('shows a Stellar status and network without the hash or Stellar evidence', async () => {
    horizon = installHorizonMock();
    horizon.settle(txHash, {
      sourceAccount: organization,
      ledger: 41,
      operations: [matchingOperation],
    });
    const reference = valid({ type: 'stellar-transaction', value: txHash, network: 'testnet' });
    const projection = publicPaymentReference(
      reference,
      await checkPaymentReference(reference, details),
    );

    expect(projection).toEqual({
      type: 'stellar-transaction',
      basis: 'stellar-lookup',
      status: 'verified',
      network: 'testnet',
      checkedAt: expect.any(String),
    });
    const serialized = JSON.stringify(projection);
    for (const secret of [txHash, recipient, organization, 'stellar.expert']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('cannot be made to show VERIFIED for an external reference', () => {
    const reference = bankReference();
    const forged: PaymentReferenceCheck = {
      basis: 'stellar-lookup',
      status: 'verified',
      verification: { status: 'verified', checkedAt: '2026-12-01T00:00:00.000Z', differences: [] },
    };
    expect(publicPaymentReference(reference, forged).status).toBe('unverified');
  });

  it('shows an unchecked reference as unverified', () => {
    expect(publicPaymentReference(bankReference())).toMatchObject({ status: 'unverified' });
  });
});
