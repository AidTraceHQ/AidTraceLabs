/**
 * tests/audit-entity-links.test.ts
 *
 * Covers migrations/013_audit_entity_links.sql and server/audit-entities.ts
 * against the acceptance criteria from issue #313:
 *
 *   - Rows identify an entity type and a stable id, without beneficiary identifiers.
 *   - Legacy rows (no entity columns) remain valid.
 *   - Runtime audit access stays append-only: UPDATE and DELETE are denied.
 *   - Organization membership is enforced server-side; membership rows carry the
 *     server-side checks used by writeAudit.
 *
 * The integration block requires TEST_DATABASE_URL and is skipped without a
 * live PostgreSQL connection. The structural and unit blocks run everywhere.
 */

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertOrganizationMembership,
  AuditEntityError,
  OrganizationMembershipError,
  validateAuditEntityReference,
  type AuditEntityReference,
} from '../server/audit-entities.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

async function readMigration(): Promise<string> {
  return readFile(join(migrationsDir, '013_audit_entity_links.sql'), 'utf8');
}

function id(): string {
  return randomBytes(16).toString('hex');
}

// ---------------------------------------------------------------------------
// Structural checks — no database required
// ---------------------------------------------------------------------------

describe('013_audit_entity_links.sql — structural checks', () => {
  it('adds nullable entity columns to audit_events', async () => {
    const sql = await readMigration();
    expect(sql).toMatch(/ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS entity_type TEXT/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS entity_id TEXT/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS organization_wallet TEXT/i);
  });

  it('keeps entity_type and entity_id as an all-or-nothing pair', async () => {
    const sql = await readMigration();
    expect(sql).toMatch(/audit_events_entity_pair_check/i);
    expect(sql).toMatch(/\(\(entity_type IS NULL\) = \(entity_id IS NULL\)\)/);
  });

  it('restricts entity_type to organization-scoped entities with no beneficiary type', async () => {
    const sql = await readMigration();
    for (const allowed of [
      'programme',
      'programme_budget',
      'budget_allocation',
      'aid_record',
      'organization',
      'report',
    ]) {
      expect(sql).toContain(`'${allowed}'`);
    }
    expect(sql).not.toMatch(/'beneficiary'/i);
    expect(sql).not.toMatch(/'recipient'/i);
  });

  it('rejects the public pseudonym namespace as an entity id', async () => {
    const sql = await readMigration();
    expect(sql).toMatch(/entity_id NOT LIKE 'Beneficiary-%'/i);
  });

  it('creates the organization_members membership table', async () => {
    const sql = await readMigration();
    expect(sql).toMatch(/CREATE TABLE organization_members/i);
    expect(sql).toMatch(/PRIMARY KEY \(wallet_address, organization_wallet\)/i);
    expect(sql).toMatch(/REFERENCES organizations\(wallet_address\)/i);
    expect(sql).toMatch(/REFERENCES users\(wallet_address\)/i);
  });

  it('installs an append-only guard trigger rejecting UPDATE and DELETE', async () => {
    const sql = await readMigration();
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION audit_events_append_only_guard/i);
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON audit_events/i);
    expect(sql).toMatch(/append-only/i);
  });

  it('keeps runtime grants SELECT and INSERT only', async () => {
    const sql = await readMigration();
    expect(sql).toMatch(/GRANT SELECT, INSERT ON TABLE organization_members TO aidtrace_runtime/i);
    expect(sql).not.toMatch(/GRANT UPDATE/i);
    expect(sql).not.toMatch(/GRANT DELETE/i);
  });

  it('contains no DROP TABLE or TRUNCATE statements', async () => {
    const sql = await readMigration();
    expect(sql).not.toMatch(/DROP\s+TABLE/i);
    expect(sql).not.toMatch(/TRUNCATE/i);
  });

  it('filename matches the migration naming convention', () => {
    expect('013_audit_entity_links.sql').toMatch(/^\d{3}_[a-z0-9_]+\.sql$/);
  });
});

// ---------------------------------------------------------------------------
// Unit checks for server/audit-entities.ts — no database required
// ---------------------------------------------------------------------------

describe('validateAuditEntityReference', () => {
  function ref(overrides: Partial<AuditEntityReference> = {}): AuditEntityReference {
    return { type: 'programme', id: id(), ...overrides };
  }

  it('accepts each organization-scoped entity type', () => {
    for (const type of [
      'programme',
      'programme_budget',
      'budget_allocation',
      'aid_record',
      'organization',
      'report',
    ] as const) {
      expect(() => validateAuditEntityReference(ref({ type }))).not.toThrow();
    }
  });

  it('rejects an unsupported entity type', () => {
    expect(() => validateAuditEntityReference(ref({ type: 'beneficiary' as 'programme' }))).toThrow(
      AuditEntityError,
    );
  });

  it('rejects a blank entity id', () => {
    expect(() => validateAuditEntityReference(ref({ id: '   ' }))).toThrow(AuditEntityError);
  });

  it('rejects a beneficiary pseudonym as an entity id', () => {
    expect(() =>
      validateAuditEntityReference(ref({ id: 'Beneficiary-' + 'a'.repeat(12) })),
    ).toThrow(AuditEntityError);
  });

  it('rejects an organization reference that is not a wallet address', () => {
    expect(() => validateAuditEntityReference(ref({ organization: 'not-a-wallet' }))).toThrow(
      AuditEntityError,
    );
  });

  it('accepts a valid organization reference', () => {
    const wallet = 'G' + 'A'.repeat(55);
    expect(() => validateAuditEntityReference(ref({ organization: wallet }))).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Integration checks — require TEST_DATABASE_URL
// ---------------------------------------------------------------------------

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('013_audit_entity_links.sql — PostgreSQL integration', () => {
  const schema = 'aidtrace_audit_links_' + randomBytes(6).toString('hex');
  const connectionString = process.env.TEST_DATABASE_URL_UNPOOLED;
  let pool: Pool;
  let maintenance: Pool;
  let client: PoolClient;
  let orgWallet: string;
  let memberWallet: string;
  let outsiderWallet: string;

  /** Base tables the migration builds on, mirroring migrations/001. */
  async function applyPrerequisites(): Promise<void> {
    await client.query(`
      CREATE TABLE users (
        wallet_address TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_authenticated_at TIMESTAMPTZ
      );

      CREATE TABLE organizations (
        wallet_address TEXT PRIMARY KEY REFERENCES users(wallet_address),
        display_name TEXT NOT NULL,
        normalized_name TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE aid_records (
        id TEXT PRIMARY KEY,
        organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
        recipient_name TEXT NOT NULL,
        recipient_wallet TEXT NOT NULL,
        purpose TEXT NOT NULL,
        amount_stroops BIGINT NOT NULL CHECK (amount_stroops > 0),
        asset_code TEXT NOT NULL,
        asset_issuer TEXT,
        network TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
        tx_hash TEXT,
        disbursement_date DATE NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        recipient_consent BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL,
        created_by TEXT NOT NULL REFERENCES users(wallet_address),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ,
        void_reason TEXT,
        voided_by TEXT REFERENCES users(wallet_address),
        voided_at TIMESTAMPTZ,
        version INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE audit_events (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        actor_wallet TEXT REFERENCES users(wallet_address),
        subject_wallet TEXT REFERENCES users(wallet_address),
        record_id TEXT REFERENCES aid_records(id),
        summary TEXT NOT NULL,
        metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  beforeAll(async () => {
    maintenance = new Pool({ connectionString });
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({
      connectionString,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    client = await pool.connect();
    await applyPrerequisites();
    await client.query(await readMigration());

    orgWallet = 'G' + randomBytes(27).toString('hex').toUpperCase().slice(0, 55);
    memberWallet = 'G' + randomBytes(27).toString('hex').toUpperCase().slice(0, 55);
    outsiderWallet = 'G' + randomBytes(27).toString('hex').toUpperCase().slice(0, 55);
    const adminWallet = 'G' + randomBytes(27).toString('hex').toUpperCase().slice(0, 55);

    await client.query(`INSERT INTO users (wallet_address) VALUES ($1), ($2), ($3), ($4)`, [
      orgWallet,
      memberWallet,
      outsiderWallet,
      adminWallet,
    ]);
    await client.query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, 'Audit Links Org', $2)`,
      [orgWallet, 'audit-links-org-' + randomBytes(4).toString('hex')],
    );
    await client.query(
      `INSERT INTO organization_members (wallet_address, organization_wallet, role, added_by)
       VALUES ($1, $2, 'member', $3)`,
      [memberWallet, orgWallet, adminWallet],
    );
  });

  afterAll(async () => {
    await client?.release();
    await pool?.end();
    await maintenance.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance.end();
  });

  async function insertAuditRow(
    columns: Partial<{
      action: string;
      actor_wallet: string;
      entity_type: string | null;
      entity_id: string | null;
      organization_wallet: string | null;
    }>,
  ): Promise<string> {
    const rowId = id();
    await client.query(
      `INSERT INTO audit_events (id, action, actor_wallet, summary,
                                 entity_type, entity_id, organization_wallet)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        rowId,
        columns.action ?? 'record.created',
        columns.actor_wallet ?? orgWallet,
        'integration probe',
        columns.entity_type ?? null,
        columns.entity_id ?? null,
        columns.organization_wallet ?? null,
      ],
    );
    return rowId;
  }

  describe('legacy rows and linked inserts', () => {
    it('accepts a legacy row with no entity columns set', async () => {
      const rowId = await insertAuditRow({
        action: 'session.started',
        entity_type: null,
        entity_id: null,
        organization_wallet: null,
      });
      const { rows } = await client.query(
        `SELECT entity_type, entity_id, organization_wallet
         FROM audit_events WHERE id = $1`,
        [rowId],
      );
      expect(rows[0].entity_type).toBeNull();
      expect(rows[0].entity_id).toBeNull();
      expect(rows[0].organization_wallet).toBeNull();
    });

    it('accepts a linked row identifying an entity and its organization', async () => {
      const entityId = id();
      const rowId = await insertAuditRow({
        action: 'programme.budget.allocation',
        entity_type: 'budget_allocation',
        entity_id: entityId,
        organization_wallet: orgWallet,
      });
      const { rows } = await client.query(
        `SELECT entity_type, entity_id, organization_wallet
         FROM audit_events WHERE id = $1`,
        [rowId],
      );
      expect(rows[0].entity_type).toBe('budget_allocation');
      expect(rows[0].entity_id).toBe(entityId);
      expect(rows[0].organization_wallet).toBe(orgWallet);
    });

    it('rejects an entity_type without an entity_id', async () => {
      await expect(insertAuditRow({ entity_type: 'programme', entity_id: null })).rejects.toThrow(
        /entity_pair_check/,
      );
    });

    it('rejects an unsupported entity type', async () => {
      await expect(insertAuditRow({ entity_type: 'beneficiary', entity_id: id() })).rejects.toThrow(
        /entity_type_check/,
      );
    });

    it('rejects a beneficiary pseudonym namespace as an entity id', async () => {
      await expect(
        insertAuditRow({
          entity_type: 'report',
          entity_id: 'Beneficiary-' + 'a'.repeat(12),
        }),
      ).rejects.toThrow(/entity_id_scope_check/);
    });

    it('rejects an organization reference that does not exist', async () => {
      await expect(
        insertAuditRow({
          entity_type: 'organization',
          entity_id: id(),
          organization_wallet: 'G' + 'Z'.repeat(55),
        }),
      ).rejects.toThrow();
    });
  });

  describe('append-only audit access', () => {
    it('denies UPDATE on an audit row', async () => {
      const rowId = await insertAuditRow({});
      await expect(
        client.query('UPDATE audit_events SET summary = $2 WHERE id = $1', [rowId, 'rewritten']),
      ).rejects.toThrow(/append-only/i);
    });

    it('denies DELETE on an audit row', async () => {
      const rowId = await insertAuditRow({});
      await expect(client.query('DELETE FROM audit_events WHERE id = $1', [rowId])).rejects.toThrow(
        /append-only/i,
      );
      const { rows } = await client.query('SELECT 1 FROM audit_events WHERE id = $1', [rowId]);
      expect(rows).toHaveLength(1);
    });
  });

  describe('organization_members table', () => {
    it('accepts a membership row for a member wallet', async () => {
      const wallet = 'G' + randomBytes(27).toString('hex').toUpperCase().slice(0, 55);
      await client.query(`INSERT INTO users (wallet_address) VALUES ($1)`, [wallet]);
      await client.query(
        `INSERT INTO organization_members (wallet_address, organization_wallet, added_by)
         VALUES ($1, $2, $3)`,
        [wallet, orgWallet, memberWallet],
      );
      const { rows } = await client.query(
        `SELECT role FROM organization_members WHERE wallet_address = $1`,
        [wallet],
      );
      expect(rows[0].role).toBe('member');
    });

    it('rejects a duplicate membership row', async () => {
      await expect(
        client.query(
          `INSERT INTO organization_members (wallet_address, organization_wallet, added_by)
           VALUES ($1, $2, $3)`,
          [memberWallet, orgWallet, memberWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects membership in a non-existent organization', async () => {
      await expect(
        client.query(
          `INSERT INTO organization_members (wallet_address, organization_wallet, added_by)
           VALUES ($1, $2, $3)`,
          [outsiderWallet, 'G' + 'Y'.repeat(55), memberWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects an invalid membership role', async () => {
      const wallet = 'G' + randomBytes(27).toString('hex').toUpperCase().slice(0, 55);
      await client.query(`INSERT INTO users (wallet_address) VALUES ($1)`, [wallet]);
      await expect(
        client.query(
          `INSERT INTO organization_members (wallet_address, organization_wallet, role, added_by)
           VALUES ($1, $2, $3, $4)`,
          [wallet, orgWallet, 'owner', memberWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects an explicit self-membership row', async () => {
      await expect(
        client.query(
          `INSERT INTO organization_members (wallet_address, organization_wallet, added_by)
           VALUES ($1, $1, $2)`,
          [orgWallet, memberWallet],
        ),
      ).rejects.toThrow(/not_self/);
    });
  });

  describe('server-side membership enforcement', () => {
    it('allows the organization wallet itself', async () => {
      await expect(
        assertOrganizationMembership(client, orgWallet, orgWallet),
      ).resolves.toBeUndefined();
    });

    it('allows a wallet with a membership row', async () => {
      await expect(
        assertOrganizationMembership(client, memberWallet, orgWallet),
      ).resolves.toBeUndefined();
    });

    it('rejects a wallet without a membership row', async () => {
      await expect(assertOrganizationMembership(client, outsiderWallet, orgWallet)).rejects.toThrow(
        OrganizationMembershipError,
      );
    });
  });
});
