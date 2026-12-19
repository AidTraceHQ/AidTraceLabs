import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = { keyHash: string; windowStart: number; count: number };
const store = new Map<string, Row>();
const queries: unknown[][] = [];

vi.mock('../server/db.js', () => ({
  pool: {
    query: vi.fn(async (_sql: string, params: unknown[]) => {
      queries.push(params);
      const [keyHash, windowStart, , max] = params as [string, Date, Date, number];
      const id = `${keyHash}|${windowStart.getTime()}`;
      const row = store.get(id) ?? { keyHash, windowStart: windowStart.getTime(), count: 0 };
      if (row.count >= max) return { rowCount: 0, rows: [] };
      row.count += 1;
      store.set(id, row);
      return { rowCount: 1, rows: [{ request_count: row.count }] };
    }),
  },
  withTransaction: vi.fn(),
}));

const { createPersistentIpRateLimiter, enforcePersistentLimit, rateLimitKeyHash } =
  await import('../server/rate-limits.js');

const contract = {
  error: 'Too many requests. Wait a few minutes and try again.',
  code: 'rate_limit_exceeded',
};
const wallet = 'GBENEFICIARYWALLETADDRESSEXAMPLE0000000000000000000000000';

function buildApp() {
  const app = express();
  app.get('/public', createPersistentIpRateLimiter('public-read', 60_000, 2), (_q, r) =>
    r.json({ ok: true }),
  );
  app.get('/beneficiary', async (_q, r) => {
    if (!(await enforcePersistentLimit(r, 'beneficiary-read', wallet, 2, 60_000))) return;
    r.json({ ok: true });
  });
  return app;
}

beforeEach(() => {
  store.clear();
  queries.length = 0;
  vi.useRealTimers();
});

describe('persistent sensitive-route limits', () => {
  it('enforces the per-IP persistent limit and returns the existing 429 contract', async () => {
    const app = buildApp();
    expect((await request(app).get('/public')).status).toBe(200);
    expect((await request(app).get('/public')).status).toBe(200);
    const limited = await request(app).get('/public');
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual(contract);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('enforces identifier limits inside handlers with the same contract', async () => {
    const app = buildApp();
    await request(app).get('/beneficiary');
    await request(app).get('/beneficiary');
    const limited = await request(app).get('/beneficiary');
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual(contract);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('starts a fresh count when the window resets', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const app = buildApp();
    await request(app).get('/public');
    await request(app).get('/public');
    expect((await request(app).get('/public')).status).toBe(429);
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'));
    expect((await request(app).get('/public')).status).toBe(200);
  });

  it('stores only keyed hashes, never raw wallet addresses or IPs', async () => {
    const app = buildApp();
    await request(app).get('/public');
    await request(app).get('/beneficiary');
    expect(queries).toHaveLength(2);
    const stored = JSON.stringify(queries);
    expect(stored).not.toContain(wallet);
    expect(stored).not.toContain('127.0.0.1');
    expect(stored).not.toContain('::1');
    for (const params of queries) expect(params[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(queries[1]![0]).toBe(rateLimitKeyHash(`beneficiary-read:${wallet}`));
    // Not a plain SHA-256, so it cannot be recomputed from a guessed address alone.
    const { createHash } = await import('node:crypto');
    expect(queries[1]![0]).not.toBe(
      createHash('sha256').update(`beneficiary-read:${wallet}`).digest('hex'),
    );
  });
});
