import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RISK_RULE_CONFIG,
  RISK_INDICATOR_NOTICE,
  evaluateRiskIndicators,
  type RiskRecordInput,
} from '../server/risk-indicators.js';

// Synthetic values only. These are not real wallets or records.
const ORG = 'GORGANIZATIONEXAMPLEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const NOW = new Date('2026-06-30T12:00:00Z');

let counter = 0;
function record(overrides: Partial<RiskRecordInput> = {}): RiskRecordInput {
  counter += 1;
  return {
    id: `rec-${String(counter).padStart(3, '0')}`,
    organizationWallet: ORG,
    recipientWallet: `GRECIPIENT${counter}`,
    amountStroops: String(10_000_000 * counter),
    assetCode: 'XLM',
    assetIssuer: null,
    network: 'testnet',
    disbursementDate: '2026-06-01',
    status: 'verified',
    createdAt: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

const ruleIds = (records: RiskRecordInput[], overrides = {}) =>
  evaluateRiskIndicators(records, NOW, overrides).map((indicator) => indicator.ruleId);

describe('risk indicators', () => {
  it('returns nothing when no rule fires', () => {
    expect(evaluateRiskIndicators([record(), record(), record()], NOW)).toEqual([]);
    expect(evaluateRiskIndicators([], NOW)).toEqual([]);
  });

  describe('unverified-past-grace', () => {
    it.each(['unverified', 'pending', 'not-found'] as const)(
      'fires for %s past the grace period',
      (status) => {
        const old = record({ status, createdAt: '2026-06-01T00:00:00Z' });
        const [indicator] = evaluateRiskIndicators([old], NOW);
        expect(indicator.ruleId).toBe('unverified-past-grace');
        expect(indicator.recordIds).toEqual([old.id]);
        expect(indicator.data).toMatchObject({ status, ageDays: 29, graceDays: 7 });
      },
    );

    it('does not fire at the grace boundary or for verified records', () => {
      const atBoundary = record({ status: 'pending', createdAt: '2026-06-23T12:00:00Z' });
      const justOver = record({ status: 'pending', createdAt: '2026-06-22T11:59:59Z' });
      expect(ruleIds([atBoundary])).toEqual([]);
      expect(ruleIds([justOver])).toEqual(['unverified-past-grace']);
      expect(ruleIds([record({ status: 'verified', createdAt: '2026-01-01T00:00:00Z' })])).toEqual(
        [],
      );
    });

    it('honours a configured grace period', () => {
      const r = record({ status: 'unverified', createdAt: '2026-06-28T00:00:00Z' });
      expect(ruleIds([r])).toEqual([]);
      expect(ruleIds([r], { unverifiedGraceDays: 1 })).toEqual(['unverified-past-grace']);
    });
  });

  it('verification-mismatch fires only for mismatch status', () => {
    const mismatch = record({ status: 'mismatch' });
    expect(ruleIds([mismatch, record()])).toEqual(['verification-mismatch']);
    expect(ruleIds([record({ status: 'verified' })])).toEqual([]);
  });

  describe('repeated-identical-disbursement', () => {
    const same = (date: string, overrides: Partial<RiskRecordInput> = {}) =>
      record({
        recipientWallet: 'GSAMERECIPIENT',
        amountStroops: '50000000',
        disbursementDate: date,
        ...overrides,
      });

    it('fires at the minimum count inside the window', () => {
      const group = [same('2026-06-01'), same('2026-06-15'), same('2026-07-01')];
      const [indicator] = evaluateRiskIndicators(group, NOW);
      expect(indicator.ruleId).toBe('repeated-identical-disbursement');
      expect(indicator.recordIds).toEqual(group.map((r) => r.id).sort());
      expect(indicator.data).toMatchObject({ count: 3, windowDays: 30, minimumCount: 3 });
    });

    it('does not fire below the count, outside the window, or for different amounts or assets', () => {
      expect(ruleIds([same('2026-06-01'), same('2026-06-02')])).toEqual([]);
      expect(ruleIds([same('2026-01-01'), same('2026-03-01'), same('2026-05-01')])).toEqual([]);
      expect(
        ruleIds([
          same('2026-06-01'),
          same('2026-06-02'),
          same('2026-06-03', { amountStroops: '50000001' }),
        ]),
      ).toEqual([]);
      expect(
        ruleIds([
          same('2026-06-01'),
          same('2026-06-02'),
          same('2026-06-03', { assetCode: 'USDC' }),
        ]),
      ).toEqual([]);
    });

    it('ignores voided records', () => {
      expect(
        ruleIds([same('2026-06-01'), same('2026-06-02'), same('2026-06-03', { status: 'voided' })]),
      ).toEqual([]);
    });
  });

  describe('recipient-concentration', () => {
    const small = () => record({ amountStroops: '10000000' });
    const big = (amount: string) =>
      record({ recipientWallet: 'GBIGRECIPIENT', amountStroops: amount });

    it('fires when one recipient holds at least the threshold share', () => {
      const group = [small(), small(), small(), small(), big('400000000')];
      const [indicator] = evaluateRiskIndicators(group, NOW);
      expect(indicator.ruleId).toBe('recipient-concentration');
      expect(indicator.data).toMatchObject({ shareBasisPoints: 9090, thresholdBasisPoints: 8000 });
      expect(indicator.recordIds).toEqual([group[4].id]);
    });

    it('does not fire just under the threshold, below the record minimum, or across assets', () => {
      expect(ruleIds([small(), small(), small(), small(), big('159999999')])).toEqual([]);
      expect(ruleIds([small(), small(), small(), big('400000000')])).toEqual([]);
      const mixed = [
        small(),
        small(),
        small(),
        small(),
        record({
          recipientWallet: 'GBIGRECIPIENT',
          assetCode: 'USDC',
          assetIssuer: 'GISSUER',
          amountStroops: '400000000',
        }),
      ];
      expect(ruleIds(mixed)).toEqual([]);
    });

    it('fires exactly at the threshold', () => {
      expect(ruleIds([small(), small(), small(), small(), big('160000000')])).toEqual([
        'recipient-concentration',
      ]);
    });
  });

  describe('future-dated-disbursement', () => {
    it('fires for a later date but not today or earlier', () => {
      const future = record({ disbursementDate: '2026-07-01' });
      const [indicator] = evaluateRiskIndicators([future], NOW);
      expect(indicator.ruleId).toBe('future-dated-disbursement');
      expect(indicator.data).toMatchObject({ daysAhead: 1, evaluationDate: '2026-06-30' });
      expect(ruleIds([record({ disbursementDate: '2026-06-30' })])).toEqual([]);
      expect(ruleIds([record({ disbursementDate: '2026-06-29' })])).toEqual([]);
    });
  });

  describe('explainability and safety', () => {
    const all = () => {
      const same = (date: string) =>
        record({ recipientWallet: 'GSAME', amountStroops: '50000000', disbursementDate: date });
      return [
        record({ status: 'pending', createdAt: '2026-01-01T00:00:00Z' }),
        record({ status: 'mismatch' }),
        same('2026-06-01'),
        same('2026-06-02'),
        same('2026-06-03'),
        record({ disbursementDate: '2026-12-01' }),
      ];
    };

    it('reports rule, data, records, and evaluation time on every indicator', () => {
      const indicators = evaluateRiskIndicators(all(), NOW);
      expect(new Set(indicators.map((i) => i.ruleId))).toEqual(
        new Set([
          'unverified-past-grace',
          'verification-mismatch',
          'repeated-identical-disbursement',
          'future-dated-disbursement',
        ]),
      );
      for (const indicator of indicators) {
        expect(indicator.rule.length).toBeGreaterThan(0);
        expect(indicator.recordIds.length).toBeGreaterThan(0);
        expect(Object.keys(indicator.data).length).toBeGreaterThan(0);
        expect(indicator.evaluatedAt).toBe('2026-06-30T12:00:00.000Z');
        expect(indicator.notice).toBe(RISK_INDICATOR_NOTICE);
      }
    });

    it('never labels an organization fraudulent', () => {
      const text = JSON.stringify(evaluateRiskIndicators(all(), NOW));
      expect(text).not.toMatch(/fraud|scam|steal|stole|theft|corrupt|criminal|guilty|illegal/i);
      expect(RISK_INDICATOR_NOTICE).toMatch(/not a finding of wrongdoing/);
    });

    it('is deterministic and independent of input order', () => {
      const records = all();
      const first = evaluateRiskIndicators(records, NOW);
      expect(evaluateRiskIndicators(records, NOW)).toEqual(first);
      expect(evaluateRiskIndicators([...records].reverse(), NOW)).toEqual(first);
    });

    it('does not modify its input', () => {
      const records = all();
      const copy = JSON.parse(JSON.stringify(records));
      records.forEach((r) => Object.freeze(r));
      Object.freeze(records);
      evaluateRiskIndicators(records, NOW);
      expect(JSON.parse(JSON.stringify(records))).toEqual(copy);
    });

    it('keeps organizations separate', () => {
      const other = 'GOTHERORGANIZATIONEXAMPLE';
      const a = record({ status: 'mismatch' });
      const b = record({ status: 'mismatch', organizationWallet: other });
      const result = evaluateRiskIndicators([b, a], NOW);
      expect(result.map((i) => i.organizationWallet)).toEqual([ORG, other].sort());
    });

    it('rejects an invalid evaluation time or configuration', () => {
      expect(() => evaluateRiskIndicators([], new Date('nope'))).toThrow(RangeError);
      expect(() => evaluateRiskIndicators([], NOW, { repeatMinimumCount: 1 })).toThrow(RangeError);
      expect(() => evaluateRiskIndicators([], NOW, { concentrationBasisPoints: 10_001 })).toThrow(
        RangeError,
      );
      expect(DEFAULT_RISK_RULE_CONFIG.unverifiedGraceDays).toBe(7);
    });
  });
});
