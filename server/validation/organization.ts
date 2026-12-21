/**
 * Shared, dependency-free input validation for the AidTrace 2.0 write routes.
 *
 * Validators return a result instead of throwing. On failure `error` is a fixed, user-safe message
 * that routes send through the existing `{ error: message }` API contract. Messages never echo
 * submitted values. Validators only return parsed values; they never build SQL. Routes must pass
 * those values to the database as bind parameters.
 *
 * Validation here is server-side only and does not replace database constraints.
 */
import { StrKey } from '@stellar/stellar-sdk';

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

export type Network = 'testnet' | 'mainnet';

export const WALLET_ROLES = ['donor', 'organization', 'beneficiary', 'admin'] as const;
export type WalletRole = (typeof WALLET_ROLES)[number];

const AMOUNT_PATTERN = /^(\d{1,20})(?:\.(\d{1,7}))?$/;
const MAX_STROOPS = 9_223_372_036_854_775_807n;
const ASSET_CODE_PATTERN = /^[A-Z0-9]{1,12}$/;
const TX_HASH_PATTERN = /^[0-9a-fA-F]{64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** C0 and C1 control characters, DEL, and the Unicode line and paragraph separators. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

export function fail<T>(error: string): ValidationResult<T> {
  return { ok: false, error };
}

export function succeed<T>(value: T): ValidationResult<T> {
  return { ok: true, value };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Returns the names of own keys that are not in the allowed list (including `__proto__`). */
export function unknownFields(body: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(body).filter((key) => !allowed.includes(key));
}

/**
 * Requires a plain JSON object whose own fields are all allowed. Returns the body or a failure.
 */
export function readBody(
  value: unknown,
  allowed: readonly string[],
): ValidationResult<Record<string, unknown>> {
  if (!isPlainObject(value)) return fail('Request body must be a JSON object.');
  if (unknownFields(value, allowed).length > 0) {
    return fail('Request contains unsupported fields.');
  }
  return succeed(value);
}

/**
 * A required or optional string. It is trimmed, must not contain control characters (including
 * newlines and tabs), and must be between `min` and `max` characters after trimming. Strings longer
 * than four times `max` are rejected before any other work.
 */
export function readText(
  value: unknown,
  label: string,
  options: { min?: number; max: number; optional?: boolean },
): ValidationResult<string> {
  const min = options.min ?? (options.optional ? 0 : 1);
  if (value === undefined && options.optional) return succeed('');
  if (typeof value !== 'string') return fail(`${label} must be text.`);
  if (value.length > options.max * 4) return fail(`${label} is too long.`);
  if (hasControlCharacter(value)) return fail(`${label} contains unsupported characters.`);
  const trimmed = value.trim();
  if (trimmed.length < min) return fail(`${label} is required.`);
  if (trimmed.length > options.max)
    return fail(`${label} must be at most ${options.max} characters.`);
  return succeed(trimmed);
}

export function readEnum<T extends string>(
  value: unknown,
  label: string,
  allowed: readonly T[],
): ValidationResult<T> {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? succeed(value as T)
    : fail(`${label} is not a supported value.`);
}

export function readNetwork(value: unknown): ValidationResult<Network> {
  return readEnum<Network>(value, 'Network', ['testnet', 'mainnet']);
}

export function readStellarAddress(value: unknown, label: string): ValidationResult<string> {
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value)
    ? succeed(value)
    : fail(`${label} must be a valid Stellar address.`);
}

export function readWalletRole(value: unknown): ValidationResult<WalletRole> {
  return readEnum<WalletRole>(value, 'Role', WALLET_ROLES);
}

/**
 * Parses a decimal amount string into stroops (7 decimal places). Only plain decimal strings are
 * accepted: no numbers, signs, exponents, whitespace, separators, or more than 7 decimal places.
 * The amount must be positive and fit a signed 64-bit stroop value.
 */
export function readAmount(value: unknown, label = 'Amount'): ValidationResult<string> {
  if (typeof value !== 'string') return fail(`${label} must be a decimal string.`);
  const match = AMOUNT_PATTERN.exec(value);
  if (!match) return fail(`${label} must be a positive decimal with at most 7 decimal places.`);
  const stroops = BigInt(match[1]) * 10_000_000n + BigInt((match[2] ?? '').padEnd(7, '0') || '0');
  if (stroops <= 0n) return fail(`${label} must be greater than zero.`);
  if (stroops > MAX_STROOPS) return fail(`${label} is too large.`);
  return succeed(stroops.toString());
}

/** Reads an asset code and optional issuer. XLM has no issuer; every other asset requires one. */
export function readAsset(
  codeValue: unknown,
  issuerValue: unknown,
): ValidationResult<{ asset: string; assetIssuer: string | null }> {
  const code = readText(codeValue, 'Asset', { max: 12 });
  if (!code.ok) return code;
  const asset = code.value.toUpperCase();
  if (!ASSET_CODE_PATTERN.test(asset)) return fail('Asset must be 1 to 12 letters or digits.');
  const hasIssuer = issuerValue !== undefined && issuerValue !== null && issuerValue !== '';
  if (asset === 'XLM') {
    return hasIssuer ? fail('XLM must not have an issuer.') : succeed({ asset, assetIssuer: null });
  }
  const issuer = readStellarAddress(hasIssuer ? issuerValue : undefined, 'Asset issuer');
  return issuer.ok ? succeed({ asset, assetIssuer: issuer.value }) : issuer;
}

/** A real calendar date as `YYYY-MM-DD`. */
export function readDate(value: unknown, label = 'Date'): ValidationResult<string> {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    return fail(`${label} must use the YYYY-MM-DD format.`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value
    ? succeed(value)
    : fail(`${label} must be a real calendar date.`);
}

/** An optional 64-character hexadecimal transaction hash, normalized to lowercase or null. */
export function readTransactionHash(value: unknown): ValidationResult<string | null> {
  if (value === undefined || value === null || value === '') return succeed(null);
  return typeof value === 'string' && TX_HASH_PATTERN.test(value)
    ? succeed(value.toLowerCase())
    : fail('Transaction hash must be 64 hexadecimal characters.');
}

export function readBoolean(
  value: unknown,
  label: string,
  fallback: boolean,
): ValidationResult<boolean> {
  if (value === undefined) return succeed(fallback);
  return typeof value === 'boolean' ? succeed(value) : fail(`${label} must be true or false.`);
}

export interface OrganizationInput {
  displayName: string;
  description: string;
}

export const ORGANIZATION_FIELDS = ['displayName', 'description'] as const;

/** Create or update an organization profile. */
export function validateOrganizationInput(body: unknown): ValidationResult<OrganizationInput> {
  const fields = readBody(body, ORGANIZATION_FIELDS);
  if (!fields.ok) return fields;
  const displayName = readText(fields.value.displayName, 'Display name', { max: 120 });
  if (!displayName.ok) return displayName;
  const description = readText(fields.value.description, 'Description', {
    max: 500,
    optional: true,
  });
  if (!description.ok) return description;
  return succeed({ displayName: displayName.value, description: description.value });
}
