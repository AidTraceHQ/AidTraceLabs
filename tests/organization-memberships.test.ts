import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const databaseUrl = process.env.TEST_DATABASE_URL_UNPOOLED;
const schema = 'aidtrace_memberships_' + randomBytes(6).toString('hex');

integration('organization membership schema', () => {
  let pool: Pool | undefined;
  let maintenance: Pool | undefined;

  beforeAll(async () => {
    if (!databaseUrl) {
      throw new Error('TEST_DATABASE_URL_UNPOOLED is required for database integration tests.');
    }

    maintenance = new Pool({ connectionString: databaseUrl });
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
      max: 1,
    });

    for (const migration of [
      '001_initial_schema.sql',
      '008_organization_memberships.sql',
      '011_organization_memberships.sql',
    ]) {
      const sql = await readFile(new URL('../migrations/' + migration, import.meta.url), 'utf8');
      await pool.query(sql);
    }
  });

  afterAll(async () => {
    try {
      await pool?.end();
    } finally {
      if (maintenance) {
        try {
          await maintenance.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        } finally {
          await maintenance.end();
        }
      }
    }
  });

  function database(): Pool {
    if (!pool) throw new Error('The PostgreSQL test pool was not initialized.');
    return pool;
  }

  async function createUser(): Promise<string> {
    const wallet = Keypair.random().publicKey();
    await database().query('INSERT INTO users (wallet_address) VALUES ($1)', [wallet]);
    return wallet;
  }

  async function createOrganization(): Promise<string> {
    const wallet = await createUser();
    const suffix = randomBytes(8).toString('hex');
    await database().query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, $2, $3)`,
      [wallet, 'Test organization ' + suffix, 'test-organization-' + suffix],
    );
    return wallet;
  }

  async function insertMembership(
    organizationWallet: string,
    memberWallet: string,
    grantedBy: string,
    role?: string,
  ): Promise<void> {
    await database().query(
      `INSERT INTO organization_memberships (organization_wallet, member_wallet, granted_by, role)
       VALUES ($1, $2, $3, COALESCE($4, 'manager'))`,
      [organizationWallet, memberWallet, grantedBy, role ?? null],
    );
  }

  it('uniquely identifies a wallet membership within each organization', async () => {
    const organization = await createOrganization();
    const otherOrganization = await createOrganization();
    const member = await createUser();
    const grantor = await createUser();

    await insertMembership(organization, member, grantor);
    await expect(insertMembership(organization, member, grantor)).rejects.toMatchObject({
      code: '23505',
    });
    await expect(insertMembership(otherOrganization, member, grantor)).resolves.toBeUndefined();
  });

  it('requires an existing organization, member, and granting user', async () => {
    const organization = await createOrganization();
    const member = await createUser();
    const grantor = await createUser();

    await expect(
      insertMembership(Keypair.random().publicKey(), member, grantor),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      insertMembership(organization, Keypair.random().publicKey(), grantor),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      insertMembership(organization, member, Keypair.random().publicKey()),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('accepts only the defined organization roles and defaults old grants to manager', async () => {
    const organization = await createOrganization();
    const grantor = await createUser();

    for (const role of ['owner', 'manager', 'recorder', 'auditor']) {
      const member = await createUser();
      await insertMembership(organization, member, grantor, role);
      const result = await database().query(
        'SELECT role FROM organization_memberships WHERE organization_wallet = $1 AND member_wallet = $2',
        [organization, member],
      );
      expect(result.rows[0].role).toBe(role);
    }

    const legacyMember = await createUser();
    await insertMembership(organization, legacyMember, grantor);
    const defaultRole = await database().query(
      'SELECT role FROM organization_memberships WHERE organization_wallet = $1 AND member_wallet = $2',
      [organization, legacyMember],
    );
    expect(defaultRole.rows[0].role).toBe('manager');

    await expect(
      insertMembership(organization, await createUser(), grantor, 'admin'),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('removes only the membership while preserving the user and audit history', async () => {
    const organization = await createOrganization();
    const member = await createUser();
    const grantor = await createUser();
    await insertMembership(organization, member, grantor);
    await database().query(
      `INSERT INTO audit_events (id, action, actor_wallet, subject_wallet, summary)
       VALUES ($1, 'organization_membership_granted', $2, $3, 'Membership granted.')`,
      [randomBytes(16).toString('hex'), grantor, member],
    );

    await database().query(
      'DELETE FROM organization_memberships WHERE organization_wallet = $1 AND member_wallet = $2',
      [organization, member],
    );

    const membership = await database().query(
      'SELECT 1 FROM organization_memberships WHERE organization_wallet = $1 AND member_wallet = $2',
      [organization, member],
    );
    const user = await database().query('SELECT 1 FROM users WHERE wallet_address = $1', [member]);
    const auditEvent = await database().query(
      'SELECT 1 FROM audit_events WHERE subject_wallet = $1',
      [member],
    );
    expect(membership.rowCount).toBe(0);
    expect(user.rowCount).toBe(1);
    expect(auditEvent.rowCount).toBe(1);
  });
});
