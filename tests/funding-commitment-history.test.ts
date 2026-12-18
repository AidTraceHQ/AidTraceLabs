import { describe, expect, it } from 'vitest';
import {
  appendFundingCommitmentAmendment,
  createFundingCommitmentHistory,
  fundingBudgetViolations,
  getCurrentFundingCommitment,
} from '../server/funding-commitment-history.js';

const initialCommitment = {
  committedAmount: 1_000,
  approvedAmount: 800,
  allocatedAmount: 500,
  disbursedAmount: 200,
};

describe('funding commitment history', () => {
  it('appends sequential amendments and derives the current amounts from history', () => {
    const historyV1 = createFundingCommitmentHistory({
      amounts: initialCommitment,
      actor: 'reviewer-1',
      amendedAt: '2026-01-01T10:00:00Z',
      reason: 'Initial commitment',
    });
    const historyV2 = appendFundingCommitmentAmendment(historyV1, {
      actor: 'reviewer-2',
      amendedAt: '2026-01-02T10:00:00Z',
      reason: 'Approval increased',
      changedFields: { approvedAmount: 900 },
    });
    const historyV3 = appendFundingCommitmentAmendment(historyV2, {
      actor: 'reviewer-3',
      amendedAt: '2026-01-03T10:00:00Z',
      reason: 'Allocation and payment updated',
      changedFields: { allocatedAmount: 700, disbursedAmount: 300 },
    });

    expect(historyV3.map(({ version }) => version)).toEqual([1, 2, 3]);
    expect(historyV3[1]).toMatchObject({
      actor: 'reviewer-2',
      amendedAt: '2026-01-02T10:00:00.000Z',
      reason: 'Approval increased',
      changedFields: { approvedAmount: 900 },
    });
    expect(getCurrentFundingCommitment(historyV3)).toEqual({
      version: 3,
      committedAmount: 1_000,
      approvedAmount: 900,
      allocatedAmount: 700,
      disbursedAmount: 300,
    });
  });

  it('preserves and freezes prior versions when a correction is appended', () => {
    const historyV1 = createFundingCommitmentHistory({
      amounts: initialCommitment,
      actor: 'reviewer-1',
      amendedAt: '2026-01-01T10:00:00Z',
      reason: 'Initial commitment',
    });
    const historyV2 = appendFundingCommitmentAmendment(historyV1, {
      actor: 'reviewer-2',
      amendedAt: '2026-01-02T10:00:00Z',
      reason: 'Corrected commitment amount',
      changedFields: { committedAmount: 950 },
    });

    expect(historyV1).toHaveLength(1);
    expect(historyV1[0].changedFields).toEqual(initialCommitment);
    expect(Object.isFrozen(historyV1)).toBe(true);
    expect(Object.isFrozen(historyV1[0])).toBe(true);
    expect(Object.isFrozen(historyV1[0].changedFields)).toBe(true);
    expect(historyV2[0]).toBe(historyV1[0]);
    expect(getCurrentFundingCommitment(historyV2).committedAmount).toBe(950);
  });

  it('requires a changed field and a reason for every amendment', () => {
    const history = createFundingCommitmentHistory({
      amounts: initialCommitment,
      actor: 'reviewer-1',
      amendedAt: '2026-01-01T10:00:00Z',
      reason: 'Initial commitment',
    });

    expect(() =>
      appendFundingCommitmentAmendment(history, {
        actor: 'reviewer-2',
        amendedAt: '2026-01-02T10:00:00Z',
        reason: 'No changes',
        changedFields: {},
      }),
    ).toThrow('A funding commitment amendment must change at least one field.');
    expect(() =>
      appendFundingCommitmentAmendment(history, {
        actor: 'reviewer-2',
        amendedAt: '2026-01-02T10:00:00Z',
        reason: '   ',
        changedFields: { committedAmount: 900 },
      }),
    ).toThrow('Funding commitment amendment reason is required.');
  });

  it('keeps funding stages independent and rejects invalid amount values', () => {
    const history = createFundingCommitmentHistory({
      amounts: initialCommitment,
      actor: 'reviewer-1',
      amendedAt: '2026-01-01T10:00:00Z',
      reason: 'Initial commitment',
    });
    const amended = appendFundingCommitmentAmendment(history, {
      actor: 'reviewer-2',
      amendedAt: '2026-01-02T10:00:00Z',
      reason: 'Payment recorded',
      changedFields: { disbursedAmount: 350 },
    });

    expect(getCurrentFundingCommitment(amended)).toEqual({
      version: 2,
      committedAmount: 1_000,
      approvedAmount: 800,
      allocatedAmount: 500,
      disbursedAmount: 350,
    });
    expect(() =>
      appendFundingCommitmentAmendment(amended, {
        actor: 'reviewer-3',
        amendedAt: '2026-01-03T10:00:00Z',
        reason: 'Invalid fractional amount',
        changedFields: { allocatedAmount: 1.5 },
      }),
    ).toThrow('Funding commitment allocatedAmount must be a non-negative safe integer.');
  });

  it('caps each funding stage by the stage before it', () => {
    expect(fundingBudgetViolations(initialCommitment)).toEqual([]);
    expect(
      fundingBudgetViolations({ ...initialCommitment, allocatedAmount: 800, disbursedAmount: 800 }),
    ).toEqual([]);
    expect(fundingBudgetViolations({ ...initialCommitment, allocatedAmount: 801 })).toEqual([
      { field: 'allocatedAmount', limit: 'approvedAmount', amount: 801, limitAmount: 800 },
    ]);
    expect(
      fundingBudgetViolations({
        committedAmount: 10,
        approvedAmount: 20,
        allocatedAmount: 30,
        disbursedAmount: 40,
      }).map(({ field }) => field),
    ).toEqual(['approvedAmount', 'allocatedAmount', 'disbursedAmount']);
  });

  it('rejects an over-budget initial version or amendment and keeps the history unchanged', () => {
    expect(() =>
      createFundingCommitmentHistory({
        amounts: { ...initialCommitment, approvedAmount: 1_001 },
        actor: 'reviewer-1',
        amendedAt: '2026-01-01T10:00:00Z',
        reason: 'Initial commitment',
      }),
    ).toThrow('Funding commitment approvedAmount exceeds committedAmount.');

    const history = createFundingCommitmentHistory({
      amounts: initialCommitment,
      actor: 'reviewer-1',
      amendedAt: '2026-01-01T10:00:00Z',
      reason: 'Initial commitment',
    });
    expect(() =>
      appendFundingCommitmentAmendment(history, {
        actor: 'reviewer-2',
        amendedAt: '2026-01-02T10:00:00Z',
        reason: 'Allocation above the approved budget',
        changedFields: { allocatedAmount: 900 },
      }),
    ).toThrow('Funding commitment allocatedAmount exceeds approvedAmount.');
    expect(() =>
      appendFundingCommitmentAmendment(history, {
        actor: 'reviewer-2',
        amendedAt: '2026-01-02T10:00:00Z',
        reason: 'Approval cut below what is already allocated',
        changedFields: { approvedAmount: 400 },
      }),
    ).toThrow('Funding commitment allocatedAmount exceeds approvedAmount.');
    expect(history).toHaveLength(1);
  });
});
