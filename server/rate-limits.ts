import './environment.js';
import { rateLimit } from 'express-rate-limit';
import { createHmac } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { integerEnvironmentVariable } from './environment.js';
import { pool } from './db.js';
import { resolvePseudonymSecret } from './pseudonym.js';

const rateLimitExceededMessage = {
  error: 'Too many requests. Wait a few minutes and try again.',
  code: 'rate_limit_exceeded',
} as const;

export function createIpRateLimiter(windowMs: number, limit: number) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: rateLimitExceededMessage,
  });
}

export function createApiIpRateLimiter(windowMs: number, limit: number) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: rateLimitExceededMessage,
    skip: (request) =>
      request.method === 'GET' &&
      (request.path === '/transparency' || request.path === '/_healthcheck'),
  });
}

export const apiIpRateLimit = createApiIpRateLimiter(
  integerEnvironmentVariable('API_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000),
  integerEnvironmentVariable('API_RATE_LIMIT_MAX', 120),
);

export const publicReadIpRateLimit = createIpRateLimiter(
  integerEnvironmentVariable('PUBLIC_READ_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000),
  integerEnvironmentVariable('PUBLIC_READ_RATE_LIMIT_MAX', 600),
);

export const authIpRateLimit = createIpRateLimiter(
  integerEnvironmentVariable('AUTH_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000),
  integerEnvironmentVariable('AUTH_RATE_LIMIT_MAX', 20),
);

/**
 * Persistent, database-backed fixed-window limiter (table `rate_limits`).
 *
 * Only an HMAC-SHA256 of `scope:identifier` is stored, keyed by a secret derived from
 * PSEUDONYM_SECRET, so wallet addresses and IPs never appear in the table and cannot be
 * recovered by hashing guesses without the secret.
 */
export function rateLimitKeyHash(key: string): string {
  return createHmac('sha256', resolvePseudonymSecret())
    .update('aidtrace-rate-limit:')
    .update(key)
    .digest('hex');
}

export type PersistentLimitResult = { allowed: boolean; retryAfterSeconds: number };

export async function consumePersistentLimit(
  key: string,
  max: number,
  windowMs: number,
): Promise<PersistentLimitResult> {
  const now = Date.now();
  const windowStart = new Date(Math.floor(now / windowMs) * windowMs);
  const expiresAt = new Date(windowStart.getTime() + windowMs);
  const result = await pool.query(
    `INSERT INTO rate_limits (key_hash, window_start, request_count, expires_at)
     VALUES ($1, $2, 1, $3)
     ON CONFLICT (key_hash, window_start)
     DO UPDATE SET request_count = rate_limits.request_count + 1
     WHERE rate_limits.request_count < $4
     RETURNING request_count`,
    [rateLimitKeyHash(key), windowStart, expiresAt, max],
  );
  return {
    allowed: result.rowCount === 1,
    retryAfterSeconds: Math.max(1, Math.ceil((expiresAt.getTime() - now) / 1000)),
  };
}

/** Sends the repository's standard 429 contract (same body and Retry-After as the IP limiters). */
export function sendRateLimited(response: Response, retryAfterSeconds: number) {
  response.status(429).set('Retry-After', String(retryAfterSeconds)).json(rateLimitExceededMessage);
}

/** Persistent limit for an identifier (e.g. a session wallet) inside a route handler. */
export async function enforcePersistentLimit(
  response: Response,
  scope: string,
  identifier: string,
  max: number,
  windowMs: number,
): Promise<boolean> {
  const result = await consumePersistentLimit(`${scope}:${identifier}`, max, windowMs);
  if (!result.allowed) sendRateLimited(response, result.retryAfterSeconds);
  return result.allowed;
}

/** Persistent per-client-IP limit middleware (fails open on store errors). Honors `trust proxy`. */
export function createPersistentIpRateLimiter(scope: string, windowMs: number, max: number) {
  return (request: Request, response: Response, next: NextFunction) => {
    consumePersistentLimit(`${scope}:ip:${request.ip ?? 'unknown'}`, max, windowMs).then(
      (result) => (result.allowed ? next() : sendRateLimited(response, result.retryAfterSeconds)),
      // Fail open: the in-memory per-IP limiter still applies, and a limiter-store outage must
      // not make public reads (or their validation errors) unavailable. Nothing identifying is logged.
      () => next(),
    );
  };
}

/** Documented limits for sensitive routes. Maximums are overridable; windows are fixed. */
export const sensitiveRouteLimits = {
  publicRead: {
    scope: 'public-read',
    windowMs: 15 * 60 * 1000,
    max: integerEnvironmentVariable('PERSISTENT_PUBLIC_READ_RATE_LIMIT_MAX', 300),
  },
  beneficiaryRead: {
    scope: 'beneficiary-read',
    windowMs: 60 * 1000,
    max: integerEnvironmentVariable('BENEFICIARY_READ_RATE_LIMIT_MAX', 60),
  },
  recordCreate: {
    scope: 'record-create',
    windowMs: 60 * 1000,
    max: integerEnvironmentVariable('RECORD_CREATE_RATE_LIMIT_MAX', 20),
  },
} as const;

export const persistentPublicReadRateLimit = createPersistentIpRateLimiter(
  sensitiveRouteLimits.publicRead.scope,
  sensitiveRouteLimits.publicRead.windowMs,
  sensitiveRouteLimits.publicRead.max,
);
