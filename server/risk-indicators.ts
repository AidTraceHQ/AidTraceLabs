/**
 * Explainable, rule-based accountability indicators.
 *
 * Indicators help a reviewer decide which disbursement records to look at first. They are not
 * findings. Every indicator names the rule that fired, the records and values it used, and the
 * evaluation time, and its wording never describes an organization as fraudulent or as having acted
 * wrongly. A rule can fire for ordinary reasons, such as a slow transaction or a repeated monthly
 * payment.
 *
 * This module is pure and deterministic: it reads no database, clock, or randomness, does not
 * modify its input, and returns the same output for the same input and `evaluatedAt`. It applies
 * no sanctions and uses no machine learning. Callers that store indicators must append new rows
 * and audit entries instead of editing earlier ones.
 */

export type RiskRecordStatus =
  'verified' | 'mismatch' | 'not-found' | 'unverified' | 'pending' | 'duplicate' | 'voided';

/** The fields of a disbursement record the rules read. `amountStroops` is a decimal string. */
export interface RiskRecordInput {
  id: string;
  organizationWallet: string;
  recipientWallet: string;
  amountStroops: string;
  assetCode: string;
  assetIssuer: string | null;
  network: 'testnet' | 'mainnet';
  /** `YYYY-MM-DD`. */
  disbursementDate: string;
  status: RiskRecordStatus;
  /** ISO 8601 timestamp of when the record was created. */
  createdAt: string;
}

export const RISK_RULE_IDS = [
  'unverified-past-grace',
  'verification-mismatch',
  'repeated-identical-disbursement',
  'recipient-concentration',
  'future-dated-disbursement',
] as const;
export type RiskRuleId = (typeof RISK_RULE_IDS)[number];

export interface RiskRuleConfig {
  /** Days a record may stay unverified, pending, or not found before it is flagged. */
  unverifiedGraceDays: number;
  /** Records with the same organization, recipient, asset, and amount that trigger the repeat rule. */
  repeatMinimumCount: number;
  /** Window, in days, in which identical disbursements are counted together. */
  repeatWindowDays: number;
  /** Share of an organization's total in one asset, in basis points, at which one recipient is flagged. */
  concentrationBasisPoints: number;
  /** Minimum number of records in the asset before concentration is evaluated. */
  concentrationMinimumRecords: number;
}

export const DEFAULT_RISK_RULE_CONFIG: Readonly<RiskRuleConfig> = Object.freeze({
  unverifiedGraceDays: 7,
  repeatMinimumCount: 3,
  repeatWindowDays: 30,
  concentrationBasisPoints: 8000,
  concentrationMinimumRecords: 5,
});

export const RISK_INDICATOR_NOTICE =
  'This indicator is an automated prompt for human review. It is not a finding of wrongdoing, and ' +
  'a matching record may have an ordinary explanation.';

export interface RiskIndicator {
  ruleId: RiskRuleId;
  /** Plain-language name of the rule. */
  rule: string;
  organizationWallet: string;
  /** Records the rule used, sorted by id. */
  recordIds: string[];
  /** Why the rule fired, in neutral language. */
  explanation: string;
  /** The values and thresholds the rule compared. */
  data: Record<string, string | number | boolean | null>;
  /** The time passed to `evaluateRiskIndicators`, as an ISO 8601 string. */
  evaluatedAt: string;
  notice: string;
}

const DAY_MS = 86_400_000;
const RULE_NAMES: Readonly<Record<RiskRuleId, string>> = {
  'unverified-past-grace': 'Record still unverified after the grace period',
  'verification-mismatch': 'Recorded details differ from the matching transaction',
  'repeated-identical-disbursement': 'Identical disbursements repeated within a window',
  'recipient-concentration': 'One recipient received most of the recorded amount',
  'future-dated-disbursement': 'Disbursement date is after the evaluation date',
};

function byId(a: RiskRecordInput, b: RiskRecordInput): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function assetKey(record: RiskRecordInput): string {
  return [
    record.organizationWallet,
    record.network,
    record.assetCode,
    record.assetIssuer ?? '',
  ].join('|');
}

function dayNumber(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

function validConfigNumber(value: number, minimum: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function resolveConfig(overrides: Partial<RiskRuleConfig> | undefined): RiskRuleConfig {
  const config = { ...DEFAULT_RISK_RULE_CONFIG, ...overrides };
  if (
    !validConfigNumber(config.unverifiedGraceDays, 0, 3650) ||
    !validConfigNumber(config.repeatMinimumCount, 2, 1000) ||
    !validConfigNumber(config.repeatWindowDays, 1, 3650) ||
    !validConfigNumber(config.concentrationBasisPoints, 1, 10_000) ||
    !validConfigNumber(config.concentrationMinimumRecords, 2, 100_000)
  ) {
    throw new RangeError('Risk rule configuration is out of range.');
  }
  return config;
}

/**
 * Evaluates every rule over the records and returns indicators in a stable order (by rule order in
 * `RISK_RULE_IDS`, then organization, then first record id). Voided records are ignored. An empty
 * array means no rule fired, which is not evidence that a record is correct.
 */
export function evaluateRiskIndicators(
  records: readonly RiskRecordInput[],
  evaluatedAt: Date,
  overrides?: Partial<RiskRuleConfig>,
): RiskIndicator[] {
  if (Number.isNaN(evaluatedAt.valueOf()))
    throw new RangeError('evaluatedAt must be a valid date.');
  const config = resolveConfig(overrides);
  const evaluatedAtText = evaluatedAt.toISOString();
  const evaluatedDay = Math.floor(evaluatedAt.valueOf() / DAY_MS);
  const active = records.filter((record) => record.status !== 'voided');
  const indicators: RiskIndicator[] = [];

  const make = (
    ruleId: RiskRuleId,
    organizationWallet: string,
    group: RiskRecordInput[],
    explanation: string,
    data: RiskIndicator['data'],
  ): RiskIndicator => ({
    ruleId,
    rule: RULE_NAMES[ruleId],
    organizationWallet,
    recordIds: group.map((record) => record.id).sort(),
    explanation,
    data,
    evaluatedAt: evaluatedAtText,
    notice: RISK_INDICATOR_NOTICE,
  });

  // Rule 1: unverified-past-grace
  for (const record of [...active].sort(byId)) {
    if (!['unverified', 'pending', 'not-found'].includes(record.status)) continue;
    const created = Date.parse(record.createdAt);
    if (Number.isNaN(created)) continue;
    const ageDays = Math.floor((evaluatedAt.valueOf() - created) / DAY_MS);
    if (ageDays > config.unverifiedGraceDays) {
      indicators.push(
        make(
          'unverified-past-grace',
          record.organizationWallet,
          [record],
          `The record has had the status "${record.status}" for ${ageDays} days, which is longer than the ${config.unverifiedGraceDays}-day grace period. It may be waiting for a transaction hash or a verification run.`,
          {
            status: record.status,
            ageDays,
            graceDays: config.unverifiedGraceDays,
            createdAt: record.createdAt,
          },
        ),
      );
    }
  }

  // Rule 2: verification-mismatch
  for (const record of [...active].sort(byId)) {
    if (record.status !== 'mismatch') continue;
    indicators.push(
      make(
        'verification-mismatch',
        record.organizationWallet,
        [record],
        'The transaction named by the record was found, but its payment details do not match the recorded recipient, amount, or asset. A data-entry difference is a common cause.',
        { status: record.status, network: record.network },
      ),
    );
  }

  // Rule 3: repeated-identical-disbursement
  const repeatGroups = new Map<string, RiskRecordInput[]>();
  for (const record of active) {
    const key = `${assetKey(record)}|${record.recipientWallet}|${record.amountStroops}`;
    repeatGroups.set(key, [...(repeatGroups.get(key) ?? []), record]);
  }
  for (const key of [...repeatGroups.keys()].sort()) {
    const group = (repeatGroups.get(key) ?? [])
      .filter((record) => !Number.isNaN(dayNumber(record.disbursementDate)))
      .sort((a, b) => dayNumber(a.disbursementDate) - dayNumber(b.disbursementDate) || byId(a, b));
    let best: RiskRecordInput[] = [];
    for (let start = 0; start < group.length; start += 1) {
      const first = dayNumber(group[start].disbursementDate);
      const window = group.filter((record) => {
        const day = dayNumber(record.disbursementDate);
        return day >= first && day - first <= config.repeatWindowDays;
      });
      if (window.length > best.length) best = window;
    }
    if (best.length >= config.repeatMinimumCount) {
      indicators.push(
        make(
          'repeated-identical-disbursement',
          best[0].organizationWallet,
          best,
          `${best.length} records share the same recipient wallet, asset, and amount within ${config.repeatWindowDays} days. Regular instalments produce this pattern.`,
          {
            count: best.length,
            amountStroops: best[0].amountStroops,
            asset: best[0].assetCode,
            windowDays: config.repeatWindowDays,
            minimumCount: config.repeatMinimumCount,
          },
        ),
      );
    }
  }

  // Rule 4: recipient-concentration
  const assetGroups = new Map<string, RiskRecordInput[]>();
  for (const record of active) {
    assetGroups.set(assetKey(record), [...(assetGroups.get(assetKey(record)) ?? []), record]);
  }
  for (const key of [...assetGroups.keys()].sort()) {
    const group = assetGroups.get(key) ?? [];
    if (group.length < config.concentrationMinimumRecords) continue;
    const totals = new Map<string, { total: bigint; records: RiskRecordInput[] }>();
    let overall = 0n;
    for (const record of group) {
      const amount = /^\d{1,30}$/.test(record.amountStroops) ? BigInt(record.amountStroops) : 0n;
      overall += amount;
      const entry = totals.get(record.recipientWallet) ?? { total: 0n, records: [] };
      entry.total += amount;
      entry.records.push(record);
      totals.set(record.recipientWallet, entry);
    }
    if (overall <= 0n) continue;
    for (const wallet of [...totals.keys()].sort()) {
      const entry = totals.get(wallet);
      if (!entry) continue;
      const basisPoints = Number((entry.total * 10_000n) / overall);
      if (basisPoints >= config.concentrationBasisPoints) {
        indicators.push(
          make(
            'recipient-concentration',
            group[0].organizationWallet,
            entry.records,
            `One recipient wallet accounts for ${basisPoints / 100}% of the ${group.length} records in ${group[0].assetCode} on ${group[0].network}, at or above the ${config.concentrationBasisPoints / 100}% threshold. A single programme partner can explain this.`,
            {
              shareBasisPoints: basisPoints,
              thresholdBasisPoints: config.concentrationBasisPoints,
              recordsInAsset: group.length,
              recipientRecords: entry.records.length,
              asset: group[0].assetCode,
              network: group[0].network,
            },
          ),
        );
      }
    }
  }

  // Rule 5: future-dated-disbursement
  for (const record of [...active].sort(byId)) {
    const day = dayNumber(record.disbursementDate);
    if (Number.isNaN(day) || day <= evaluatedDay) continue;
    indicators.push(
      make(
        'future-dated-disbursement',
        record.organizationWallet,
        [record],
        `The record's disbursement date ${record.disbursementDate} is ${day - evaluatedDay} day(s) after the evaluation date. A typing error or a scheduled payment can explain this.`,
        {
          disbursementDate: record.disbursementDate,
          daysAhead: day - evaluatedDay,
          evaluationDate: evaluatedAtText.slice(0, 10),
        },
      ),
    );
  }

  const order = (id: RiskRuleId) => RISK_RULE_IDS.indexOf(id);
  return indicators.sort(
    (a, b) =>
      order(a.ruleId) - order(b.ruleId) ||
      (a.organizationWallet < b.organizationWallet
        ? -1
        : a.organizationWallet > b.organizationWallet
          ? 1
          : 0) ||
      (a.recordIds[0] < b.recordIds[0] ? -1 : a.recordIds[0] > b.recordIds[0] ? 1 : 0),
  );
}
