/**
 * CSV builder for the aid-record ledger export.
 *
 * Extracted so the escaper and row builder can be unit-tested independently
 * of the React component that calls them (issue #332).
 */

type VerificationDetail = {
  status?: string;
  checkedAt?: string;
  differences?: string[];
  reason?: string;
};

type ExportRecord = {
  recipient?: unknown;
  recipientAddress?: unknown;
  purpose?: unknown;
  amount?: unknown;
  asset?: unknown;
  network?: unknown;
  txHash?: unknown;
  date?: unknown;
  organization?: unknown;
  status?: unknown;
  verification?: VerificationDetail;
};

/**
 * Wraps a value in double-quotes and escapes any embedded double-quotes by
 * doubling them, following RFC 4180.  Converts null/undefined to an empty
 * string before quoting so callers never produce a bare `"undefined"` cell.
 *
 * Also strips leading `=`, `+`, `-`, and `@` characters to prevent
 * spreadsheet formula injection, consistent with the existing security
 * label on this issue.
 */
export function csvEscape(value: unknown): string {
  const raw = String(value ?? '').replace(/^[=+\-@\t\r]/, '');
  return '"' + raw.replace(/"/g, '""') + '"';
}

export const CSV_COLUMNS = [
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
  'verificationStatus',
  'verificationReason',
  'verificationCheckedAt',
] as const;

export type CsvColumn = (typeof CSV_COLUMNS)[number];

/**
 * Derives the verification reason cell value from a verification detail object.
 *
 * Priority:
 *   1. `reason` field when present and non-empty.
 *   2. `differences` array joined by " | " when non-empty.
 *   3. Empty string when neither is present.
 */
export function verificationReasonText(v: VerificationDetail | undefined): string {
  if (!v) return '';
  if (v.reason && v.reason.trim()) return v.reason.trim();
  if (Array.isArray(v.differences) && v.differences.length > 0) {
    return v.differences.join(' | ');
  }
  return '';
}

/**
 * Builds the complete CSV string (header + data rows, CRLF line endings) from
 * an array of aid records.  Uses `csvEscape` for every cell value.
 */
export function buildCsv(records: ExportRecord[]): string {
  const header = CSV_COLUMNS.join(',');

  const rows = records.map((record) => {
    const v = record.verification;
    return [
      csvEscape(record.recipient),
      csvEscape(record.recipientAddress),
      csvEscape(record.purpose),
      csvEscape(record.amount),
      csvEscape(record.asset),
      csvEscape(record.network),
      csvEscape(record.txHash),
      csvEscape(record.date),
      csvEscape(record.organization),
      csvEscape(record.status),
      csvEscape(v?.status ?? ''),
      csvEscape(verificationReasonText(v)),
      csvEscape(v?.checkedAt ?? ''),
    ].join(',');
  });

  return [header, ...rows].join('\r\n');
}
