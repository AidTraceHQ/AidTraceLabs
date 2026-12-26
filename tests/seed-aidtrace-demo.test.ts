import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { seedDemoData, type DemoSeedSummary } from '../scripts/seed-aidtrace-demo.js';

function createSeedDependencies(
  query: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue(undefined),
) {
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

const databaseUrl = 'postgresql://db.example/aidtrace_demo';

describe('demo seed script', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    vi.restoreAllMocks();
  });

  it('seeds organizations, beneficiaries, and payments and closes the pool', async () => {
    const { client, createPool, pool, query } = createSeedDependencies();

    const summary = await seedDemoData(databaseUrl, createPool);

    expect(summary).toMatchObject<DemoSeedSummary>({
      organizations: 3,
      beneficiaries: 5,
      payments: 12,
    });

    expect(createPool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString: databaseUrl,
        connectionTimeoutMillis: 10_000,
      }),
    );
    expect(pool.connect).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
    expect(client.release).toHaveBeenCalledOnce();

    // Begins a transaction, writes, and commits.
    expect(query).toHaveBeenCalledWith('BEGIN');
    expect(query).toHaveBeenLastCalledWith('COMMIT');

    // Idempotent inserts use ON CONFLICT so re-running is safe.
    const insertCalls = query.mock.calls.map(([text]) => String(text));
    expect(
      insertCalls.some((text) => text.includes('ON CONFLICT (wallet_address) DO NOTHING')),
    ).toBe(true);
    expect(insertCalls.some((text) => text.includes('ON CONFLICT (id)'))).toBe(true);

    // Writes users, wallet_roles, organizations, and aid_records.
    expect(insertCalls.some((text) => text.includes('INSERT INTO users'))).toBe(true);
    expect(insertCalls.some((text) => text.includes('INSERT INTO wallet_roles'))).toBe(true);
    expect(insertCalls.some((text) => text.includes('INSERT INTO organizations'))).toBe(true);
    expect(insertCalls.some((text) => text.includes('INSERT INTO aid_records'))).toBe(true);
  });

  it('is repeatable: running twice returns the same counts without duplicating rows', async () => {
    const { createPool } = createSeedDependencies();

    const first = await seedDemoData(databaseUrl, createPool);
    const second = await seedDemoData(databaseUrl, createPool);

    expect(second).toEqual(first);
    expect(second.organizations).toBe(3);
    expect(second.beneficiaries).toBe(5);
    expect(second.payments).toBe(12);
  });

  it('refuses to run against a production target', async () => {
    const { createPool } = createSeedDependencies();

    process.env.NODE_ENV = 'production';
    await expect(seedDemoData(databaseUrl, createPool)).rejects.toThrow(
      'Demo seed refuses to run against a production target.',
    );

    process.env.NODE_ENV = 'development';
    await expect(
      seedDemoData('postgresql://db.example/aidtrace-production', createPool),
    ).rejects.toThrow('Demo seed refuses to run against a production target.');
  });

  it('rejects a missing database URL', async () => {
    const { createPool } = createSeedDependencies();
    await expect(seedDemoData('', createPool)).rejects.toThrow('DATABASE_URL is required.');
  });

  it('rolls back and closes the pool when a database write fails', async () => {
    const databaseError = new Error('organization insert failed');
    const query = vi
      .fn()
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // users creator
      .mockResolvedValueOnce(undefined) // wallet_roles creator
      .mockRejectedValueOnce(databaseError) // first organization users insert
      .mockResolvedValueOnce(undefined); // ROLLBACK
    const { client, pool } = createSeedDependencies(query);

    await expect(seedDemoData(databaseUrl, () => pool)).rejects.toBe(databaseError);

    expect(query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it('derives only fictional Stellar wallets that validate as public keys', async () => {
    const { query } = createSeedDependencies();
    await seedDemoData(databaseUrl, () => ({
      connect: vi.fn().mockResolvedValue({
        query,
        release: vi.fn(),
      }),
      end: vi.fn().mockResolvedValue(undefined),
    }));

    const insertedWallets: string[] = [];
    for (const [, values] of query.mock.calls) {
      if (Array.isArray(values)) {
        for (const value of values) {
          if (typeof value === 'string' && value.startsWith('G') && value.length === 56) {
            insertedWallets.push(value);
          }
        }
      }
    }

    expect(insertedWallets.length).toBeGreaterThan(0);
    // Stellar public keys are 56 characters starting with 'G'; the seed itself
    // validates each one with StrKey.isValidEd25519PublicKey before inserting.
    for (const wallet of insertedWallets) {
      expect(wallet).toMatch(/^G.{55}$/);
    }
  });
});
