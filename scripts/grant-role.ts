import { config } from 'dotenv';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client, Pool, type PoolConfig } from 'pg';
import {
  readStellarAddress,
  readWalletRole,
  WALLET_ROLES,
} from '../server/validation/organization.js';

type GrantClient = {
  query(text: string, values?: unknown[]): Promise<unknown>;
  release(): void;
};

type GrantPool = {
  connect(): Promise<GrantClient>;
  end(): Promise<void>;
};

export type GrantRoleOptions = {
  environment?: NodeJS.ProcessEnv;
  createPool?: (config: PoolConfig) => GrantPool;
};

const connectionTimeoutMs = 10_000;
const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function normalizeHost(host: string): string {
  let normalized = host.trim().toLowerCase().replace(/\.$/, '');
  if (loopbackHosts.has(normalized)) {
    return 'localhost';
  }
  if (normalized.endsWith('.neon.tech')) {
    normalized = normalized.replace(/^([^.]+)-pooler\./, '$1.');
  }
  return normalized;
}

export function sanitizeErrorMessage(message: string, databaseUrl?: string): string {
  let safe = message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted DATABASE_URL]');
  if (databaseUrl) {
    safe = safe.replaceAll(databaseUrl, '[redacted DATABASE_URL]');
    try {
      const parsed = new URL(databaseUrl);
      for (const secret of [parsed.password, decodeURIComponent(parsed.password)]) {
        if (secret) {
          safe = safe.replaceAll(secret, '[redacted]');
        }
      }
    } catch {
      // Connection string URI pattern and raw value are already redacted above.
    }
  }
  return safe;
}

export function assertDevelopmentTarget(
  databaseUrl: string,
  environment: NodeJS.ProcessEnv = process.env,
): void {
  const nodeEnv = environment.NODE_ENV?.trim().toLowerCase();
  if (nodeEnv === 'production') {
    throw new Error('Refusing to run db:grant-role when NODE_ENV is set to production.');
  }
  const vercelEnv = environment.VERCEL_ENV?.trim().toLowerCase();
  if (vercelEnv === 'production') {
    throw new Error('Refusing to run db:grant-role when VERCEL_ENV is set to production.');
  }

  let parameters: Client;
  try {
    parameters = new Client({ connectionString: databaseUrl });
  } catch {
    throw new Error('DATABASE_URL is not a valid PostgreSQL connection string.');
  }

  const rawProductionHost = environment.PRODUCTION_DATABASE_HOST?.trim();
  if (!rawProductionHost) {
    return;
  }

  let parsedProductionHost: string;
  try {
    parsedProductionHost = new URL(`https://${rawProductionHost}`).hostname;
  } catch {
    throw new Error('PRODUCTION_DATABASE_HOST must be a hostname, not a URL.');
  }

  const normalizedProductionHost = normalizeHost(rawProductionHost);
  if (normalizeHost(parsedProductionHost) !== normalizedProductionHost) {
    throw new Error('PRODUCTION_DATABASE_HOST must be a hostname, not a URL.');
  }

  if (normalizeHost(parameters.host) === normalizedProductionHost) {
    throw new Error(
      'DATABASE_URL points at PRODUCTION_DATABASE_HOST; refusing to run db:grant-role against a production database.',
    );
  }
}

export async function grantRole(
  address: string,
  role: string,
  databaseUrl: string,
  options: GrantRoleOptions = {},
): Promise<string> {
  const addressResult = readStellarAddress(address, 'Wallet address');
  if (!addressResult.ok) {
    throw new Error(addressResult.error);
  }

  const roleResult = readWalletRole(role);
  if (!roleResult.ok) {
    throw new Error(`Role must be one of: ${WALLET_ROLES.join(', ')}.`);
  }

  if (!databaseUrl || databaseUrl.trim().length === 0) {
    throw new Error('DATABASE_URL is required.');
  }

  assertDevelopmentTarget(databaseUrl, options.environment ?? process.env);

  const createPool = options.createPool ?? ((poolConfig: PoolConfig) => new Pool(poolConfig));
  const pool = createPool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: connectionTimeoutMs,
    query_timeout: connectionTimeoutMs,
    statement_timeout: connectionTimeoutMs,
  });

  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO users (wallet_address)
         VALUES ($1)
         ON CONFLICT (wallet_address) DO NOTHING`,
        [addressResult.value],
      );
      await client.query(
        `INSERT INTO wallet_roles (wallet_address, role, updated_by)
         VALUES ($1, $2, $1)
         ON CONFLICT (wallet_address)
         DO UPDATE SET role = EXCLUDED.role, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [addressResult.value, roleResult.value],
      );
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure when rollback also errors.
      }
      if (error instanceof Error) {
        const sanitized = sanitizeErrorMessage(error.message, databaseUrl);
        if (sanitized !== error.message) {
          // Omit the caught error as cause because it may retain connection credentials.
          throw new Error(sanitized); // eslint-disable-line preserve-caught-error
        }
      }
      throw error;
    } finally {
      client.release();
    }

    return `Role ${roleResult.value} set for G...${addressResult.value.slice(-6)}`;
  } finally {
    await pool.end();
  }
}

export async function main(
  argv: string[] = process.argv.slice(2),
  environment: NodeJS.ProcessEnv = process.env,
  createPool?: (config: PoolConfig) => GrantPool,
): Promise<number> {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  if (args.length !== 2) {
    console.error('Usage: npm run db:grant-role -- <address> <role>');
    return 1;
  }

  const [address, role] = args;
  const databaseUrl = environment.DATABASE_URL;
  try {
    const message = await grantRole(address, role, databaseUrl ?? '', { environment, createPool });
    console.log(message);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(sanitizeErrorMessage(message, databaseUrl));
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  config({ path: ['.env.local', '.env'] });
  process.exitCode = await main();
}
