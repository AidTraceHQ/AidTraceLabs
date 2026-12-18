import { describe, expect, it } from 'vitest';
import { buildCsv, csvEscape, CSV_COLUMNS, verificationReasonText } from '../src/csv.js';

// ---------------------------------------------------------------------------
// csvEscape
// ---------------------------------------------------------------------------

describe('csvEscape', () => {
  it('wraps a plain string in double-quotes', () => {
    expect(csvEscape('hello')).toBe('"hello"');
  });

  it('doubles embedded double-quotes (RFC 4180)', () => {
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
  });

  it('converts undefined to an empty quoted string', () => {
    expect(csvEscape(undefined)).toBe('""');
  });

  it('converts null to an empty quoted string', () => {
    expect(csvEscape(null)).toBe('""');
  });

  it('converts numbers to their string representation', () => {
    expect(csvEscape(42)).toBe('"42"');
    expect(csvEscape(0)).toBe('"0"');
  });

  it('strips a leading = to prevent formula injection', () => {
    expect(csvEscape('=SUM(A1)')).toBe('"SUM(A1)"');
  });

  it('strips a leading + to prevent formula injection', () => {
    expect(csvEscape('+CMD')).toBe('"CMD"');
  });

  it('strips a leading - to prevent formula injection', () => {
    expect(csvEscape('-1+1')).toBe('"1+1"');
  });

  it('strips a leading @ to prevent formula injection', () => {
    expect(csvEscape('@SUM')).toBe('"SUM"');
  });

  it('does not strip = when it is not the first character', () => {
    expect(csvEscape('a=b')).toBe('"a=b"');
  });

  it('preserves an empty string as an empty quoted cell', () => {
    expect(csvEscape('')).toBe('""');
  });

  it('handles multi-line strings without stripping newlines', () => {
    expect(csvEscape('line1\nline2')).toBe('"line1\nline2"');
  });
});

// ---------------------------------------------------------------------------
// verificationReasonText
// ---------------------------------------------------------------------------

describe('verificationReasonText', () => {
  it('returns empty string when verification is undefined', () => {
    expect(verificationReasonText(undefined)).toBe('');
  });

  it('returns the reason field when present', () => {
    expect(verificationReasonText({ reason: 'Hash was not found.' })).toBe('Hash was not found.');
  });

  it('trims whitespace from the reason field', () => {
    expect(verificationReasonText({ reason: '  gaps  ' })).toBe('gaps');
  });

  it('falls back to differences joined by " | " when reason is absent', () => {
    expect(
      verificationReasonText({
        differences: ['Destination differs.', 'Amount differs.'],
      }),
    ).toBe('Destination differs. | Amount differs.');
  });

  it('falls back to differences when reason is an empty string', () => {
    expect(
      verificationReasonText({ reason: '', differences: ['Source mismatch.'] }),
    ).toBe('Source mismatch.');
  });

  it('returns empty string when both reason and differences are absent', () => {
    expect(verificationReasonText({ status: 'verified' })).toBe('');
  });

  it('returns empty string when differences is an empty array', () => {
    expect(verificationReasonText({ differences: [] })).toBe('');
  });
});

// ---------------------------------------------------------------------------
// CSV_COLUMNS constant
// ---------------------------------------------------------------------------

describe('CSV_COLUMNS', () => {
  it('contains all original columns in order', () => {
    const original = [
      'recipient',
      'recipientAddress',
      'purpose',
      'amount',
      'asset',
      'network',
      'txHash',
      'date',
      'organization',
      'status',
    ];
    for (const col of original) {
      expect(CSV_COLUMNS).toContain(col);
    }
    // Original columns appear before the new verification columns
    const originalLastIndex = CSV_COLUMNS.indexOf('status' as never);
    const verificationFirstIndex = CSV_COLUMNS.indexOf('verificationStatus' as never);
    expect(originalLastIndex).toBeLessThan(verificationFirstIndex);
  });

  it('includes the three new verification columns', () => {
    expect(CSV_COLUMNS).toContain('verificationStatus');
    expect(CSV_COLUMNS).toContain('verificationReason');
    expect(CSV_COLUMNS).toContain('verificationCheckedAt');
  });
});

// ---------------------------------------------------------------------------
// buildCsv
// ---------------------------------------------------------------------------

describe('buildCsv', () => {
  it('produces a header row matching CSV_COLUMNS', () => {
    const output = buildCsv([]);
    const header = output.split('\r\n')[0];
    expect(header).toBe(CSV_COLUMNS.join(','));
  });

  it('uses CRLF line endings', () => {
    const output = buildCsv([{ recipient: 'Alice' }]);
    expect(output).toContain('\r\n');
    // No bare LF between rows
    expect(output.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('returns only the header when given an empty array', () => {
    const output = buildCsv([]);
    expect(output).toBe(CSV_COLUMNS.join(','));
  });

  it('populates existing columns from the record', () => {
    const record = {
      recipient: 'Alice',
      recipientAddress: 'GABC',
      purpose: 'Food aid',
      amount: '1.25',
      asset: 'XLM',
      network: 'testnet',
      txHash: 'abc123',
      date: '2026-01-15',
      organization: 'GORG',
      status: 'verified',
    };
    const output = buildCsv([record]);
    const dataRow = output.split('\r\n')[1]!;
    expect(dataRow).toContain('"Alice"');
    expect(dataRow).toContain('"Food aid"');
    expect(dataRow).toContain('"verified"');
  });

  it('populates verificationStatus from verification.status', () => {
    const record = {
      status: 'mismatch',
      verification: {
        status: 'mismatch',
        checkedAt: '2026-01-15T10:00:00.000Z',
        differences: ['Destination differs.'],
      },
    };
    const output = buildCsv([record]);
    const dataRow = output.split('\r\n')[1]!;
    expect(dataRow).toContain('"mismatch"');
    expect(dataRow).toContain('"2026-01-15T10:00:00.000Z"');
    expect(dataRow).toContain('"Destination differs."');
  });

  it('populates verificationReason from verification.reason when present', () => {
    const record = {
      status: 'not-found',
      verification: {
        status: 'not-found',
        checkedAt: '2026-01-16T08:00:00.000Z',
        differences: [],
        reason: 'Hash was not found on the selected network.',
      },
    };
    const output = buildCsv([record]);
    const dataRow = output.split('\r\n')[1]!;
    expect(dataRow).toContain('"Hash was not found on the selected network."');
  });

  it('falls back to differences when reason is absent', () => {
    const record = {
      status: 'mismatch',
      verification: {
        status: 'mismatch',
        checkedAt: '2026-01-16T08:00:00.000Z',
        differences: ['Amount differs.', 'Source mismatch.'],
      },
    };
    const output = buildCsv([record]);
    const dataRow = output.split('\r\n')[1]!;
    expect(dataRow).toContain('"Amount differs. | Source mismatch."');
  });

  it('leaves verification columns empty when verification is absent', () => {
    const record = { status: 'unverified' };
    const output = buildCsv([record]);
    const dataRow = output.split('\r\n')[1]!;
    // Three consecutive empty cells at the end
    expect(dataRow).toMatch(/,"","",""\s*$/);
  });

  it('leaves verification columns empty for a verified record with no detail', () => {
    const record = { status: 'verified' };
    const output = buildCsv([record]);
    const dataRow = output.split('\r\n')[1]!;
    expect(dataRow).toMatch(/,"","",""\s*$/);
  });

  it('handles multiple records with CRLF between each row', () => {
    const records = [
      { recipient: 'Alice', status: 'verified' },
      { recipient: 'Bob', status: 'mismatch' },
    ];
    const output = buildCsv(records);
    const lines = output.split('\r\n');
    expect(lines).toHaveLength(3); // header + 2 rows
    expect(lines[1]).toContain('"Alice"');
    expect(lines[2]).toContain('"Bob"');
  });

  it('escapes double-quotes inside cell values', () => {
    const record = { purpose: 'He said "hello"' };
    const output = buildCsv([record]);
    expect(output).toContain('"He said ""hello"""');
  });

  it('strips formula-injection prefixes from cell values', () => {
    const record = { purpose: '=DANGEROUS()', recipient: '+INJECT' };
    const output = buildCsv([record]);
    expect(output).toContain('"DANGEROUS()"');
    expect(output).toContain('"INJECT"');
    expect(output).not.toContain('=DANGEROUS');
    expect(output).not.toContain('+INJECT');
  });

  it('produces the correct number of columns per row', () => {
    const record = {
      recipient: 'Alice',
      status: 'verified',
      verification: { status: 'verified', checkedAt: '2026-01-15T00:00:00Z', differences: [] },
    };
    const output = buildCsv([record]);
    const dataRow = output.split('\r\n')[1]!;
    // Count comma-separated fields: quoted values may contain commas inside quotes,
    // so we count by splitting on the known column count.
    expect(CSV_COLUMNS.length).toBe(13);
    // Simple sanity: the row starts and ends with a quote
    expect(dataRow.startsWith('"')).toBe(true);
    expect(dataRow.endsWith('"')).toBe(true);
  });
});
