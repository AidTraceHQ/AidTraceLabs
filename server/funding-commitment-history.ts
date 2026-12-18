export const fundingCommitmentAmountFields = [
  'committedAmount',
  'approvedAmount',
  'allocatedAmount',
  'disbursedAmount',
] as const;

export type FundingCommitmentAmountField = (typeof fundingCommitmentAmountFields)[number];

export type FundingCommitmentAmounts = Readonly<Record<FundingCommitmentAmountField, number>>;

export type FundingCommitmentAmendmentInput = Readonly<{
  actor: string;
  amendedAt: string;
  reason: string;
  changedFields: Partial<FundingCommitmentAmounts>;
}>;

export type FundingCommitmentAmendment = Readonly<{
  version: number;
  actor: string;
  amendedAt: string;
  reason: string;
  changedFields: Readonly<Partial<FundingCommitmentAmounts>>;
}>;

export type FundingCommitmentHistory = readonly FundingCommitmentAmendment[];

export type CurrentFundingCommitment = FundingCommitmentAmounts & Readonly<{ version: number }>;

const amountFieldSet = new Set<string>(fundingCommitmentAmountFields);

/**
 * Budget invariants between funding stages. Each stage is capped by the stage before it: an
 * approval cannot exceed what was committed, an allocation cannot exceed the approved budget, and
 * a disbursement cannot exceed what was allocated. The stages stay separate figures; only their
 * ordering is checked.
 */
export const fundingBudgetLimits: readonly Readonly<{
  field: FundingCommitmentAmountField;
  limit: FundingCommitmentAmountField;
}>[] = Object.freeze([
  Object.freeze({ field: 'approvedAmount', limit: 'committedAmount' }),
  Object.freeze({ field: 'allocatedAmount', limit: 'approvedAmount' }),
  Object.freeze({ field: 'disbursedAmount', limit: 'allocatedAmount' }),
] as const);

export type FundingBudgetViolation = Readonly<{
  field: FundingCommitmentAmountField;
  limit: FundingCommitmentAmountField;
  amount: number;
  limitAmount: number;
}>;

/** Lists every stage that exceeds the stage it is capped by. Empty when the amounts are valid. */
export function fundingBudgetViolations(
  amounts: FundingCommitmentAmounts,
): readonly FundingBudgetViolation[] {
  return fundingBudgetLimits
    .filter(({ field, limit }) => amounts[field] > amounts[limit])
    .map(({ field, limit }) =>
      Object.freeze({ field, limit, amount: amounts[field], limitAmount: amounts[limit] }),
    );
}

function assertWithinBudget(amounts: FundingCommitmentAmounts): void {
  const [violation] = fundingBudgetViolations(amounts);
  if (violation) {
    throw new Error(`Funding commitment ${violation.field} exceeds ${violation.limit}.`);
  }
}

function isAmountField(field: string): field is FundingCommitmentAmountField {
  return amountFieldSet.has(field);
}

function normalizeText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`Funding commitment ${label} is required.`);
  return normalized;
}

function normalizeTimestamp(value: string): string {
  const timestamp = new Date(value);
  if (!value.trim() || Number.isNaN(timestamp.valueOf())) {
    throw new Error('Funding commitment amendment time must be a valid timestamp.');
  }
  return timestamp.toISOString();
}

function assertAmount(
  value: unknown,
  field: FundingCommitmentAmountField,
): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Funding commitment ${field} must be a non-negative safe integer.`);
  }
}

function normalizeAmounts(amounts: FundingCommitmentAmounts): FundingCommitmentAmounts {
  const normalized = {} as Record<FundingCommitmentAmountField, number>;
  for (const field of fundingCommitmentAmountFields) {
    const value = amounts[field];
    assertAmount(value, field);
    normalized[field] = value;
  }
  return Object.freeze(normalized);
}

function normalizeChanges(
  changes: Partial<FundingCommitmentAmounts>,
): Partial<FundingCommitmentAmounts> {
  if (changes === null || typeof changes !== 'object' || Array.isArray(changes)) {
    throw new Error('Funding commitment changed fields must be an object.');
  }

  const fields = Object.keys(changes);
  if (fields.length === 0) {
    throw new Error('A funding commitment amendment must change at least one field.');
  }

  const normalized: Partial<Record<FundingCommitmentAmountField, number>> = {};
  for (const field of fields) {
    if (!isAmountField(field)) {
      throw new Error(`Unsupported funding commitment field: ${field}.`);
    }
    const value = changes[field];
    assertAmount(value, field);
    normalized[field] = value;
  }
  return Object.freeze(normalized);
}

function createAmendment(
  version: number,
  input: FundingCommitmentAmendmentInput,
): FundingCommitmentAmendment {
  return Object.freeze({
    version,
    actor: normalizeText(input.actor, 'amendment actor'),
    amendedAt: normalizeTimestamp(input.amendedAt),
    reason: normalizeText(input.reason, 'amendment reason'),
    changedFields: normalizeChanges(input.changedFields),
  });
}

export function createFundingCommitmentHistory(input: {
  amounts: FundingCommitmentAmounts;
  actor: string;
  amendedAt: string;
  reason: string;
}): FundingCommitmentHistory {
  const amounts = normalizeAmounts(input.amounts);
  assertWithinBudget(amounts);
  const initialAmendment = createAmendment(1, {
    actor: input.actor,
    amendedAt: input.amendedAt,
    reason: input.reason,
    changedFields: amounts,
  });
  return Object.freeze([initialAmendment]);
}

export function getCurrentFundingCommitment(
  history: FundingCommitmentHistory,
): CurrentFundingCommitment {
  if (!Array.isArray(history) || history.length === 0) {
    throw new Error('Funding commitment history must contain an initial version.');
  }

  const amounts: Record<FundingCommitmentAmountField, number> = {
    committedAmount: 0,
    approvedAmount: 0,
    allocatedAmount: 0,
    disbursedAmount: 0,
  };

  for (let index = 0; index < history.length; index += 1) {
    const amendment = history[index];
    if (
      amendment.version !== index + 1 ||
      !amendment.actor.trim() ||
      !amendment.reason.trim() ||
      Number.isNaN(new Date(amendment.amendedAt).valueOf())
    ) {
      throw new Error('Funding commitment history contains an invalid amendment.');
    }

    const changedFields = normalizeChanges(amendment.changedFields);
    if (index === 0 && fundingCommitmentAmountFields.some((field) => !(field in changedFields))) {
      throw new Error('The initial funding commitment version must include all amount fields.');
    }

    for (const field of fundingCommitmentAmountFields) {
      if (field in changedFields) {
        const value = changedFields[field]!;
        if (index > 0 && value === amounts[field]) {
          throw new Error('Funding commitment amendments must change the recorded value.');
        }
        amounts[field] = value;
      }
    }
  }

  return Object.freeze({
    version: history.length,
    ...amounts,
  });
}

export function appendFundingCommitmentAmendment(
  history: FundingCommitmentHistory,
  input: FundingCommitmentAmendmentInput,
): FundingCommitmentHistory {
  const current = getCurrentFundingCommitment(history);
  const amendment = createAmendment(history.length + 1, input);

  for (const field of fundingCommitmentAmountFields) {
    if (field in amendment.changedFields && amendment.changedFields[field] === current[field]) {
      throw new Error(`Funding commitment amendment does not change ${field}.`);
    }
  }
  assertWithinBudget({ ...current, ...amendment.changedFields });

  return Object.freeze([...history, amendment]);
}
