import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';
import {
  UNRESOLVED_STATUSES,
  parseAssetFilter,
  reconciliationScope,
  summarizeReconciliation,
  type SummaryRow,
} from '../server/reconciliation.js';
import { installFakeStorage, type FakeStorage } from './helpers/fake-storage.js';

const origin = 'http://localhost:5173';
const issuerOne = Keypair.random().publicKey();
const issuerTwo = Keypair.random().publicKey();
const maxStellarStroops = '9223372036854775807';

function row(overrides: Partial<SummaryRow>): SummaryRow {
  return {
    assetCode: 'XLM',
    assetIssuer: null,
    status: 'verified',
    hasReference: true,
    recordCount: 1,
    amountStroops: '10000000',
    ...overrides,
  };
}

describe('summarizeReconciliation', () => {
  it('returns no assets for an empty batch', () => {
    expect(summarizeReconciliation([])).toEqual([]);
  });

  it('keeps every asset, including one code from two issuers, separate and ordered', () => {
    const assets = summarizeReconciliation([
      row({ assetCode: 'usdc', assetIssuer: issuerTwo, amountStroops: '30000000' }),
      row({ assetCode: 'XLM', amountStroops: '10000000' }),
      row({ assetCode: 'USDC', assetIssuer: issuerOne, amountStroops: '20000000' }),
    ]);
    expect(assets.map((asset) => asset.assetCode)).toEqual(['USDC', 'USDC', 'XLM']);
    expect(new Set(assets.slice(0, 2).map((asset) => asset.assetIssuer))).toEqual(
      new Set([issuerOne, issuerTwo]),
    );
    const byKey = new Map(assets.map((asset) => [asset.assetCode + asset.assetIssuer, asset]));
    expect(byKey.get('USDC' + issuerOne)!.recorded.amount).toBe('2');
    expect(byKey.get('USDC' + issuerTwo)!.recorded.amount).toBe('3');
    expect(byKey.get('XLMnull')!.recorded.amount).toBe('1');
  });

  it('separates verified, unresolved by status, and voided for mixed statuses', () => {
    const [xlm] = summarizeReconciliation([
      row({ status: 'verified', recordCount: 2, amountStroops: '200000000' }),
      row({ status: 'mismatch', amountStroops: '10000000' }),
      row({ status: 'not-found', amountStroops: '20000000' }),
      row({ status: 'unverified', hasReference: false, amountStroops: '30000000' }),
      row({ status: 'pending', amountStroops: '40000000' }),
      row({ status: 'duplicate', amountStroops: '50000000' }),
      row({ status: 'voided', amountStroops: '990000000' }),
    ]);
    expect(xlm.verified).toEqual({ recordCount: 2, amountStroops: '200000000', amount: '20' });
    expect(xlm.unresolved).toMatchObject({
      recordCount: 5,
      amountStroops: '150000000',
      amount: '15',
    });
    expect(Object.keys(xlm.unresolved.byStatus)).toEqual([...UNRESOLVED_STATUSES]);
    expect(xlm.unresolved.byStatus.duplicate.amount).toBe('5');
    expect(xlm.unresolved.byStatus['not-found'].amount).toBe('2');
    // Recorded is verified plus unresolved; voided records are reported apart.
    expect(xlm.recorded).toEqual({ recordCount: 7, amountStroops: '350000000', amount: '35' });
    expect(xlm.voided).toEqual({ recordCount: 1, amountStroops: '990000000', amount: '99' });
  });

  it('reports payment totals only, with no delivery figure', () => {
    const [asset] = summarizeReconciliation([row({})]);
    expect(Object.keys(asset).sort()).toEqual(
      ['assetCode', 'assetIssuer', 'recorded', 'unresolved', 'verified', 'voided'].sort(),
    );
    expect(JSON.stringify(asset)).not.toMatch(/deliver/i);
  });

  it('never counts a verified status without a transaction reference as verified', () => {
    const [asset] = summarizeReconciliation([
      row({ status: 'verified', hasReference: false, amountStroops: '70000000' }),
    ]);
    expect(asset.verified.recordCount).toBe(0);
    expect(asset.unresolved.byStatus.unverified).toMatchObject({ recordCount: 1, amount: '7' });
  });

  it('counts an unknown status as unresolved, never verified', () => {
    const [asset] = summarizeReconciliation([row({ status: 'released' })]);
    expect(asset.verified.recordCount).toBe(0);
    expect(asset.unresolved.recordCount).toBe(1);
  });

  it('stays exact beyond 2^53 and beyond the largest single Stellar amount', () => {
    const [asset] = summarizeReconciliation([
      row({ amountStroops: maxStellarStroops }),
      row({ amountStroops: maxStellarStroops }),
      row({ amountStroops: '1' }),
      row({ status: 'pending', amountStroops: maxStellarStroops }),
    ]);
    expect(asset.verified.amountStroops).toBe('18446744073709551615');
    expect(asset.verified.amount).toBe('1844674407370.9551615');
    expect(asset.recorded.amountStroops).toBe('27670116110564327422');
    expect(asset.recorded.amount).toBe('2767011611056.4327422');
  });

  it('keeps single-stroop precision', () => {
    const [asset] = summarizeReconciliation([
      row({ amountStroops: '1' }),
      row({ amountStroops: '2' }),
      row({ status: 'mismatch', amountStroops: '10000001' }),
    ]);
    expect(asset.verified.amount).toBe('0.0000003');
    expect(asset.unresolved.amount).toBe('1.0000001');
    expect(asset.recorded.amount).toBe('1.0000004');
  });

  it.each([['1.5'], ['-1'], [''], ['1e9']])('rejects a non-integer stroop sum %j', (amount) => {
    expect(() => summarizeReconciliation([row({ amountStroops: amount })])).toThrow(/stroops/);
  });
});

describe('parseAssetFilter', () => {
  it.each([
    [{}, {}],
    [{ asset: 'xlm' }, { assetCode: 'XLM' }],
    [
      { asset: 'usdc', assetIssuer: issuerOne },
      { assetCode: 'USDC', assetIssuer: issuerOne },
    ],
  ])('accepts %j', (query, expected) => {
    expect(parseAssetFilter(query)).toEqual(expected);
  });

  it.each([
    [{ status: 'verified' }, /Unsupported/],
    [{ asset: ['XLM', 'USDC'] }, /once/],
    [{ asset: 'XLM', assetIssuer: issuerOne }, /omitted for XLM/],
    [{ assetIssuer: issuerOne }, /requires asset/],
    [{ asset: 'USDC' }, /Stellar public key/],
    [{ asset: 'US-DC', assetIssuer: issuerOne }, /letters or digits/],
  ])('rejects %j', (query, message) => {
    expect(parseAssetFilter(query as never)).toMatch(message);
  });
});

describe('reconciliationScope', () => {
  const base = { batchId: 'b1', organizationWallet: 'GORG', network: 'testnet' as const };

  it('binds batch, organization and network on the link and the record', () => {
    const { from, values } = reconciliationScope(base);
    expect(values).toEqual(['b1', 'GORG', 'testnet']);
    expect(from).toContain('r.organization_wallet = link.organization_wallet');
    expect(from).toContain('r.network = link.network');
  });

  it('matches XLM with no issuer and other assets with their issuer', () => {
    const xlm = reconciliationScope({ ...base, assetCode: 'XLM' });
    expect(xlm.values).toEqual(['b1', 'GORG', 'testnet', 'XLM']);
    expect(xlm.from).toContain('r.asset_issuer IS NULL');
    const usdc = reconciliationScope({ ...base, assetCode: 'USDC', assetIssuer: issuerOne });
    expect(usdc.values).toEqual(['b1', 'GORG', 'testnet', 'USDC', issuerOne]);
    expect(usdc.from).toContain('r.asset_issuer = $5');
  });
});

// ---------------------------------------------------------------------------------------------
// API: an in-memory batch dataset behind the real route, session and authorization.

type WalletSession = { address: string; cookie: string };
type Batch = { id: string; organization_wallet: string; network: string; state: string };
type Link = {
  batch_id: string;
  aid_record_id: string;
  organization_wallet: string;
  network: string;
};
type StoredRecord = {
  id: string;
  organization_wallet: string;
  network: string;
  asset_code: string;
  asset_issuer: string | null;
  status: string;
  tx_hash: string | null;
  amount_stroops: string;
};

async function login(wallet: Keypair): Promise<WalletSession> {
  const address = wallet.publicKey();
  const challenge = await request(app)
    .post('/api/auth/challenge')
    .set('Origin', origin)
    .send({ address, network: 'testnet' });
  const digest = createHash('sha256')
    .update('Stellar Signed Message:\n')
    .update(challenge.body.message as string)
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
  const token = /aidtrace_session=([^;]+)/.exec(String(verified.headers['set-cookie']))![1];
  return { address, cookie: 'aidtrace_session=' + token };
}

describe('GET /api/batches/:id/reconciliation', () => {
  let storage: FakeStorage;
  let owner: WalletSession;
  let otherOrganization: WalletSession;
  let admin: WalletSession;
  let donor: WalletSession;
  const batches: Batch[] = [];
  const links: Link[] = [];
  const records: StoredRecord[] = [];
  const aggregateQueries: { sql: string; values: unknown[] }[] = [];

  function addRecord(
    batch: Batch,
    record: Omit<StoredRecord, 'organization_wallet' | 'network' | 'tx_hash'> & {
      tx_hash?: string | null;
    },
  ) {
    records.push({
      organization_wallet: batch.organization_wallet,
      network: batch.network,
      tx_hash: record.status === 'unverified' ? null : record.id.padEnd(64, '0'),
      ...record,
    });
    links.push({
      batch_id: batch.id,
      aid_record_id: record.id,
      organization_wallet: batch.organization_wallet,
      network: batch.network,
    });
  }

  // Answers the two batch statements with the semantics of the SQL the route sends: the batch
  // lookup by id, and the grouped aggregate over the bound scope (join on id, organization and
  // network; XLM matched by a NULL issuer).
  function batchQuery(sql: string, values: unknown[]) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (
      text.startsWith('SELECT id, organization_wallet, network, state FROM disbursement_batches')
    ) {
      const batch = batches.find((candidate) => candidate.id === values[0]);
      return { rows: batch ? [batch] : [], rowCount: batch ? 1 : 0 };
    }
    if (text.includes('FROM disbursement_batch_records link')) {
      aggregateQueries.push({ sql: text, values });
      const [batchId, organization, network, assetCode, assetIssuer] = values;
      const groups = new Map<string, { row: StoredRecord; count: number; sum: bigint }>();
      for (const link of links) {
        if (
          link.batch_id !== batchId ||
          link.organization_wallet !== organization ||
          link.network !== network
        ) {
          continue;
        }
        const record = records.find(
          (candidate) =>
            candidate.id === link.aid_record_id &&
            candidate.organization_wallet === link.organization_wallet &&
            candidate.network === link.network,
        );
        if (!record) continue;
        if (assetCode !== undefined && record.asset_code !== assetCode) continue;
        if (text.includes('r.asset_issuer IS NULL') && record.asset_issuer !== null) continue;
        if (assetIssuer !== undefined && record.asset_issuer !== assetIssuer) continue;
        const key = [
          record.asset_code,
          record.asset_issuer,
          record.status,
          record.tx_hash !== null,
        ].join('|');
        const group = groups.get(key) ?? { row: record, count: 0, sum: 0n };
        group.count += 1;
        group.sum += BigInt(record.amount_stroops);
        groups.set(key, group);
      }
      const rows = [...groups.values()].map(({ row: record, count, sum }) => ({
        asset_code: record.asset_code,
        asset_issuer: record.asset_issuer,
        status: record.status,
        has_reference: record.tx_hash !== null,
        record_count: count,
        amount_stroops: sum.toString(),
      }));
      return { rows, rowCount: rows.length };
    }
    return null;
  }

  function summary(
    session: WalletSession | null,
    batchId: string,
    query: Record<string, string> | string = {},
  ) {
    const call = request(app).get('/api/batches/' + batchId + '/reconciliation');
    if (session) call.set('Cookie', session.cookie);
    return typeof query === 'string' ? call.query(query) : call.query(query);
  }

  beforeAll(async () => {
    storage = installFakeStorage();
    const fakeQuery = vi.mocked(pool.query).getMockImplementation()! as unknown as (
      sql: string,
      values?: unknown[],
    ) => Promise<unknown>;
    vi.mocked(pool.query).mockImplementation(
      (async (sql: string, values: unknown[] = []) =>
        batchQuery(sql, values) ?? fakeQuery(sql, values)) as never,
    );

    const ownerKey = Keypair.random();
    const otherKey = Keypair.random();
    const adminKey = Keypair.random();
    const donorKey = Keypair.random();
    storage.setRole(ownerKey.publicKey(), 'organization');
    storage.setRole(otherKey.publicKey(), 'organization');
    storage.setRole(adminKey.publicKey(), 'admin');
    storage.setRole(donorKey.publicKey(), 'donor');
    owner = await login(ownerKey);
    otherOrganization = await login(otherKey);
    admin = await login(adminKey);
    donor = await login(donorKey);

    const main: Batch = {
      id: 'batch-main',
      organization_wallet: owner.address,
      network: 'testnet',
      state: 'open',
    };
    const empty: Batch = {
      id: 'batch-empty',
      organization_wallet: owner.address,
      network: 'testnet',
      state: 'draft',
    };
    const sibling: Batch = {
      id: 'batch-sibling',
      organization_wallet: owner.address,
      network: 'testnet',
      state: 'open',
    };
    const foreign: Batch = {
      id: 'batch-foreign',
      organization_wallet: otherOrganization.address,
      network: 'testnet',
      state: 'open',
    };
    batches.push(main, empty, sibling, foreign);

    addRecord(main, {
      id: 'x1',
      asset_code: 'XLM',
      asset_issuer: null,
      status: 'verified',
      amount_stroops: '100000000',
    });
    addRecord(main, {
      id: 'x2',
      asset_code: 'XLM',
      asset_issuer: null,
      status: 'verified',
      amount_stroops: '1',
    });
    addRecord(main, {
      id: 'x3',
      asset_code: 'XLM',
      asset_issuer: null,
      status: 'pending',
      amount_stroops: '25000000',
    });
    addRecord(main, {
      id: 'x4',
      asset_code: 'XLM',
      asset_issuer: null,
      status: 'unverified',
      amount_stroops: '5000000',
    });
    addRecord(main, {
      id: 'x5',
      asset_code: 'XLM',
      asset_issuer: null,
      status: 'voided',
      amount_stroops: '40000000',
    });
    addRecord(main, {
      id: 'u1',
      asset_code: 'USDC',
      asset_issuer: issuerOne,
      status: 'verified',
      amount_stroops: maxStellarStroops,
    });
    addRecord(main, {
      id: 'u2',
      asset_code: 'USDC',
      asset_issuer: issuerOne,
      status: 'verified',
      amount_stroops: maxStellarStroops,
    });
    addRecord(main, {
      id: 'u3',
      asset_code: 'USDC',
      asset_issuer: issuerOne,
      status: 'mismatch',
      amount_stroops: '10000000',
    });
    addRecord(main, {
      id: 'u4',
      asset_code: 'USDC',
      asset_issuer: issuerTwo,
      status: 'duplicate',
      amount_stroops: '30000000',
    });
    // Out of scope: another batch of the same organization, another tenant's batch, and a link
    // whose record belongs to another network.
    addRecord(sibling, {
      id: 's1',
      asset_code: 'XLM',
      asset_issuer: null,
      status: 'verified',
      amount_stroops: '700000000',
    });
    addRecord(foreign, {
      id: 'f1',
      asset_code: 'XLM',
      asset_issuer: null,
      status: 'verified',
      amount_stroops: '900000000',
    });
    records.push({
      id: 'm1',
      organization_wallet: owner.address,
      network: 'mainnet',
      asset_code: 'XLM',
      asset_issuer: null,
      status: 'verified',
      tx_hash: 'm1'.padEnd(64, '0'),
      amount_stroops: '800000000',
    });
    links.push({
      batch_id: main.id,
      aid_record_id: 'm1',
      organization_wallet: owner.address,
      network: 'testnet',
    });
  });

  beforeEach(() => {
    aggregateQueries.length = 0;
  });

  afterAll(() => {
    storage.restore();
  });

  it('returns exact per-asset aggregates for the owning organization', async () => {
    const response = await summary(owner, 'batch-main');

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body).toMatchObject({
      batch: { id: 'batch-main', network: 'testnet', state: 'open' },
      scope: { asset: null, assetIssuer: null },
      basis: 'payment-verification',
      deliveryReported: false,
    });
    const assets = response.body.assets as {
      assetCode: string;
      assetIssuer: string | null;
      recorded: { recordCount: number; amount: string; amountStroops: string };
      verified: { recordCount: number; amount: string; amountStroops: string };
      unresolved: {
        recordCount: number;
        amount: string;
        byStatus: Record<string, { amount: string }>;
      };
      voided: { recordCount: number; amount: string };
    }[];
    const find = (code: string, issuer: string | null) =>
      assets.find((asset) => asset.assetCode === code && asset.assetIssuer === issuer)!;
    expect(assets).toHaveLength(3);

    const xlm = find('XLM', null);
    expect(xlm.verified).toMatchObject({ recordCount: 2, amount: '10.0000001' });
    expect(xlm.unresolved).toMatchObject({ recordCount: 2, amount: '3' });
    expect(xlm.unresolved.byStatus.pending.amount).toBe('2.5');
    expect(xlm.unresolved.byStatus.unverified.amount).toBe('0.5');
    expect(xlm.recorded).toMatchObject({ recordCount: 4, amount: '13.0000001' });
    expect(xlm.voided).toMatchObject({ recordCount: 1, amount: '4' });

    const usdcOne = find('USDC', issuerOne);
    expect(usdcOne.verified.amountStroops).toBe('18446744073709551614');
    expect(usdcOne.unresolved.byStatus.mismatch.amount).toBe('1');
    expect(usdcOne.recorded.amountStroops).toBe('18446744073719551614');

    const usdcTwo = find('USDC', issuerTwo);
    expect(usdcTwo.verified.recordCount).toBe(0);
    expect(usdcTwo.unresolved.byStatus.duplicate.amount).toBe('3');

    // Nothing from the sibling batch, the other tenant, or the other-network record.
    expect(JSON.stringify(response.body)).not.toMatch(/"70"|"90"|"80"/);
    expect(xlm.recorded.recordCount + xlm.voided.recordCount).toBe(5);
  });

  it('narrows totals with the same scope as the filter', async () => {
    const all = await summary(owner, 'batch-main');
    const usdc = await summary(owner, 'batch-main', { asset: 'usdc', assetIssuer: issuerOne });
    const xlm = await summary(owner, 'batch-main', { asset: 'XLM' });

    expect(usdc.status).toBe(200);
    expect(usdc.body.scope).toEqual({ asset: 'USDC', assetIssuer: issuerOne });
    expect(usdc.body.assets).toEqual(
      (all.body.assets as { assetCode: string; assetIssuer: string | null }[]).filter(
        (asset) => asset.assetCode === 'USDC' && asset.assetIssuer === issuerOne,
      ),
    );
    expect(xlm.body.assets).toEqual(
      (all.body.assets as { assetCode: string }[]).filter((asset) => asset.assetCode === 'XLM'),
    );
    // Every aggregate was bound to batch, organization and network, plus the asset filter.
    expect(aggregateQueries.map((query) => query.values)).toEqual([
      ['batch-main', owner.address, 'testnet'],
      ['batch-main', owner.address, 'testnet', 'USDC', issuerOne],
      ['batch-main', owner.address, 'testnet', 'XLM'],
    ]);
  });

  it('returns an empty summary for a batch with no records', async () => {
    const response = await summary(owner, 'batch-empty');
    expect(response.status).toBe(200);
    expect(response.body.assets).toEqual([]);
  });

  it('returns an empty summary when the filtered asset has no records', async () => {
    const response = await summary(owner, 'batch-main', { asset: 'EURC', assetIssuer: issuerOne });
    expect(response.status).toBe(200);
    expect(response.body.assets).toEqual([]);
  });

  it('lets an admin read any batch', async () => {
    const response = await summary(admin, 'batch-foreign');
    expect(response.status).toBe(200);
    expect(response.body.assets[0].verified.amount).toBe('90');
  });

  it("answers another tenant's batch exactly like a missing one", async () => {
    const foreign = await summary(otherOrganization, 'batch-main');
    const missing = await summary(otherOrganization, 'batch-does-not-exist');
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(foreign.body).toEqual({ error: 'Batch not found.' });
    expect(aggregateQueries).toHaveLength(0);
  });

  it('denies wallets without an active organization', async () => {
    const response = await summary(donor, 'batch-main');
    expect(response.status).toBe(404);
    expect(aggregateQueries).toHaveLength(0);
  });

  it('requires a session', async () => {
    const response = await summary(null, 'batch-main');
    expect(response.status).toBe(401);
    expect(aggregateQueries).toHaveLength(0);
  });

  it.each([
    ['an unsupported filter', 'batch-main', 'status=verified'],
    ['a repeated asset', 'batch-main', 'asset=XLM&asset=USDC'],
    ['an issuer for XLM', 'batch-main', `asset=XLM&assetIssuer=${issuerOne}`],
    ['an issuer without an asset', 'batch-main', `assetIssuer=${issuerOne}`],
    ['a non-XLM asset without an issuer', 'batch-main', 'asset=USDC'],
    ['a malformed batch id', 'x'.repeat(65), ''],
  ])('rejects %s before reading any records', async (_label, batchId, query) => {
    const response = await summary(owner, batchId, query);
    expect(response.status).toBe(400);
    expect(aggregateQueries).toHaveLength(0);
  });
});
