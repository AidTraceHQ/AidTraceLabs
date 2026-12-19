import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { canPerform } from '../server/organization-policy.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

const docPath = fileURLToPath(new URL('../docs/in-app-notifications.md', import.meta.url));
const doc = readFileSync(docPath, 'utf8');
const jsonBlocks = [...doc.matchAll(/```json\n([\s\S]*?)\n```/g)].map(
  (match) => JSON.parse(match[1]!) as Record<string, unknown>,
);

const ALLOWED_NOTIFICATION_FIELDS = new Set([
  'id',
  'organizationWallet',
  'recipientWallet',
  'category',
  'eventType',
  'subjectType',
  'subjectId',
  'summary',
  'createdAt',
  'readAt',
]);

const EXCLUDED_SENSITIVE_FIELDS = [
  'recipientName',
  'recipientAddress',
  'note',
  'txHash',
  'destination',
  'ledger',
  'memo',
  'memoType',
  'evidenceKey',
  'sessionToken',
  'csrfToken',
];

const DOCUMENTED_CATEGORIES = ['verification', 'records', 'disputes', 'membership'];

describe('in-app notifications documentation and privacy boundaries', () => {
  afterEach(() => vi.restoreAllMocks());

  it('resolves every relative markdown link to an existing repository file', () => {
    const links = [...doc.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)]
      .map((match) => match[1]!)
      .filter((target) => !/^https?:\/\//.test(target));

    expect(links.length).toBeGreaterThan(0);
    for (const target of links) {
      expect(existsSync(resolve(dirname(docPath), target)), `missing link target: ${target}`).toBe(
        true,
      );
    }
  });

  it('matches live runtime reality: notification routes are not mounted on main and private routes deny anonymous callers', async () => {
    expect(doc).toMatch(/not yet implemented on `main`/i);

    const inboxResponse = await request(app).get('/api/notifications');
    expect(inboxResponse.status).toBe(404);
    expect(inboxResponse.body).toEqual({ error: 'Route not found.' });

    const prefsResponse = await request(app).get('/api/notifications/preferences');
    expect(prefsResponse.status).toBe(404);
    expect(prefsResponse.body).toEqual({ error: 'Route not found.' });

    const orgsResponse = await request(app).get('/api/organizations');
    expect(orgsResponse.status).toBe(401);
    expect(orgsResponse.headers['cache-control']).toBe('no-store');
  });

  it('keeps documented notification and preference examples within the privacy allowlist', () => {
    expect(jsonBlocks).toHaveLength(2);
    const [notificationExample, preferenceExample] = jsonBlocks as [
      Record<string, unknown>,
      { categories: Record<string, unknown> },
    ];

    // Accepted display fields only.
    for (const key of Object.keys(notificationExample)) {
      expect(ALLOWED_NOTIFICATION_FIELDS.has(key), `unexpected display field: ${key}`).toBe(true);
    }
    expect(Object.keys(notificationExample).sort()).toEqual(
      [...ALLOWED_NOTIFICATION_FIELDS].sort(),
    );

    // Denied/excluded sensitive fields never appear in the notification example.
    for (const forbidden of EXCLUDED_SENSITIVE_FIELDS) {
      expect(notificationExample).not.toHaveProperty(forbidden);
    }

    // Explicit boolean defaults for every documented category and no undocumented categories.
    expect(Object.keys(preferenceExample.categories).sort()).toEqual(
      [...DOCUMENTED_CATEGORIES].sort(),
    );
    for (const category of DOCUMENTED_CATEGORIES) {
      expect(typeof preferenceExample.categories[category]).toBe('boolean');
    }
  });

  it('documents deduplication, read-state idempotency, immutable history, and matches default-deny organization scoping', () => {
    expect(doc).toMatch(/ON CONFLICT DO NOTHING/);
    expect(doc).toMatch(/idempotent/i);
    expect(doc).toMatch(/never.*rewrite.*existing\s+notification/is);
    expect(doc).toMatch(/External delivery is out of scope/i);

    const orgA = Keypair.random().publicKey();
    const orgB = Keypair.random().publicKey();

    // Accepted tenant case: member acting inside their authorized organization.
    expect(canPerform({ organizationWallet: orgA, role: 'auditor' }, orgA, 'record:read')).toBe(
      true,
    );

    // Denied/boundary cases: cross-organization access and unknown role are rejected.
    expect(canPerform({ organizationWallet: orgA, role: 'owner' }, orgB, 'record:read')).toBe(
      false,
    );
    expect(canPerform({ organizationWallet: orgA, role: 'unknown' }, orgA, 'record:read')).toBe(
      false,
    );
    expect(canPerform(null, orgA, 'record:read')).toBe(false);
  });
});
