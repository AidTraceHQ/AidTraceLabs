import '../server/environment.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { Pool, type PoolConfig } from 'pg';

type SeedClient = {
  query(text: string, values?: unknown[]): Promise<unknown>;
  release(): void;
};
type SeedPool = {
  connect(): Promise<SeedClient>;
  end(): Promise<void>;
};

const connectionTimeoutMs = 10_000;

const seedMarker = 'aidtrace-demo-seed';

const organizations: ReadonlyArray<
  Readonly<{
    name: string;
    purpose: string;
  }>
> = [
  { name: 'Horizon Relief', purpose: 'Emergency winter supplies' },
  { name: 'Bright Futures Aid', purpose: 'School materials and meals' },
  { name: 'Safe Harbor Foundation', purpose: 'Shelter and hygiene kits' },
];

const beneficiaries: ReadonlyArray<
  Readonly<{
    name: string;
  }>
> = [
  { name: 'Amina Okafor' },
  { name: 'Carlos Mendez' },
  { name: 'Fatima Al-Sayed' },
  { name: "Liam O'Connor" },
  { name: 'Zara Nkosi' },
];

const disbursementDates: ReadonlyArray<string> = [
  '2026-11-02',
  '2026-11-16',
  '2026-12-02',
  '2026-12-09',
];

const assetPairs: ReadonlyArray<Readonly<{ code: string; issuer: string | null }>> = [
  { code: 'USDC', issuer: null },
  { code: 'XLM', issuer: null },
  { code: 'USDC', issuer: 'G' + 'E'.repeat(55) },
];

/**
 * Derives a deterministic, valid Stellar keypair from a seed string so the demo
 * data is repeatable across runs without relying on real wallets or randomness.
 */
function demoKeypair(seed: string): Keypair {
  const seedBytes = createHash('sha256').update(`${seedMarker}:${seed}`).digest();
  return Keypair.fromRawEd25519Seed(seedBytes);
}

function isProductionTarget(databaseUrl: string): boolean {
  const lower = databaseUrl.toLowerCase();
  return (
    process.env.NODE_ENV === 'production' ||
    lower.includes('production') ||
    lower.includes('prod.') ||
    lower.includes('-prod')
  );
}

export type DemoSeedSummary = Readonly<{
  organizations: number;
  beneficiaries: number;
  payments: number;
}>;

/**
 * Seeds fictional AidTrace 2.0 demo data into a disposable database.
 *
 * All organizations, beneficiaries, and payments are synthetic: the wallet
 * addresses are derived from fixed seed strings and do not belong to real
 * people. The seed is repeatable: every insert is idempotent, so running the
 * script again updates the same rows instead of duplicating them.
 *
 * The script refuses to run against a production target (NODE_ENV=production
 * or a production-looking DATABASE_URL). Funding (asset/amount) and delivery
 * (disbursement date/status) remain distinct fields on each aid record, and
 * the existing privacy boundary is preserved: no real beneficiary data is
 * introduced and no new public surface is created.
 *
 * `createPool` is injectable for tests; it defaults to a real pg Pool.
 */
export async function seedDemoData(
  databaseUrl: string,
  createPool: (config: PoolConfig) => SeedPool = (config) => new Pool(config),
): Promise<DemoSeedSummary> {
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required.');
  }
  if (isProductionTarget(databaseUrl)) {
    throw new Error('Demo seed refuses to run against a production target.');
  }

  const pool = createPool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: connectionTimeoutMs,
    query_timeout: connectionTimeoutMs,
    statement_timeout: connectionTimeoutMs,
  });

  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const creator = demoKeypair(`${seedMarker}:creator`);
      if (!StrKey.isValidEd25519PublicKey(creator.publicKey())) {
        throw new Error('Derived creator wallet is not a valid Stellar public key.');
      }

      await client.query(
        `INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT (wallet_address) DO NOTHING`,
        [creator.publicKey()],
      );
      await client.query(
        `INSERT INTO wallet_roles (wallet_address, role, updated_by)
         VALUES ($1, 'organization', $1)
         ON CONFLICT (wallet_address)
         DO UPDATE SET role = 'organization', updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [creator.publicKey()],
      );

      let organizationCount = 0;
      const organizationWallets: string[] = [];
      for (const [index, organization] of organizations.entries()) {
        const keypair = demoKeypair(`${seedMarker}:organization:${index}`);
        if (!StrKey.isValidEd25519PublicKey(keypair.publicKey())) {
          throw new Error('Derived organization wallet is not a valid Stellar public key.');
        }
        const wallet = keypair.publicKey();
        await client.query(
          `INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT (wallet_address) DO NOTHING`,
          [wallet],
        );
        await client.query(
          `INSERT INTO wallet_roles (wallet_address, role, updated_by)
           VALUES ($1, 'organization', $2)
           ON CONFLICT (wallet_address)
           DO UPDATE SET role = 'organization', updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
          [wallet, creator.publicKey()],
        );
        await client.query(
          `INSERT INTO organizations (wallet_address, display_name, normalized_name)
           VALUES ($1, $2, $3)
           ON CONFLICT (wallet_address)
           DO UPDATE SET display_name = EXCLUDED.display_name,
                          normalized_name = EXCLUDED.normalized_name,
                          updated_at = NOW()`,
          [wallet, organization.name, organization.name.toLowerCase().replaceAll(' ', '-')],
        );
        organizationWallets.push(wallet);
        organizationCount += 1;
      }

      let beneficiaryCount = 0;
      const beneficiaryWallets: string[] = [];
      for (const [index] of beneficiaries.entries()) {
        const keypair = demoKeypair(`${seedMarker}:beneficiary:${index}`);
        if (!StrKey.isValidEd25519PublicKey(keypair.publicKey())) {
          throw new Error('Derived beneficiary wallet is not a valid Stellar public key.');
        }
        const wallet = keypair.publicKey();
        await client.query(
          `INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT (wallet_address) DO NOTHING`,
          [wallet],
        );
        await client.query(
          `INSERT INTO wallet_roles (wallet_address, role, updated_by)
           VALUES ($1, 'beneficiary', $2)
           ON CONFLICT (wallet_address)
           DO UPDATE SET role = 'beneficiary', updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
          [wallet, creator.publicKey()],
        );
        beneficiaryWallets.push(wallet);
        beneficiaryCount += 1;
      }

      let paymentCount = 0;
      const statuses: ReadonlyArray<string> = [
        'verified',
        'verified',
        'mismatch',
        'not-found',
        'unverified',
        'pending',
      ];
      for (let i = 0; i < 12; i += 1) {
        const organizationWallet = organizationWallets[i % organizationWallets.length];
        const recipientWallet = beneficiaryWallets[i % beneficiaryWallets.length];
        const asset = assetPairs[i % assetPairs.length];
        const recordId = `${seedMarker}:payment:${i}`;
        const disbursementDate = disbursementDates[i % disbursementDates.length];
        const status = statuses[i % statuses.length];
        const amountStroops = 1_000_000 * (i + 1);
        const txHash = createHash('sha256').update(`${seedMarker}:tx:${i}`).digest('hex');
        await client.query(
          `INSERT INTO aid_records (
            id, organization_wallet, recipient_name, recipient_wallet, purpose,
            amount_stroops, asset_code, asset_issuer, network, tx_hash,
            disbursement_date, note, recipient_consent, status, created_by
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
          ON CONFLICT (id)
          DO UPDATE SET
            organization_wallet = EXCLUDED.organization_wallet,
            recipient_name = EXCLUDED.recipient_name,
            recipient_wallet = EXCLUDED.recipient_wallet,
            purpose = EXCLUDED.purpose,
            amount_stroops = EXCLUDED.amount_stroops,
            asset_code = EXCLUDED.asset_code,
            asset_issuer = EXCLUDED.asset_issuer,
            network = EXCLUDED.network,
            tx_hash = EXCLUDED.tx_hash,
            disbursement_date = EXCLUDED.disbursement_date,
            note = EXCLUDED.note,
            recipient_consent = EXCLUDED.recipient_consent,
            status = EXCLUDED.status,
            updated_at = NOW()`,
          [
            recordId,
            organizationWallet,
            beneficiaries[i % beneficiaries.length].name,
            recipientWallet,
            organizations[i % organizations.length].purpose,
            amountStroops,
            asset.code,
            asset.issuer,
            'testnet',
            txHash,
            disbursementDate,
            'Synthetic demo record; no real beneficiary data.',
            false,
            status,
            creator.publicKey(),
          ],
        );
        paymentCount += 1;
      }

      await client.query('COMMIT');

      return {
        organizations: organizationCount,
        beneficiaries: beneficiaryCount,
        payments: paymentCount,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  try {
    if (!databaseUrl) {
      throw new Error('DATABASE_URL is required.');
    }
    const summary = await seedDemoData(databaseUrl);
    console.log(
      `Demo seed complete: ${summary.organizations} organizations, ` +
        `${summary.beneficiaries} beneficiaries, ${summary.payments} payments.`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let safeMessage = message;
    if (databaseUrl) {
      safeMessage = safeMessage.replaceAll(databaseUrl, '[redacted DATABASE_URL]');
    }
    console.error(safeMessage);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
