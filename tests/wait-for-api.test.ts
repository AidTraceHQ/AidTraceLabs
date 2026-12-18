import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitForApi } from '../scripts/wait-for-api.js';

describe('development API readiness', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('waits for the configured proxy target after a refused connection', async () => {
    const probe = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', probe);
    await waitForApi('http://127.0.0.1:3100');
    expect(probe).toHaveBeenCalledTimes(2);
    expect(String(probe.mock.calls[0][0])).toBe('http://127.0.0.1:3100/api/_healthcheck');
  });

  it('waits through an unavailable response without sending writes', async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.method + ' ' + request.url);
      const ready = requests.length > 1;
      response.writeHead(ready ? 200 : 503).end(JSON.stringify({ ok: ready }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test port');
      await waitForApi('http://127.0.0.1:' + address.port);
      expect(requests).toEqual(['GET /api/_healthcheck', 'GET /api/_healthcheck']);
    } finally {
      server.close();
    }
  });

  it('aborts a stalled probe and reports a startup timeout', async () => {
    vi.stubGlobal(
      'fetch',
      (_url: URL, { signal }: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    await expect(waitForApi('http://localhost:3001', 50)).rejects.toThrow(/API.*50 ms/);
  });
});
