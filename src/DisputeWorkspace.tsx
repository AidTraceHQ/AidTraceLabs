import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, type ApiResponse, api } from './api.js';
import './dispute-workspace.css';

export type DisputeClaimType = 'payment' | 'delivery' | 'evidence';
export type DisputeState = 'open' | 'under-review' | 'resolved' | 'dismissed';

export type Dispute = Readonly<{
  id: string;
  aid_record_id: string;
  claim_type: DisputeClaimType;
  opened_by: string;
  reason: string;
  state: DisputeState;
  state_note: string | null;
  state_changed_by: string | null;
  state_changed_at: string | null;
  created_at: string;
  updated_at: string;
}>;

type DisputeWorkspaceStatus = 'loading' | 'empty' | 'loaded' | 'error';

type DisputeListResponse = Readonly<{
  disputes: Dispute[];
}>;

export type DisputeWorkspaceProps = Readonly<{
  /** API path to fetch disputes from, e.g. "/api/disputes". */
  endpoint: string;
  /** Used when the endpoint returns 403 to show an authorization-specific message. */
  unauthorizedMessage?: string;
}>;

const CLAIM_TYPE_LABEL: Readonly<Record<DisputeClaimType, string>> = {
  payment: 'Payment',
  delivery: 'Delivery',
  evidence: 'Evidence',
} as const;

const STATE_LABEL: Readonly<Record<DisputeState, string>> = {
  open: 'Open',
  'under-review': 'Under review',
  resolved: 'Resolved',
  dismissed: 'Dismissed',
} as const;

const STATE_SYMBOL: Readonly<Record<DisputeState, string>> = {
  open: '○',
  'under-review': '◑',
  resolved: '●',
  dismissed: '✕',
} as const;

export function DisputeSkeletonRows() {
  return (
    <>
      {[0, 1, 2].map((row) => (
        <tr key={row} aria-hidden="true">
          <td>
            <span className="dw-skeleton" />
          </td>
          <td>
            <span className="dw-skeleton" />
          </td>
          <td>
            <span className="dw-skeleton" />
          </td>
          <td>
            <span className="dw-skeleton" />
          </td>
          <td>
            <span className="dw-skeleton" />
          </td>
        </tr>
      ))}
    </>
  );
}

export function DisputeRow({ dispute }: { dispute: Dispute }) {
  return (
    <tr>
      <td className="dw-id">
        <span title={dispute.id}>{dispute.id}</span>
      </td>
      <td>{CLAIM_TYPE_LABEL[dispute.claim_type]}</td>
      <td className="dw-reason">{dispute.reason}</td>
      <td>
        <span
          className={`dw-state dw-state--${dispute.state}`}
          aria-label={STATE_LABEL[dispute.state]}
        >
          <span className="dw-state-symbol" aria-hidden="true">
            {STATE_SYMBOL[dispute.state]}
          </span>
          <span className="dw-state-text">{STATE_LABEL[dispute.state]}</span>
        </span>
      </td>
      <td>
        <time dateTime={dispute.created_at}>{dispute.created_at.slice(0, 10)}</time>
      </td>
    </tr>
  );
}

export function DisputeWorkspace({ endpoint, unauthorizedMessage }: DisputeWorkspaceProps) {
  const [status, setStatus] = useState<DisputeWorkspaceStatus>('loading');
  const [disputes, setDisputes] = useState<Dispute[]>([]);
  const [errorMessage, setErrorMessage] = useState('');
  const requestId = useRef(0);

  const fetchDisputes = useCallback(async () => {
    const id = ++requestId.current;
    setStatus('loading');
    setErrorMessage('');
    try {
      const result = await api.get<DisputeListResponse>(endpoint);
      if (id !== requestId.current) return;
      const list = (result as ApiResponse<DisputeListResponse>).data.disputes;
      setDisputes(list);
      setStatus(list.length === 0 ? 'empty' : 'loaded');
    } catch (e) {
      if (id !== requestId.current) return;
      if (e instanceof ApiError && e.status === 403) {
        setErrorMessage(
          unauthorizedMessage ?? 'You are not authorised to view disputes for this programme.',
        );
        setStatus('error');
        return;
      }
      setErrorMessage(e instanceof Error ? e.message : 'Could not load disputes.');
      setStatus('error');
    }
  }, [endpoint, unauthorizedMessage]);

  useEffect(() => {
    void fetchDisputes();
  }, [fetchDisputes]);

  return (
    <section className="dw-root" aria-labelledby="dw-heading">
      <h2 id="dw-heading" className="dw-heading">
        Disputes
      </h2>

      <div role="status" aria-live="polite" aria-atomic="true" className="dw-live-status">
        {status === 'loading' && 'Loading disputes…'}
        {status === 'empty' && 'No disputes found.'}
        {status === 'loaded' &&
          `${disputes.length} dispute${disputes.length === 1 ? '' : 's'} loaded.`}
      </div>

      {status === 'error' && (
        <div role="alert" className="dw-alert">
          <span className="dw-alert-symbol" aria-hidden="true">
            !
          </span>
          <span>{errorMessage}</span>
          <button
            type="button"
            className="dw-retry"
            onClick={() => void fetchDisputes()}
            aria-label="Retry loading disputes"
          >
            Retry
          </button>
        </div>
      )}

      {status !== 'error' && (
        <div className="dw-table-wrap">
          <table className="dw-table" aria-label="Disputes">
            <thead>
              <tr>
                <th scope="col">ID</th>
                <th scope="col">Claim type</th>
                <th scope="col">Reason</th>
                <th scope="col">State</th>
                <th scope="col">Opened</th>
              </tr>
            </thead>
            <tbody>
              {status === 'loading' ? (
                <DisputeSkeletonRows />
              ) : status === 'empty' ? (
                <tr>
                  <td colSpan={5} className="dw-empty">
                    No disputes have been raised yet.
                  </td>
                </tr>
              ) : (
                disputes.map((d) => <DisputeRow key={d.id} dispute={d} />)
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export { CLAIM_TYPE_LABEL, STATE_LABEL, STATE_SYMBOL };
