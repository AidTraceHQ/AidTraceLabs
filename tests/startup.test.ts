import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../scripts/migrate.js';
import {
  assertRequiredMigrationsApplied,
  findMissingMigrations,
  MissingMigrationsError,
  REQUIRED_MIGRATIONS,
  type Queryable,
} from '../server/startup.js';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function fakeDb(versions: string[] | 'no-table'): Queryable {
  return {
    query: (async () => {
      if (versions === 'no-table') throw Object.assign(new Error('missing'), { code: '42P01' });
      return { rows: versions.map((version) => ({ version })) };
    }) as unknown as Queryable['query'],
  };
}

describe('required migration list', () => {
  it('matches the files in migrations/', async () => {
    const directory = fileURLToPath(new URL('../migrations/', import.meta.url));
    const files = (await readdir(directory))
      .filter((file) => /^\d{3}_[a-z0-9_]+\.sql$/.test(file))
      .map((file) => file.replace(/\.sql$/, ''))
      .sort();
    expect([...REQUIRED_MIGRATIONS].sort()).toEqual(files);
  });
});

describe('assertRequiredMigrationsApplied', () => {
  it('resolves when every required migration is recorded', async () => {
    await expect(assertRequiredMigrationsApplied(fakeDb([...REQUIRED_MIGRATIONS]))).resolves.toBe(
      undefined,
    );
  });

  it('names a missing 003_verification_memo', async () => {
    const applied = REQUIRED_MIGRATIONS.filter((v) => v !== '003_verification_memo');
    const error = await assertRequiredMigrationsApplied(fakeDb(applied)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MissingMigrationsError);
    expect((error as Error).message).toContain('003_verification_memo');
    expect((error as Error).message).toContain('npm run db:migrate');
    expect((error as MissingMigrationsError).missing).toEqual(['003_verification_memo']);
  });

  it('reports every migration as missing when schema_migrations does not exist', async () => {
    expect(await findMissingMigrations(fakeDb('no-table'))).toEqual([...REQUIRED_MIGRATIONS]);
  });

  it('rethrows unrelated database errors', async () => {
    const db: Queryable = {
      query: (async () => {
        throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
      }) as unknown as Queryable['query'],
    };
    await expect(assertRequiredMigrationsApplied(db)).rejects.toThrow('connection refused');
  });
});

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('startup against a disposable database', () => {
  const schema = 'aidtrace_startup_test_' + randomBytes(6).toString('hex');
  const connectionString = process.env.TEST_DATABASE_URL_UNPOOLED!;
  let maintenance: Pool;
  let pool: Pool;

  beforeAll(async () => {
    maintenance = new Pool({ connectionString });
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 1 });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await maintenance.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance.end();
  });

  async function startServer(): Promise<{ code: number | null; output: string }> {
    const port = await freePort();
    // The disposable schema belongs to the migration role; the restricted runtime role cannot see it.
    const url = new URL(connectionString);
    url.searchParams.set('options', `-c search_path=${schema}`);
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, DATABASE_URL: url.toString(), PORT: String(port) },
      });
      let output = '';
      const finish = (code: number | null) => resolve({ code, output });
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('listening')) {
          child.kill('SIGTERM');
        }
      });
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.on('exit', finish);
    });
  }

  it('passes the check with every migration applied, then fails once 003_verification_memo is gone', async () => {
    await expect(assertRequiredMigrationsApplied(pool)).resolves.toBeUndefined();
    const ok = await startServer();
    expect(ok.output).toContain('AidTrace API listening');

    await pool.query('DELETE FROM schema_migrations WHERE version = $1', ['003_verification_memo']);
    await expect(assertRequiredMigrationsApplied(pool)).rejects.toThrow(/003_verification_memo/);

    const failed = await startServer();
    expect(failed.code).toBe(1);
    expect(failed.output).toContain('003_verification_memo');
    expect(failed.output).not.toContain('listening');
  });
});
