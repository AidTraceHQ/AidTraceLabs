import { vi } from 'vitest';

type Operation = Record<string, unknown>;
type Settled = { sourceAccount: string; ledger: number; operations: Operation[] };

// Local Horizon double: global fetch is replaced, so no request can leave the process. Only
// the configured testnet host is answered; any other URL fails the test loudly.
export function installHorizonMock(allowedHost = 'horizon-testnet.stellar.org') {
  const ledger = new Map<string, Settled>();
  const calls: URL[] = [];
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.host !== allowedHost) throw new Error('Unexpected Horizon host: ' + url.host);
    const segments = url.pathname.split('/').filter(Boolean);
    const settled = ledger.get(segments[segments.indexOf('transactions') + 1] ?? '');
    if (!settled) return new Response('{}', { status: 404 });
    const body = url.pathname.endsWith('/operations')
      ? { _embedded: { records: settled.operations } }
      : {
          successful: true,
          source_account: settled.sourceAccount,
          ledger: settled.ledger,
          created_at: '2026-12-01T10:30:00Z',
        };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock,
    calls,
    settle(hash: string, settled: Settled) {
      ledger.set(hash, settled);
    },
    restore: () => vi.unstubAllGlobals(),
  };
}
