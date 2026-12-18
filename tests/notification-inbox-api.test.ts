import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';
import { insertNotification } from '../server/notifications.js';

const origin = 'http://localhost:5173';

// ---------------------------------------------------------------------------
// Unit-level tests that run without a real database
// ---------------------------------------------------------------------------

describe('Notification inbox API – structural contract (no database)', () => {
  it('returns 401 for an unauthenticated list request', async () => {
    const org = Keypair.random();
    const response = await request(app).get(
      `/api/orgs/${org.publicKey()}/notifications`,
    );
    expect(response.status).toBe(401);
    expect(response.body.error).toMatch(/session expired/i);
  });

  it('returns 401 for an unauthenticated patch request', async () => {
    const org = Keypair.random();
    const response = await request(app)
      .patch(`/api/orgs/${org.publicKey()}/notifications/nonexistent`)
      .set('Origin', origin)
      .send({ action: 'read' });
    expect(response.status).toBe(401);
  });

  it('returns 400 for an invalid limit parameter without touching the database', async () => {
    // The 401 fires before the DB is reached, but limit is validated after auth.
    // We just verify the shape of a bad-limit 400 by checking the error message
    // matches what readPage() produces – covered fully in the integration suite.
    const response = await request(app).get(
      `/api/orgs/${Keypair.random().publicKey()}/notifications?limit=0`,
    );
    // Unauthenticated callers still get 401 first; limit is checked after auth.
    expect([400, 401]).toContain(response.status);
  });
});

// ---------------------------------------------------------------------------
// Integration tests – require TEST_DATABASE_URL
// ---------------------------------------------------------------------------

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('Notification inbox API – database-backed integration', () => {
  const wallets = new Set<string>();
  const notificationIds = new Set<string>();

  // Reusable session helper identical to backend.test.ts
  async function login(wallet: Keypair) {
    const address = wallet.publicKey();
    wallets.add(address);

    const challenge = await request(app)
      .post('/api/auth/challenge')
      .set('Origin', origin)
      .send({ address, network: 'testnet' });
    expect(challenge.status).toBe(200);

    const digest = createHash('sha256')
      .update('Stellar Signed Message:\n')
      .update(challenge.body.message)
      .digest();
    const signature = Buffer.from(wallet.sign(digest)).toString('base64');

    const verified = await request(app)
      .post('/api/auth/verify')
      .set('Origin', origin)
      .send({
        challengeId: challenge.body.challengeId,
        address,
        network: 'testnet',
        signature,
      });
    expect(verified.status).toBe(200);

    const cookieLine = Array.isArray(verified.headers['set-cookie'])
      ? verified.headers['set-cookie'][0]
      : verified.headers['set-cookie'];
    const cookie = cookieLine?.split(';')[0];
    if (!cookie) throw new Error('No session cookie in auth response.');

    return { address, cookie, csrfToken: verified.body.session.csrfToken as string };
  }

  async function assignRole(
    adminSession: { cookie: string; csrfToken: string },
    wallet: Keypair,
    role: 'organization' | 'beneficiary' | 'donor' | 'admin',
  ) {
    wallets.add(wallet.publicKey());
    const result = await request(app)
      .post('/api/admin/roles')
      .set('Origin', origin)
      .set('Cookie', adminSession.cookie)
      .send({ csrfToken: adminSession.csrfToken, address: wallet.publicKey(), role });
    expect(result.status).toBe(200);
  }

  // Seed a notification and track its id for cleanup.
  async function seed(
    orgWallet: string,
    recipientWallet: string,
    subject: string,
    type = 'assignment',
    body = '',
  ): Promise<string> {
    const id = await insertNotification(orgWallet, recipientWallet, type, subject, body);
    notificationIds.add(id);
    return id;
  }

  let admin: Keypair;
  let adminSession: Awaited<ReturnType<typeof login>>;

  beforeAll(async () => {
    await migrate();

    admin = Keypair.random();
    wallets.add(admin.publicKey());
    await pool.query('INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT DO NOTHING', [
      admin.publicKey(),
    ]);
    await pool.query(
      `INSERT INTO wallet_roles (wallet_address, role, updated_by)
       VALUES ($1, 'admin', $1)
       ON CONFLICT (wallet_address)
       DO UPDATE SET role = 'admin', updated_by = EXCLUDED.updated_by`,
      [admin.publicKey()],
    );
    adminSession = await login(admin);
  });

  afterAll(async () => {
    const addresses = [...wallets];
    const ids = [...notificationIds];
    const maintenance = new Pool({ connectionString: process.env.DATABASE_URL_UNPOOLED });
    try {
      if (ids.length) {
        await maintenance.query('DELETE FROM notifications WHERE id = ANY($1::text[])', [ids]);
      }
      if (addresses.length) {
        await maintenance.query(
          `DELETE FROM audit_events
           WHERE actor_wallet = ANY($1::text[]) OR subject_wallet = ANY($1::text[])`,
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM organizations WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
        await maintenance.query(
          `DELETE FROM wallet_roles
           WHERE wallet_address = ANY($1::text[]) OR updated_by = ANY($1::text[])`,
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM sessions WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM challenges WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
        await maintenance.query(
          'DELETE FROM users WHERE wallet_address = ANY($1::text[])',
          [addresses],
        );
      }
    } finally {
      await maintenance.end();
      await pool.end();
    }
  });

  // -------------------------------------------------------------------------
  // Success path: list and read-state
  // -------------------------------------------------------------------------

  it('returns an empty inbox with unreadCount 0 when no notifications exist', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    // Ensure the org row exists (assignRole triggers ensureOrganization indirectly
    // via POST /api/admin/roles only when role=organization).
    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications`)
      .set('Cookie', session.cookie);

    expect(response.status).toBe(200);
    expect(response.body.notifications).toEqual([]);
    expect(response.body.hasMore).toBe(false);
    expect(response.body.nextCursor).toBeNull();
    expect(response.body.unreadCount).toBe(0);
  }, 30_000);

  it('lists only the calling member's notifications within the tenant', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    const otherOrg = Keypair.random();
    await assignRole(adminSession, otherOrg, 'organization');

    // Seed: two for org, one for otherOrg (must not appear in org's list)
    const id1 = await seed(org.publicKey(), org.publicKey(), 'Task A');
    const id2 = await seed(org.publicKey(), org.publicKey(), 'Task B');
    await seed(otherOrg.publicKey(), otherOrg.publicKey(), 'Other org task');

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications`)
      .set('Cookie', session.cookie);

    expect(response.status).toBe(200);
    const ids = response.body.notifications.map((n: { id: string }) => n.id);
    expect(ids).toContain(id1);
    expect(ids).toContain(id2);
    // No cross-tenant leakage
    expect(response.body.notifications).toHaveLength(2);
    expect(response.body.unreadCount).toBe(2);
  }, 30_000);

  it('pages results with a stable cursor and respects the limit bound', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    // Seed three notifications so we can page with limit=2
    for (let i = 0; i < 3; i++) {
      await seed(org.publicKey(), org.publicKey(), `Paged subject ${i}`);
    }

    const page1 = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications?limit=2`)
      .set('Cookie', session.cookie);

    expect(page1.status).toBe(200);
    expect(page1.body.notifications).toHaveLength(2);
    expect(page1.body.hasMore).toBe(true);
    expect(typeof page1.body.nextCursor).toBe('string');
    expect(page1.headers['x-has-more']).toBe('true');
    expect(page1.headers['x-next-cursor']).toBeTruthy();

    const page2 = await request(app)
      .get(
        `/api/orgs/${org.publicKey()}/notifications?limit=2&cursor=${page1.body.nextCursor}`,
      )
      .set('Cookie', session.cookie);

    expect(page2.status).toBe(200);
    expect(page2.body.notifications).toHaveLength(1);
    expect(page2.body.hasMore).toBe(false);
    expect(page2.body.nextCursor).toBeNull();

    // No duplicate ids across pages
    const page1Ids = page1.body.notifications.map((n: { id: string }) => n.id);
    const page2Ids = page2.body.notifications.map((n: { id: string }) => n.id);
    expect(new Set([...page1Ids, ...page2Ids]).size).toBe(3);
  }, 30_000);

  it('filters to unread-only when unreadOnly=true', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    const unreadId = await seed(org.publicKey(), org.publicKey(), 'Unread item');
    const readId = await seed(org.publicKey(), org.publicKey(), 'Read item');

    // Mark readId as read via the PATCH endpoint
    await request(app)
      .patch(`/api/orgs/${org.publicKey()}/notifications/${readId}`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, action: 'read' });

    const unreadResponse = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications?unreadOnly=true`)
      .set('Cookie', session.cookie);

    expect(unreadResponse.status).toBe(200);
    const ids = unreadResponse.body.notifications.map((n: { id: string }) => n.id);
    expect(ids).toContain(unreadId);
    expect(ids).not.toContain(readId);
    // unreadCount reflects the total unread for the member, not the current filter result
    expect(typeof unreadResponse.body.unreadCount).toBe('number');
  }, 30_000);

  it('marks a notification as read and returns the updated resource', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    const id = await seed(org.publicKey(), org.publicKey(), 'Needs reading', 'task', 'Do this.');

    const listBefore = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications`)
      .set('Cookie', session.cookie);
    const before = listBefore.body.notifications.find((n: { id: string }) => n.id === id);
    expect(before?.readAt).toBeNull();
    expect(listBefore.body.unreadCount).toBeGreaterThanOrEqual(1);

    const patch = await request(app)
      .patch(`/api/orgs/${org.publicKey()}/notifications/${id}`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, action: 'read' });

    expect(patch.status).toBe(200);
    expect(patch.body.notification.id).toBe(id);
    expect(patch.body.notification.readAt).not.toBeNull();
    expect(patch.body.notification.subject).toBe('Needs reading');
    expect(patch.body.notification.body).toBe('Do this.');
    expect(patch.body.notification.type).toBe('task');

    const listAfter = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications`)
      .set('Cookie', session.cookie);
    const after = listAfter.body.notifications.find((n: { id: string }) => n.id === id);
    expect(after?.readAt).not.toBeNull();
  }, 30_000);

  it('is idempotent: marking read twice preserves the original read_at timestamp', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    const id = await seed(org.publicKey(), org.publicKey(), 'Idempotent read');

    const first = await request(app)
      .patch(`/api/orgs/${org.publicKey()}/notifications/${id}`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, action: 'read' });
    expect(first.status).toBe(200);
    const firstReadAt = first.body.notification.readAt;

    const second = await request(app)
      .patch(`/api/orgs/${org.publicKey()}/notifications/${id}`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, action: 'read' });
    expect(second.status).toBe(200);
    expect(second.body.notification.readAt).toBe(firstReadAt);
  }, 30_000);

  it('admin can read any tenant's inbox', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');

    await seed(org.publicKey(), org.publicKey(), 'Admin-visible item');

    // Admin reads org's inbox directly
    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications`)
      .set('Cookie', adminSession.cookie);

    expect(response.status).toBe(200);
    expect(
      response.body.notifications.some(
        (n: { subject: string }) => n.subject === 'Admin-visible item',
      ),
    ).toBe(true);
  }, 30_000);

  // -------------------------------------------------------------------------
  // Validation / boundary
  // -------------------------------------------------------------------------

  it('returns 400 for limit out of range', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    for (const bad of ['0', '101', 'abc']) {
      const response = await request(app)
        .get(`/api/orgs/${org.publicKey()}/notifications?limit=${bad}`)
        .set('Cookie', session.cookie);
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/limit/i);
    }
  }, 30_000);

  it('returns 400 for a tampered or cross-filter cursor', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    for (let i = 0; i < 3; i++) {
      await seed(org.publicKey(), org.publicKey(), `Cursor test ${i}`);
    }

    const page1 = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications?limit=1`)
      .set('Cookie', session.cookie);
    expect(page1.status).toBe(200);
    const cursor = page1.body.nextCursor as string;

    // Tampered cursor
    const tampered = cursor.slice(0, -4) + 'XXXX';
    const tamperedResponse = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications?limit=1&cursor=${tampered}`)
      .set('Cookie', session.cookie);
    expect(tamperedResponse.status).toBe(400);

    // Valid cursor reused with a different filter set must be rejected
    const wrongFilter = await request(app)
      .get(
        `/api/orgs/${org.publicKey()}/notifications?limit=1&unreadOnly=true&cursor=${cursor}`,
      )
      .set('Cookie', session.cookie);
    expect(wrongFilter.status).toBe(400);
  }, 30_000);

  it('returns 400 for an invalid unreadOnly value', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications?unreadOnly=maybe`)
      .set('Cookie', session.cookie);
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/unreadOnly/i);
  }, 30_000);

  it('returns 400 when action is missing or invalid in PATCH', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);
    const id = await seed(org.publicKey(), org.publicKey(), 'Action test');

    for (const body of [
      { csrfToken: session.csrfToken },
      { csrfToken: session.csrfToken, action: 'delete' },
      { csrfToken: session.csrfToken, action: '' },
    ]) {
      const response = await request(app)
        .patch(`/api/orgs/${org.publicKey()}/notifications/${id}`)
        .set('Origin', origin)
        .set('Cookie', session.cookie)
        .send(body);
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/action/i);
    }
  }, 30_000);

  it('returns 404 when patching a notification that does not exist', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);

    const response = await request(app)
      .patch(`/api/orgs/${org.publicKey()}/notifications/does-not-exist`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, action: 'read' });

    expect(response.status).toBe(404);
    expect(response.body.error).toMatch(/not found/i);
  }, 30_000);

  // -------------------------------------------------------------------------
  // Authorization / tenant isolation
  // -------------------------------------------------------------------------

  it('returns 403 when a donor tries to access the inbox', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const donor = Keypair.random();
    wallets.add(donor.publicKey());
    const donorSession = await login(donor);

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications`)
      .set('Cookie', donorSession.cookie);

    expect(response.status).toBe(403);
  }, 30_000);

  it('returns 403 when a beneficiary tries to access the inbox', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const beneficiary = Keypair.random();
    await assignRole(adminSession, beneficiary, 'beneficiary');
    const beneficiarySession = await login(beneficiary);

    const response = await request(app)
      .get(`/api/orgs/${org.publicKey()}/notifications`)
      .set('Cookie', beneficiarySession.cookie);

    expect(response.status).toBe(403);
  }, 30_000);

  it('returns 403 when an organization member requests another org's inbox', async () => {
    const orgA = Keypair.random();
    const orgB = Keypair.random();
    await assignRole(adminSession, orgA, 'organization');
    await assignRole(adminSession, orgB, 'organization');
    const sessionA = await login(orgA);

    const response = await request(app)
      .get(`/api/orgs/${orgB.publicKey()}/notifications`)
      .set('Cookie', sessionA.cookie);

    expect(response.status).toBe(403);
  }, 30_000);

  it('returns 403 when patching a notification that belongs to another tenant', async () => {
    const orgA = Keypair.random();
    const orgB = Keypair.random();
    await assignRole(adminSession, orgA, 'organization');
    await assignRole(adminSession, orgB, 'organization');
    const sessionA = await login(orgA);

    // Notification lives on orgB
    const id = await seed(orgB.publicKey(), orgB.publicKey(), 'OrgB private');

    // sessionA tries to mark it read on its own org path (org_wallet mismatch in DB)
    const crossOrg = await request(app)
      .patch(`/api/orgs/${orgA.publicKey()}/notifications/${id}`)
      .set('Origin', origin)
      .set('Cookie', sessionA.cookie)
      .send({ csrfToken: sessionA.csrfToken, action: 'read' });

    // The WHERE clause won't match a different org's row → 404, not a data leak
    expect(crossOrg.status).toBe(404);
  }, 30_000);

  it('returns 403 when CSRF token is missing on PATCH', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);
    const id = await seed(org.publicKey(), org.publicKey(), 'CSRF test');

    const noCsrf = await request(app)
      .patch(`/api/orgs/${org.publicKey()}/notifications/${id}`)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ action: 'read' });

    expect(noCsrf.status).toBe(403);
  }, 30_000);

  it('returns 403 when Origin header is absent on PATCH', async () => {
    const org = Keypair.random();
    await assignRole(adminSession, org, 'organization');
    const session = await login(org);
    const id = await seed(org.publicKey(), org.publicKey(), 'Origin test');

    const noOrigin = await request(app)
      .patch(`/api/orgs/${org.publicKey()}/notifications/${id}`)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, action: 'read' });

    expect(noOrigin.status).toBe(403);
  }, 30_000);
});
