import { setTimeout as delay } from 'node:timers/promises';

export async function waitForApi(target: string, timeoutMs = 30_000): Promise<void> {
  const health = new URL(target);
  health.pathname = health.pathname.replace(/\/$/, '') + '/api/_healthcheck';
  const signal = AbortSignal.timeout(timeoutMs);

  while (!signal.aborted) {
    try {
      const response = await fetch(health, { signal, redirect: 'error' });
      const body = await response.json();
      if (response.ok && body?.ok === true) return;
    } catch {
      // The API process may still be starting or the deadline may have expired.
    }
    if (!signal.aborted) await delay(200);
  }

  throw new Error(`AidTrace API at ${health.origin} was not ready within ${timeoutMs} ms.`);
}
