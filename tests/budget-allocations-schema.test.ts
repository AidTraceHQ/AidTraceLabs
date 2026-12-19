/**
 * tests/budget-allocations-schema.test.ts
 *
 * Covers migrations/016_budget_allocations.sql against the acceptance criteria
 * from issue #325:
 *
 *   - Each allocation references an approved budget version.
 *   - Exact positive amounts are stored (NUMERIC(20,0), no silent truncation).
 *   - Allocation history is retained (corrections append; nothing is deleted).
 *   - Committed, approved, allocated, and disbursed amounts remain separately
 *     represented in distinct columns / tables.
 *
 * The integration describe block requires TEST_DATABASE_URL and is skipped in
 * environments without a real PostgreSQL connection (CI without a DB service,
 * local runs without .env.local).  The structural describe block runs everywhere.
 */

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

async function readMigration(filename: string): Promise<string> {
  return readFile(join(migrationsDir, filename), 'utf8');
}

/** Minimal prerequisite DDL — only the tables our migration references. */
async function applyPrerequisites(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      wallet_address TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_authenticated_at TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS organizations (
      wallet_address TEXT PRIMARY KEY REFERENCES users(wallet_address),
      display_name TEXT NOT NULL,
      normalized_name TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

/** Seed the minimum rows required for FK constraints to pass. */
async function seedActors(
  pool: Pool,
): Promise<{ orgWallet: string; userWallet: string; otherWallet: string }> {
  const orgWallet = 'G' + randomBytes(27).toString('hex').toUpperCase().slice(0, 55);
  const userWallet = 'G' + randomBytes(27).toString('hex').toUpperCase().slice(0, 55);
  const otherWallet = 'G' + randomBytes(27).toString('hex').toUpperCase().slice(0, 55);

  await pool.query(
    `INSERT INTO users (wallet_address) VALUES ($1), ($2), ($3)
     ON CONFLICT DO NOTHING`,
    [orgWallet, userWallet, otherWallet],
  );
  await pool.query(
    `INSERT INTO organizations (wallet_address, display_name, normalized_name)
     VALUES ($1, 'Test Org', $2)
     ON CONFLICT DO NOTHING`,
    [orgWallet, 'test-org-' + randomBytes(4).toString('hex')],
  );
  return { orgWallet, userWallet, otherWallet };
}

function id(): string {
  return randomBytes(16).toString('hex');
}

// ---------------------------------------------------------------------------
// Structural tests — no database required
// ---------------------------------------------------------------------------

describe('016_budget_allocations.sql — structural checks', () => {
  it('migration file exists and has content', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    expect(sql.trim().length).toBeGreaterThan(0);
  });

  it('defines the programmes table', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    expect(sql).toMatch(/CREATE TABLE programmes/i);
  });

  it('defines the programme_budgets table', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    expect(sql).toMatch(/CREATE TABLE programme_budgets/i);
  });

  it('defines the budget_allocations table', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    expect(sql).toMatch(/CREATE TABLE budget_allocations/i);
  });

  it('uses NUMERIC for monetary columns, not BIGINT or FLOAT', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    expect(sql).toMatch(/committed_stroops\s+NUMERIC/i);
    expect(sql).toMatch(/allocated_stroops\s+NUMERIC/i);
    expect(sql).not.toMatch(/committed_stroops\s+BIGINT/i);
    expect(sql).not.toMatch(/allocated_stroops\s+FLOAT/i);
  });

  it('enforces positive amounts with CHECK constraints', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    // Both monetary columns must have > 0 checks
    const positiveChecks = sql.match(/committed_stroops\s*>\s*0|allocated_stroops\s*>\s*0/gi);
    expect(positiveChecks).not.toBeNull();
    expect(positiveChecks!.length).toBeGreaterThanOrEqual(2);
  });

  it('budget_allocations references programme_budgets (not programmes directly)', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    // The FK from allocations must point at programme_budgets
    expect(sql).toMatch(/REFERENCES programme_budgets/i);
  });

  it('programme_budgets has a version column to track approval history', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    expect(sql).toMatch(/version\s+INTEGER/i);
    expect(sql).toMatch(/version\s*>=\s*1/i);
  });

  it('budget_allocations has a corrects_id self-reference for correction history', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    expect(sql).toMatch(/corrects_id/i);
    expect(sql).toMatch(/REFERENCES budget_allocations/i);
  });

  it('filename matches the migration naming convention', () => {
    expect('016_budget_allocations.sql').toMatch(/^\d{3}_[a-z0-9_]+\.sql$/);
  });

  it('does not contain any DROP TABLE or TRUNCATE statements', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    expect(sql).not.toMatch(/DROP\s+TABLE/i);
    expect(sql).not.toMatch(/TRUNCATE/i);
  });

  it('committed_stroops and allocated_stroops are in separate tables', async () => {
    const sql = await readMigration('016_budget_allocations.sql');
    // committed belongs to programme_budgets; allocated belongs to budget_allocations
    const budgetBlock = sql.slice(sql.search(/CREATE TABLE programme_budgets/i));
    const allocationBlock = sql.slice(sql.search(/CREATE TABLE budget_allocations/i));
    expect(budgetBlock).toMatch(/committed_stroops/i);
    expect(allocationBlock).toMatch(/allocated_stroops/i);
    // Verify they don't appear in each other's block
    const budgetOnly = budgetBlock.slice(0, budgetBlock.search(/CREATE TABLE budget_allocations/i));
    expect(budgetOnly).not.toMatch(/allocated_stroops/i);
  });
});

// ---------------------------------------------------------------------------
// Integration tests — require TEST_DATABASE_URL
// ---------------------------------------------------------------------------

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('016_budget_allocations.sql — PostgreSQL integration', () => {
  const schema = 'aidtrace_budget_test_' + randomBytes(6).toString('hex');
  const connectionString = process.env.TEST_DATABASE_URL_UNPOOLED;
  let pool: Pool;
  let maintenance: Pool;
  let orgWallet: string;
  let userWallet: string;
  let otherWallet: string;

  beforeAll(async () => {
    maintenance = new Pool({ connectionString });
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({
      connectionString,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    await applyPrerequisites(pool);
    const sql = await readMigration('016_budget_allocations.sql');
    await pool.query(sql);
    ({ orgWallet, userWallet, otherWallet } = await seedActors(pool));
  });

  afterAll(async () => {
    await pool?.end();
    await maintenance.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance.end();
  });

  // -------------------------------------------------------------------------
  // programmes table
  // -------------------------------------------------------------------------

  describe('programmes table', () => {
    it('inserts a valid programme row', async () => {
      const progId = id();
      await pool.query(
        `INSERT INTO programmes (id, organization_wallet, name, network, created_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [progId, orgWallet, 'Emergency Response 2026', 'testnet', userWallet],
      );
      const { rows } = await pool.query('SELECT * FROM programmes WHERE id = $1', [progId]);
      expect(rows).toHaveLength(1);
      expect(rows[0].name).toBe('Emergency Response 2026');
      expect(rows[0].status).toBe('active');
      expect(rows[0].network).toBe('testnet');
    });

    it('rejects an unknown network value', async () => {
      await expect(
        pool.query(
          `INSERT INTO programmes (id, organization_wallet, name, network, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [id(), orgWallet, 'Bad Network Prog', 'futurenet', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects an invalid status value', async () => {
      await expect(
        pool.query(
          `INSERT INTO programmes (id, organization_wallet, name, network, status, created_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id(), orgWallet, 'Bad Status Prog', 'testnet', 'deleted', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects a blank programme name', async () => {
      await expect(
        pool.query(
          `INSERT INTO programmes (id, organization_wallet, name, network, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [id(), orgWallet, '   ', 'testnet', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects a programme referencing a non-existent organization', async () => {
      await expect(
        pool.query(
          `INSERT INTO programmes (id, organization_wallet, name, network, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [id(), 'GNOBODYHERE' + 'X'.repeat(45), 'Ghost Prog', 'testnet', userWallet],
        ),
      ).rejects.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // programme_budgets table
  // -------------------------------------------------------------------------

  describe('programme_budgets table', () => {
    let progId: string;

    beforeAll(async () => {
      progId = id();
      await pool.query(
        `INSERT INTO programmes (id, organization_wallet, name, network, created_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [progId, orgWallet, 'Budget Test Programme', 'testnet', userWallet],
      );
    });

    it('inserts a valid budget version and stores exact NUMERIC precision', async () => {
      const budgetId = id();
      // Use a value that would lose precision as a double: 9007199254740993 stroops
      const exactAmount = '9007199254740993';
      await pool.query(
        `INSERT INTO programme_budgets
           (id, programme_id, version, asset_code, committed_stroops, approved_by)
         VALUES ($1, $2, $3, $4, $5::numeric, $6)`,
        [budgetId, progId, 1, 'XLM', exactAmount, userWallet],
      );
      const { rows } = await pool.query(
        'SELECT committed_stroops::text AS amount FROM programme_budgets WHERE id = $1',
        [budgetId],
      );
      expect(rows[0].amount).toBe(exactAmount);
    });

    it('rejects a zero committed_stroops', async () => {
      await expect(
        pool.query(
          `INSERT INTO programme_budgets
             (id, programme_id, version, asset_code, committed_stroops, approved_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id(), progId, 2, 'XLM', '0', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects a negative committed_stroops', async () => {
      await expect(
        pool.query(
          `INSERT INTO programme_budgets
             (id, programme_id, version, asset_code, committed_stroops, approved_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id(), progId, 2, 'XLM', '-100', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects version < 1', async () => {
      await expect(
        pool.query(
          `INSERT INTO programme_budgets
             (id, programme_id, version, asset_code, committed_stroops, approved_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id(), progId, 0, 'XLM', '1000000', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('enforces the unique (programme_id, version) constraint', async () => {
      const v = 10;
      await pool.query(
        `INSERT INTO programme_budgets
           (id, programme_id, version, asset_code, committed_stroops, approved_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id(), progId, v, 'USDC', '500000000', userWallet],
      );
      await expect(
        pool.query(
          `INSERT INTO programme_budgets
             (id, programme_id, version, asset_code, committed_stroops, approved_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id(), progId, v, 'USDC', '100000000', otherWallet],
        ),
      ).rejects.toThrow();
    });

    it('requires asset_issuer for non-XLM assets', async () => {
      await expect(
        pool.query(
          `INSERT INTO programme_budgets
             (id, programme_id, version, asset_code, asset_issuer, committed_stroops, approved_by)
           VALUES ($1, $2, $3, $4, NULL, $5, $6)`,
          [id(), progId, 20, 'USDC', '500000000', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('allows multiple budget versions for the same programme (append history)', async () => {
      const progId2 = id();
      await pool.query(
        `INSERT INTO programmes (id, organization_wallet, name, network, created_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [progId2, orgWallet, 'Multi-Version Budget Programme', 'testnet', userWallet],
      );
      for (const v of [1, 2, 3]) {
        await pool.query(
          `INSERT INTO programme_budgets
             (id, programme_id, version, asset_code, committed_stroops, approved_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id(), progId2, v, 'XLM', String(v * 1_000_000), userWallet],
        );
      }
      const { rows } = await pool.query(
        'SELECT version FROM programme_budgets WHERE programme_id = $1 ORDER BY version',
        [progId2],
      );
      expect(rows.map((r: { version: number }) => r.version)).toEqual([1, 2, 3]);
    });

    it('rejects a budget referencing a non-existent programme', async () => {
      await expect(
        pool.query(
          `INSERT INTO programme_budgets
             (id, programme_id, version, asset_code, committed_stroops, approved_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id(), id(), 1, 'XLM', '1000000', userWallet],
        ),
      ).rejects.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // budget_allocations table
  // -------------------------------------------------------------------------

  describe('budget_allocations table', () => {
    let progId: string;
    let budgetId: string;

    beforeAll(async () => {
      progId = id();
      await pool.query(
        `INSERT INTO programmes (id, organization_wallet, name, network, created_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [progId, orgWallet, 'Allocation Test Programme', 'testnet', userWallet],
      );
      budgetId = id();
      await pool.query(
        `INSERT INTO programme_budgets
           (id, programme_id, version, asset_code, committed_stroops, approved_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [budgetId, progId, 1, 'XLM', '10000000000', userWallet],
      );
    });

    it('inserts a valid allocation referencing an approved budget version', async () => {
      const allocId = id();
      await pool.query(
        `INSERT INTO budget_allocations
           (id, budget_id, purpose, allocated_stroops, allocated_by)
         VALUES ($1, $2, $3, $4::numeric, $5)`,
        [allocId, budgetId, 'Northern region food parcels', '2500000000', userWallet],
      );
      const { rows } = await pool.query('SELECT * FROM budget_allocations WHERE id = $1', [
        allocId,
      ]);
      expect(rows).toHaveLength(1);
      expect(rows[0].purpose).toBe('Northern region food parcels');
      expect(rows[0].corrects_id).toBeNull();
    });

    it('stores exact NUMERIC precision for allocated_stroops', async () => {
      const exactAmount = '9007199254740993';
      const allocId = id();
      await pool.query(
        `INSERT INTO budget_allocations
           (id, budget_id, purpose, allocated_stroops, allocated_by)
         VALUES ($1, $2, $3, $4::numeric, $5)`,
        [allocId, budgetId, 'Precision test', exactAmount, userWallet],
      );
      const { rows } = await pool.query(
        'SELECT allocated_stroops::text AS amount FROM budget_allocations WHERE id = $1',
        [allocId],
      );
      expect(rows[0].amount).toBe(exactAmount);
    });

    it('rejects a zero allocated_stroops', async () => {
      await expect(
        pool.query(
          `INSERT INTO budget_allocations
             (id, budget_id, purpose, allocated_stroops, allocated_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [id(), budgetId, 'Zero test', '0', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects a negative allocated_stroops', async () => {
      await expect(
        pool.query(
          `INSERT INTO budget_allocations
             (id, budget_id, purpose, allocated_stroops, allocated_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [id(), budgetId, 'Negative test', '-1', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects a blank purpose', async () => {
      await expect(
        pool.query(
          `INSERT INTO budget_allocations
             (id, budget_id, purpose, allocated_stroops, allocated_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [id(), budgetId, '   ', '1000000', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('rejects an allocation referencing a non-existent budget', async () => {
      await expect(
        pool.query(
          `INSERT INTO budget_allocations
             (id, budget_id, purpose, allocated_stroops, allocated_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [id(), id(), 'Ghost budget', '1000000', userWallet],
        ),
      ).rejects.toThrow();
    });

    it('appends a correction row referencing the original — history is retained', async () => {
      // Original allocation
      const originalId = id();
      await pool.query(
        `INSERT INTO budget_allocations
           (id, budget_id, purpose, allocated_stroops, allocated_by)
         VALUES ($1, $2, $3, $4::numeric, $5)`,
        [originalId, budgetId, 'Southern region shelter', '1000000000', userWallet],
      );

      // Correction appends a new row; the original is not deleted or updated
      const correctionId = id();
      await pool.query(
        `INSERT INTO budget_allocations
           (id, budget_id, purpose, allocated_stroops, corrects_id, allocated_by, note)
         VALUES ($1, $2, $3, $4::numeric, $5, $6, $7)`,
        [
          correctionId,
          budgetId,
          'Southern region shelter',
          '1200000000',
          originalId,
          otherWallet,
          'Revised upward after reassessment',
        ],
      );

      // Both rows exist — history is retained
      const { rows } = await pool.query(
        `SELECT id, allocated_stroops::text AS amount, corrects_id
         FROM budget_allocations
         WHERE id = ANY($1)
         ORDER BY allocated_at`,
        [[originalId, correctionId]],
      );
      expect(rows).toHaveLength(2);
      expect(rows[0].id).toBe(originalId);
      expect(rows[0].corrects_id).toBeNull();
      expect(rows[1].id).toBe(correctionId);
      expect(rows[1].corrects_id).toBe(originalId);
      expect(rows[1].amount).toBe('1200000000');
    });

    it('rejects a corrects_id pointing at a non-existent allocation', async () => {
      await expect(
        pool.query(
          `INSERT INTO budget_allocations
             (id, budget_id, purpose, allocated_stroops, corrects_id, allocated_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id(), budgetId, 'Ghost correction', '1000000', id(), userWallet],
        ),
      ).rejects.toThrow();
    });

    it('multiple independent allocations can reference the same budget version', async () => {
      const purposes = ['Water', 'Food', 'Shelter', 'Medical'];
      const ids = purposes.map(() => id());
      for (const [i, purpose] of purposes.entries()) {
        await pool.query(
          `INSERT INTO budget_allocations
             (id, budget_id, purpose, allocated_stroops, allocated_by)
           VALUES ($1, $2, $3, $4::numeric, $5)`,
          [ids[i], budgetId, purpose, String((i + 1) * 100_000_000), userWallet],
        );
      }
      const { rows } = await pool.query(
        'SELECT purpose FROM budget_allocations WHERE id = ANY($1) ORDER BY purpose',
        [ids],
      );
      expect(rows.map((r: { purpose: string }) => r.purpose)).toEqual([...purposes].sort());
    });
  });

  // -------------------------------------------------------------------------
  // Separation of funding stages
  // -------------------------------------------------------------------------

  describe('separation of funding stages', () => {
    it('committed_stroops lives only in programme_budgets, not in allocations', async () => {
      const { rows } = await pool.query(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'budget_allocations'
          AND column_name = 'committed_stroops'
      `);
      expect(rows).toHaveLength(0);
    });

    it('allocated_stroops lives only in budget_allocations, not in budgets', async () => {
      const { rows } = await pool.query(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'programme_budgets'
          AND column_name = 'allocated_stroops'
      `);
      expect(rows).toHaveLength(0);
    });

    it('budget_allocations has no disbursed_stroops column — disbursed amounts belong in aid_records', async () => {
      const { rows } = await pool.query(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'budget_allocations'
          AND column_name LIKE '%disburs%'
      `);
      expect(rows).toHaveLength(0);
    });

    it('programmes has no monetary amount column — amounts belong in programme_budgets', async () => {
      const { rows } = await pool.query(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'programmes'
          AND column_name LIKE '%stroops%'
      `);
      expect(rows).toHaveLength(0);
    });

    it('all three tables are present in the schema', async () => {
      const { rows } = await pool.query(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = current_schema()
          AND table_name IN ('programmes', 'programme_budgets', 'budget_allocations')
        ORDER BY table_name
      `);
      expect(rows.map((r: { table_name: string }) => r.table_name)).toEqual([
        'budget_allocations',
        'programme_budgets',
        'programmes',
      ]);
    });
  });
});
