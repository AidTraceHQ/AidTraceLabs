import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, type PageEnvelope } from './api.js';
import { Search, RefreshCw, AlertCircle, FileX, FileCheck, Loader2 } from 'lucide-react';
import './fullstack.css';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type EvidenceState = 'uploaded' | 'available' | 'rejected' | 'deleted';

export interface EvidenceItem {
  id: string;
  organizationWallet: string;
  contentType: 'application/pdf' | 'image/jpeg' | 'image/png';
  sizeBytes: number;
  sha256: string;
  state: EvidenceState;
  createdAt: string;
  updatedAt: string;
}

export type EvidencePage = PageEnvelope & { evidence?: EvidenceItem[] };

interface EvidenceFilters {
  state?: EvidenceState;
  contentType?: string;
  fromDate?: string;
  toDate?: string;
  search?: string;
}

interface EvidenceWorkspaceState {
  status: 'loading' | 'empty' | 'no-matches' | 'denied' | 'error' | 'success';
  items: EvidenceItem[];
  total: number;
  errorMessage: string;
  filters: EvidenceFilters;
  hasMore: boolean;
  cursor: string | null;
}

// Status label mapping for accessibility
function stateLabel(state: EvidenceState): string {
  return {
    uploaded: 'Uploaded',
    available: 'Available',
    rejected: 'Rejected',
    deleted: 'Deleted',
  }[state] || state;
}

function stateSymbol(state: EvidenceState): string {
  return {
    uploaded: '↑',
    available: '✓',
    rejected: '✕',
    deleted: '🗑',
  }[state] || '?';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(isoString: string): string {
  const date = new Date(isoString);
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// ---------------------------------------------------------------------------
// Skeleton rows (screen-reader hidden while loading)
// ---------------------------------------------------------------------------

function SkeletonRows({ columns = 6 }: { columns?: number }) {
  return (
    <>
      {[0, 1, 2, 3, 4].map((row) => (
        <tr key={row} aria-hidden="true">
          {Array.from({ length: columns }, (_, col) => (
            <td key={col}>
              <span className="skeleton" />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// Status badge component
// ---------------------------------------------------------------------------

function StateBadge({ state }: { state: EvidenceState }) {
  return (
    <span
      className={`ev-state-badge ev-state-badge--${state}`}
      aria-label={stateLabel(state)}
    >
      <span className="ev-state-symbol" aria-hidden="true">
        {stateSymbol(state)}
      </span>
      <span className="ev-state-text">{stateLabel(state)}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Empty state component
// ---------------------------------------------------------------------------

function EmptyState({
  title,
  description,
  icon: IconComponent,
}: {
  title: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
}) {
  return (
    <div className="ev-empty-state">
      <IconComponent className="ev-empty-icon" aria-hidden="true" size={48} />
      <h3 className="ev-empty-title">{title}</h3>
      <p className="ev-empty-description">{description}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Error state component
// ---------------------------------------------------------------------------

function ErrorState({
  title,
  description,
  onRetry,
  icon: IconComponent,
}: {
  title: string;
  description: string;
  onRetry: () => void;
  icon: React.ComponentType<{ className?: string }>;
}) {
  return (
    <div className="ev-error-state" role="alert">
      <IconComponent className="ev-error-icon" aria-hidden="true" size={48} />
      <h3 className="ev-error-title">{title}</h3>
      <p className="ev-error-description">{description}</p>
      <button className="button primary" onClick={onRetry} type="button">
        <RefreshCw className="ev-retry-icon" aria-hidden="true" size={14} />
        Try again
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main EvidenceWorkspace component
// ---------------------------------------------------------------------------

export interface EvidenceWorkspaceProps {
  /** Optional initial filters to apply */
  initialFilters?: EvidenceFilters;
  /** Page size for pagination */
  pageSize?: number;
  /** Internal: disable request cancellation for testing */
  _testMode?: boolean;
}

export function EvidenceWorkspace({
  initialFilters = {},
  pageSize = 20,
  _testMode = false,
  _testData = null,
}: EvidenceWorkspaceProps) {
  // Initialize state from test data if in test mode
  const initialState = _testMode && _testData
    ? {
        status: _testData.status || 'success',
        items: _testData.items || [],
        total: _testData.total || 0,
        errorMessage: _testData.errorMessage || '',
        filters: initialFilters,
        hasMore: _testData.hasMore || false,
        cursor: _testData.nextCursor || null,
      }
    : {
        status: 'loading',
        items: [],
        total: 0,
        errorMessage: '',
        filters: initialFilters,
        hasMore: false,
        cursor: null,
      };

  const [state, setState] = useState<EvidenceWorkspaceState>(initialState);
  const requestId = useRef(0);
  const seenCursors = useRef(new Set<string>());
  const liveRegionRef = useRef<HTMLDivElement>(null);

  // In test mode, update state when test data changes
  useEffect(() => {
    if (_testMode && _testData) {
      const { items, total, hasMore, nextCursor, status = 'success', errorMessage = '' } = _testData;
      setState({
        status,
        items: items || [],
        total: total || 0,
        errorMessage: errorMessage || '',
        filters: initialFilters,
        hasMore: hasMore || false,
        cursor: nextCursor || null,
      });
    }
  }, [_testMode, _testData, initialFilters]);

  // Build query string from filters
  const buildQuery = useCallback((filters: EvidenceFilters, cursor: string | null) => {
    const params = new URLSearchParams();
    params.set('limit', String(pageSize));
    if (cursor) params.set('cursor', cursor);
    if (filters.state) params.set('state', filters.state);
    if (filters.contentType) params.set('contentType', filters.contentType);
    if (filters.fromDate) params.set('from', filters.fromDate);
    if (filters.toDate) params.set('to', filters.toDate);
    if (filters.search?.trim()) params.set('q', filters.search.trim());
    return params.toString();
  }, [pageSize]);

  // Announce state changes to screen readers
  const announce = useCallback((message: string) => {
    if (liveRegionRef.current) {
      liveRegionRef.current.textContent = message;
    }
  }, []);



  // Fetch evidence page
  const fetchEvidence = useCallback(
    async (filters: EvidenceFilters, cursor: string | null, isRetry = false) => {
      const id = ++requestId.current;

      if (!isRetry) {
        setState((prev) => ({ ...prev, status: 'loading', errorMessage: '' }));
      }

      try {
        const query = buildQuery(filters, cursor);
        const path = `/api/evidence${query ? `?${query}` : ''}`;
        const result = await api.getPage<EvidenceItem>(path, 'evidence', {
          limit: pageSize,
          cursor,
          seenCursors: seenCursors.current,
        });

        // In test mode, skip request cancellation check
        if (!_testMode && id !== requestId.current) return;

        const page = result.data as EvidencePage;
        const items = page.evidence || [];
        const nextCursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
        const total = typeof page.total === 'number' ? page.total : 0;
        const hasMore = page.hasMore === true;

        if (items.length === 0 && total === 0) {
          // No evidence at all
          setState({
            status: 'empty',
            items: [],
            total: 0,
            errorMessage: '',
            filters,
            hasMore: false,
            cursor: null,
          });
          announce('No evidence found.');
        } else if (items.length === 0 && total > 0) {
          // Has evidence but none match current filters
          setState({
            status: 'no-matches',
            items: [],
            total,
            errorMessage: '',
            filters,
            hasMore: false,
            cursor: null,
          });
          announce('No evidence matches the current filters.');
        } else {
          // Success with items
          setState({
            status: 'success',
            items,
            total,
            errorMessage: '',
            filters,
            hasMore,
            cursor: nextCursor,
          });
          announce(
            `Showing ${items.length} of ${total} evidence item${total !== 1 ? 's' : ''}.`
          );
        }
      } catch (error) {
        if (id !== requestId.current) return;

        let status: EvidenceWorkspaceState['status'] = 'error';
        let message = 'Could not load evidence. Please try again.';

        if (error instanceof ApiError) {
          if (error.status === 403 || error.status === 401) {
            status = 'denied';
            message = 'You are not authorized to view evidence.';
          } else if (error.status >= 500) {
            status = 'error';
            message = 'Server error. Please try again later.';
          } else if (error.status === 404) {
            status = 'empty';
            message = 'No evidence found.';
          } else {
            message = error.message;
          }
        } else if (error instanceof Error) {
          message = error.message;
        }

        setState((prev) => ({
          ...prev,
          status,
          errorMessage: message,
          items: status === 'empty' ? [] : prev.items,
          total: status === 'empty' ? 0 : prev.total,
        }));
        announce(message);
      }
    },
    [buildQuery, pageSize, announce],
  );

  // Initial load and filter changes
  useEffect(() => {
    // Skip initial fetch in test mode (state is set via _testData)
    if (_testMode) return;
    seenCursors.current.clear();
    fetchEvidence(state.filters, null);
  }, [fetchEvidence, state.filters, _testMode]);

  // Retry handler - preserves filters
  const handleRetry = useCallback(() => {
    fetchEvidence(state.filters, state.cursor, true);
  }, [fetchEvidence, state.filters, state.cursor]);

  // Filter change handler
  const handleFilterChange = useCallback(
    (newFilters: Partial<EvidenceFilters>) => {
      setState((prev) => ({
        ...prev,
        filters: { ...prev.filters, ...newFilters },
        status: 'loading',
        items: [],
        total: 0,
        cursor: null,
        hasMore: false,
      }));
      seenCursors.current.clear();
    },
    [],
  );

  // Load more handler
  const handleLoadMore = useCallback(() => {
    if (!state.hasMore || state.cursor === null || state.status === 'loading') return;
    fetchEvidence(state.filters, state.cursor);
  }, [fetchEvidence, state.filters, state.cursor, state.hasMore]);

  // Render appropriate state
  const renderState = () => {
    switch (state.status) {
      case 'loading':
        return (
          <>
            <tbody>
              <SkeletonRows columns={6} />
            </tbody>
          </>
        );

      case 'empty':
        return (
          <tbody>
            <tr>
              <td colSpan={6}>
                <EmptyState
                  title="No evidence yet"
                  description="Evidence files uploaded by your organization will appear here."
                  icon={FileX}
                />
              </td>
            </tr>
          </tbody>
        );

      case 'no-matches':
        return (
          <tbody>
            <tr>
              <td colSpan={6}>
                <EmptyState
                  title="No matches found"
                  description="Try adjusting your filters or search terms."
                  icon={Search}
                />
              </td>
            </tr>
          </tbody>
        );

      case 'denied':
        return (
          <tbody>
            <tr>
              <td colSpan={6}>
                <ErrorState
                  title="Access denied"
                  description="You do not have permission to view evidence for this organization."
                  onRetry={handleRetry}
                  icon={AlertCircle}
                />
              </td>
            </tr>
          </tbody>
        );

      case 'error':
        return (
          <tbody>
            <tr>
              <td colSpan={6}>
                <ErrorState
                  title="Failed to load evidence"
                  description={state.errorMessage}
                  onRetry={handleRetry}
                  icon={AlertCircle}
                />
              </td>
            </tr>
          </tbody>
        );

      case 'success':
        return (
          <tbody>
            {state.items.map((item) => (
              <tr key={item.id}>
                <td>
                  <code className="ev-evidence-id">{item.id.slice(0, 8)}…</code>
                </td>
                <td>
                  <span className="ev-content-type">{item.contentType}</span>
                </td>
                <td>
                  <span className="ev-file-size">{formatBytes(item.sizeBytes)}</span>
                </td>
                <td>
                  <StateBadge state={item.state} />
                </td>
                <td>
                  <time dateTime={item.createdAt}>{formatDate(item.createdAt)}</time>
                </td>
                <td>
                  <span className="ev-sha256" title={item.sha256}>
                    {item.sha256.slice(0, 16)}…
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        );

      default:
        return null;
    }
  };

  // Status message for live region
  const getStatusMessage = () => {
    switch (state.status) {
      case 'loading':
        return 'Loading evidence…';
      case 'empty':
        return 'No evidence found.';
      case 'no-matches':
        return 'No evidence matches the current filters.';
      case 'denied':
        return 'Access denied. You are not authorized to view evidence.';
      case 'error':
        return `Error: ${state.errorMessage}`;
      case 'success':
        return `Showing ${state.items.length} of ${state.total} evidence item${state.total !== 1 ? 's' : ''}.`;
      default:
        return '';
    }
  };

  return (
    <section className="ev-workspace" aria-labelledby="ev-heading">
      {/* Live region for state announcements */}
      <div
        ref={liveRegionRef}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {getStatusMessage()}
      </div>

      <div className="ev-header">
        <h2 id="ev-heading" className="ev-title">
          Evidence library
        </h2>
        <p className="ev-description">
          Evidence files uploaded by your organization. Only files you are authorized to access are
          shown.
        </p>
      </div>

      {/* Filters toolbar */}
      <div className="ev-toolbar" role="search" aria-label="Evidence filters">
        <div className="ev-filter-group">
          <label htmlFor="ev-search" className="sr-only">
            Search evidence
          </label>
          <div className="ev-search-wrapper">
            <Search className="ev-search-icon" aria-hidden="true" size={16} />
            <input
              id="ev-search"
              type="search"
              className="ev-search-input"
              placeholder="Search by ID or SHA-256…"
              value={state.filters.search || ''}
              onChange={(e) =>
                handleFilterChange({ search: e.target.value })
              }
              aria-describedby="ev-search-hint"
            />
          </div>
          <span id="ev-search-hint" className="sr-only">
            Type to filter evidence by ID or hash prefix
          </span>
        </div>

        <div className="ev-filter-group">
          <label htmlFor="ev-state-filter" className="sr-only">
            Filter by state
          </label>
          <select
            id="ev-state-filter"
            className="ev-filter-select"
            value={state.filters.state || 'all'}
            onChange={(e) =>
              handleFilterChange({ state: e.target.value === 'all' ? undefined : (e.target.value as EvidenceState) })
            }
          >
            <option value="all">All states</option>
            <option value="uploaded">Uploaded</option>
            <option value="available">Available</option>
            <option value="rejected">Rejected</option>
            <option value="deleted">Deleted</option>
          </select>
        </div>

        <div className="ev-filter-group">
          <label htmlFor="ev-from-date" className="sr-only">
            From date
          </label>
          <input
            id="ev-from-date"
            type="date"
            className="ev-filter-input"
            value={state.filters.fromDate || ''}
            onChange={(e) =>
              handleFilterChange({ fromDate: e.target.value || undefined })
            }
            placeholder="From"
          />
        </div>

        <div className="ev-filter-group">
          <label htmlFor="ev-to-date" className="sr-only">
            To date
          </label>
          <input
            id="ev-to-date"
            type="date"
            className="ev-filter-input"
            value={state.filters.toDate || ''}
            onChange={(e) =>
              handleFilterChange({ toDate: e.target.value || undefined })
            }
            placeholder="To"
          />
        </div>
      </div>

      {/* Evidence table */}
      <div className="ev-table-wrap">
        <table aria-describedby="ev-table-desc">
          <caption id="ev-table-caption" className="sr-only">
            Evidence files table
          </caption>
          <thead>
            <tr>
              <th scope="col">ID</th>
              <th scope="col">Type</th>
              <th scope="col">Size</th>
              <th scope="col">State</th>
              <th scope="col">Uploaded</th>
              <th scope="col">SHA-256</th>
            </tr>
          </thead>
          {renderState()}
        </table>
      </div>

      {/* Pagination */}
      {state.status === 'success' && state.hasMore && (
        <div className="ev-pagination">
          <button
            className="button secondary"
            onClick={handleLoadMore}
            disabled={state.status === 'loading'}
            type="button"
          >
            <Loader2
              className={`ev-spinner ${state.status === 'loading' ? 'ev-spinning' : ''}`}
              aria-hidden="true"
              size={16}
            />
            Load more ({state.items.length} / {state.total})
          </button>
        </div>
      )}

      {/* Summary footer */}
      <div className="ev-summary" aria-live="polite" aria-atomic="true">
        {state.status === 'success' && (
          <p>
            {state.total === 0
              ? 'No evidence found.'
              : `Showing ${state.items.length} of ${state.total} evidence item${state.total !== 1 ? 's' : ''}.`}
          </p>
        )}
        {state.status === 'empty' && (
          <p>No evidence has been uploaded yet.</p>
        )}
        {state.status === 'no-matches' && (
          <p>No evidence matches the current filters.</p>
        )}
      </div>
    </section>
  );
}

export default EvidenceWorkspace;