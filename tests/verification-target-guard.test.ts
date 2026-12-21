import { Keypair } from '@stellar/stellar-sdk';
import type { QueryResultRow } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Spy on the real verifier: it still runs (against the local Horizon double), so these tests
// prove batch-linked records go through it rather than through a second matcher.
vi.mock('../server/stellar-verification.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/stellar-verification.js')>();
  return { ...actual, checkTransaction: vi.fn(actual.checkTransaction) };
});

import { checkTransaction } from '../server/stellar-verification.js';
import {
  missingTargetFields,
  verifyBatchLinkedRecord,
  verifyDisbursementTarget,
  type Queryable,
  type TransactionRunner,
  type VerificationTarget,
} from '../server/disbursement-verification.js';
import { installHorizonMock } from './helpers/horizon-mock.js';

const checkSpy = vi.mocked(checkTransaction);
const organization = Keypair.random().publicKey();
const recipient = Keypair.random().publicKey();
const otherRecipient = Keypair.random().publicKey();
const issuer = Keypair.random().publicKey();
const otherIssuer = Keypair.random().publicKey();
const txHash = 'ef'.repeat(32);
const batchId = 'batch-1';
const recordId = 'record-1';

type LinkedRow = {
  record_id: string;
  version: number;
  batch_network: string;
  record_network: string;
  tx_hash: string | null;
  organization_wallet: string;
  recipient_wallet: string;
  amount_stroops: string;
  asset_code: string;
  asset_issuer: string | null;
};

function linkedRow(overrides: Partial<LinkedRow> = {}): LinkedRow {
  return {
    record_id: recordId,
    version: 1,
    batch_network: 'testnet',
    record_network: 'testnet',
    tx_hash: txHash,
    organization_wallet: organization,
    recipient_wallet: recipient,
    amount_stroops: '12500000',
    asset_code: 'XLM',
    asset_issuer: null,
    ...overrides,
  };
}

const xlmOperation = {
  type: 'payment',
  from: organization,
  to: recipient,
  amount: '1.25',
  asset_type: 'native',
};

const usdcOperation = {
  type: 'payment',
  from: organization,
  to: recipient,
  amount: '1.25',
  asset_type: 'credit_alphanum4',
  asset_code: 'USDC',
  asset_issuer: issuer,
};

/**
 * In-memory stand-in for the database: one batch link, and a log of every write. Any statement
 * it does not recognise fails the test, so new SQL cannot slip through untested.
 */
function fakeDatabase(initial: LinkedRow | undefined) {
  const state = {
    row: initial,
    results: [] as unknown[][],
    statusUpdates: [] as unknown[][],
    audits: [] as unknown[][],
    // Runs when the save step locks the record, to simulate a concurrent edit or unlink.
    onLock: undefined as undefined | (() => void),
  };
  const client: Queryable = {
    async query<Row extends QueryResultRow>(text: string, values: unknown[] = []) {
      const answer = (rows: unknown[]) => ({ rows: rows as Row[], rowCount: rows.length });
      if (text.includes('FROM disbursement_batch_records')) {
        if (text.includes('FOR UPDATE')) state.onLock?.();
        const row = state.row;
        const linked = row && values[0] === batchId && values[1] === row.record_id;
        return answer(linked ? [{ ...row }] : []);
      }
      if (text.includes('INSERT INTO verification_results')) {
        state.results.push(values);
        return answer([]);
      }
      if (text.includes('UPDATE aid_records')) {
        state.statusUpdates.push(values);
        return answer([]);
      }
      if (text.includes('INSERT INTO audit_events')) {
        state.audits.push(values);
        return answer([]);
      }
      throw new Error('Unexpected statement: ' + text);
    },
  };
  const transaction: TransactionRunner = (work) => work(client);
  return { state, transaction };
}

/** Column order of the verification_results insert. */
function storedResult(values: unknown[]) {
  return {
    recordId: values[1],
    status: values[2],
    differences: JSON.parse(values[3] as string) as string[],
    reason: values[4],
    ledger: values[5],
    amountStroops: values[9],
    network: values[14],
    reference: values[15],
    checkedAt: values[16],
  };
}

let horizon: ReturnType<typeof installHorizonMock> | undefined;
afterEach(() => {
  horizon?.restore();
  horizon = undefined;
  checkSpy.mockClear();
});

function settleOnTestnet(operations: Record<string, unknown>[]) {
  horizon = installHorizonMock();
  horizon.settle(txHash, { sourceAccount: organization, ledger: 77, operations });
  return horizon;
}

describe('existing verifier integration', () => {
  it('verifies a complete matching payment and stores the snapshot', async () => {
    const mock = settleOnTestnet([xlmOperation]);
    const db = fakeDatabase(linkedRow());

    const outcome = await verifyBatchLinkedRecord(batchId, recordId, {
      actor: organization,
      transaction: db.transaction,
    });

    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(checkSpy.mock.calls[0][0]).toEqual({
      network: 'testnet',
      txHash,
      organizationWallet: organization,
      recipientWallet: recipient,
      amountStroops: '12500000',
      assetCode: 'XLM',
      assetIssuer: null,
    });
    expect(mock.calls.every((url) => url.host === 'horizon-testnet.stellar.org')).toBe(true);

    expect(outcome.outcome).toBe('stored');
    if (outcome.outcome !== 'stored') return;
    expect(outcome.snapshot).toMatchObject({
      batchId,
      recordId,
      status: 'verified',
      network: 'testnet',
      reference: txHash,
      ledger: 77,
      differences: [],
    });
    expect(Number.isNaN(Date.parse(outcome.snapshot.checkedAt))).toBe(false);

    expect(db.state.results).toHaveLength(1);
    expect(storedResult(db.state.results[0])).toEqual({
      recordId,
      status: 'verified',
      differences: [],
      reason: null,
      ledger: 77,
      amountStroops: '12500000',
      network: 'testnet',
      reference: txHash,
      checkedAt: outcome.snapshot.checkedAt,
    });
    expect(db.state.statusUpdates).toEqual([[recordId, 'verified']]);
    expect(db.state.audits).toHaveLength(1);
    expect(db.state.audits[0][1]).toBe('batch_record_verification_checked');
    expect(db.state.audits[0][2]).toBe(organization);
    expect(JSON.parse(db.state.audits[0][5] as string)).toEqual({
      batchId,
      status: 'verified',
      network: 'testnet',
      ledger: 77,
    });
  });

  it('passes the asset issuer to the verifier and applies its issuer check', async () => {
    settleOnTestnet([usdcOperation]);
    const matching = fakeDatabase(linkedRow({ asset_code: 'USDC', asset_issuer: issuer }));
    const verified = await verifyBatchLinkedRecord(batchId, recordId, {
      transaction: matching.transaction,
    });
    expect(checkSpy.mock.calls[0][0]).toMatchObject({ assetCode: 'USDC', assetIssuer: issuer });
    expect(verified).toMatchObject({ outcome: 'stored', snapshot: { status: 'verified' } });

    const wrongIssuer = fakeDatabase(linkedRow({ asset_code: 'USDC', asset_issuer: otherIssuer }));
    const mismatch = await verifyBatchLinkedRecord(batchId, recordId, {
      transaction: wrongIssuer.transaction,
    });
    expect(mismatch).toMatchObject({ outcome: 'stored', snapshot: { status: 'mismatch' } });
    expect(storedResult(wrongIssuer.state.results[0]).differences).toContain(
      'Asset issuer differs from the recorded issuer.',
    );
  });

  it.each([
    ['recipient', { recipient_wallet: otherRecipient }, 'Destination differs'],
    ['sender', { organization_wallet: Keypair.random().publicKey() }, 'Payment source differs'],
    ['amount', { amount_stroops: '12500001' }, 'Amount differs'],
    ['asset', { asset_code: 'EURC', asset_issuer: issuer }, 'Asset differs'],
  ])('stores a mismatch when the %s differs', async (_field, overrides, difference) => {
    settleOnTestnet([xlmOperation]);
    const db = fakeDatabase(linkedRow(overrides));

    const outcome = await verifyBatchLinkedRecord(batchId, recordId, {
      transaction: db.transaction,
    });
    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ outcome: 'stored', snapshot: { status: 'mismatch' } });
    const stored = storedResult(db.state.results[0]);
    expect(stored.differences.join(' ')).toContain(difference);
    // Evidence: the observed operation amount, converted back to stroops.
    expect(stored.amountStroops).toBe('12500000');
  });

  it('stores not-found when the hash is absent from the selected network', async () => {
    horizon = installHorizonMock();
    const db = fakeDatabase(linkedRow());
    const outcome = await verifyBatchLinkedRecord(batchId, recordId, {
      transaction: db.transaction,
    });
    expect(outcome).toMatchObject({
      outcome: 'stored',
      snapshot: { status: 'not-found', network: 'testnet', reference: txHash },
    });
  });

  it('looks a mainnet batch up on mainnet only', async () => {
    horizon = installHorizonMock('horizon.stellar.org');
    horizon.settle(txHash, { sourceAccount: organization, ledger: 9, operations: [xlmOperation] });
    const db = fakeDatabase(linkedRow({ batch_network: 'mainnet', record_network: 'mainnet' }));
    const outcome = await verifyBatchLinkedRecord(batchId, recordId, {
      transaction: db.transaction,
    });
    expect(outcome).toMatchObject({
      outcome: 'stored',
      snapshot: { status: 'verified', network: 'mainnet' },
    });
    expect(horizon.calls.every((url) => url.host === 'horizon.stellar.org')).toBe(true);
  });
});

describe('missing target fields never produce VERIFIED', () => {
  it.each<[string, Partial<LinkedRow>]>([
    ['network', { batch_network: 'testnet', record_network: 'mainnet' }],
    ['network', { batch_network: 'futurenet', record_network: 'futurenet' }],
    ['reference', { tx_hash: null }],
    ['reference', { tx_hash: 'ef'.repeat(31) }],
    ['sender', { organization_wallet: '' }],
    ['sender', { organization_wallet: 'org-wallet-not-an-address' }],
    ['recipient', { recipient_wallet: '' }],
    ['recipient', { recipient_wallet: 'GNOTAVALIDADDRESS' }],
    ['amount', { amount_stroops: '' }],
    ['amount', { amount_stroops: '0' }],
    ['amount', { amount_stroops: '9223372036854775808' }],
    ['asset', { asset_code: '' }],
    ['asset', { asset_code: 'TOO-LONG-ASSET' }],
    ['issuer', { asset_code: 'USDC', asset_issuer: null }],
    ['issuer', { asset_code: 'USDC', asset_issuer: 'not-an-issuer' }],
    ['issuer', { asset_code: 'XLM', asset_issuer: issuer }],
  ])('missing or invalid %s: %j', async (field, overrides) => {
    // Horizon holds a payment that matches every valid field, so only the guard can stop it.
    const mock = settleOnTestnet([xlmOperation, usdcOperation]);
    const db = fakeDatabase(linkedRow(overrides));

    const outcome = await verifyBatchLinkedRecord(batchId, recordId, {
      transaction: db.transaction,
    });

    expect(checkSpy).not.toHaveBeenCalled();
    expect(mock.fetchMock).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ outcome: 'stored', snapshot: { status: 'manual-review' } });
    const stored = storedResult(db.state.results[0]);
    expect(stored.status).toBe('manual-review');
    expect(stored.reason).toBe(
      'Verification target is incomplete: missing or invalid ' +
        field +
        '. The payment requires manual review.',
    );
    expect(db.state.statusUpdates).toEqual([[recordId, 'manual-review']]);
  });

  it('keeps the known network and reference on an incomplete result', async () => {
    settleOnTestnet([xlmOperation]);
    const db = fakeDatabase(linkedRow({ recipient_wallet: '' }));
    await verifyBatchLinkedRecord(batchId, recordId, { transaction: db.transaction });
    expect(storedResult(db.state.results[0])).toMatchObject({
      network: 'testnet',
      reference: txHash,
    });

    const noHash = fakeDatabase(linkedRow({ tx_hash: null }));
    await verifyBatchLinkedRecord(batchId, recordId, { transaction: noHash.transaction });
    expect(storedResult(noHash.state.results[0])).toMatchObject({
      network: 'testnet',
      reference: null,
    });
  });

  it('never verifies a transaction hash alone', async () => {
    const mock = settleOnTestnet([xlmOperation]);
    const hashOnly: VerificationTarget = {
      network: 'testnet',
      reference: txHash,
      sender: null,
      recipient: null,
      amountStroops: null,
      assetCode: null,
      assetIssuer: null,
    };

    expect(missingTargetFields(hashOnly)).toEqual(['sender', 'recipient', 'amount', 'asset']);
    const result = await verifyDisbursementTarget(hashOnly);
    expect(result).toMatchObject({
      status: 'manual-review',
      network: 'testnet',
      reference: txHash,
    });
    expect(checkSpy).not.toHaveBeenCalled();
    expect(mock.fetchMock).not.toHaveBeenCalled();
  });

  it('reports a complete target as having no missing fields', () => {
    expect(
      missingTargetFields({
        network: 'testnet',
        reference: txHash.toUpperCase(),
        sender: organization,
        recipient: recipient,
        amountStroops: '1',
        assetCode: 'usdc',
        assetIssuer: issuer,
      }),
    ).toEqual([]);
  });
});

describe('storage safety', () => {
  it('stores nothing for a record that is not linked to the batch', async () => {
    const mock = settleOnTestnet([xlmOperation]);
    const db = fakeDatabase(linkedRow({ record_id: 'another-record' }));
    expect(
      await verifyBatchLinkedRecord(batchId, recordId, { transaction: db.transaction }),
    ).toEqual({ outcome: 'not-linked' });
    expect(checkSpy).not.toHaveBeenCalled();
    expect(mock.fetchMock).not.toHaveBeenCalled();
    expect(db.state.results).toEqual([]);
  });

  it('discards a check when the record is edited while Horizon is read', async () => {
    settleOnTestnet([xlmOperation]);
    const db = fakeDatabase(linkedRow());
    db.state.onLock = () => {
      db.state.row = linkedRow({ version: 2, recipient_wallet: otherRecipient });
    };
    expect(
      await verifyBatchLinkedRecord(batchId, recordId, { transaction: db.transaction }),
    ).toEqual({ outcome: 'stale' });
    expect(db.state.results).toEqual([]);
    expect(db.state.statusUpdates).toEqual([]);
    expect(db.state.audits).toEqual([]);
  });

  it('discards a check when the record is unlinked while Horizon is read', async () => {
    settleOnTestnet([xlmOperation]);
    const db = fakeDatabase(linkedRow());
    db.state.onLock = () => {
      db.state.row = undefined;
    };
    expect(
      await verifyBatchLinkedRecord(batchId, recordId, { transaction: db.transaction }),
    ).toEqual({ outcome: 'not-linked' });
    expect(db.state.results).toEqual([]);
  });

  it('records a system check with no actor', async () => {
    settleOnTestnet([xlmOperation]);
    const db = fakeDatabase(linkedRow());
    await verifyBatchLinkedRecord(batchId, recordId, { transaction: db.transaction });
    expect(db.state.audits[0][2]).toBeNull();
  });
});
