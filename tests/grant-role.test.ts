import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { grantRole, main } from '../scripts/grant-role.js';
import { WALLET_ROLES } from '../server/validation/organization.js';

function createGrantDependencies(query = vi.fn().mockResolvedValue(undefined)) {
  const client = {
    query,
    release: vi.fn(),
  };
  const pool = {
    connect: vi.fn().mockResolvedValue(client),
    end: vi.fn().mockResolvedValue(undefined),
  };
  const createPool = vi.fn(() => pool);
  return { client, createPool, pool, query };
}

const devEnv = {
  NODE_ENV: 'development',
} as NodeJS.ProcessEnv;

const devDatabaseUrl = 'postgresql://aidtrace:super-secret-password@localhost:5432/aidtrace';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('wallet role grant script', () => {
  it.each(WALLET_ROLES)(
    'creates the user row and assigns the %s role in one transaction',
    async (role) => {
      const wallet = Keypair.random().publicKey();
      const { client, createPool, pool, query } = createGrantDependencies();

      await expect(
        grantRole(wallet, role, devDatabaseUrl, { environment: devEnv, createPool }),
      ).resolves.toBe(`Role ${role} set for G...${wallet.slice(-6)}`);

      expect(query).toHaveBeenCalledTimes(4);
      expect(query).toHaveBeenNthCalledWith(1, 'BEGIN');
      expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('INSERT INTO users'), [
        wallet,
      ]);
      expect(query).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining('INSERT INTO wallet_roles'),
        [wallet, role],
      );
      expect(query).toHaveBeenNthCalledWith(3, expect.stringContaining('updated_by'), [
        wallet,
        role,
      ]);
      expect(query).toHaveBeenNthCalledWith(4, 'COMMIT');
      expect(client.release).toHaveBeenCalledOnce();
      expect(pool.end).toHaveBeenCalledOnce();
      expect(createPool).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionTimeoutMillis: 10_000,
          query_timeout: 10_000,
          statement_timeout: 10_000,
        }),
      );
    },
  );

  it('updates an existing wallet role using the upsert conflict clause and rolls back on failure', async () => {
    const wallet = Keypair.random().publicKey();
    const first = createGrantDependencies();

    await expect(
      grantRole(wallet, 'beneficiary', devDatabaseUrl, {
        environment: devEnv,
        createPool: first.createPool,
      }),
    ).resolves.toBe(`Role beneficiary set for G...${wallet.slice(-6)}`);

    const second = createGrantDependencies();
    await expect(
      grantRole(wallet, 'organization', devDatabaseUrl, {
        environment: devEnv,
        createPool: second.createPool,
      }),
    ).resolves.toBe(`Role organization set for G...${wallet.slice(-6)}`);

    expect(second.query).toHaveBeenNthCalledWith(
      3,
      expect.stringMatching(/ON CONFLICT \(wallet_address\)\s+DO UPDATE SET role = EXCLUDED\.role/),
      [wallet, 'organization'],
    );

    const databaseError = new Error('role update failed');
    const failingQuery = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(databaseError)
      .mockResolvedValueOnce(undefined);
    const failing = createGrantDependencies(failingQuery);

    await expect(
      grantRole(wallet, 'admin', devDatabaseUrl, {
        environment: devEnv,
        createPool: failing.createPool,
      }),
    ).rejects.toBe(databaseError);

    expect(failingQuery).toHaveBeenLastCalledWith('ROLLBACK');
    expect(failing.client.release).toHaveBeenCalledOnce();
    expect(failing.pool.end).toHaveBeenCalledOnce();
  });

  it('rejects invalid addresses and secret keys without connecting', async () => {
    const secretKey = Keypair.random().secret();
    const { createPool } = createGrantDependencies();

    for (const invalidAddress of ['', 'not-a-wallet', secretKey]) {
      let message = '';
      try {
        await grantRole(invalidAddress, 'donor', devDatabaseUrl, {
          environment: devEnv,
          createPool,
        });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe('Wallet address must be a valid Stellar address.');
      expect(message).not.toContain(secretKey);
    }
    expect(createPool).not.toHaveBeenCalled();
  });

  it('rejects unsupported roles without connecting', async () => {
    const wallet = Keypair.random().publicKey();
    const { createPool } = createGrantDependencies();

    for (const invalidRole of ['', 'superadmin', 'owner', 'ADMIN']) {
      await expect(
        grantRole(wallet, invalidRole, devDatabaseUrl, {
          environment: devEnv,
          createPool,
        }),
      ).rejects.toThrow('Role must be one of: donor, organization, beneficiary, admin.');
    }
    expect(createPool).not.toHaveBeenCalled();
  });

  it('refuses production targets via NODE_ENV, VERCEL_ENV, or PRODUCTION_DATABASE_HOST without leaking credentials', async () => {
    const wallet = Keypair.random().publicKey();
    const { createPool } = createGrantDependencies();
    const prodPassword = 'prod-only-password-value';
    const prodDatabaseUrl = `postgresql://aidtrace:${prodPassword}@ep-prod-main-pooler.us-east-2.aws.neon.tech:5432/aidtrace?sslmode=verify-full`;

    for (const env of [
      { NODE_ENV: 'production' },
      { NODE_ENV: 'development', VERCEL_ENV: 'production' },
      {
        NODE_ENV: 'development',
        PRODUCTION_DATABASE_HOST: 'ep-prod-main.us-east-2.aws.neon.tech',
      },
      {
        NODE_ENV: 'development',
        PRODUCTION_DATABASE_HOST: 'EP-PROD-MAIN-POOLER.US-EAST-2.AWS.NEON.TECH.',
      },
      {
        NODE_ENV: 'development',
        PRODUCTION_DATABASE_HOST: 'https://ep-prod-main.us-east-2.aws.neon.tech',
      },
    ] as NodeJS.ProcessEnv[]) {
      let message = '';
      try {
        await grantRole(wallet, 'admin', prodDatabaseUrl, { environment: env, createPool });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain(prodDatabaseUrl);
      expect(message).not.toContain(prodPassword);
    }

    expect(createPool).not.toHaveBeenCalled();
  });

  it('allows development targets when PRODUCTION_DATABASE_HOST names a different host', async () => {
    const wallet = Keypair.random().publicKey();
    const { createPool } = createGrantDependencies();

    await expect(
      grantRole(wallet, 'donor', devDatabaseUrl, {
        environment: {
          NODE_ENV: 'development',
          PRODUCTION_DATABASE_HOST: 'prod.db.example.com',
        },
        createPool,
      }),
    ).resolves.toBe(`Role donor set for G...${wallet.slice(-6)}`);
  });

  it('handles CLI arguments and redacts connection strings and credentials from error output', async () => {
    const wallet = Keypair.random().publicKey();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(main([wallet], { ...devEnv, DATABASE_URL: devDatabaseUrl })).resolves.toBe(1);
    expect(errorSpy).toHaveBeenCalledWith('Usage: npm run db:grant-role -- <address> <role>');

    const secretPassword = 'cli-secret-password';
    const secretUrl = `postgresql://aidtrace:${secretPassword}@db.example.test:5432/aidtrace`;
    const failingPool = {
      connect: vi
        .fn()
        .mockRejectedValue(
          new Error(`connect failed for ${secretUrl} with password ${secretPassword}`),
        ),
      end: vi.fn().mockResolvedValue(undefined),
    };

    await expect(
      main(
        ['--', wallet, 'organization'],
        { ...devEnv, DATABASE_URL: secretUrl },
        () => failingPool,
      ),
    ).resolves.toBe(1);

    const printedError = String(errorSpy.mock.calls[1]?.[0]);
    expect(printedError).not.toContain(secretUrl);
    expect(printedError).not.toContain(secretPassword);
    expect(printedError).toContain('[redacted DATABASE_URL]');

    const ok = createGrantDependencies();
    await expect(
      main([wallet, 'admin'], { ...devEnv, DATABASE_URL: devDatabaseUrl }, ok.createPool),
    ).resolves.toBe(0);
    expect(logSpy).toHaveBeenCalledWith(`Role admin set for G...${wallet.slice(-6)}`);
  });
});
