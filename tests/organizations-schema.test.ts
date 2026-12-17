import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { pool } from '../server/db.js';

describe('organizations schema and constraints', () => {
  const testWallet1 = Keypair.random().publicKey();
  const testWallet2 = Keypair.random().publicKey();
  const testWallet3 = Keypair.random().publicKey();

  beforeAll(async () => {
    // Insert test users for foreign key constraints
    await pool.query(
      `INSERT INTO users (wallet_address) VALUES ($1), ($2), ($3)
       ON CONFLICT (wallet_address) DO NOTHING`,
      [testWallet1, testWallet2, testWallet3],
    );
  });

  afterAll(async () => {
    // Clean up test data
    await pool.query('DELETE FROM organizations WHERE owner_wallet = ANY($1::text[])', [
      [testWallet1, testWallet2, testWallet3],
    ]);
    await pool.query('DELETE FROM users WHERE wallet_address = ANY($1::text[])', [
      [testWallet1, testWallet2, testWallet3],
    ]);
  });

  it('creates organization with immutable ID distinct from wallet', async () => {
    const result = await pool.query<{ id: string; wallet_address: string; owner_wallet: string }>(
      `INSERT INTO organizations (wallet_address, owner_wallet, display_name, normalized_name)
       VALUES ($1, $2, $3, $4)
       RETURNING id, wallet_address, owner_wallet`,
      [testWallet1, testWallet1, 'Test Org 1', 'test-org-1'],
    );

    expect(result.rows).toHaveLength(1);
    const org = result.rows[0];
    expect(org.id).toBeTruthy();
    expect(org.id).toMatch(/^[0-9a-f-]{36}$/); // UUID format
    expect(org.wallet_address).toBe(testWallet1);
    expect(org.owner_wallet).toBe(testWallet1);
    expect(org.id).not.toBe(org.wallet_address);
  });

  it('enforces organization ID uniqueness', async () => {
    const result1 = await pool.query<{ id: string }>(
      `INSERT INTO organizations (wallet_address, owner_wallet, display_name, normalized_name)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [testWallet1, testWallet1, 'Org A', 'org-a'],
    );
    const orgId = result1.rows[0].id;

    // Attempt to insert duplicate ID manually (should fail)
    const result2 = pool.query(
      `INSERT INTO organizations (id, wallet_address, owner_wallet, display_name, normalized_name)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, testWallet2, testWallet2, 'Org B', 'org-b'],
    );

    await expect(result2).rejects.toThrow();
  });

  it('requires valid owner wallet in users table', async () => {
    const invalidWallet = Keypair.random().publicKey();

    const result = pool.query(
      `INSERT INTO organizations (wallet_address, owner_wallet, display_name, normalized_name)
       VALUES ($1, $2, $3, $4)`,
      [testWallet1, invalidWallet, 'Invalid Owner Org', 'invalid-org'],
    );

    await expect(result).rejects.toThrow();
  });

  it('maintains legacy organization-wallet relationship', async () => {
    const result = await pool.query<{ wallet_address: string; display_name: string }>(
      `INSERT INTO organizations (wallet_address, owner_wallet, display_name, normalized_name)
       VALUES ($1, $1, $2, $3)
       RETURNING wallet_address, display_name`,
      [testWallet2, 'Legacy Org', 'legacy-org'],
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].wallet_address).toBe(testWallet2);
    expect(result.rows[0].display_name).toBe('Legacy Org');
  });

  it('allows organization to reference aid records by both wallet and ID', async () => {
    const orgResult = await pool.query<{ id: string; wallet_address: string }>(
      `INSERT INTO organizations (wallet_address, owner_wallet, display_name, normalized_name)
       VALUES ($1, $2, $3, $4)
       RETURNING id, wallet_address`,
      [testWallet2, testWallet2, 'Aid Org', 'aid-org'],
    );
    const org = orgResult.rows[0];

    // Insert a test record via wallet_address (legacy path)
    const recordId1 = randomBytes(8).toString('hex');
    const recipientWallet = Keypair.random().publicKey();
    await pool.query(
      `INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT DO NOTHING`,
      [recipientWallet],
    );

    const result = await pool.query<{ organization_wallet: string; organization_id: string | null }>(
      `INSERT INTO aid_records
         (id, organization_wallet, organization_id, recipient_name, recipient_wallet,
          purpose, amount_stroops, asset_code, network, disbursement_date, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Aid', 100000000, 'XLM', 'testnet', NOW()::date, 'unverified', $2)
       RETURNING organization_wallet, organization_id`,
      [recordId1, org.wallet_address, org.id, 'Test', recipientWallet],
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].organization_wallet).toBe(org.wallet_address);
    expect(result.rows[0].organization_id).toBe(org.id);
  });

  it('enforces owner_wallet not null constraint', async () => {
    const result = pool.query(
      `INSERT INTO organizations (wallet_address, owner_wallet, display_name, normalized_name)
       VALUES ($1, NULL, $2, $3)`,
      [testWallet3, 'No Owner Org', 'no-owner'],
    );

    await expect(result).rejects.toThrow();
  });

  it('allows audit events to reference organization by ID', async () => {
    const orgResult = await pool.query<{ id: string }>(
      `INSERT INTO organizations (wallet_address, owner_wallet, display_name, normalized_name)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [testWallet3, testWallet3, 'Audit Org', 'audit-org'],
    );
    const orgId = orgResult.rows[0].id;

    const auditResult = await pool.query<{ organization_id: string | null }>(
      `INSERT INTO audit_events (id, action, actor_wallet, organization_id, summary)
       VALUES ($1, 'org_created', $2, $3, 'Organization created')
       RETURNING organization_id`,
      [randomBytes(8).toString('hex'), testWallet3, orgId],
    );

    expect(auditResult.rows).toHaveLength(1);
    expect(auditResult.rows[0].organization_id).toBe(orgId);
  });
});
