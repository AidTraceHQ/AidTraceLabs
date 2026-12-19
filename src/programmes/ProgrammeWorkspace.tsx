import { ArrowUpRight } from 'lucide-react';
import { formatAmount } from '../amount.js';

export type Programme = {
  id: string;
  organizationWallet: string;
  name: string;
  startDate: string | undefined;
  endDate: string | undefined;
  committedAmount: number;
  approvedAmount: number;
  allocatedAmount: number;
  disbursedAmount: number;
  version: number;
  createdBy: string;
  createdAt: string | undefined;
  updatedAt: string | undefined;
};

export type ProgrammeWorkspaceProps = {
  programmes: Programme[];
  loading: boolean;
  error: string;
  onProgrammeSelect?: (programme: Programme) => void;
  onRetry?: () => void;
};

const FUNDING_STAGES: {
  key: keyof Pick<
    Programme,
    'committedAmount' | 'approvedAmount' | 'allocatedAmount' | 'disbursedAmount'
  >;
  label: string;
}[] = [
  { key: 'committedAmount', label: 'Committed' },
  { key: 'approvedAmount', label: 'Approved' },
  { key: 'allocatedAmount', label: 'Allocated' },
  { key: 'disbursedAmount', label: 'Disbursed' },
];

function short(value: string, left = 7, right = 5): string {
  return value && value.length > left + right + 1
    ? value.slice(0, left) + '\u2026' + value.slice(-right)
    : value || '\u2014';
}

export function ProgrammeWorkspace({
  programmes,
  loading,
  error,
  onProgrammeSelect,
  onRetry,
}: ProgrammeWorkspaceProps) {
  if (loading) {
    return (
      <section className="programme-workspace" aria-label="Programme funding workspace">
        <div className="programme-workspace-loading">
          <span className="skeleton" style={{ width: '30%' }} />
          <span className="skeleton" style={{ width: '50%' }} />
          <span className="skeleton" style={{ width: '40%' }} />
          <span className="skeleton" style={{ width: '60%' }} />
          <span className="skeleton" style={{ width: '45%' }} />
          <span className="skeleton" style={{ width: '70%' }} />
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="programme-workspace programme-workspace-error" aria-label="Programme funding workspace">
        <div className="programme-workspace-empty">
          <p className="programme-workspace-error-text" role="alert">{error}</p>
          <button className="button secondary compact" onClick={() => void onRetry?.()}>
            Retry
          </button>
        </div>
      </section>
    );
  }

  if (!programmes.length) {
    return (
      <section className="programme-workspace" aria-label="Programme funding workspace">
        <div className="programme-workspace-empty">
          <p className="programme-workspace-empty-title">No programmes</p>
          <p>No funding programmes are available for the active organization.</p>
        </div>
      </section>
    );
  }

  return (
    <section className="programme-workspace" aria-label="Programme funding workspace">
      <div className="programme-workspace-grid">
        {programmes.map((programme) => (
          <article
            key={programme.id}
            className="programme-card"
            onClick={() => onProgrammeSelect?.(programme)}
            role={onProgrammeSelect ? 'button' : undefined}
            tabIndex={onProgrammeSelect ? 0 : -1}
            aria-label={`Programme ${programme.name}`}
          >
            <div className="programme-card-header">
              <h3 className="programme-card-name">{programme.name}</h3>
              <span className="programme-card-version">v{programme.version}</span>
            </div>
            <p className="programme-card-org">{short(programme.organizationWallet)}</p>
            {programme.startDate && programme.endDate && (
              <p className="programme-card-dates">
                {programme.startDate}\u2014{programme.endDate}
              </p>
            )}
            <div className="programme-funding-grid">
              {FUNDING_STAGES.map((stage) => (
                <div key={stage.key} className="programme-funding-stage">
                  <span className="programme-funding-label">{stage.label}</span>
                  <b className="programme-funding-amount">
                    {formatAmount(String(programme[stage.key]))}
                  </b>
                </div>
              ))}
            </div>
            <div className="programme-delivery">
              <span className="programme-delivery-label">Undisbursed</span>
              <b className="programme-delivery-value">
                {formatAmount(
                  String(Math.max(0, programme.committedAmount - programme.disbursedAmount)),
                )}
              </b>
              <span className="programme-delivery-sub">
                of {formatAmount(String(programme.committedAmount))} committed
              </span>
            </div>
            {onProgrammeSelect && (
              <button className="programme-card-view" aria-label={`View ${programme.name}`}>
                View <ArrowUpRight size={12} />
              </button>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
