import { describe, expect, it } from 'vitest';
import {
  appendBudgetAllocationCorrection,
  createBudgetAllocationHistory,
  getActiveBudgetAllocations,
  getBudgetAllocationVersions,
  getCurrentBudgetTotals,
  recordBudgetAllocation,
  type BudgetAllocationHistory,
} from '../server/budget-allocation-history.js';

const foodLine = {
  committedAmount: 10_000,
  approvedAmount: 8_000,
  allocatedAmount: 6_000,
  disbursedAmount: 2_000,
};

const shelterLine = {
  committedAmount: 5_000,
  approvedAmount: 5_000,
  allocatedAmount: 4_000,
  disbursedAmount: 0,
};

function twoLineBudget(): BudgetAllocationHistory {
  const empty = createBudgetAllocationHistory({ programmeId: 'programme-1', currency: 'USD' });
  const withFood = recordBudgetAllocation(empty, {
    allocationId: 'food',
    actor: 'officer-1',
    recordedAt: '2026-01-01T09:00:00Z',
    reason: 'Initial food budget',
    amounts: foodLine,
  });
  return recordBudgetAllocation(withFood, {
    allocationId: 'shelter',
    actor: 'officer-1',
    recordedAt: '2026-01-01T09:30:00Z',
    reason: 'Initial shelter budget',
    amounts: shelterLine,
  });
}

describe('budget allocation history', () => {
  it('appends sequential corrections with actor, time, reason, and old and new amounts', () => {
    const base = twoLineBudget();
    const v2 = appendBudgetAllocationCorrection(base, {
      allocationId: 'food',
      actor: 'reviewer-1',
      recordedAt: '2026-01-02T10:00:00+01:00',
      reason: 'Donor reduced approval',
      amounts: { approvedAmount: 7_500 },
    });
    const v3 = appendBudgetAllocationCorrection(v2, {
      allocationId: 'food',
      actor: 'reviewer-2',
      recordedAt: '2026-01-03T10:00:00Z',
      reason: 'Allocation moved after partner review',
      amounts: { allocatedAmount: 5_000, disbursedAmount: 2_500 },
    });

    const food = getBudgetAllocationVersions(v3, 'food');
    expect(food.map(({ version, kind }) => [version, kind])).toEqual([
      [1, 'initial'],
      [2, 'correction'],
      [3, 'correction'],
    ]);
    expect(food[1]).toEqual({
      sequence: 3,
      allocationId: 'food',
      version: 2,
      kind: 'correction',
      actor: 'reviewer-1',
      recordedAt: '2026-01-02T09:00:00.000Z',
      reason: 'Donor reduced approval',
      previousAmounts: foodLine,
      amounts: { ...foodLine, approvedAmount: 7_500 },
      changedStages: ['approvedAmount'],
    });
    expect(food[2].previousAmounts).toEqual(food[1].amounts);
    expect(food[2].amounts).toEqual({
      committedAmount: 10_000,
      approvedAmount: 7_500,
      allocatedAmount: 5_000,
      disbursedAmount: 2_500,
    });
    expect(food[2].changedStages).toEqual(['allocatedAmount', 'disbursedAmount']);
    expect(v3.versions.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4]);
  });

  it('derives current totals from the active version of each allocation line', () => {
    const base = twoLineBudget();
    expect(getCurrentBudgetTotals(base)).toEqual({
      programmeId: 'programme-1',
      currency: 'USD',
      sequence: 2,
      activeAllocationCount: 2,
      committedAmount: 15_000,
      approvedAmount: 13_000,
      allocatedAmount: 10_000,
      disbursedAmount: 2_000,
    });

    const corrected = appendBudgetAllocationCorrection(
      appendBudgetAllocationCorrection(base, {
        allocationId: 'food',
        actor: 'reviewer-1',
        recordedAt: '2026-01-02T10:00:00Z',
        reason: 'Commitment entered twice',
        amounts: { committedAmount: 9_000 },
      }),
      {
        allocationId: 'food',
        actor: 'reviewer-2',
        recordedAt: '2026-01-03T10:00:00Z',
        reason: 'Commitment confirmed by donor letter',
        amounts: { committedAmount: 9_500 },
      },
    );

    expect(getActiveBudgetAllocations(corrected).map((v) => [v.allocationId, v.version])).toEqual([
      ['food', 3],
      ['shelter', 1],
    ]);
    // Only the active food version (9,500) counts, not the superseded 10,000 or 9,000.
    expect(getCurrentBudgetTotals(corrected)).toMatchObject({
      sequence: 4,
      activeAllocationCount: 2,
      committedAmount: 14_500,
      approvedAmount: 13_000,
    });
  });

  it('keeps committed, approved, allocated, and disbursed amounts separate', () => {
    const corrected = appendBudgetAllocationCorrection(twoLineBudget(), {
      allocationId: 'shelter',
      actor: 'finance-1',
      recordedAt: '2026-01-04T10:00:00Z',
      reason: 'Payments sent beyond allocation',
      amounts: { disbursedAmount: 4_200 },
    });

    // Disbursed may exceed allocated: the overrun stays visible instead of being absorbed.
    expect(getCurrentBudgetTotals(corrected)).toMatchObject({
      committedAmount: 15_000,
      approvedAmount: 13_000,
      allocatedAmount: 10_000,
      disbursedAmount: 6_200,
    });
    expect(getActiveBudgetAllocations(corrected)[1].amounts).toEqual({
      ...shelterLine,
      disbursedAmount: 4_200,
    });
  });

  it('leaves prior versions readable and immutable after corrections', () => {
    const base = twoLineBudget();
    const corrected = appendBudgetAllocationCorrection(base, {
      allocationId: 'food',
      actor: 'reviewer-1',
      recordedAt: '2026-01-02T10:00:00Z',
      reason: 'Approval corrected',
      amounts: { approvedAmount: 9_000 },
    });

    expect(base.versions).toHaveLength(2);
    expect(getCurrentBudgetTotals(base).approvedAmount).toBe(13_000);
    expect(corrected.versions[0]).toBe(base.versions[0]);
    expect(getBudgetAllocationVersions(corrected, 'food')[0].amounts).toEqual(foodLine);

    for (const value of [
      corrected,
      corrected.versions,
      corrected.versions[2],
      corrected.versions[2].amounts,
      corrected.versions[2].previousAmounts,
      corrected.versions[2].changedStages,
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(() => {
      (corrected.versions[0].amounts as { approvedAmount: number }).approvedAmount = 1;
    }).toThrow(TypeError);
    expect(() => {
      (corrected.versions as unknown as unknown[]).pop();
    }).toThrow(TypeError);
  });

  it('rejects a history whose earlier versions were rewritten outside the module', () => {
    const corrected = appendBudgetAllocationCorrection(twoLineBudget(), {
      allocationId: 'food',
      actor: 'reviewer-1',
      recordedAt: '2026-01-02T10:00:00Z',
      reason: 'Approval corrected',
      amounts: { approvedAmount: 9_000 },
    });
    const rewritten: BudgetAllocationHistory = {
      ...corrected,
      versions: [
        { ...corrected.versions[0], amounts: { ...foodLine, committedAmount: 99_000 } },
        ...corrected.versions.slice(1),
      ],
    };
    const dropped: BudgetAllocationHistory = {
      ...corrected,
      versions: [corrected.versions[0], corrected.versions[2]],
    };

    expect(() => getCurrentBudgetTotals(rewritten)).toThrow(
      'sequence 3 does not continue from the version it supersedes.',
    );
    expect(() => getCurrentBudgetTotals(dropped)).toThrow('sequence 2 is out of order.');
  });

  it('requires a reason, a real change, and a known allocation line', () => {
    const base = twoLineBudget();
    const correction = {
      allocationId: 'food',
      actor: 'reviewer-1',
      recordedAt: '2026-01-02T10:00:00Z',
      reason: 'Correction',
      amounts: { approvedAmount: 7_000 },
    };

    expect(() => appendBudgetAllocationCorrection(base, { ...correction, reason: '  ' })).toThrow(
      'Budget allocation reason is required.',
    );
    expect(() => appendBudgetAllocationCorrection(base, { ...correction, actor: '' })).toThrow(
      'Budget allocation actor is required.',
    );
    expect(() => appendBudgetAllocationCorrection(base, { ...correction, amounts: {} })).toThrow(
      'A budget allocation correction must change at least one stage.',
    );
    expect(() =>
      appendBudgetAllocationCorrection(base, { ...correction, amounts: { approvedAmount: 8_000 } }),
    ).toThrow('Budget allocation correction does not change approvedAmount.');
    expect(() =>
      appendBudgetAllocationCorrection(base, { ...correction, allocationId: 'water' }),
    ).toThrow('Budget allocation water has not been recorded.');
    expect(() =>
      recordBudgetAllocation(base, { ...correction, allocationId: 'food', amounts: foodLine }),
    ).toThrow('Budget allocation food already exists; append a correction instead.');
  });

  it('rejects backdated corrections and invalid amounts', () => {
    const base = twoLineBudget();
    const correction = {
      allocationId: 'food',
      actor: 'reviewer-1',
      recordedAt: '2026-01-02T10:00:00Z',
      reason: 'Correction',
      amounts: { approvedAmount: 7_000 },
    };

    expect(() =>
      appendBudgetAllocationCorrection(base, {
        ...correction,
        recordedAt: '2026-01-01T09:15:00Z',
      }),
    ).toThrow('Budget allocation time cannot be earlier than the latest recorded version.');
    expect(() =>
      appendBudgetAllocationCorrection(base, { ...correction, recordedAt: 'yesterday' }),
    ).toThrow('Budget allocation time must be a valid timestamp.');
    expect(() =>
      appendBudgetAllocationCorrection(base, { ...correction, amounts: { allocatedAmount: 1.5 } }),
    ).toThrow('Budget allocation allocatedAmount must be a non-negative safe integer.');
    expect(() =>
      appendBudgetAllocationCorrection(base, { ...correction, amounts: { disbursedAmount: -1 } }),
    ).toThrow('Budget allocation disbursedAmount must be a non-negative safe integer.');
    expect(() =>
      appendBudgetAllocationCorrection(base, {
        ...correction,
        amounts: { spentAmount: 1 } as never,
      }),
    ).toThrow('Unsupported budget stage: spentAmount.');
    expect(() =>
      recordBudgetAllocation(base, {
        ...correction,
        allocationId: 'water',
        amounts: { committedAmount: 1 } as never,
      }),
    ).toThrow('Budget allocation approvedAmount must be a non-negative safe integer.');
  });
});
