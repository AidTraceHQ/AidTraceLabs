import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendFundingCommitmentAmendment,
  createFundingCommitmentHistory,
  fundingCommitmentAmountFields,
  getCurrentFundingCommitment,
} from '../server/funding-commitment-history.js';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';

vi.mock('../server/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/auth.js')>();
  return { ...actual, getSession: vi.fn().mockResolvedValue(null) };
});

const root = fileURLToPath(new URL('..', import.meta.url));
const document = readFileSync(new URL('../docs/funding-lifecycle.md', import.meta.url), 'utf8');
// Prettier wraps prose, so phrase assertions run against whitespace-collapsed text.
const flat = document.replace(/\s+/g, ' ');

const initialAmounts = {
  committedAmount: 1_000,
  approvedAmount: 800,
  allocatedAmount: 500,
  disbursedAmount: 200,
};

function amendmentInput(changes: Record<string, number>, reason = 'Amendment') {
  return {
    actor: 'reviewer-2',
    amendedAt: '2026-01-02T10:00:00Z',
    reason,
    changedFields: changes,
  };
}

describe('funding lifecycle documentation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('defines exactly the four implemented stage amounts, one row per stage', () => {
    const section = /## The four stages[\s\S]*?(?=\n## )/.exec(document)?.[0];
    if (!section) throw new Error('The funding document has no stage section.');
    const documented = [
      ...new Set(
        [...section.matchAll(/\b(committed|approved|allocated|disbursed)Amount\b/g)].map(
          (match) => match[0],
        ),
      ),
    ].sort();
    expect(documented).toEqual([...fundingCommitmentAmountFields].sort());
    for (const stage of ['Commitment', 'Approval', 'Allocation', 'Disbursement']) {
      expect(section.includes(`| ${stage}`)).toBe(true);
    }
    expect(flat).toContain('independent, non-negative safe integer');
  });

  it('documents append-only corrections and the amendment input rules', () => {
    expect(flat).toContain('corrected by appending a new amendment');
    expect(flat).toContain('no delete and no rewrite');
    expect(flat).toContain('must provide all four amounts together');
    expect(flat).toContain('at least one amount field must be present');
  });

  it('documents the budget controls that exist and the ones that are absent', () => {
    for (const control of [
      'Stage amounts are bounded inputs',
      'Amendments must be real changes',
      'History cannot be rewritten',
      'Stored record amounts are exact',
      'Batch totals are exact sums of stored records',
      'Audit access is append-only',
      'Record edits are concurrency-controlled',
    ]) {
      expect(flat).toContain(control);
    }
    for (const absence of [
      'No cross-stage rule',
      'No remaining-budget check',
      'No stage amount is derived from records',
      'No persistence or route for commitments',
      'No financial policy',
    ]) {
      expect(flat).toContain(absence);
    }
    expect(flat).toContain('draws no over-commitment or overspend conclusion');
  });

  it('states that AidTrace records and verifies payments but never executes them', () => {
    expect(flat).toContain('AidTrace records and verifies payments; it never executes them');
    expect(flat).toContain('never signs, submits, holds, transfers, or releases funds');
    expect(flat).toContain('voiding a record does not reverse any payment');
    expect(flat).toContain('never be presented as a verified total');
    expect(flat).toContain('Every amount shown on this page is synthetic');
  });

  it('resolves every relative link and anchor used by the funding page', () => {
    const anchorsOf = (file: string) =>
      new Set(
        readFileSync(path.join(root, file), 'utf8')
          .split('\n')
          .filter((line) => /^#{1,6} /.test(line))
          .map((line) =>
            line
              .replace(/^#{1,6} /, '')
              .replace(/`/g, '')
              .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
              .replace(/[*_]/g, '')
              .trim()
              .toLowerCase()
              .replace(/[^\w\- ]/g, '')
              .replace(/ /g, '-'),
          ),
      );
    const problems: string[] = [];
    for (const match of document.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const href = match[1]!;
      if (/^(https?:|mailto:)/.test(href)) continue;
      const fragmentIndex = href.indexOf('#');
      const target = fragmentIndex === -1 ? href : href.slice(0, fragmentIndex);
      if (!target || !existsSync(path.join(root, 'docs', target))) {
        problems.push(`docs/funding-lifecycle.md links to missing ${target}`);
        continue;
      }
      const anchor = fragmentIndex === -1 ? null : href.slice(fragmentIndex + 1);
      if (anchor && !anchorsOf(`docs/${target}`).has(anchor)) {
        problems.push(`docs/funding-lifecycle.md links to missing anchor #${anchor}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('keeps the funding page reachable from the main documents', () => {
    for (const file of [
      'README.md',
      'docs/payment-recording.md',
      'docs/payment-verification.md',
      'docs/api.md',
    ]) {
      const text = readFileSync(path.join(root, file), 'utf8');
      expect(
        text.includes('(docs/funding-lifecycle.md)') || text.includes('(funding-lifecycle.md)'),
      ).toBe(true);
    }
  });
});

describe('funding commitment stage amounts', () => {
  it('derives current amounts and versions by replaying appended amendments', () => {
    const historyV1 = createFundingCommitmentHistory({
      amounts: initialAmounts,
      actor: 'reviewer-1',
      amendedAt: '2026-01-01T10:00:00Z',
      reason: 'Initial commitment',
    });
    const historyV2 = appendFundingCommitmentAmendment(
      historyV1,
      amendmentInput({ approvedAmount: 900 }, 'Approval increased'),
    );
    const historyV3 = appendFundingCommitmentAmendment(
      historyV2,
      amendmentInput(
        { allocatedAmount: 700, disbursedAmount: 300 },
        'Allocation and payment updated',
      ),
    );

    expect(getCurrentFundingCommitment(historyV3)).toEqual({
      version: 3,
      committedAmount: 1_000,
      approvedAmount: 900,
      allocatedAmount: 700,
      disbursedAmount: 300,
    });
  });

  it('appends corrections without rewriting or mutating earlier versions', () => {
    const historyV1 = createFundingCommitmentHistory({
      amounts: initialAmounts,
      actor: 'reviewer-1',
      amendedAt: '2026-01-01T10:00:00Z',
      reason: 'Initial commitment',
    });
    const historyV2 = appendFundingCommitmentAmendment(
      historyV1,
      amendmentInput({ approvedAmount: 900 }, 'Approval increased'),
    );
    const historyV3 = appendFundingCommitmentAmendment(
      historyV2,
      amendmentInput({ committedAmount: 950 }, 'Corrected commitment amount'),
    );

    expect(historyV1).toHaveLength(1);
    expect(historyV3.slice(0, 2)).toEqual(historyV2);
    expect(historyV3[0]).toBe(historyV1[0]);
    expect(historyV3[1]).toBe(historyV2[1]);
    expect(Object.isFrozen(historyV1)).toBe(true);
    expect(Object.isFrozen(historyV1[0])).toBe(true);
    expect(Object.isFrozen(historyV1[0]!.changedFields)).toBe(true);
    expect(historyV1[0]!.changedFields).toEqual(initialAmounts);
    expect(getCurrentFundingCommitment(historyV3).committedAmount).toBe(950);
  });

  it('keeps the four stages independent of each other', () => {
    const history = createFundingCommitmentHistory({
      amounts: initialAmounts,
      actor: 'reviewer-1',
      amendedAt: '2026-01-01T10:00:00Z',
      reason: 'Initial commitment',
    });
    const amended = appendFundingCommitmentAmendment(
      history,
      amendmentInput({ disbursedAmount: 5_000 }, 'Stated disbursement total'),
    );

    expect(getCurrentFundingCommitment(amended)).toEqual({
      version: 2,
      committedAmount: 1_000,
      approvedAmount: 800,
      allocatedAmount: 500,
      disbursedAmount: 5_000,
    });
  });

  it('rejects amendments that change nothing, unknown fields, and invalid values', () => {
    const history = createFundingCommitmentHistory({
      amounts: initialAmounts,
      actor: 'reviewer-1',
      amendedAt: '2026-01-01T10:00:00Z',
      reason: 'Initial commitment',
    });

    expect(() =>
      appendFundingCommitmentAmendment(history, amendmentInput({}, 'No changes')),
    ).toThrow('A funding commitment amendment must change at least one field.');
    expect(() =>
      appendFundingCommitmentAmendment(
        history,
        amendmentInput({ committedAmount: 1_000 }, 'Same value'),
      ),
    ).toThrow('Funding commitment amendment does not change committedAmount.');
    expect(() =>
      appendFundingCommitmentAmendment(
        history,
        amendmentInput({ allocatedAmount: 1.5 }, 'Fractional amount'),
      ),
    ).toThrow('Funding commitment allocatedAmount must be a non-negative safe integer.');
    expect(() =>
      appendFundingCommitmentAmendment(
        history,
        amendmentInput({ purposeAmount: 1 }, 'Unknown field'),
      ),
    ).toThrow('Unsupported funding commitment field: purposeAmount.');
    expect(() =>
      appendFundingCommitmentAmendment(
        history,
        amendmentInput({ approvedAmount: -1 }, 'Negative amount'),
      ),
    ).toThrow('Funding commitment approvedAmount must be a non-negative safe integer.');
    expect(() =>
      appendFundingCommitmentAmendment(
        history,
        amendmentInput({ disbursedAmount: 2 ** 53 }, 'Beyond safe integers'),
      ),
    ).toThrow('Funding commitment disbursedAmount must be a non-negative safe integer.');
  });

  it('rejects blank reasons and invalid amendment timestamps', () => {
    const history = createFundingCommitmentHistory({
      amounts: initialAmounts,
      actor: 'reviewer-1',
      amendedAt: '2026-01-01T10:00:00Z',
      reason: 'Initial commitment',
    });

    expect(() =>
      appendFundingCommitmentAmendment(history, amendmentInput({ committedAmount: 900 }, '   ')),
    ).toThrow('Funding commitment amendment reason is required.');
    expect(() =>
      appendFundingCommitmentAmendment(history, {
        actor: 'reviewer-2',
        amendedAt: 'not-a-timestamp',
        reason: 'Invalid time',
        changedFields: { committedAmount: 900 },
      }),
    ).toThrow('Funding commitment amendment time must be a valid timestamp.');
    expect(() =>
      createFundingCommitmentHistory({
        amounts: { ...initialAmounts, approvedAmount: -1 },
        actor: 'reviewer-1',
        amendedAt: '2026-01-01T10:00:00Z',
        reason: 'Negative initial amount',
      }),
    ).toThrow('Funding commitment approvedAmount must be a non-negative safe integer.');
  });
});

describe('funding commitment routes', () => {
  afterEach(() => vi.restoreAllMocks());

  it('serves no funding endpoint, so stage amounts are unreachable over HTTP', async () => {
    vi.spyOn(pool, 'query').mockImplementation((async () => ({ rows: [], rowCount: 0 })) as never);
    const created = await request(app).post('/api/funding/commitments');
    const read = await request(app).get('/api/funding/commitments/commit-1');

    expect(created.status).toBe(404);
    expect(created.body).toEqual({ error: 'Route not found.' });
    expect(read.status).toBe(404);
    expect(read.body).toEqual({ error: 'Route not found.' });
  });
});
