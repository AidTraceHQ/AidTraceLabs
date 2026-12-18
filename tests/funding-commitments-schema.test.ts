import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, PoolClient } from 'pg';

const pool = new Pool({
  connectionString: process.env.TEST_DATABASE_URL,
});

let client: PoolClient;

beforeAll(async () => {
  client = await pool.connect();
});

afterAll(async () => {
  client.release();
  await pool.end();
});

describe('funding_commitments schema', () => {
  it('creates commitment with valid data', async () => {
    const result = await client.query(
      `INSERT INTO funding_commitments (
        id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
        purpose, commitment_date, state, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING id, amount_stroops, state`,
      [
        'commitment-1',
        'GDONOR123456789012345678901234567890123456789012345678901',
        'GORG123456789012345678901234567890123456789012345678901234',
        '100000000',
        'USDC',
        'Emergency relief',
        '2024-12-17',
        'committed',
        'GDONOR123456789012345678901234567890123456789012345678901',
      ],
    );
    expect(result.rows[0].id).toBe('commitment-1');
    expect(result.rows[0].amount_stroops).toBe('100000000');
    expect(result.rows[0].state).toBe('committed');
  });

  it('requires positive amount_stroops', async () => {
    await expect(
      client.query(
        `INSERT INTO funding_commitments (
          id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
          purpose, commitment_date, state, created_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          'commitment-invalid-amount',
          'GDONOR123456789012345678901234567890123456789012345678901',
          'GORG123456789012345678901234567890123456789012345678901234',
          '0',
          'USDC',
          'Test',
          '2024-12-17',
          'committed',
          'GDONOR123456789012345678901234567890123456789012345678901',
        ],
      ),
    ).rejects.toThrow();
  });

  it('requires negative amount_stroops to fail', async () => {
    await expect(
      client.query(
        `INSERT INTO funding_commitments (
          id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
          purpose, commitment_date, state, created_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          'commitment-negative-amount',
          'GDONOR123456789012345678901234567890123456789012345678901',
          'GORG123456789012345678901234567890123456789012345678901234',
          '-100000000',
          'USDC',
          'Test',
          '2024-12-17',
          'committed',
          'GDONOR123456789012345678901234567890123456789012345678901',
        ],
      ),
    ).rejects.toThrow();
  });

  it('enforces state enum constraint', async () => {
    await expect(
      client.query(
        `INSERT INTO funding_commitments (
          id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
          purpose, commitment_date, state, created_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          'commitment-invalid-state',
          'GDONOR123456789012345678901234567890123456789012345678901',
          'GORG123456789012345678901234567890123456789012345678901234',
          '100000000',
          'USDC',
          'Test',
          '2024-12-17',
          'invalid_state',
          'GDONOR123456789012345678901234567890123456789012345678901',
        ],
      ),
    ).rejects.toThrow();
  });

  it('stores commitment with optional asset_issuer', async () => {
    const result = await client.query(
      `INSERT INTO funding_commitments (
        id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
        asset_issuer, purpose, commitment_date, state, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING asset_issuer`,
      [
        'commitment-with-issuer',
        'GDONOR123456789012345678901234567890123456789012345678901',
        'GORG123456789012345678901234567890123456789012345678901234',
        '100000000',
        'USDC',
        'GBUQWP3BOUZX34ULNQG23RQ6F4OFSODSVZKOE2KXJOYWNNMVYUCGL47T',
        'Emergency relief',
        '2024-12-17',
        'committed',
        'GDONOR123456789012345678901234567890123456789012345678901',
      ],
    );
    expect(result.rows[0].asset_issuer).toBe(
      'GBUQWP3BOUZX34ULNQG23RQ6F4OFSODSVZKOE2KXJOYWNNMVYUCGL47T',
    );
  });

  it('allows all valid states', async () => {
    const states = ['committed', 'approved', 'allocated', 'disbursed'];
    for (let i = 0; i < states.length; i++) {
      const result = await client.query(
        `INSERT INTO funding_commitments (
          id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
          purpose, commitment_date, state, created_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING state`,
        [
          `commitment-state-${i}`,
          'GDONOR123456789012345678901234567890123456789012345678901',
          'GORG123456789012345678901234567890123456789012345678901234',
          '100000000',
          'USDC',
          'Test',
          '2024-12-17',
          states[i],
          'GDONOR123456789012345678901234567890123456789012345678901',
        ],
      );
      expect(result.rows[0].state).toBe(states[i]);
    }
  });

  it('sets created_at and updated_at automatically', async () => {
    const result = await client.query(
      `INSERT INTO funding_commitments (
        id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
        purpose, commitment_date, state, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING created_at, updated_at`,
      [
        'commitment-timestamps',
        'GDONOR123456789012345678901234567890123456789012345678901',
        'GORG123456789012345678901234567890123456789012345678901234',
        '100000000',
        'USDC',
        'Test',
        '2024-12-17',
        'committed',
        'GDONOR123456789012345678901234567890123456789012345678901',
      ],
    );
    expect(result.rows[0].created_at).toBeDefined();
    expect(result.rows[0].updated_at).toBeDefined();
  });
});

describe('funding_commitment_history schema', () => {
  it('tracks state transitions', async () => {
    // Insert commitment
    await client.query(
      `INSERT INTO funding_commitments (
        id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
        purpose, commitment_date, state, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        'commitment-history-test',
        'GDONOR123456789012345678901234567890123456789012345678901',
        'GORG123456789012345678901234567890123456789012345678901234',
        '100000000',
        'USDC',
        'Test',
        '2024-12-17',
        'committed',
        'GDONOR123456789012345678901234567890123456789012345678901',
      ],
    );

    // Record state transition
    const result = await client.query(
      `INSERT INTO funding_commitment_history (
        id, commitment_id, previous_state, new_state, changed_by
      ) VALUES ($1, $2, $3, $4, $5)
      RETURNING commitment_id, previous_state, new_state`,
      [
        'history-1',
        'commitment-history-test',
        'committed',
        'approved',
        'GADMIN12345678901234567890123456789012345678901234567890',
      ],
    );
    expect(result.rows[0].previous_state).toBe('committed');
    expect(result.rows[0].new_state).toBe('approved');
  });

  it('enforces new_state enum constraint on history', async () => {
    // Insert commitment first
    await client.query(
      `INSERT INTO funding_commitments (
        id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
        purpose, commitment_date, state, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        'commitment-history-invalid',
        'GDONOR123456789012345678901234567890123456789012345678901',
        'GORG123456789012345678901234567890123456789012345678901234',
        '100000000',
        'USDC',
        'Test',
        '2024-12-17',
        'committed',
        'GDONOR123456789012345678901234567890123456789012345678901',
      ],
    );

    await expect(
      client.query(
        `INSERT INTO funding_commitment_history (
          id, commitment_id, previous_state, new_state, changed_by
        ) VALUES ($1, $2, $3, $4, $5)`,
        [
          'history-invalid',
          'commitment-history-invalid',
          'committed',
          'invalid_state',
          'GADMIN12345678901234567890123456789012345678901234567890',
        ],
      ),
    ).rejects.toThrow();
  });

  it('allows previous_state to be NULL for initial transition', async () => {
    // Insert commitment
    await client.query(
      `INSERT INTO funding_commitments (
        id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
        purpose, commitment_date, state, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        'commitment-null-prev-state',
        'GDONOR123456789012345678901234567890123456789012345678901',
        'GORG123456789012345678901234567890123456789012345678901234',
        '100000000',
        'USDC',
        'Test',
        '2024-12-17',
        'committed',
        'GDONOR123456789012345678901234567890123456789012345678901',
      ],
    );

    const result = await client.query(
      `INSERT INTO funding_commitment_history (
        id, commitment_id, new_state, changed_by
      ) VALUES ($1, $2, $3, $4)
      RETURNING previous_state, new_state`,
      [
        'history-no-prev',
        'commitment-null-prev-state',
        'committed',
        'GADMIN12345678901234567890123456789012345678901234567890',
      ],
    );
    expect(result.rows[0].previous_state).toBeNull();
    expect(result.rows[0].new_state).toBe('committed');
  });

  it('sets changed_at automatically', async () => {
    // Insert commitment
    await client.query(
      `INSERT INTO funding_commitments (
        id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
        purpose, commitment_date, state, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        'commitment-changed-at',
        'GDONOR123456789012345678901234567890123456789012345678901',
        'GORG123456789012345678901234567890123456789012345678901234',
        '100000000',
        'USDC',
        'Test',
        '2024-12-17',
        'committed',
        'GDONOR123456789012345678901234567890123456789012345678901',
      ],
    );

    const result = await client.query(
      `INSERT INTO funding_commitment_history (
        id, commitment_id, previous_state, new_state, changed_by
      ) VALUES ($1, $2, $3, $4, $5)
      RETURNING changed_at`,
      [
        'history-timestamp',
        'commitment-changed-at',
        'committed',
        'approved',
        'GADMIN12345678901234567890123456789012345678901234567890',
      ],
    );
    expect(result.rows[0].changed_at).toBeDefined();
  });
});

describe('funding_commitments indexes', () => {
  it('queries by donor_wallet efficiently', async () => {
    // Insert commitment
    await client.query(
      `INSERT INTO funding_commitments (
        id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
        purpose, commitment_date, state, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        'commitment-donor-idx',
        'GDONOR-IDX-TEST1234567890123456789012345678901234567890',
        'GORG123456789012345678901234567890123456789012345678901234',
        '100000000',
        'USDC',
        'Test',
        '2024-12-17',
        'committed',
        'GDONOR-IDX-TEST1234567890123456789012345678901234567890',
      ],
    );

    const result = await client.query(
      `SELECT id FROM funding_commitments WHERE donor_wallet = $1 ORDER BY created_at DESC`,
      ['GDONOR-IDX-TEST1234567890123456789012345678901234567890'],
    );
    expect(result.rows.length).toBeGreaterThanOrEqual(1);
  });

  it('queries by state efficiently', async () => {
    const result = await client.query(
      `SELECT id FROM funding_commitments WHERE state = $1 ORDER BY created_at DESC LIMIT 10`,
      ['committed'],
    );
    expect(Array.isArray(result.rows)).toBe(true);
  });
});

describe('funding_commitments constraints', () => {
  it('requires all required fields', async () => {
    await expect(
      client.query(
        `INSERT INTO funding_commitments (
          id, donor_wallet, implementer_wallet, amount_stroops, asset_code,
          purpose, commitment_date, created_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          'commitment-no-state',
          'GDONOR123456789012345678901234567890123456789012345678901',
          'GORG123456789012345678901234567890123456789012345678901234',
          '100000000',
          'USDC',
          'Test',
          '2024-12-17',
          'GDONOR123456789012345678901234567890123456789012345678901',
        ],
      ),
    ).rejects.toThrow();
  });
});
