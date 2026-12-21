/**
 * ProgrammePage — public programme report components.
 *
 * This module exports two components:
 *
 * 1. `ProgrammePage` — the section header for the transparency ledger panel in
 *    the dashboard app. It renders the section description and the four
 *    plain-language caveats that every public report must display, as specified
 *    in docs/public-report-language.md.
 *
 *    Rules enforced there:
 *      1. Verified payment is not delivery proof.
 *      2. A transaction hash proves integrity, not truth.
 *      3. Delivery and independent verification are separate from on-chain verification.
 *      4. Money sent and aid delivered are separate measures.
 *
 * 2. `ProgrammeReportPage` — the keyboard-accessible standalone public programme
 *    report page.
 *
 *    Accessibility guarantees:
 *    - Landmarks: <main> wraps the page; <nav> wraps pagination.
 *    - Heading hierarchy: h1 → section h2 → summary h2 (via aria-labelledby on sections).
 *    - Table has a <caption> that identifies its purpose.
 *    - Status badges carry a visible text label; colour is never the sole indicator.
 *    - Focus order is DOM order (no positive tabIndex values).
 *    - Focus ring is visible (enforced by programme-page.css via :focus-visible).
 *    - Public fields come through the API's existing privacy projection; no field allowlist
 *      is added here — that is enforced server-side by /api/transparency.
 *    - Money sent (amount) and aid delivered (purpose) are shown in separate columns.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { api, resetCursorStack, type PageEnvelope } from '../api.js';
import { formatAmount } from '../amount.js';
import { statusLabel, statusSymbol, type RecordStatus } from './programme-status.js';
import './programme-page.css';

export type ProgrammePageProps = {
  /** Total number of records visible under the current filters. */
  recordCount: number;
};

/**
 * ReportCaveats renders the four mandatory plain-language notices.
 * It is exported separately so tests can assert on individual caveat text
 * without rendering the full page header.
 */
export function ReportCaveats() {
  return (
    <div className="report-caveats" data-testid="report-caveats">
      <ul className="report-caveats-list">
        <li data-testid="caveat-payment-not-delivery">
          <strong>Verified payment is not delivery proof.</strong> &ldquo;Verified&rdquo; means the
          payment fields—amount, asset, sender, and recipient wallet—matched a successful Stellar
          transaction. It does not mean aid was received or used for its stated purpose.
        </li>
        <li data-testid="caveat-hash-integrity">
          <strong>A hash proves integrity, not truth.</strong> The transaction hash confirms the
          on-chain record has not been altered. It does not validate the purpose, beneficiary
          description, or note entered by the publishing organisation.
        </li>
        <li data-testid="caveat-delivery-separate">
          <strong>Delivery and independent verification are separate.</strong> A record appearing
          here does not mean an independent audit has taken place. Confirming that aid reached the
          right people requires separate monitoring and evaluation processes outside AidTrace.
        </li>
        <li data-testid="caveat-money-vs-aid">
          <strong>Money sent and aid delivered are separate measures.</strong> Disbursed totals
          represent payments sent on-chain in verified transactions. They are not measures of aid
          delivered, impact achieved, or beneficiaries reached.
        </li>
      </ul>
    </div>
  );
}

/**
 * ProgrammePage is the section header component for the public transparency ledger.
 * It owns the eyebrow label, heading, one-line description, and the ReportCaveats block.
 */
export function ProgrammePage({ recordCount: _recordCount }: ProgrammePageProps) {
  return (
    <div className="programme-page-header">
      <p className="eyebrow">
        <ShieldCheck size={14} /> PUBLIC LEDGER
      </p>
      <h2>Published aid records</h2>
      <p>
        Records are public. Verified means the payment fields matched a successful Stellar
        transaction—not that aid was delivered.
      </p>
      <ReportCaveats />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Standalone accessible programme report page
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types (subset of AidRecord visible through the public projection)
// ---------------------------------------------------------------------------

type Network = 'testnet' | 'mainnet';

export type PublicRecord = {
  id: string;
  recipient: string;
  purpose: string;
  /** Money sent — an XLM-stroops amount expressed as a decimal string. */
  amount: string;
  asset: string;
  network: Network;
  date: string;
  status: RecordStatus;
  organization: string;
  organizationName?: string;
};

type SummaryEntry = { status: RecordStatus; asset: string; amount: string };

type PageData = PageEnvelope & { records?: PublicRecord[] };

// ---------------------------------------------------------------------------
// Skeleton rows (screen-reader hidden while loading)
// ---------------------------------------------------------------------------

function SkeletonRows({ columns }: { columns: number }) {
  return (
    <>
      {[0, 1, 2, 3, 4].map((row) => (
        <tr key={row} aria-hidden="true">
          {Array.from({ length: columns }, (_, col) => (
            <td key={col}>
              <span className="pp-skeleton" />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// Summary measures section
// ---------------------------------------------------------------------------

function SummaryMeasures({ totals }: { totals: SummaryEntry[] }) {
  const verified = totals.filter((t) => t.status === 'verified');
  const other = totals.filter((t) => t.status !== 'verified');

  return (
    <section aria-labelledby="pp-measures-heading" className="pp-measures">
      <h2 id="pp-measures-heading" className="pp-section-title">
        Programme measures
      </h2>
      <p className="pp-measures-note">
        Money sent and aid delivered are reported as separate measures. Only verified records are
        included in disbursement totals.
      </p>
      <dl className="pp-measures-grid">
        <div className="pp-measure-card">
          <dt id="pp-measure-disbursed">Money sent (verified)</dt>
          <dd aria-labelledby="pp-measure-disbursed">
            {verified.length > 0
              ? verified.map((t) => `${formatAmount(t.amount)} ${t.asset}`).join(', ')
              : '—'}
          </dd>
        </div>
        <div className="pp-measure-card">
          <dt id="pp-measure-other">Other statuses (excluded from totals)</dt>
          <dd aria-labelledby="pp-measure-other">
            {other.length > 0
              ? other
                  .map((t) => `${statusLabel(t.status)}: ${formatAmount(t.amount)} ${t.asset}`)
                  .join('; ')
              : 'None'}
          </dd>
        </div>
      </dl>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Main report page component
// ---------------------------------------------------------------------------

const PAGE_SIZE = 10;

/**
 * ProgrammeReportPage is the standalone keyboard-accessible public programme
 * report. It renders the ReportCaveats block before the records table so the
 * caveats from docs/public-report-language.md are always visible to readers of
 * the report.
 */
export function ProgrammeReportPage() {
  const [records, setRecords] = useState<PublicRecord[]>([]);
  const [totals, setTotals] = useState<SummaryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [cursors, setCursors] = useState<Array<string | null>>(() => resetCursorStack());
  const [cursorIndex, setCursorIndex] = useState(0);
  const seenCursors = useRef(new Set<string>());
  const requestId = useRef(0);

  const fetchPage = useCallback(async (index: number, cursorStack: Array<string | null>) => {
    const id = ++requestId.current;
    setLoading(true);
    setError('');
    try {
      const cursor = cursorStack[index] ?? null;
      const result = await api.getPage<PublicRecord>('/api/transparency', 'records', {
        limit: PAGE_SIZE,
        cursor,
        seenCursors: seenCursors.current,
      });
      if (id !== requestId.current) return;
      const page = result.data as PageData;
      setRecords(page.records ?? []);
      setTotal(typeof page.total === 'number' ? page.total : 0);
      setHasMore(page.hasMore === true);
      const summary = page.summary?.byStatus ?? [];
      setTotals(summary as SummaryEntry[]);
      setCursorIndex(index);
      setCursors(() => {
        const next = typeof page.nextCursor === 'string' ? page.nextCursor : null;
        const stack = cursorStack.slice(0, index + 1);
        if (next) stack.push(next);
        return stack;
      });
    } catch (e) {
      if (id !== requestId.current) return;
      setError(e instanceof Error ? e.message : 'Could not load programme records.');
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    seenCursors.current.clear();
    const initial = resetCursorStack();
    setCursors(initial);
    setCursorIndex(0);
    void fetchPage(0, initial);
  }, [fetchPage]);

  const rangeStart = cursorIndex * PAGE_SIZE + 1;
  const rangeEnd = cursorIndex * PAGE_SIZE + records.length;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const canPrev = cursorIndex > 0;
  const canNext = hasMore && cursorIndex + 1 < cursors.length;

  return (
    <main id="pp-main" className="pp-root" aria-labelledby="pp-heading">
      {/* Skip-navigation link — becomes visible on focus */}
      <a href="#pp-records-table" className="pp-skip-link">
        Skip to records table
      </a>

      <div className="pp-hero">
        <p className="pp-eyebrow" aria-hidden="true">
          PUBLIC PROGRAMME REPORT
        </p>
        <h1 id="pp-heading">Published aid records</h1>
        <p className="pp-lead">
          Records are published by aid organisations on the Stellar network. Verified means the
          payment fields matched a successful on-chain transaction. Beneficiary names and wallet
          addresses are shown only with explicit consent.
        </p>
      </div>

      {error && (
        <div role="alert" className="pp-alert">
          <strong>Error:</strong> {error}
        </div>
      )}

      <ReportCaveats />

      <SummaryMeasures totals={totals} />

      <section aria-labelledby="pp-records-heading" className="pp-records-section">
        <h2 id="pp-records-heading" className="pp-section-title">
          Aid records
        </h2>

        <div role="status" aria-live="polite" aria-atomic="true" className="pp-live-status">
          {loading
            ? 'Loading records…'
            : total === 0
              ? 'No records found.'
              : `Showing ${rangeStart}–${rangeEnd} of ${total} records, page ${cursorIndex + 1} of ${pageCount}.`}
        </div>

        <div className="pp-table-wrap">
          <table id="pp-records-table" aria-describedby="pp-records-heading pp-table-note">
            <caption id="pp-table-caption">
              <span className="pp-caption-title">Published aid records</span>
              <span className="pp-caption-note" id="pp-table-note">
                Each row is one disbursement. &ldquo;Money sent&rdquo; is the payment amount;
                &ldquo;Aid delivered&rdquo; is the stated purpose. Statuses carry a text label and a
                symbol — colour is not used as the sole indicator.
              </span>
            </caption>
            <thead>
              <tr>
                <th scope="col">Recipient</th>
                <th scope="col">Aid delivered (purpose)</th>
                <th scope="col">Money sent</th>
                <th scope="col">Network</th>
                <th scope="col">Date</th>
                <th scope="col">Verification status</th>
                <th scope="col">Organisation</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <SkeletonRows columns={7} />
              ) : records.length === 0 ? (
                <tr>
                  <td colSpan={7} className="pp-empty">
                    No records match the current filters.
                  </td>
                </tr>
              ) : (
                records.map((record) => (
                  <tr key={record.id}>
                    <td>{record.recipient || '—'}</td>
                    <td>{record.purpose}</td>
                    <td>
                      {/* Money sent — amount column, separate from aid delivered */}
                      <span className="pp-amount">
                        {formatAmount(record.amount)}{' '}
                        <abbr title={`${record.asset} asset on Stellar`}>{record.asset}</abbr>
                      </span>
                    </td>
                    <td>{record.network}</td>
                    <td>
                      <time dateTime={record.date}>{record.date}</time>
                    </td>
                    <td>
                      {/* Status: symbol + text — colour is supplementary, not the only indicator */}
                      <span
                        className={`pp-status pp-status--${record.status}`}
                        aria-label={statusLabel(record.status)}
                      >
                        <span className="pp-status-symbol" aria-hidden="true">
                          {statusSymbol(record.status)}
                        </span>
                        <span className="pp-status-text">{statusLabel(record.status)}</span>
                      </span>
                    </td>
                    <td>{record.organizationName || record.organization}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination — wrapped in <nav> for landmark navigation */}
        <nav aria-label="Records pagination" className="pp-pagination">
          <button
            className="pp-btn"
            onClick={() => void fetchPage(cursorIndex - 1, cursors)}
            disabled={!canPrev}
            aria-label={`Go to previous page, page ${cursorIndex}`}
          >
            ← Previous
          </button>
          <span aria-current="page" aria-live="polite">
            Page {cursorIndex + 1} of {pageCount}
          </span>
          <button
            className="pp-btn"
            onClick={() => void fetchPage(cursorIndex + 1, cursors)}
            disabled={!canNext}
            aria-label={`Go to next page, page ${cursorIndex + 2}`}
          >
            Next →
          </button>
        </nav>
      </section>

      <footer className="pp-foot">
        <p>
          A transaction hash alone does not establish impact. Beneficiary data and evidence files
          are withheld; only approved fields are published here.
        </p>
      </footer>
    </main>
  );
}
