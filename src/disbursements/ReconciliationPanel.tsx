import { useCallback, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, ApiTimeoutError } from '../api.js';
import { formatAmount } from '../amount.js';
import { statusLabel, statusSymbol } from '../public/programme-status.js';
import './reconciliation.css';

/**
 * Reconciliation status for one disbursement batch, read from
 * `GET /api/batches/:id/reconciliation`. The panel only displays the totals the server
 * computed from stored verification results; it never verifies, executes or releases payments.
 * Amounts are shown from the server's exact decimal strings and never pass through a float.
 */

export const UNRESOLVED_STATUSES = [
  'mismatch',
  'not-found',
  'unverified',
  'pending',
  'duplicate',
] as const;
export type UnresolvedStatus = (typeof UNRESOLVED_STATUSES)[number];

export type ReconciliationTotal = { recordCount: number; amountStroops: string; amount: string };

export type AssetReconciliation = {
  assetCode: string;
  assetIssuer: string | null;
  recorded: ReconciliationTotal;
  verified: ReconciliationTotal;
  unresolved: ReconciliationTotal & { byStatus: Record<UnresolvedStatus, ReconciliationTotal> };
  voided: ReconciliationTotal;
};

export type BatchReconciliation = {
  batch: { id: string; network: 'testnet' | 'mainnet'; state: string };
  scope: { asset: string | null; assetIssuer: string | null };
  assets: AssetReconciliation[];
  basis: 'payment-verification';
  deliveryReported: false;
};

export type ReconciliationState =
  | { status: 'idle' }
  | { status: 'loading'; batchId: string }
  | { status: 'error'; batchId: string; message: string }
  | { status: 'ready'; batchId: string; summary: BatchReconciliation };

export const BATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isTotal(value: unknown): value is ReconciliationTotal {
  if (!value || typeof value !== 'object') return false;
  const total = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(total.recordCount) &&
    typeof total.amountStroops === 'string' &&
    /^\d+$/.test(total.amountStroops) &&
    typeof total.amount === 'string'
  );
}

function isAsset(value: unknown): value is AssetReconciliation {
  if (!value || typeof value !== 'object') return false;
  const asset = value as Record<string, unknown>;
  const unresolved = asset.unresolved as Record<string, unknown> | undefined;
  const byStatus = unresolved?.byStatus as Record<string, unknown> | undefined;
  return (
    typeof asset.assetCode === 'string' &&
    (asset.assetIssuer === null || typeof asset.assetIssuer === 'string') &&
    isTotal(asset.recorded) &&
    isTotal(asset.verified) &&
    isTotal(asset.unresolved) &&
    isTotal(asset.voided) &&
    !!byStatus &&
    UNRESOLVED_STATUSES.every((status) => isTotal(byStatus[status]))
  );
}

/**
 * Accepts only a payment-verification summary that reports no delivery figure, so the panel
 * can never be fed delivery numbers dressed up as reconciliation totals.
 */
export function isBatchReconciliation(value: unknown): value is BatchReconciliation {
  if (!value || typeof value !== 'object') return false;
  const summary = value as Record<string, unknown>;
  const batch = summary.batch as Record<string, unknown> | undefined;
  return (
    summary.basis === 'payment-verification' &&
    summary.deliveryReported === false &&
    !!batch &&
    typeof batch.id === 'string' &&
    (batch.network === 'testnet' || batch.network === 'mainnet') &&
    typeof batch.state === 'string' &&
    Array.isArray(summary.assets) &&
    summary.assets.every(isAsset)
  );
}

export async function fetchBatchReconciliation(batchId: string): Promise<BatchReconciliation> {
  const { data } = await api.get<unknown>(
    '/api/batches/' + encodeURIComponent(batchId) + '/reconciliation',
  );
  if (!isBatchReconciliation(data)) {
    throw new Error('The reconciliation summary was not in the expected format.');
  }
  return data;
}

export function reconciliationErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return 'No batch with that ID is available to your organization.';
    if (error.status === 400) return 'Check the batch ID and try again.';
    if (error.status === 401) return 'Your session has expired. Reconnect your wallet and retry.';
    if (error.status === 429) return 'Too many requests. Wait a minute and try again.';
  }
  if (error instanceof ApiTimeoutError) {
    return 'The reconciliation summary took too long to load. Try again.';
  }
  return 'The reconciliation summary could not be loaded. Try again.';
}

/** Validates the batch ID, then moves the state through loading to ready or error. */
export async function runReconciliationLoad(
  rawBatchId: string,
  fetcher: (batchId: string) => Promise<BatchReconciliation>,
  setState: (state: ReconciliationState) => void,
): Promise<void> {
  const batchId = rawBatchId.trim();
  if (!BATCH_ID_PATTERN.test(batchId)) {
    setState({
      status: 'error',
      batchId,
      message: 'Enter a batch ID of up to 64 letters, numbers, hyphens or underscores.',
    });
    return;
  }
  setState({ status: 'loading', batchId });
  try {
    setState({ status: 'ready', batchId, summary: await fetcher(batchId) });
  } catch (error) {
    setState({ status: 'error', batchId, message: reconciliationErrorMessage(error) });
  }
}

/** Keeps only the latest request's outcome, so a slow earlier response cannot overwrite it. */
export function useBatchReconciliation(fetcher = fetchBatchReconciliation) {
  const [state, setState] = useState<ReconciliationState>({ status: 'idle' });
  const latest = useRef(0);
  const load = useCallback(
    async (batchId: string) => {
      const request = ++latest.current;
      await runReconciliationLoad(batchId, fetcher, (next) => {
        if (request === latest.current) setState(next);
      });
    },
    [fetcher],
  );
  return { state, load };
}

/** Text announced by the panel's persistent live region for each state. */
export function reconciliationAnnouncement(state: ReconciliationState): string {
  switch (state.status) {
    case 'loading':
      return 'Loading reconciliation for batch ' + state.batchId + '.';
    case 'ready':
      return state.summary.assets.length === 0
        ? 'Batch ' + state.batchId + ' has no linked records.'
        : 'Reconciliation loaded for batch ' +
            state.batchId +
            ': ' +
            state.summary.assets.length +
            (state.summary.assets.length === 1 ? ' asset.' : ' assets.');
    default:
      return '';
  }
}

function shortIssuer(issuer: string): string {
  return issuer.length > 12 ? issuer.slice(0, 4) + '…' + issuer.slice(-4) : issuer;
}

function count(total: ReconciliationTotal): string {
  return total.recordCount === 1 ? '1 record' : total.recordCount + ' records';
}

function AssetTable({ asset, index }: { asset: AssetReconciliation; index: number }) {
  const headingId = 'reconciliation-asset-' + index;
  const unresolvedRows = UNRESOLVED_STATUSES.filter(
    (status) => asset.unresolved.byStatus[status].recordCount > 0,
  );
  const needsReview = asset.unresolved.recordCount > 0;
  const unit = asset.assetCode;
  return (
    <article className="reconciliation-asset" aria-labelledby={headingId}>
      <header className="reconciliation-asset-head">
        <h3 id={headingId}>
          {asset.assetCode}
          {asset.assetIssuer && (
            <span className="reconciliation-issuer" title={asset.assetIssuer}>
              <span className="sr-only">issued by </span>
              {shortIssuer(asset.assetIssuer)}
            </span>
          )}
        </h3>
        {needsReview ? (
          <span className="status mismatch">
            <span aria-hidden="true">{statusSymbol('mismatch')}</span>
            {asset.unresolved.recordCount} of {asset.recorded.recordCount} need review
          </span>
        ) : asset.recorded.recordCount > 0 ? (
          <span className="status verified">
            <span aria-hidden="true">{statusSymbol('verified')}</span>
            All recorded payments verified
          </span>
        ) : (
          <span className="status">Only voided records</span>
        )}
      </header>
      <table className="reconciliation-table">
        <caption className="sr-only">
          Payment totals for {asset.assetCode}
          {asset.assetIssuer ? ' issued by ' + asset.assetIssuer : ''}. Recorded is verified plus
          unresolved; voided records are not included in recorded.
        </caption>
        <thead>
          <tr>
            <th scope="col">Measure</th>
            <th scope="col">Records</th>
            <th scope="col">Amount ({unit})</th>
          </tr>
        </thead>
        <tbody>
          <tr className="is-recorded">
            <th scope="row">Recorded</th>
            <td>{count(asset.recorded)}</td>
            <td>{formatAmount(asset.recorded.amount)}</td>
          </tr>
          <tr className="is-verified">
            <th scope="row">
              <span aria-hidden="true">{statusSymbol('verified')} </span>
              {statusLabel('verified')}
            </th>
            <td>{count(asset.verified)}</td>
            <td>{formatAmount(asset.verified.amount)}</td>
          </tr>
          <tr className={needsReview ? 'is-unresolved needs-review' : 'is-unresolved'}>
            <th scope="row">
              <span aria-hidden="true">{statusSymbol('mismatch')} </span>
              Unresolved
            </th>
            <td>{count(asset.unresolved)}</td>
            <td>{formatAmount(asset.unresolved.amount)}</td>
          </tr>
          {unresolvedRows.map((status) => (
            <tr key={status} className="is-breakdown">
              <th scope="row">
                <span aria-hidden="true">{statusSymbol(status)} </span>
                {statusLabel(status)}
              </th>
              <td>{count(asset.unresolved.byStatus[status])}</td>
              <td>{formatAmount(asset.unresolved.byStatus[status].amount)}</td>
            </tr>
          ))}
          <tr className="is-voided">
            <th scope="row">
              <span aria-hidden="true">{statusSymbol('voided')} </span>
              Voided, not in recorded
            </th>
            <td>{count(asset.voided)}</td>
            <td>{formatAmount(asset.voided.amount)}</td>
          </tr>
        </tbody>
      </table>
    </article>
  );
}

type ReconciliationPanelProps = {
  batchId: string;
  state: ReconciliationState;
  onBatchIdChange: (batchId: string) => void;
  onLoad: (batchId: string) => void;
};

export function ReconciliationPanel({
  batchId,
  state,
  onBatchIdChange,
  onLoad,
}: ReconciliationPanelProps) {
  const loading = state.status === 'loading';

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onLoad(batchId);
  }

  return (
    <section className="panel reconciliation" aria-labelledby="reconciliation-heading">
      <div className="section-head">
        <div>
          <p className="eyebrow">BATCH RECONCILIATION</p>
          <h2 id="reconciliation-heading">Reconciliation status by batch</h2>
          <p>
            Compare what was recorded with what matched a successful Stellar transaction on the
            batch&apos;s network. These are payment totals: they do not show that aid was delivered.
          </p>
        </div>
      </div>

      <form className="reconciliation-form" onSubmit={handleSubmit} noValidate>
        <label htmlFor="reconciliation-batch-id">Batch ID</label>
        <input
          id="reconciliation-batch-id"
          name="batchId"
          value={batchId}
          onChange={(event) => onBatchIdChange(event.currentTarget.value)}
          autoComplete="off"
          spellCheck={false}
          maxLength={64}
          aria-describedby="reconciliation-batch-hint"
          aria-invalid={state.status === 'error' ? true : undefined}
        />
        <button className="button primary compact" type="submit" disabled={loading}>
          {loading ? 'Loading…' : 'Show reconciliation'}
        </button>
        <p id="reconciliation-batch-hint" className="reconciliation-hint">
          Use the ID of a batch that belongs to your active organization.
        </p>
      </form>

      <p className="sr-only" role="status" aria-live="polite">
        {reconciliationAnnouncement(state)}
      </p>

      <div className="reconciliation-body" aria-busy={loading}>
        {state.status === 'idle' && (
          <div className="empty-state">
            <b>Choose a batch</b>
            <p>Enter a batch ID to see its recorded, verified and unresolved payment totals.</p>
          </div>
        )}

        {state.status === 'loading' && (
          <div className="reconciliation-loading">
            <span className="reconciliation-spinner" aria-hidden="true" />
            <p>Loading reconciliation for batch {state.batchId}…</p>
          </div>
        )}

        {state.status === 'error' && (
          <div className="reconciliation-error" role="alert">
            <p>{state.message}</p>
            {BATCH_ID_PATTERN.test(state.batchId) && (
              <button
                className="button secondary compact"
                type="button"
                onClick={() => onLoad(state.batchId)}
              >
                Try again
              </button>
            )}
          </div>
        )}

        {state.status === 'ready' && (
          <>
            <dl className="reconciliation-meta">
              <div>
                <dt>Batch</dt>
                <dd>{state.summary.batch.id}</dd>
              </div>
              <div>
                <dt>Network</dt>
                <dd>{state.summary.batch.network === 'mainnet' ? 'Mainnet' : 'Testnet'}</dd>
              </div>
              <div>
                <dt>Batch state</dt>
                <dd>{state.summary.batch.state}</dd>
              </div>
            </dl>
            {state.summary.assets.length === 0 ? (
              <div className="empty-state">
                <b>No linked records</b>
                <p>This batch has no aid records linked to it yet, so there is nothing to total.</p>
              </div>
            ) : (
              <div className="reconciliation-assets">
                {state.summary.assets.map((asset, index) => (
                  <AssetTable
                    key={asset.assetCode + (asset.assetIssuer ?? '')}
                    asset={asset}
                    index={index}
                  />
                ))}
              </div>
            )}
            <p className="reconciliation-note">
              Each asset is totalled separately. Verified means a recorded payment matched a
              successful Stellar transaction; it is not proof of delivery, and AidTrace does not
              count deliveries.
            </p>
          </>
        )}
      </div>
    </section>
  );
}

/** Stateful wrapper used by the app shell. */
export function BatchReconciliationSection() {
  const [batchId, setBatchId] = useState('');
  const { state, load } = useBatchReconciliation();
  return (
    <ReconciliationPanel
      batchId={batchId}
      state={state}
      onBatchIdChange={setBatchId}
      onLoad={(id) => void load(id)}
    />
  );
}
