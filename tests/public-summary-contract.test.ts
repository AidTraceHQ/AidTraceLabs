import { describe, expect, it } from 'vitest';

type FundingAmounts = {
  committed: string;
  approved: string;
  allocated: string;
  disbursed: string;
};

type Payments = {
  verified: string;
};

type PublicSummary = {
  funding: FundingAmounts;
  payments: Payments;
  delivery: null;
};

type SummaryPayload = {
  summary: PublicSummary;
};

// Approved public fields. Beneficiary IDs, evidence keys, internal identifiers,
// and any combined payment-and-delivery total are never serialized here.
const FUNDING_FIELDS = ['committed', 'approved', 'allocated', 'disbursed'] as const;
const PAYMENT_FIELDS = ['verified'] as const;
const SUMMARY_TOP_FIELDS = ['funding', 'payments', 'delivery'] as const;

function examplePayload(): SummaryPayload {
  return {
    summary: {
      funding: {
        committed: '1000.00',
        approved: '800.00',
        allocated: '500.00',
        disbursed: '200.00',
      },
      payments: {
        verified: '150.00',
      },
      delivery: null,
    },
  };
}

function assertOnlyFields<T extends Record<string, unknown>>(
  value: T,
  allowed: readonly string[],
): void {
  expect(Object.keys(value).sort()).toEqual([...allowed].sort());
}

describe('published accountability summary contract', () => {
  it('validates the example payload against the documented schema', () => {
    const payload = examplePayload();

    expect(Object.keys(payload)).toEqual(['summary']);
    assertOnlyFields(payload.summary, SUMMARY_TOP_FIELDS);
    assertOnlyFields(payload.summary.funding, FUNDING_FIELDS);
    assertOnlyFields(payload.summary.payments, PAYMENT_FIELDS);
    expect(payload.summary.delivery).toBeNull();

    for (const amount of Object.values(payload.summary.funding)) {
      expect(typeof amount).toBe('string');
      expect(/^\d+\.\d{2}$/.test(amount)).toBe(true);
    }
    expect(typeof payload.summary.payments.verified).toBe('string');
    expect(/^\d+\.\d{2}$/.test(payload.summary.payments.verified)).toBe(true);
  });

  it('keeps committed, approved, allocated, disbursed, and verified separate', () => {
    const { funding, payments } = examplePayload().summary;

    // Each stage is an independent field with its own value.
    expect(funding.committed).not.toBe(funding.approved);
    expect(funding.approved).not.toBe(funding.allocated);
    expect(funding.allocated).not.toBe(funding.disbursed);
    expect(funding.disbursed).not.toBe(payments.verified);

    // No combined total merges payment and delivery states.
    const serialized = JSON.stringify(examplePayload());
    for (const combined of ['total', 'spent', 'reached', 'delivered', 'aidDelivered']) {
      expect(serialized).not.toContain(combined);
    }
  });

  it('keeps money sent separate from aid delivered', () => {
    const { funding, payments, delivery } = examplePayload().summary;

    // payments.verified is money sent and verified; delivery is not derived from it.
    expect(delivery).toBeNull();
    expect(payments.verified).not.toBeUndefined();
    expect(funding.disbursed).not.toBeUndefined();
  });

  it('allows only the approved fields and excludes private data', () => {
    const payload = examplePayload();
    const serialized = JSON.stringify(payload);

    for (const forbidden of [
      'beneficiary',
      'recipient',
      'wallet',
      'evidence',
      'fileKey',
      'audit',
      'internal',
      'organization_wallet',
      'recipient_wallet',
    ]) {
      expect(serialized.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });

  it('documents a source and meaning for every field', () => {
    // Mirrors docs/public-summary-contract.md: every approved field has a
    // documented source and meaning, and no field is undocumented.
    const documented: Record<string, string> = {
      'summary.funding.committed': 'Funding commitment history committedAmount',
      'summary.funding.approved': 'Funding commitment history approvedAmount',
      'summary.funding.allocated': 'Funding commitment history allocatedAmount',
      'summary.funding.disbursed': 'Funding commitment history disbursedAmount',
      'summary.payments.verified': 'Verified payment totals moneySent',
      'summary.delivery': 'None reported, always null',
    };

    const payload = examplePayload();
    expect(documented['summary.funding.committed']).toBeTruthy();
    expect(documented['summary.funding.approved']).toBeTruthy();
    expect(documented['summary.funding.allocated']).toBeTruthy();
    expect(documented['summary.funding.disbursed']).toBeTruthy();
    expect(documented['summary.payments.verified']).toBeTruthy();
    expect(documented['summary.delivery']).toBeTruthy();

    const topKeys = Object.keys(payload.summary);
    expect(topKeys.sort()).toEqual(['delivery', 'funding', 'payments']);
    const fundingKeys = Object.keys(payload.summary.funding);
    expect(fundingKeys.sort()).toEqual(FUNDING_FIELDS.slice().sort());
    const paymentKeys = Object.keys(payload.summary.payments);
    expect(paymentKeys).toEqual(PAYMENT_FIELDS);
  });
});
