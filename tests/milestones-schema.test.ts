import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import { pool } from '../server/db.js';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('Programme milestone schema constraints and delete protection', () => {
  const wallets = new Set<string>();
  const programmeIds = new Set<string>();
  const milestoneIds = new Set<string>();
  let actorWallet: string;

  async function createProgramme(id: string, displayName: string) {
    programmeIds.add(id);
    await pool.query(
      'INSERT INTO programmes (id, display_name, normalized_name) VALUES ($1, $2, $3)',
      [id, displayName, displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-')],
    );
  }

  async function createMilestone(id: string, programmeId: string, state = 'proposed') {
    milestoneIds.add(id);
    await pool.query(
      `INSERT INTO milestones (id, programme_id, description, due_date, state)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, programmeId, 'Milestone ' + id.slice(-6), '2026-06-30', state],
    );
  }

  beforeAll(async () => {
    await migrate();
    actorWallet = Keypair.random().publicKey();
    wallets.add(actorWallet);
    await pool.query('INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT DO NOTHING', [
      actorWallet,
    ]);
    await createProgramme('prog-flood', 'Emergency Flood Response');
  });

  afterAll(async () => {
    const addresses = [...wallets];
    const milestoneIdsArr = [...milestoneIds];
    const programmeIdsArr = [...programmeIds];
    const maintenancePool = new Pool({ connectionString: process.env.DATABASE_URL_UNPOOLED });
    try {
      if (milestoneIdsArr.length) {
        await maintenancePool.query(
          'DELETE FROM milestone_amount_history WHERE milestone_id = ANY($1::text[])',
          [milestoneIdsArr],
        );
        await maintenancePool.query('DELETE FROM milestones WHERE id = ANY($1::text[])', [
          milestoneIdsArr,
        ]);
      }
      if (programmeIdsArr.length) {
        await maintenancePool.query('DELETE FROM programmes WHERE id = ANY($1::text[])', [
          programmeIdsArr,
        ]);
      }
      if (addresses.length) {
        await maintenancePool.query('DELETE FROM users WHERE wallet_address = ANY($1::text[])', [
          addresses,
        ]);
      }
    } finally {
      await maintenancePool.end();
      await pool.end();
    }
  });

  it('creates a milestone belonging to one programme with description, due date, and state', async () => {
    const milestoneId = 'ms-flood-kits-' + Keypair.random().publicKey().slice(0, 8);
    await createMilestone(milestoneId, 'prog-flood', 'committed');
    await pool.query(
      `UPDATE milestones
       SET description = $2, due_date = $3, committed_amount_stroops = $4, approved_amount_stroops = $5,
          allocated_amount_stroops = $6, disbursed_amount_stroops = $7
       WHERE id = $1`,
      [milestoneId, 'Distribute hygiene kits', '2026-06-30', 10_000_000, 5_000_000, 0, 0],
    );

    const row = await pool.query<{
      programme_id: string;
      description: string;
      due_date: string;
      state: string;
      committed_amount_stroops: string;
      approved_amount_stroops: string;
      allocated_amount_stroops: string;
      disbursed_amount_stroops: string;
    }>(
      `SELECT programme_id, description, due_date, state, committed_amount_stroops::text,
              approved_amount_stroops::text, allocated_amount_stroops::text, disbursed_amount_stroops::text
       FROM milestones WHERE id = $1`,
      [milestoneId],
    );
    expect(row.rows[0]).toMatchObject({
      programme_id: 'prog-flood',
      description: 'Distribute hygiene kits',
      due_date: '2026-06-30',
      state: 'committed',
      committed_amount_stroops: '10000000',
      approved_amount_stroops: '5000000',
      allocated_amount_stroops: '0',
      disbursed_amount_stroops: '0',
    });
  });

  it('constrains milestone state values', async () => {
    const milestoneId = 'ms-bad-state-' + Keypair.random().publicKey().slice(0, 8);
    await createMilestone(milestoneId, 'prog-flood');
    await expect(
      pool.query(`UPDATE milestones SET state = $1 WHERE id = $2`, [
        'not-a-real-state',
        milestoneId,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    const row = await pool.query<{ state: string }>('SELECT state FROM milestones WHERE id = $1', [
      milestoneId,
    ]);
    expect(row.rows[0].state).toBe('proposed');
  });

  it('constrains due date and non-negative amounts', async () => {
    const milestoneId = 'ms-bad-date-' + Keypair.random().publicKey().slice(0, 8);
    await createMilestone(milestoneId, 'prog-flood');

    await expect(
      pool.query('UPDATE milestones SET due_date = NULL WHERE id = $1', [milestoneId]),
    ).rejects.toMatchObject({ code: '23502' });

    await expect(
      pool.query('UPDATE milestones SET committed_amount_stroops = -1 WHERE id = $1', [
        milestoneId,
      ]),
    ).rejects.toMatchObject({ code: '23514' });

    const row = await pool.query<{ due_date: string; committed_amount_stroops: string }>(
      'SELECT due_date, committed_amount_stroops FROM milestones WHERE id = $1',
      [milestoneId],
    );
    expect(row.rows[0].due_date).toBe('2026-06-30');
    expect(row.rows[0].committed_amount_stroops).toBe('0');
  });

  it('does not cascade deletion away from programmes or milestones', async () => {
    const protectedProgramme = 'prog-protected-' + Keypair.random().publicKey().slice(0, 8);
    await createProgramme(protectedProgramme, 'Protected Programme');
    const milestoneId = 'ms-under-protection-' + Keypair.random().publicKey().slice(0, 8);
    await createMilestone(milestoneId, protectedProgramme);

    await expect(
      pool.query('DELETE FROM programmes WHERE id = $1', [protectedProgramme]),
    ).rejects.toMatchObject({ code: '23503' });

    const stillThere = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM milestones WHERE programme_id = $1',
      [protectedProgramme],
    );
    expect(Number(stillThere.rows[0].count)).toBe(1);

    const historyId = 'hist-' + Keypair.random().publicKey().slice(0, 8);
    await pool.query(
      `INSERT INTO milestone_amount_history (id, milestone_id, kind, amount_stroops, recorded_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [historyId, milestoneId, 'committed', 1_000_000, actorWallet],
    );
    await expect(
      pool.query('DELETE FROM milestones WHERE id = $1', [milestoneId]),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('appends amount corrections as history instead of overwriting', async () => {
    const milestoneId = 'ms-history-' + Keypair.random().publicKey().slice(0, 8);
    await createMilestone(milestoneId, 'prog-flood');

    const first = 'hist-first-' + Keypair.random().publicKey().slice(0, 8);
    const second = 'hist-second-' + Keypair.random().publicKey().slice(0, 8);
    await pool.query(
      `INSERT INTO milestone_amount_history (id, milestone_id, kind, amount_stroops, recorded_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [first, milestoneId, 'committed', 1_000_000, actorWallet],
    );
    await pool.query(
      `INSERT INTO milestone_amount_history (id, milestone_id, kind, amount_stroops, recorded_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [second, milestoneId, 'committed', 1_500_000, actorWallet],
    );

    const history = await pool.query<{ kind: string; amount_stroops: string }>(
      `SELECT kind, amount_stroops::text AS amount_stroops
       FROM milestone_amount_history
       WHERE milestone_id = $1 AND kind = 'committed'
       ORDER BY recorded_at ASC, id ASC`,
      [milestoneId],
    );
    expect(history.rows).toHaveLength(2);
    expect(history.rows.map((row) => row.amount_stroops)).toEqual(['1000000', '1500000']);
  });
});
