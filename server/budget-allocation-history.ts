/**
 * Append-only budget allocation history for a programme.
 *
 * A programme budget is split into allocation lines (for example one per partner or
 * activity). Each line carries four separate funding facts: committed, approved,
 * allocated, and disbursed amounts. Changing any of them appends a correction version
 * that records who changed it, when, why, and the amounts before and after. Earlier
 * versions are never rewritten, and current totals are derived from the active (latest)
 * version of each line.
 *
 * Amounts are non-negative safe integers in the minor unit of the programme's single
 * budget currency. The stages are recorded as independent facts: no ordering between
 * them is enforced, so an over-disbursement stays visible instead of being rejected.
 * This module is pure and holds no persistence; `aid_records` remain the record of
 * payments sent.
 */

export const budgetStageFields = [
  'committedAmount',
  'approvedAmount',
  'allocatedAmount',
  'disbursedAmount',
] as const;

export type BudgetStageField = (typeof budgetStageFields)[number];

export type BudgetStageAmounts = Readonly<Record<BudgetStageField, number>>;

export type BudgetAllocationVersionKind = 'initial' | 'correction';

export type BudgetAllocationVersion = Readonly<{
  /** Position in the programme's history, starting at 1. */
  sequence: number;
  allocationId: string;
  /** Version of this allocation line, starting at 1. */
  version: number;
  kind: BudgetAllocationVersionKind;
  actor: string;
  recordedAt: string;
  reason: string;
  /** Amounts of the version this one supersedes; null for the initial version. */
  previousAmounts: BudgetStageAmounts | null;
  amounts: BudgetStageAmounts;
  /** Stages whose amount differs from `previousAmounts`; every stage for the initial version. */
  changedStages: readonly BudgetStageField[];
}>;

export type BudgetAllocationHistory = Readonly<{
  programmeId: string;
  currency: string;
  versions: readonly BudgetAllocationVersion[];
}>;

export type BudgetAllocationInput = Readonly<{
  allocationId: string;
  actor: string;
  recordedAt: string;
  reason: string;
  amounts: BudgetStageAmounts;
}>;

export type BudgetAllocationCorrectionInput = Readonly<{
  allocationId: string;
  actor: string;
  recordedAt: string;
  reason: string;
  /** New amounts for the stages being corrected; omitted stages keep their current amount. */
  amounts: Partial<BudgetStageAmounts>;
}>;

export type CurrentBudgetTotals = BudgetStageAmounts &
  Readonly<{
    programmeId: string;
    currency: string;
    /** Sequence of the latest version in the history; 0 when nothing is recorded. */
    sequence: number;
    activeAllocationCount: number;
  }>;

const stageFieldSet = new Set<string>(budgetStageFields);

function isStageField(field: string): field is BudgetStageField {
  return stageFieldSet.has(field);
}

function normalizeText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Budget allocation ${label} is required.`);
  }
  return value.trim();
}

function normalizeTimestamp(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || Number.isNaN(new Date(value).valueOf())) {
    throw new Error('Budget allocation time must be a valid timestamp.');
  }
  return new Date(value).toISOString();
}

function assertAmount(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Budget allocation ${field} must be a non-negative safe integer.`);
  }
}

function assertPlainObject(value: unknown, label: string): asserts value is object {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Budget allocation ${label} must be an object.`);
  }
}

function normalizeFullAmounts(amounts: unknown): BudgetStageAmounts {
  assertPlainObject(amounts, 'amounts');
  const record = amounts as Record<string, unknown>;
  for (const field of Object.keys(record)) {
    if (!isStageField(field)) throw new Error(`Unsupported budget stage: ${field}.`);
  }
  const normalized = {} as Record<BudgetStageField, number>;
  for (const field of budgetStageFields) {
    const value = record[field];
    assertAmount(value, field);
    normalized[field] = value;
  }
  return Object.freeze(normalized);
}

function normalizePartialAmounts(amounts: unknown): Partial<BudgetStageAmounts> {
  assertPlainObject(amounts, 'amounts');
  const record = amounts as Record<string, unknown>;
  const fields = Object.keys(record);
  if (fields.length === 0) {
    throw new Error('A budget allocation correction must change at least one stage.');
  }
  const normalized: Partial<Record<BudgetStageField, number>> = {};
  for (const field of fields) {
    if (!isStageField(field)) throw new Error(`Unsupported budget stage: ${field}.`);
    const value = record[field];
    assertAmount(value, field);
    normalized[field] = value;
  }
  return normalized;
}

function sameAmounts(left: BudgetStageAmounts, right: BudgetStageAmounts): boolean {
  return budgetStageFields.every((field) => left[field] === right[field]);
}

function diffStages(
  previous: BudgetStageAmounts | null,
  next: BudgetStageAmounts,
): BudgetStageField[] {
  return budgetStageFields.filter((field) => previous === null || previous[field] !== next[field]);
}

function invalidHistory(detail: string): Error {
  return new Error(`Budget allocation history is invalid: ${detail}`);
}

/**
 * Re-checks every version so that a history assembled outside this module (for example
 * loaded from storage) cannot silently rewrite an earlier amount. Returns the latest
 * version of each allocation line, in the order the lines were first recorded.
 */
function replay(history: BudgetAllocationHistory): Map<string, BudgetAllocationVersion> {
  assertPlainObject(history, 'history');
  normalizeText(history.programmeId, 'programme');
  normalizeText(history.currency, 'currency');
  if (!Array.isArray(history.versions)) throw invalidHistory('versions must be a list.');

  const latest = new Map<string, BudgetAllocationVersion>();
  let previousTime = Number.NEGATIVE_INFINITY;

  history.versions.forEach((entry, index) => {
    const position = `sequence ${index + 1}`;
    if (entry.sequence !== index + 1) throw invalidHistory(`${position} is out of order.`);
    normalizeText(entry.allocationId, 'allocation');
    normalizeText(entry.actor, 'actor');
    normalizeText(entry.reason, 'reason');
    const time = new Date(normalizeTimestamp(entry.recordedAt)).valueOf();
    if (time < previousTime)
      throw invalidHistory(`${position} is earlier than the version before it.`);
    previousTime = time;

    const amounts = normalizeFullAmounts(entry.amounts);
    const prior = latest.get(entry.allocationId);
    const expectedVersion = prior ? prior.version + 1 : 1;
    if (entry.version !== expectedVersion) {
      throw invalidHistory(
        `${position} has version ${entry.version}, expected ${expectedVersion}.`,
      );
    }
    if (entry.kind !== (prior ? 'correction' : 'initial')) {
      throw invalidHistory(`${position} has the wrong kind.`);
    }

    if (prior) {
      if (entry.previousAmounts === null) {
        throw invalidHistory(`${position} is missing its previous amounts.`);
      }
      const previousAmounts = normalizeFullAmounts(entry.previousAmounts);
      if (!sameAmounts(previousAmounts, prior.amounts)) {
        throw invalidHistory(`${position} does not continue from the version it supersedes.`);
      }
      if (sameAmounts(previousAmounts, amounts)) {
        throw invalidHistory(`${position} does not change any amount.`);
      }
    } else if (entry.previousAmounts !== null) {
      throw invalidHistory(`${position} is an initial version with previous amounts.`);
    }

    const expectedStages = diffStages(prior ? prior.amounts : null, amounts);
    if (
      !Array.isArray(entry.changedStages) ||
      entry.changedStages.length !== expectedStages.length ||
      expectedStages.some((field, i) => entry.changedStages[i] !== field)
    ) {
      throw invalidHistory(`${position} lists the wrong changed stages.`);
    }

    latest.set(entry.allocationId, entry);
  });

  return latest;
}

function assertNotBefore(history: BudgetAllocationHistory, recordedAt: string): void {
  const last = history.versions.at(-1);
  if (last && new Date(recordedAt).valueOf() < new Date(last.recordedAt).valueOf()) {
    throw new Error('Budget allocation time cannot be earlier than the latest recorded version.');
  }
}

function append(
  history: BudgetAllocationHistory,
  entry: BudgetAllocationVersion,
): BudgetAllocationHistory {
  return Object.freeze({
    programmeId: history.programmeId,
    currency: history.currency,
    versions: Object.freeze([...history.versions, Object.freeze(entry)]),
  });
}

export function createBudgetAllocationHistory(input: {
  programmeId: string;
  currency: string;
}): BudgetAllocationHistory {
  return Object.freeze({
    programmeId: normalizeText(input.programmeId, 'programme'),
    currency: normalizeText(input.currency, 'currency'),
    versions: Object.freeze([]),
  });
}

/** Records a new allocation line as version 1. */
export function recordBudgetAllocation(
  history: BudgetAllocationHistory,
  input: BudgetAllocationInput,
): BudgetAllocationHistory {
  const latest = replay(history);
  const allocationId = normalizeText(input.allocationId, 'allocation');
  if (latest.has(allocationId)) {
    throw new Error(
      `Budget allocation ${allocationId} already exists; append a correction instead.`,
    );
  }
  const recordedAt = normalizeTimestamp(input.recordedAt);
  assertNotBefore(history, recordedAt);
  const amounts = normalizeFullAmounts(input.amounts);

  return append(history, {
    sequence: history.versions.length + 1,
    allocationId,
    version: 1,
    kind: 'initial',
    actor: normalizeText(input.actor, 'actor'),
    recordedAt,
    reason: normalizeText(input.reason, 'reason'),
    previousAmounts: null,
    amounts,
    changedStages: Object.freeze(diffStages(null, amounts)),
  });
}

/** Appends a correction that supersedes the active version of an allocation line. */
export function appendBudgetAllocationCorrection(
  history: BudgetAllocationHistory,
  input: BudgetAllocationCorrectionInput,
): BudgetAllocationHistory {
  const latest = replay(history);
  const allocationId = normalizeText(input.allocationId, 'allocation');
  const active = latest.get(allocationId);
  if (!active) throw new Error(`Budget allocation ${allocationId} has not been recorded.`);

  const actor = normalizeText(input.actor, 'actor');
  const reason = normalizeText(input.reason, 'reason');
  const recordedAt = normalizeTimestamp(input.recordedAt);
  assertNotBefore(history, recordedAt);

  const changes = normalizePartialAmounts(input.amounts);
  for (const field of budgetStageFields) {
    if (field in changes && changes[field] === active.amounts[field]) {
      throw new Error(`Budget allocation correction does not change ${field}.`);
    }
  }
  const amounts = Object.freeze({ ...active.amounts, ...changes });

  return append(history, {
    sequence: history.versions.length + 1,
    allocationId,
    version: active.version + 1,
    kind: 'correction',
    actor,
    recordedAt,
    reason,
    previousAmounts: active.amounts,
    amounts,
    changedStages: Object.freeze(diffStages(active.amounts, amounts)),
  });
}

/** Every version of one allocation line, oldest first, including superseded ones. */
export function getBudgetAllocationVersions(
  history: BudgetAllocationHistory,
  allocationId: string,
): readonly BudgetAllocationVersion[] {
  replay(history);
  const id = normalizeText(allocationId, 'allocation');
  return Object.freeze(history.versions.filter((entry) => entry.allocationId === id));
}

/** The version of each allocation line that currently counts towards the totals. */
export function getActiveBudgetAllocations(
  history: BudgetAllocationHistory,
): readonly BudgetAllocationVersion[] {
  return Object.freeze([...replay(history).values()]);
}

/** Per-stage programme totals summed over the active version of each allocation line. */
export function getCurrentBudgetTotals(history: BudgetAllocationHistory): CurrentBudgetTotals {
  const active = [...replay(history).values()];
  const totals: Record<BudgetStageField, number> = {
    committedAmount: 0,
    approvedAmount: 0,
    allocatedAmount: 0,
    disbursedAmount: 0,
  };
  for (const entry of active) {
    for (const field of budgetStageFields) {
      const sum = totals[field] + entry.amounts[field];
      if (!Number.isSafeInteger(sum)) {
        throw new Error(`Budget allocation ${field} total exceeds the safe integer range.`);
      }
      totals[field] = sum;
    }
  }
  return Object.freeze({
    programmeId: history.programmeId,
    currency: history.currency,
    sequence: history.versions.length,
    activeAllocationCount: active.length,
    ...totals,
  });
}
