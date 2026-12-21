import { StrKey } from '@stellar/stellar-sdk';
import {
  checkTransaction,
  isNetwork,
  type AidPayment,
  type Network,
  type Verification,
} from './stellar-verification.js';

/**
 * Payment references that let auditors reconcile a record with the payment it describes.
 *
 * A `stellar-transaction` reference is checked with the existing Horizon verifier
 * (`checkTransaction`), on the record's selected network and against the complete payment
 * details. Every other type is an external reference (a bank, mobile-money or cheque reference):
 * AidTrace records it for reconciliation but never looks it up on Stellar, and it can never be
 * `verified`. AidTrace records and checks payments; it never executes or releases funds.
 */

export const paymentReferenceTypes = [
  'stellar-transaction',
  'bank-transfer',
  'mobile-money',
  'cheque',
  'other',
] as const;

export type PaymentReferenceType = (typeof paymentReferenceTypes)[number];
export type ExternalPaymentReferenceType = Exclude<PaymentReferenceType, 'stellar-transaction'>;

/** How a reference's status was reached: a Stellar lookup, or recording an external reference. */
export type PaymentReferenceBasis = 'stellar-lookup' | 'external-record';

export const PAYMENT_REFERENCE_VALUE_MIN_LENGTH = 4;
export const PAYMENT_REFERENCE_VALUE_MAX_LENGTH = 64;
export const PAYMENT_PROVIDER_NAME_MAX_LENGTH = 80;
export const PAYMENT_PROVIDER_ACCOUNT_MAX_LENGTH = 64;
// Inputs longer than this are rejected before any normalization, so oversized strings are never
// processed further.
const rawInputMaxLength = 256;

export type PaymentProvider = Readonly<{
  /** Provider that handled an external payment, such as a bank. Private. */
  name: string;
  /** Provider-side account or wallet identifier. Private. */
  account?: string;
}>;

export type PaymentReference = Readonly<{
  type: PaymentReferenceType;
  /** A lowercase 64-character hash for Stellar; the provider's reference otherwise. Private. */
  value: string;
  network: Network;
  /** Present for external references only. */
  provider?: PaymentProvider;
}>;

export type PaymentReferenceValidation =
  | Readonly<{ ok: true; reference: PaymentReference }>
  | Readonly<{ ok: false; errors: readonly string[] }>;

/** The recorded payment, apart from the network and the reference that identify it. */
export type PaymentDetails = Omit<AidPayment, 'network' | 'txHash'>;

export type PaymentReferenceCheck = Readonly<{
  basis: PaymentReferenceBasis;
  status: Verification['status'];
  verification: Verification;
}>;

/** What a public view may show: no reference value, provider name or provider account. */
export type PublicPaymentReference = Readonly<{
  type: PaymentReferenceType;
  basis: PaymentReferenceBasis;
  status: Verification['status'];
  network?: Network;
  checkedAt?: string;
  reason?: string;
}>;

export const externalReferenceReason =
  'External payment reference recorded for reconciliation. It is not verified on Stellar.';

const typeSet: ReadonlySet<string> = new Set(paymentReferenceTypes);
const stellarHashPattern = /^[0-9a-f]{64}$/i;
// Letters, digits and common reference separators; must start and end with a letter or digit.
const referenceValuePattern = /^[A-Za-z0-9](?:[A-Za-z0-9 ._:/#-]*[A-Za-z0-9])?$/;
const providerNamePattern = /^[\p{L}\p{N}](?:[\p{L}\p{N} .,&'()/-]*[\p{L}\p{N}.)])?$/u;
// Control, format (zero-width, bidi) and separator characters other than a plain space.
const disallowedCharacterPattern = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isPaymentReferenceType(value: unknown): value is PaymentReferenceType {
  return typeof value === 'string' && typeSet.has(value);
}

export function isExternalReferenceType(
  type: PaymentReferenceType,
): type is ExternalPaymentReferenceType {
  return type !== 'stellar-transaction';
}

type TextResult = { value?: string; error?: string };

/**
 * Normalizes a text field without silently changing what was entered: control and invisible
 * characters are rejected rather than stripped, so two references that look the same are the same.
 */
function readText(
  raw: unknown,
  label: string,
  pattern: RegExp,
  minimum: number,
  maximum: number,
): TextResult {
  if (typeof raw !== 'string') return { error: label + ' must be text.' };
  if (raw.length > rawInputMaxLength) {
    return { error: label + ' must be at most ' + maximum + ' characters.' };
  }
  if (disallowedCharacterPattern.test(raw)) {
    return { error: label + ' contains control or invisible characters.' };
  }
  const value = raw.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (value.length < minimum) {
    return {
      error:
        minimum <= 1
          ? label + ' is required.'
          : label + ' must be at least ' + minimum + ' characters.',
    };
  }
  if (value.length > maximum) {
    return { error: label + ' must be at most ' + maximum + ' characters.' };
  }
  if (!pattern.test(value)) return { error: label + ' contains unsupported characters.' };
  return { value };
}

/**
 * Validates a reference from untrusted input. Accepts `{ type, value, network }`, plus
 * `providerName` (required) and `providerAccount` (optional) for external references.
 */
export function validatePaymentReference(input: unknown): PaymentReferenceValidation {
  if (!isObject(input)) return { ok: false, errors: ['Payment reference must be an object.'] };
  const errors: string[] = [];
  const { type, network } = input;

  if (!isPaymentReferenceType(type)) {
    errors.push('Reference type must be one of: ' + paymentReferenceTypes.join(', ') + '.');
  }
  if (!isNetwork(network)) errors.push('Network must be testnet or mainnet.');

  if (type === 'stellar-transaction') {
    if (typeof input.value !== 'string' || !stellarHashPattern.test(input.value)) {
      errors.push('A Stellar transaction reference must be a 64-character hexadecimal hash.');
    }
    if (input.providerName !== undefined || input.providerAccount !== undefined) {
      errors.push('A Stellar transaction reference does not take provider details.');
    }
    if (errors.length) return { ok: false, errors };
    return {
      ok: true,
      reference: Object.freeze({
        type,
        value: (input.value as string).toLowerCase(),
        network: network as Network,
      }),
    };
  }

  const value = readText(
    input.value,
    'Reference value',
    referenceValuePattern,
    PAYMENT_REFERENCE_VALUE_MIN_LENGTH,
    PAYMENT_REFERENCE_VALUE_MAX_LENGTH,
  );
  if (value.error) errors.push(value.error);
  else if (stellarHashPattern.test(value.value!)) {
    // A Stellar hash recorded as external would be shown without ever being checked.
    errors.push(
      'A 64-character hexadecimal value is a Stellar transaction hash; record it as a stellar-transaction reference.',
    );
  }

  const providerName = readText(
    input.providerName,
    'Provider name',
    providerNamePattern,
    1,
    PAYMENT_PROVIDER_NAME_MAX_LENGTH,
  );
  if (providerName.error) errors.push(providerName.error);

  let providerAccount: TextResult = {};
  if (input.providerAccount !== undefined && input.providerAccount !== '') {
    providerAccount = readText(
      input.providerAccount,
      'Provider account',
      referenceValuePattern,
      1,
      PAYMENT_PROVIDER_ACCOUNT_MAX_LENGTH,
    );
    if (providerAccount.error) errors.push(providerAccount.error);
  }

  if (errors.length) return { ok: false, errors };
  const provider: PaymentProvider = providerAccount.value
    ? { name: providerName.value!, account: providerAccount.value }
    : { name: providerName.value! };
  return {
    ok: true,
    reference: Object.freeze({
      type: type as ExternalPaymentReferenceType,
      value: value.value!,
      network: network as Network,
      provider: Object.freeze(provider),
    }),
  };
}

/**
 * Identity used to detect duplicates. A Stellar hash is unique per network, matching the
 * database's network/hash constraint. An external reference is unique per type and provider;
 * case and spacing are ignored, so `ab 12` and `AB12` at the same bank are one reference.
 */
export function paymentReferenceKey(reference: PaymentReference): string {
  if (!isExternalReferenceType(reference.type)) {
    return ['stellar', reference.network, reference.value.toLowerCase()].join('\u0000');
  }
  return [
    'external',
    reference.type,
    (reference.provider?.name ?? '').toLowerCase().replace(/\s+/g, ' ').trim(),
    reference.value.toUpperCase().replace(/\s+/g, ''),
  ].join('\u0000');
}

/** Returns the existing reference the candidate duplicates, or null when it is new. */
export function findDuplicatePaymentReference(
  existing: Iterable<PaymentReference>,
  candidate: PaymentReference,
): PaymentReference | null {
  const key = paymentReferenceKey(candidate);
  for (const reference of existing) {
    if (paymentReferenceKey(reference) === key) return reference;
  }
  return null;
}

/** Returns why the payment details cannot be checked, or null when they are complete. */
export function incompletePaymentDetailsReason(details: PaymentDetails): string | null {
  if (!StrKey.isValidEd25519PublicKey(details.organizationWallet ?? '')) {
    return 'The organization wallet is missing or not a Stellar address.';
  }
  if (!StrKey.isValidEd25519PublicKey(details.recipientWallet ?? '')) {
    return 'The recipient wallet is missing or not a Stellar address.';
  }
  if (!/^[1-9]\d*$/.test(details.amountStroops ?? '')) {
    return 'The recorded amount is missing or not a positive amount.';
  }
  const asset = (details.assetCode ?? '').toUpperCase();
  if (!/^[A-Z0-9]{1,12}$/.test(asset)) return 'The recorded asset is missing or invalid.';
  if (
    asset === 'XLM'
      ? details.assetIssuer
      : !StrKey.isValidEd25519PublicKey(details.assetIssuer ?? '')
  ) {
    return 'The recorded asset issuer does not match the asset.';
  }
  return null;
}

/**
 * The status a reference may show for a stored or fresh result. An external reference is never
 * `verified`, whatever a Stellar lookup returned, and a Stellar result only counts as `verified`
 * when it was checked against this exact hash on this network.
 */
export function paymentReferenceStatus(
  reference: PaymentReference,
  verification: Pick<Verification, 'status' | 'network' | 'reference'>,
): Verification['status'] {
  if (isExternalReferenceType(reference.type)) return 'unverified';
  if (
    verification.status === 'verified' &&
    (verification.network !== reference.network ||
      verification.reference?.toLowerCase() !== reference.value.toLowerCase())
  ) {
    return 'unverified';
  }
  return verification.status;
}

/**
 * Checks a reference. Stellar references go through the existing Horizon verifier, and only when
 * the payment details are complete; external references are recorded without any lookup.
 */
export async function checkPaymentReference(
  reference: PaymentReference,
  details: PaymentDetails,
  options: { signal?: AbortSignal } = {},
): Promise<PaymentReferenceCheck> {
  const checkedAt = new Date().toISOString();
  if (isExternalReferenceType(reference.type)) {
    return Object.freeze<PaymentReferenceCheck>({
      basis: 'external-record',
      status: 'unverified',
      verification: {
        status: 'unverified',
        checkedAt,
        differences: [],
        reason: externalReferenceReason,
      },
    });
  }
  const incomplete = incompletePaymentDetailsReason(details);
  if (incomplete) {
    // A hash without complete details is never looked up, so it can never become verified.
    return Object.freeze<PaymentReferenceCheck>({
      basis: 'stellar-lookup',
      status: 'manual-review',
      verification: {
        status: 'manual-review',
        checkedAt,
        network: reference.network,
        reference: reference.value,
        differences: [],
        reason: incomplete,
      },
    });
  }
  const verification = await checkTransaction(
    { ...details, network: reference.network, txHash: reference.value },
    options,
  );
  const status = paymentReferenceStatus(reference, verification);
  return Object.freeze<PaymentReferenceCheck>({
    basis: 'stellar-lookup',
    status,
    verification: status === verification.status ? verification : { ...verification, status },
  });
}

/**
 * Public projection. It never includes the reference value or provider details, and only the
 * status, check time and AidTrace's own reason from a check: Stellar evidence (wallets, memo,
 * explorer link) is shown, subject to consent, by the record's own projection.
 */
export function publicPaymentReference(
  reference: PaymentReference,
  check?: PaymentReferenceCheck,
): PublicPaymentReference {
  const external = isExternalReferenceType(reference.type);
  const status = check ? paymentReferenceStatus(reference, check.verification) : 'unverified';
  return Object.freeze<PublicPaymentReference>({
    type: reference.type,
    basis: external ? 'external-record' : 'stellar-lookup',
    status,
    ...(external ? {} : { network: reference.network }),
    ...(check ? { checkedAt: check.verification.checkedAt } : {}),
    ...(external
      ? { reason: externalReferenceReason }
      : check?.verification.reason
        ? { reason: check.verification.reason }
        : {}),
  });
}
