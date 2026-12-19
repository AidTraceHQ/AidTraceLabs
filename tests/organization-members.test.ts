import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';

const origin = 'http://localhost:5173';
const members = (organization: string, address?: string) =>
  '/api/organizations/' + organization + '/members' + (address ? '/' + address : '');

describe('Organization member routes without a session', () => {
  const organization = Keypair.random().publicKey();
  const member = Keypair.random().publicKey();

  it('rejects every member route with 401', async () => {
    expect((await request(app).get(members(organization))).status).toBe(401);
    const send = { csrfToken: 'x', address: member, role: 'viewer' };
    expect(
      (await request(app).post(members(organization)).set('Origin', origin).send(send)).status,
    ).toBe(401);
    expect(
      (await request(app).patch(members(organization, member)).set('Origin', origin).send(send))
        .status,
    ).toBe(401);
    expect(
      (await request(app).delete(members(organization, member)).set('Origin', origin).send(send))
        .status,
    ).toBe(401);
  });
});

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('Database-backed organization member management', () => {
  const wallets = new Set<string>();
  type Session = { address: string; cookie: string; csrfToken: string };

  async function login(wallet: Keypair): Promise<Session> {
    const address = wallet.publicKey();
    wallets.add(address);
    const challenge = await request(app)
      .post('/api/auth/challenge')
      .set('Origin', origin)
      .send({ address, network: 'testnet' });
    const digest = createHash('sha256')
      .update('Stellar Signed Message:\n')
      .update(challenge.body.message)
      .digest();
    const verified = await request(app)
      .post('/api/auth/verify')
      .set('Origin', origin)
      .send({
        challengeId: challenge.body.challengeId,
        address,
        network: 'testnet',
        signature: Buffer.from(wallet.sign(digest)).toString('base64'),
      });
    expect(verified.status).toBe(200);
    const header = verified.headers['set-cookie'];
    const line = Array.isArray(header) ? header[0] : header;
    return { address, cookie: line.split(';')[0], csrfToken: verified.body.session.csrfToken };
  }

  async function setRole(address: string, role: 'admin' | 'organization', by: string) {
    wallets.add(address);
    await pool.query('INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT DO NOTHING', [
      address,
    ]);
    await pool.query(
      `INSERT INTO wallet_roles (wallet_address, role, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (wallet_address) DO UPDATE SET role = EXCLUDED.role`,
      [address, role, by],
    );
    if (role === 'organization') {
      await pool.query(
        `INSERT INTO organizations (wallet_address, display_name, normalized_name)
         VALUES ($1, 'Org', $2) ON CONFLICT DO NOTHING`,
        [address, 'wallet-' + address.toLowerCase()],
      );
    }
  }

  const call = (
    method: 'post' | 'patch' | 'delete',
    session: Session,
    path: string,
    body: Record<string, unknown> = {},
  ) =>
    request(app)
      [method](path)
      .set('Origin', origin)
      .set('Cookie', session.cookie)
      .send({ csrfToken: session.csrfToken, ...body });

  async function audits(action: string, actor: string, organization: string) {
    const result = await pool.query<{
      subject_wallet: string | null;
      metadata_json: Record<string, unknown>;
    }>(
      `SELECT subject_wallet, metadata_json FROM audit_events
       WHERE action = $1 AND actor_wallet = $2 AND metadata_json->>'organization' = $3
       ORDER BY created_at, id`,
      [action, actor, organization],
    );
    return result.rows;
  }

  beforeAll(async () => {
    await migrate();
  });

  afterAll(async () => {
    const addresses = [...wallets];
    const maintenance = new Pool({ connectionString: process.env.DATABASE_URL_UNPOOLED });
    try {
      await maintenance.query(
        `DELETE FROM audit_events WHERE actor_wallet = ANY($1::text[]) OR subject_wallet = ANY($1::text[])`,
        [addresses],
      );
      await maintenance.query(
        `DELETE FROM organization_members
         WHERE organization_wallet = ANY($1::text[]) OR member_wallet = ANY($1::text[])`,
        [addresses],
      );
      await maintenance.query('DELETE FROM organizations WHERE wallet_address = ANY($1::text[])', [
        addresses,
      ]);
      await maintenance.query(
        'DELETE FROM wallet_roles WHERE wallet_address = ANY($1::text[]) OR updated_by = ANY($1::text[])',
        [addresses],
      );
      await maintenance.query('DELETE FROM sessions WHERE wallet_address = ANY($1::text[])', [
        addresses,
      ]);
      await maintenance.query('DELETE FROM challenges WHERE wallet_address = ANY($1::text[])', [
        addresses,
      ]);
      await maintenance.query('DELETE FROM users WHERE wallet_address = ANY($1::text[])', [
        addresses,
      ]);
    } finally {
      await maintenance.end();
      await pool.end();
    }
  });

  it('lets an organization owner list, add, change and remove members, auditing each mutation', async () => {
    const orgKey = Keypair.random();
    const memberKey = Keypair.random();
    await setRole(orgKey.publicKey(), 'organization', orgKey.publicKey());
    const owner = await login(orgKey);
    const org = owner.address;
    const member = memberKey.publicKey();
    wallets.add(member);

    const empty = await request(app).get(members(org)).set('Cookie', owner.cookie);
    expect(empty.status).toBe(200);
    expect(empty.body.members).toEqual([]);

    const added = await call('post', owner, members(org), { address: member, role: 'viewer' });
    expect(added.status).toBe(201);
    const duplicate = await call('post', owner, members(org), { address: member, role: 'viewer' });
    expect(duplicate.status).toBe(409);
    const invalid = await call('post', owner, members(org), { address: member, role: 'root' });
    expect(invalid.status).toBe(400);

    const listed = await request(app).get(members(org)).set('Cookie', owner.cookie);
    expect(listed.body.members).toMatchObject([{ address: member, role: 'viewer', addedBy: org }]);

    const changed = await call('patch', owner, members(org, member), { role: 'manager' });
    expect(changed.status).toBe(200);
    const missing = await call('patch', owner, members(org, Keypair.random().publicKey()), {
      role: 'manager',
    });
    expect(missing.status).toBe(404);

    const removed = await call('delete', owner, members(org, member));
    expect(removed.status).toBe(200);
    expect((await call('delete', owner, members(org, member))).status).toBe(404);

    expect(await audits('organization_member_added', org, org)).toEqual([
      {
        subject_wallet: member,
        metadata_json: { organization: org, result: 'success', role: 'viewer' },
      },
      { subject_wallet: member, metadata_json: { organization: org, result: 'conflict' } },
      { subject_wallet: null, metadata_json: { organization: org, result: 'invalid' } },
    ]);
    expect(await audits('organization_member_role_changed', org, org)).toMatchObject([
      {
        subject_wallet: member,
        metadata_json: { result: 'success', previousRole: 'viewer', newRole: 'manager' },
      },
      { metadata_json: { result: 'not_found' } },
    ]);
    expect(await audits('organization_member_removed', org, org)).toMatchObject([
      { subject_wallet: member, metadata_json: { result: 'success', previousRole: 'manager' } },
      { subject_wallet: member, metadata_json: { result: 'not_found' } },
    ]);
  });

  it('lets a member with the owner role and a global admin manage members', async () => {
    const orgKey = Keypair.random();
    const coOwnerKey = Keypair.random();
    const adminKey = Keypair.random();
    const target = Keypair.random().publicKey();
    wallets.add(target);
    await setRole(orgKey.publicKey(), 'organization', orgKey.publicKey());
    await setRole(adminKey.publicKey(), 'admin', adminKey.publicKey());
    const owner = await login(orgKey);
    const coOwner = await login(coOwnerKey);
    const admin = await login(adminKey);
    const org = owner.address;

    expect(
      (await call('post', owner, members(org), { address: coOwner.address, role: 'owner' })).status,
    ).toBe(201);
    expect(
      (await call('post', coOwner, members(org), { address: target, role: 'viewer' })).status,
    ).toBe(201);
    expect((await call('patch', admin, members(org, target), { role: 'manager' })).status).toBe(
      200,
    );
    expect((await request(app).get(members(org)).set('Cookie', admin.cookie)).status).toBe(200);
    expect((await call('delete', admin, members(org, target))).status).toBe(200);
    expect(await audits('organization_member_added', coOwner.address, org)).toMatchObject([
      { subject_wallet: target, metadata_json: { result: 'success' } },
    ]);
    expect(await audits('organization_member_role_changed', admin.address, org)).toHaveLength(1);
  });

  it('rejects non-owners with 403, audits the denial, and leaves global roles untouched', async () => {
    const orgKey = Keypair.random();
    const managerKey = Keypair.random();
    const strangerKey = Keypair.random();
    const otherOrgKey = Keypair.random();
    const target = Keypair.random().publicKey();
    wallets.add(target);
    await setRole(orgKey.publicKey(), 'organization', orgKey.publicKey());
    await setRole(otherOrgKey.publicKey(), 'organization', otherOrgKey.publicKey());
    const owner = await login(orgKey);
    const manager = await login(managerKey);
    const stranger = await login(strangerKey);
    const otherOrg = await login(otherOrgKey);
    const org = owner.address;
    await call('post', owner, members(org), { address: manager.address, role: 'manager' });

    for (const session of [manager, stranger, otherOrg]) {
      expect((await request(app).get(members(org)).set('Cookie', session.cookie)).status).toBe(403);
      expect(
        (await call('post', session, members(org), { address: target, role: 'viewer' })).status,
      ).toBe(403);
      expect(
        (await call('patch', session, members(org, manager.address), { role: 'owner' })).status,
      ).toBe(403);
      expect((await call('delete', session, members(org, manager.address))).status).toBe(403);
    }
    const stillManager = await pool.query(
      'SELECT role FROM organization_members WHERE organization_wallet = $1 AND member_wallet = $2',
      [org, manager.address],
    );
    expect(stillManager.rows[0].role).toBe('manager');
    const added = await pool.query('SELECT 1 FROM organization_members WHERE member_wallet = $1', [
      target,
    ]);
    expect(added.rowCount).toBe(0);
    expect(await audits('organization_member_added', manager.address, org)).toMatchObject([
      { subject_wallet: target, metadata_json: { organization: org, result: 'denied' } },
    ]);
    expect(await audits('organization_member_removed', stranger.address, org)).toMatchObject([
      { subject_wallet: manager.address, metadata_json: { result: 'denied' } },
    ]);
    const globalRole = await pool.query('SELECT role FROM wallet_roles WHERE wallet_address = $1', [
      manager.address,
    ]);
    expect(globalRole.rowCount).toBe(0);
  });

  it('enforces CSRF and keeps the organization wallet out of the member table', async () => {
    const orgKey = Keypair.random();
    await setRole(orgKey.publicKey(), 'organization', orgKey.publicKey());
    const owner = await login(orgKey);
    const noCsrf = await request(app)
      .post(members(owner.address))
      .set('Origin', origin)
      .set('Cookie', owner.cookie)
      .send({ address: Keypair.random().publicKey(), role: 'viewer' });
    expect(noCsrf.status).toBe(403);
    const self = await call('post', owner, members(owner.address), {
      address: owner.address,
      role: 'viewer',
    });
    expect(self.status).toBe(409);
    const unknown = await call('post', owner, members(Keypair.random().publicKey()), {
      address: Keypair.random().publicKey(),
      role: 'viewer',
    });
    expect(unknown.status).toBe(403);
  });
});
