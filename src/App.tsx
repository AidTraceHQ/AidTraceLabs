import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, resetCursorStack } from './api';
import { getNetwork, isConnected, requestAccess, signMessage } from '@stellar/freighter-api';
import {
  networkPassphrase,
  signatureToBase64,
  throwFreighterError,
  waitForFreighter,
} from './freighter';
import {
  describeNetworkEnvironment,
  readNetworkPreference,
  writeNetworkPreference,
} from './network-preference';
import { readThemePreference, writeThemePreference, type Theme } from './theme-preference';
import { localDateString } from './date';
import { formatAmount } from './amount';
import { createToastScheduler } from './toast';
import { streamStatusLabel, verificationAnnouncement } from './live-region';
import {
  OrganizationSwitcher,
  type OrganizationOption,
} from './organizations/OrganizationSwitcher';
import {
  HORIZON_ACTIVITY_PAGE_SIZE,
  mergeActivityItems,
  parseHorizonActivityPage,
  type HorizonActivityRecord,
} from './activity';
import {
  Activity,
  ArrowDownToLine,
  ArrowUpRight,
  BadgeCheck,
  CheckCircle2,
  CircleAlert,
  Copy,
  ExternalLink,
  FileClock,
  HeartHandshake,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Wallet,
  X,
  Sun,
  Moon,
} from 'lucide-react';
import { ProgrammePage } from './public/ProgrammePage';
import './fullstack.css';
import { AccountabilityStates } from './delivery/AccountabilityStates.js';

type Network = 'testnet' | 'mainnet';
type Role = 'donor' | 'organization' | 'beneficiary' | 'admin';
type RecordFormField =
  | 'recipient'
  | 'recipientAddress'
  | 'purpose'
  | 'amount'
  | 'assetCode'
  | 'assetIssuer'
  | 'date'
  | 'txHash';
const recordFormErrorMessages: Record<RecordFormField, string> = {
  recipient: 'Enter a recipient name.',
  recipientAddress: 'Enter the beneficiary Stellar public address (G…).',
  purpose: 'Enter a purpose.',
  amount: 'Enter a positive amount.',
  assetCode: 'Enter an asset code.',
  assetIssuer: 'Enter the asset issuer Stellar address (G…).',
  date: 'Choose a disbursement date.',
  txHash: 'A Stellar transaction hash must contain exactly 64 hexadecimal characters.',
};
type Verification = 'verified' | 'mismatch' | 'not-found' | 'unverified' | 'pending' | 'voided';
type LedgerTotal = { status: Verification; asset: string; amount: string };
type Session = {
  address: string;
  network: Network;
  role: Role;
  activeOrganization: string | null;
  expiresAt: string;
  csrfToken: string;
};
type OrganizationMembership = {
  organizationWallet: string;
  organizationName: string;
  memberWallet: string;
  grantedBy: string;
  createdAt?: string;
};
type AidRecord = {
  id: string;
  recipient: string;
  recipientAddress: string;
  purpose: string;
  amount: string;
  asset: string;
  assetIssuer?: string;
  network: Network;
  txHash: string;
  date: string;
  note: string;
  status: Verification;
  organization: string;
  organizationName?: string;
  createdAt: string;
  createdBy: string;
  recipientConsent?: boolean;
  verification?: {
    status: Verification;
    checkedAt: string;
    network?: 'testnet' | 'mainnet';
    reference?: string;
    differences: string[];
    ledger?: number;
    createdAt?: string;
    sourceAccount?: string;
    destination?: string;
    amount?: string;
    asset?: string;
    assetIssuer?: string;
    link?: string;
    reason?: string;
    memo?: string;
    memoType?: 'text' | 'id' | 'hash' | 'return';
  };
  voidReason?: string;
  voidedAt?: string;
  version: number;
};
type ActivityItem = {
  id: string;
  hash: string;
  date: string;
  type: string;
  amount: string;
  asset: string;
  counterparty: string;
  status: string;
  network: Network;
  publishedRecord?: AidRecord;
};
type AuditItem = {
  id: string;
  action: string;
  summary: string;
  address: string;
  recordId?: string;
  createdAt: string;
};
const horizon: Record<Network, string> = {
  testnet: 'https://horizon-testnet.stellar.org',
  mainnet: 'https://horizon.stellar.org',
};
const explorer = (network: Network, hash: string) =>
  (network === 'mainnet'
    ? 'https://stellar.expert/explorer/public/tx/'
    : 'https://stellar.expert/explorer/testnet/tx/') + encodeURIComponent(hash);
const short = (value: string, left = 7, right = 5) =>
  value && value.length > left + right + 1
    ? value.slice(0, left) + '…' + value.slice(-right)
    : value || '—';
const messageOf = (e: unknown) =>
  e instanceof Error ? e.message : 'Something went wrong. Please try again.';
const labelStatus = (status: Verification) =>
  ({
    verified: 'Verified on-chain',
    mismatch: 'Mismatch',
    'not-found': 'Not found',
    unverified: 'Unverified',
    pending: 'Checking…',
    voided: 'Voided',
  })[status] || 'Unverified';

function mismatchDetails(record: AidRecord) {
  const verification = record.verification;
  if (verification?.status !== 'mismatch') return [];

  const details: { field: string; expected: string; found: string }[] = [];
  const seen = new Set<string>();
  const add = (field: string, expected: string, found: string) => {
    if (seen.has(field)) return;
    seen.add(field);
    details.push({ field, expected, found });
  };
  const recipientHidden = !record.recipientAddress;

  for (const difference of verification.differences) {
    const normalized = difference.toLowerCase();
    if (normalized.includes('amount')) {
      add(
        'Amount',
        `${formatAmount(record.amount)} ${record.asset}`,
        verification.amount
          ? `${formatAmount(verification.amount)} ${verification.asset || record.asset}`
          : 'Not available',
      );
    } else if (normalized.includes('asset')) {
      add(
        'Asset',
        record.assetIssuer ? `${record.asset} · ${record.assetIssuer}` : record.asset,
        verification.asset
          ? verification.assetIssuer
            ? `${verification.asset} · ${verification.assetIssuer}`
            : verification.asset
          : 'Not available',
      );
    } else if (normalized.includes('source')) {
      add('Sender', record.organization, verification.sourceAccount || 'Not available');
    } else if (normalized.includes('destination') || normalized.includes('beneficiary')) {
      add(
        'Recipient',
        recipientHidden ? 'Withheld without consent' : record.recipientAddress || 'Not available',
        recipientHidden ? 'Withheld without consent' : verification.destination || 'Not available',
      );
    } else if (normalized.includes('network')) {
      add('Network', record.network, 'Not verified on this network');
    }
  }
  return details;
}

const isAddress = (value: string) => /^G[A-Z2-7]{55}$/.test(value);
const SkeletonRows = ({ columns = 6 }: { columns?: number }) => (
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

const focusable = 'a[href], button:enabled, input:enabled, select:enabled, textarea:enabled';

// While a dialog is open, focus stays inside it, Escape closes it, and the page behind it is
// inert. On close, focus moves to the returnTo element, or else to the active section tab.
function useDialogFocus(
  open: boolean,
  dialogRef: React.RefObject<HTMLElement | null>,
  onClose: () => void,
  returnTo: string,
) {
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    const background = document.querySelectorAll('.app > :not(.backdrop)');
    for (const el of background) el.setAttribute('inert', '');
    (dialog.querySelector<HTMLElement>(focusable) ?? dialog).focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) onClose();
      const current = document.activeElement;
      // Date inputs use Tab to move between their month, day, and year parts.
      const isDate = current instanceof HTMLInputElement && current.type === 'date';
      if (event.key !== 'Tab' || isDate) return;
      // Step through the dialog's own controls, because Safari skips links on Tab by default.
      event.preventDefault();
      const items = Array.from(dialog.querySelectorAll<HTMLElement>(focusable));
      const index = items.indexOf(current as HTMLElement);
      const last = items.length - 1;
      const next = event.shiftKey ? (index > 0 ? index - 1 : last) : index < last ? index + 1 : 0;
      (items[next] ?? dialog).focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      // Remove inert first, because inert elements cannot take focus.
      for (const el of background) el.removeAttribute('inert');
      const target =
        document.querySelector<HTMLElement>(returnTo) ??
        document.querySelector<HTMLElement>('.tab.active');
      target?.focus();
    };
  }, [open, dialogRef, onClose, returnTo]);
}

export function ActivityStats({
  address,
  network,
  balance,
}: {
  address: string;
  network: Network;
  balance: string;
}) {
  return (
    <dl className="activity-stats">
      <div>
        <dt>Wallet</dt>
        <dd>{short(address)}</dd>
      </div>
      <div>
        <dt>Network</dt>
        <dd>{network}</dd>
      </div>
      <div>
        <dt>XLM balance</dt>
        <dd>{balance} XLM</dd>
      </div>
    </dl>
  );
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [network, setNetwork] = useState<Network>(readNetworkPreference);
  const [page, setPage] = useState<'transparency' | 'activity' | 'beneficiary' | 'admin'>(
    'transparency',
  );
  const [records, setRecords] = useState<AidRecord[]>([]);
  const [organizationOptions, setOrganizationOptions] = useState<string[]>([]);
  const [authorizedOrganizations, setAuthorizedOrganizations] = useState<OrganizationOption[]>([]);
  const [organizationLoading, setOrganizationLoading] = useState(false);
  const [organizationError, setOrganizationError] = useState('');
  const [organizationMemberships, setOrganizationMemberships] = useState<OrganizationMembership[]>(
    [],
  );
  const [assetOptions, setAssetOptions] = useState<string[]>([]);
  const [ledgerTotals, setLedgerTotals] = useState<LedgerTotal[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [ledgerCursors, setLedgerCursors] = useState<Array<string | null>>(resetCursorStack());
  const [ledgerCursorIndex, setLedgerCursorIndex] = useState(0);
  const [ledgerHasMore, setLedgerHasMore] = useState(false);
  const [ledgerPageLoading, setLedgerPageLoading] = useState(false);
  const [beneficiaryRecords, setBeneficiaryRecords] = useState<AidRecord[]>([]);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [activityHasMore, setActivityHasMore] = useState(false);
  const [activityPageLoading, setActivityPageLoading] = useState(false);
  const [audit, setAudit] = useState<AuditItem[]>([]);
  const [auditActionOptions, setAuditActionOptions] = useState<string[]>([]);
  const [auditCursor, setAuditCursor] = useState<string | null>(null);
  const [auditHasMore, setAuditHasMore] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);
  const [roles, setRoles] = useState<
    { address: string; role: Role; updatedAt: string; updatedBy: string }[]
  >([]);
  const [rolesCursor, setRolesCursor] = useState<string | null>(null);
  const [rolesHasMore, setRolesHasMore] = useState(false);
  const [rolesLoading, setRolesLoading] = useState(false);
  const [balance, setBalance] = useState('0');
  const [loading, setLoading] = useState(true);
  const [activityLoading, setActivityLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [theme, setTheme] = useState<Theme>(readThemePreference);
  const dark = theme === 'dark';
  const [search, setSearch] = useState('');
  const [orgFilter, setOrgFilter] = useState('all');
  const [assetFilter, setAssetFilter] = useState('all');
  const [networkFilter, setNetworkFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [sortBy, setSortBy] = useState('date');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [activityType, setActivityType] = useState('all');
  const [activityFrom, setActivityFrom] = useState('');
  const [activityTo, setActivityTo] = useState('');
  const [activityStream, setActivityStream] = useState<
    'connecting' | 'live' | 'polling' | 'offline'
  >('offline');
  const [verifyAnnouncement, setVerifyAnnouncement] = useState('');
  const activitySelectionRef = useRef('');
  const activityRequestRef = useRef(0);
  const activityPageRequestRef = useRef(false);
  const activityCursorsRef = useRef<{
    selection: string;
    payments: string | null;
    transactions: string | null;
  }>({ selection: '', payments: null, transactions: null });
  const recordsRef = useRef(records);
  recordsRef.current = records;
  activitySelectionRef.current = `${session?.address ?? ''}:${network}`;
  const [selected, setSelected] = useState<AidRecord | null>(null);
  const [recordConflictId, setRecordConflictId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    recipient: '',
    recipientAddress: '',
    purpose: '',
    amount: '',
    asset: 'USDC',
    assetIssuer: '',
    network,
    txHash: '',
    date: localDateString(),
    note: '',
    recipientConsent: false,
  });
  const [formPristine, setFormPristine] = useState(form);
  const [recordFieldError, setRecordFieldError] = useState<{
    field: RecordFormField;
    message: string;
  } | null>(null);
  const recordFieldRefs = useRef<Partial<Record<RecordFormField, HTMLElement | null>>>({});
  const assetCodeInputRef = useRef<HTMLInputElement>(null);
  const formIsDirty = useMemo(
    () =>
      form.recipient !== formPristine.recipient ||
      form.recipientAddress !== formPristine.recipientAddress ||
      form.purpose !== formPristine.purpose ||
      form.amount !== formPristine.amount ||
      form.asset !== formPristine.asset ||
      form.assetIssuer !== formPristine.assetIssuer ||
      form.network !== formPristine.network ||
      form.txHash !== formPristine.txHash ||
      form.date !== formPristine.date ||
      form.note !== formPristine.note ||
      form.recipientConsent !== formPristine.recipientConsent,
    [form, formPristine],
  );
  const [roleAddress, setRoleAddress] = useState('');
  const [roleValue, setRoleValue] = useState<Role>('organization');
  const [memberAddress, setMemberAddress] = useState('');
  const [membershipOrganization, setMembershipOrganization] = useState('');
  const [auditAction, setAuditAction] = useState('all');
  const [auditSearch, setAuditSearch] = useState('');
  const [voidReason, setVoidReason] = useState('');
  const [voidReasonError, setVoidReasonError] = useState('');
  const voidReasonInputRef = useRef<HTMLTextAreaElement>(null);
  const pageSize = 10;
  const transparencyRequestId = useRef(0);
  const ledgerSeenCursors = useRef(new Set<string>());
  const auditSeenCursors = useRef(new Set<string>());
  const rolesSeenCursors = useRef(new Set<string>());
  const auditCursorRef = useRef<string | null>(null);
  const rolesCursorRef = useRef<string | null>(null);
  const auditRequestInFlight = useRef(false);
  const rolesRequestInFlight = useRef(false);
  const formDialogRef = useRef<HTMLDivElement>(null);
  const detailDialogRef = useRef<HTMLElement>(null);
  const closeForm = useCallback(() => {
    if (busy) return;
    if (formIsDirty && !window.confirm('You have unsaved changes. Discard them?')) return;
    setShowForm(false);
  }, [busy, formIsDirty]);
  const closeDetail = useCallback(() => {
    setSelected(null);
    setRecordConflictId(null);
    setVoidReasonError('');
  }, []);
  useDialogFocus(showForm, formDialogRef, closeForm, '#add-record');
  useDialogFocus(!!selected, detailDialogRef, closeDetail, `[data-record-id="${selected?.id}"]`);
  useLayoutEffect(() => {
    if (form.asset === '') assetCodeInputRef.current?.focus();
  }, [form.asset]);

  function showRecordFieldError(field: RecordFormField, message: string) {
    setError('');
    setRecordFieldError({ field, message });
    recordFieldRefs.current[field]?.focus();
  }
  function clearRecordFieldError(field: RecordFormField) {
    setRecordFieldError((current) => (current?.field === field ? null : current));
  }
  function isRecordFormField(field: string): field is RecordFormField {
    return Object.prototype.hasOwnProperty.call(recordFormErrorMessages, field);
  }
  function handleRecordFormInvalid(event: React.FormEvent<HTMLFormElement>) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const field = target.dataset.validationField;
    if (!field || !isRecordFormField(field)) return;
    event.preventDefault();
    setError('');
    setRecordFieldError({ field, message: recordFormErrorMessages[field] });
    target.focus();
  }

  const toastScheduler = useMemo(() => createToastScheduler(setToast), []);
  const notify = useCallback((text: string) => toastScheduler.show(text), [toastScheduler]);
  useEffect(() => () => toastScheduler.cancel(), [toastScheduler]);
  const fetchLedgerPage = useCallback(
    async (index: number, cursors: Array<string | null>) => {
      const requestId = ++transparencyRequestId.current;
      const params = new URLSearchParams();
      if (search.trim()) params.set('q', search.trim());
      if (orgFilter !== 'all') params.set('organization', orgFilter);
      if (assetFilter !== 'all') params.set('asset', assetFilter);
      if (networkFilter !== 'all') params.set('network', networkFilter);
      if (statusFilter !== 'all') params.set('status', statusFilter);
      if (fromDate) params.set('from', fromDate);
      if (toDate) params.set('to', toDate);
      const query = params.toString();
      const cursor = cursors[index] ?? null;
      if (index === 0) setLoading(true);
      else setLedgerPageLoading(true);
      try {
        const result = await api.getPage<AidRecord>(
          '/api/transparency' + (query ? '?' + query : ''),
          'records',
          { limit: pageSize, cursor, seenCursors: ledgerSeenCursors.current },
        );
        if (requestId !== transparencyRequestId.current) return;
        const next = typeof result.data.nextCursor === 'string' ? result.data.nextCursor : null;
        setRecords(result.data.records || []);
        setLedgerTotal(typeof result.data.total === 'number' ? result.data.total : 0);
        setLedgerHasMore(result.data.hasMore === true);
        setOrganizationOptions(result.data.facets?.organizations || []);
        setAssetOptions(result.data.facets?.assets || []);
        setLedgerTotals(result.data.summary?.byStatus || []);
        setLedgerCursorIndex(index);
        setLedgerCursors(() => {
          const stack = cursors.slice(0, index + 1);
          if (next) stack.push(next);
          return stack;
        });
      } catch (e) {
        if (requestId === transparencyRequestId.current) setError(messageOf(e));
      } finally {
        if (requestId === transparencyRequestId.current) {
          setLoading(false);
          setLedgerPageLoading(false);
        }
      }
    },
    [search, orgFilter, assetFilter, networkFilter, statusFilter, fromDate, toDate],
  );
  const loadTransparency = useCallback(async () => {
    ledgerSeenCursors.current.clear();
    const cursors = resetCursorStack();
    setLedgerCursors(cursors);
    setLedgerCursorIndex(0);
    setLedgerHasMore(false);
    await fetchLedgerPage(0, cursors);
  }, [fetchLedgerPage]);
  async function getLatestRecord(recordId: string): Promise<AidRecord> {
    const result = await api.getRecord<AidRecord>(recordId);
    const latest = result.data.record;
    setRecords((previous) => previous.map((record) => (record.id === recordId ? latest : record)));
    setBeneficiaryRecords((previous) =>
      previous.map((record) => (record.id === recordId ? latest : record)),
    );
    return latest;
  }
  async function refreshRecordAfterAction(recordId: string, fallback: AidRecord) {
    setSelected(fallback);
    try {
      setSelected(await getLatestRecord(recordId));
    } catch (e) {
      setError(
        'The action succeeded, but the latest record could not be reloaded: ' + messageOf(e),
      );
    }
  }
  async function reloadConflictRecord(recordId: string) {
    try {
      setSelected(await getLatestRecord(recordId));
      setRecordConflictId(null);
      // The Reload latest button removes itself, so keep focus in the dialog.
      detailDialogRef.current?.focus();
      setError('');
    } catch (e) {
      setError(messageOf(e));
    }
  }
  const loadBeneficiaryRecords = useCallback(async () => {
    try {
      const result = await api.getAllPages<AidRecord>('/api/beneficiary', 'records');
      setBeneficiaryRecords(result.data.records || []);
    } catch (e) {
      setError(messageOf(e));
    }
  }, []);

  function chooseNetwork(value: string) {
    if (value !== 'testnet' && value !== 'mainnet') return;
    if (session && value !== session.network) {
      notify(
        'Network change blocked. This session is connected to ' +
          session.network +
          '. Sign out before switching to ' +
          value +
          '.',
      );
      return;
    }
    setNetwork(value);
    writeNetworkPreference(value);
    if (!session) void loadTransparency();
  }
  function toggleTheme() {
    const nextTheme: Theme = theme === 'dark' ? 'light' : 'dark';
    setTheme(nextTheme);
    writeThemePreference(nextTheme);
  }
  const loadAudit = useCallback(
    async (options: { append?: boolean } = {}) => {
      if (!session || session.role !== 'admin') return;
      if (auditRequestInFlight.current) return;
      auditRequestInFlight.current = true;
      setAuditLoading(true);
      const params = new URLSearchParams();
      if (auditAction !== 'all') params.set('action', auditAction);
      if (auditSearch.trim()) params.set('q', auditSearch.trim());
      const query = params.toString();
      const append = options.append === true;
      if (!append) {
        auditSeenCursors.current.clear();
        auditCursorRef.current = null;
        setAuditCursor(null);
        setAuditHasMore(false);
      }
      try {
        const r = await api.getPage<AuditItem>(
          '/api/audit' + (query ? '?' + query : ''),
          'entries',
          {
            limit: 20,
            cursor: append ? auditCursorRef.current : null,
            seenCursors: auditSeenCursors.current,
          },
        );
        const entries = r.data.entries || [];
        const next = typeof r.data.nextCursor === 'string' ? r.data.nextCursor : null;
        setAudit((previous) => (append ? [...previous, ...entries] : entries));
        setAuditActionOptions(r.data.facets?.actions || []);
        setAuditHasMore(r.data.hasMore === true);
        auditCursorRef.current = next;
        setAuditCursor(next);
      } catch (e) {
        setError(messageOf(e));
      } finally {
        auditRequestInFlight.current = false;
        setAuditLoading(false);
      }
    },
    [session, auditAction, auditSearch],
  );
  const restoreSession = useCallback(async () => {
    try {
      const r = await api.get<{ session: Session | null }>('/api/me');
      const restored = r.data.session;
      setSession(restored);
      if (restored) setNetwork(restored.network);
    } catch (e) {
      setSession(null);
      setError(messageOf(e));
    }
  }, []);
  const sessionAddress = session?.address;
  useEffect(() => {
    if (!sessionAddress) {
      setAuthorizedOrganizations([]);
      setOrganizationMemberships([]);
      setOrganizationError('');
      setOrganizationLoading(false);
      return;
    }
    let active = true;
    setOrganizationLoading(true);
    void api
      .get<{ organizations: OrganizationOption[]; activeOrganization: string | null }>(
        '/api/organizations',
      )
      .then((result) => {
        if (!active) return;
        setAuthorizedOrganizations(result.data.organizations);
        setSession((current) =>
          current?.address === sessionAddress &&
          current.activeOrganization !== result.data.activeOrganization
            ? { ...current, activeOrganization: result.data.activeOrganization }
            : current,
        );
        setMembershipOrganization((current) =>
          result.data.organizations.some((organization) => organization.walletAddress === current)
            ? current
            : result.data.organizations[0]?.walletAddress || '',
        );
      })
      .catch((cause: unknown) => {
        if (active) setOrganizationError(messageOf(cause));
      })
      .finally(() => {
        if (active) setOrganizationLoading(false);
      });
    return () => {
      active = false;
    };
  }, [sessionAddress]);
  const loadOrganizationMemberships = useCallback(async () => {
    if (session?.role !== 'admin') return;
    try {
      const result = await api.get<{ memberships: OrganizationMembership[] }>(
        '/api/admin/organization-memberships',
      );
      setOrganizationMemberships(result.data.memberships);
    } catch (cause) {
      setError(messageOf(cause));
    }
  }, [session?.role]);
  const loadRoles = useCallback(async (options: { append?: boolean } = {}) => {
    if (rolesRequestInFlight.current) return;
    rolesRequestInFlight.current = true;
    setRolesLoading(true);
    const append = options.append === true;
    if (!append) {
      rolesSeenCursors.current.clear();
      rolesCursorRef.current = null;
      setRolesCursor(null);
      setRolesHasMore(false);
    }
    try {
      const r = await api.getPage<{
        address: string;
        role: Role;
        updatedAt: string;
        updatedBy: string;
      }>('/api/admin/roles', 'roles', {
        limit: 20,
        cursor: append ? rolesCursorRef.current : null,
        seenCursors: rolesSeenCursors.current,
      });
      const nextRoles = r.data.roles || [];
      const next = typeof r.data.nextCursor === 'string' ? r.data.nextCursor : null;
      setRoles((previous) => (append ? [...previous, ...nextRoles] : nextRoles));
      setRolesHasMore(r.data.hasMore === true);
      rolesCursorRef.current = next;
      setRolesCursor(next);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      rolesRequestInFlight.current = false;
      setRolesLoading(false);
    }
  }, []);
  useEffect(() => {
    void restoreSession();
  }, [restoreSession]);
  useEffect(() => {
    const timer = window.setTimeout(() => void loadTransparency(), 200);
    return () => window.clearTimeout(timer);
  }, [loadTransparency, sortBy, sortDir]);
  useEffect(() => {
    if (session?.role === 'admin') void loadRoles();
  }, [session, loadRoles]);
  useEffect(() => {
    if (session?.role === 'admin') void loadAudit();
  }, [session, loadAudit]);
  useEffect(() => {
    if (session?.role === 'admin') void loadOrganizationMemberships();
  }, [session, loadOrganizationMemberships]);
  useEffect(() => {
    if (page === 'beneficiary' && session) void loadBeneficiaryRecords();
  }, [page, session, loadBeneficiaryRecords]);

  const loadActivity = useCallback(
    async (
      address: string,
      selectedNetwork: Network,
      mode: 'reset' | 'refresh' | 'older' = 'reset',
    ) => {
      const selection = `${address}:${selectedNetwork}`;
      if (activitySelectionRef.current !== selection) return;
      if (mode === 'older' && activityPageRequestRef.current) return;
      const requestId = ++activityRequestRef.current;
      if (mode === 'older') {
        activityPageRequestRef.current = true;
        setActivityPageLoading(true);
      } else if (mode === 'reset') {
        activityCursorsRef.current = { selection, payments: null, transactions: null };
        setActivityHasMore(false);
        setActivityLoading(true);
      }

      try {
        const base = horizon[selectedNetwork];
        const accountUrl = base + '/accounts/' + encodeURIComponent(address);
        const cursors =
          activityCursorsRef.current.selection === selection
            ? activityCursorsRef.current
            : { selection, payments: null, transactions: null };
        const paramsFor = (cursor: string | null, includeFailed = false) => {
          const params = new URLSearchParams({
            order: 'desc',
            limit: String(HORIZON_ACTIVITY_PAGE_SIZE + 1),
          });
          if (cursor) params.set('cursor', cursor);
          if (includeFailed) params.set('include_failed', 'true');
          return params.toString();
        };
        const pageUrl = (resource: 'payments' | 'transactions', cursor: string | null) =>
          `${accountUrl}/${resource}?${paramsFor(cursor, resource === 'transactions')}`;
        const [accountRes, paymentsRes, txRes] = await Promise.all([
          mode === 'older'
            ? Promise.resolve(null)
            : fetch(accountUrl, { headers: { Accept: 'application/json' } }),
          cursors.payments || mode !== 'older'
            ? fetch(pageUrl('payments', mode === 'older' ? cursors.payments : null), {
                headers: { Accept: 'application/json' },
              })
            : Promise.resolve(null),
          cursors.transactions || mode !== 'older'
            ? fetch(pageUrl('transactions', mode === 'older' ? cursors.transactions : null), {
                headers: { Accept: 'application/json' },
              })
            : Promise.resolve(null),
        ]);
        if (accountRes?.status === 404)
          throw new Error(
            'Wallet account not found on ' +
              selectedNetwork +
              '. Switch network or fund the Testnet account.',
          );
        if (
          (accountRes && !accountRes.ok) ||
          (paymentsRes && !paymentsRes.ok) ||
          (txRes && !txRes.ok)
        )
          throw new Error('Horizon is unavailable. Your records are safe; activity will retry.');
        const account = accountRes
          ? ((await accountRes.json()) as {
              balances?: { asset_type: string; balance: string }[];
            })
          : null;
        const paymentsPage = paymentsRes
          ? parseHorizonActivityPage(
              (await paymentsRes.json()) as { _embedded?: { records?: HorizonActivityRecord[] } },
            )
          : { records: [], nextCursor: null };
        const txPage = txRes
          ? parseHorizonActivityPage(
              (await txRes.json()) as { _embedded?: { records?: HorizonActivityRecord[] } },
            )
          : { records: [], nextCursor: null };
        if (activitySelectionRef.current !== selection || requestId !== activityRequestRef.current)
          return;
        if (account) {
          setBalance(account.balances?.find((b) => b.asset_type === 'native')?.balance || '0');
        }
        const published = recordsRef.current.filter(
          (r) => r.network === selectedNetwork && r.txHash,
        );
        const payItems: ActivityItem[] = paymentsPage.records.map((p, i) => {
          const hash = String(p.transaction_hash || '');
          const source = String(p.from || p.source_account || '');
          const dest = String(p.to || '');
          const sent = source === address;
          const code = p.asset_type === 'native' ? 'XLM' : String(p.asset_code || 'Unknown');
          return {
            id: String(p.id || hash + i),
            hash,
            date: String(p.created_at || ''),
            type: sent ? 'sent' : 'received',
            amount: String(p.amount || '—'),
            asset: code,
            counterparty: short(sent ? dest : source),
            status: 'Successful',
            network: selectedNetwork,
            publishedRecord: published.find((r) => r.txHash === hash),
          };
        });
        const hashes = new Set(payItems.map((p) => p.hash));
        const txItems: ActivityItem[] = txPage.records
          .filter((t) => !t.hash || !hashes.has(String(t.hash)))
          .map((t, i) => ({
            id: String(t.id || t.hash || i),
            hash: String(t.hash || ''),
            date: String(t.created_at || ''),
            type: 'transaction',
            amount: '—',
            asset: '—',
            counterparty: short(String(t.source_account || '')),
            status: t.successful ? 'Successful' : 'Failed',
            network: selectedNetwork,
          }));
        const incoming = [...payItems, ...txItems];
        setActivity((previous) =>
          mode === 'older' || mode === 'refresh'
            ? mergeActivityItems(previous, incoming)
            : mergeActivityItems([], incoming),
        );
        if (mode !== 'refresh') {
          activityCursorsRef.current = {
            selection,
            payments: mode === 'older' && !paymentsRes ? cursors.payments : paymentsPage.nextCursor,
            transactions: mode === 'older' && !txRes ? cursors.transactions : txPage.nextCursor,
          };
        } else if (activityCursorsRef.current.selection !== selection) {
          activityCursorsRef.current = {
            selection,
            payments: paymentsPage.nextCursor,
            transactions: txPage.nextCursor,
          };
        } else {
          activityCursorsRef.current = {
            ...activityCursorsRef.current,
            payments: activityCursorsRef.current.payments ?? paymentsPage.nextCursor,
            transactions: activityCursorsRef.current.transactions ?? txPage.nextCursor,
          };
        }
        setActivityHasMore(
          Boolean(activityCursorsRef.current.payments || activityCursorsRef.current.transactions),
        );
        setError('');
      } catch (e) {
        if (activitySelectionRef.current === selection && requestId === activityRequestRef.current)
          setError(messageOf(e));
      } finally {
        if (mode === 'older' && activitySelectionRef.current === selection) {
          activityPageRequestRef.current = false;
          setActivityPageLoading(false);
        } else if (requestId === activityRequestRef.current) {
          if (mode === 'reset') {
            setActivityLoading(false);
          }
        }
      }
    },
    [],
  );

  useLayoutEffect(() => {
    if (!session) {
      activityRequestRef.current += 1;
      activityCursorsRef.current = {
        selection: `:${network}`,
        payments: null,
        transactions: null,
      };
      setActivity([]);
      setActivityHasMore(false);
      setActivityLoading(false);
      setActivityPageLoading(false);
      setBalance('0');
      setActivityStream('offline');
      return;
    }
    let source: EventSource | null = null;
    let pollTimer: number | undefined;
    let closed = false;
    activityRequestRef.current += 1;
    activityCursorsRef.current = {
      selection: `${session.address}:${network}`,
      payments: null,
      transactions: null,
    };
    activityPageRequestRef.current = false;
    setActivity([]);
    setActivityHasMore(false);
    setActivityPageLoading(false);
    setActivityStream('connecting');
    const startPolling = () => {
      if (closed) return;
      setActivityStream('polling');
      if (pollTimer) window.clearInterval(pollTimer);
      pollTimer = window.setInterval(
        () => void loadActivity(session.address, network, 'refresh'),
        30000,
      );
    };
    void loadActivity(session.address, network, 'reset');
    try {
      source = new EventSource(
        horizon[network] +
          '/accounts/' +
          encodeURIComponent(session.address) +
          '/payments?cursor=now',
      );
      source.onopen = () => {
        setActivityStream('live');
        if (pollTimer) {
          window.clearInterval(pollTimer);
          pollTimer = undefined;
        }
      };
      source.onmessage = (event) => {
        try {
          const payment = JSON.parse(event.data) as { transaction_hash?: string };
          if (payment.transaction_hash) void loadActivity(session.address, network, 'refresh');
        } catch {
          /* Ignore malformed stream frames and keep listening. */
        }
      };
      source.onerror = () => {
        source?.close();
        source = null;
        startPolling();
      };
    } catch {
      startPolling();
    }
    return () => {
      closed = true;
      source?.close();
      if (pollTimer) window.clearInterval(pollTimer);
    };
  }, [session, network, loadActivity]);

  async function connectWallet() {
    setBusy(true);
    setError('');
    try {
      await waitForFreighter(isConnected);
      const access = await requestAccess();
      throwFreighterError(access);
      const address = access.address;
      if (!address || !isAddress(address))
        throw new Error('Freighter did not return a valid Stellar public address.');
      const walletNetwork = await getNetwork();
      throwFreighterError(walletNetwork);
      const currentNetwork = String(walletNetwork.network || '').toLowerCase();
      const walletNet = currentNetwork.includes('test')
        ? 'testnet'
        : currentNetwork === 'public' || currentNetwork === 'mainnet'
          ? 'mainnet'
          : null;
      if (!walletNet)
        throw new Error(
          'Freighter returned an unsupported network: ' + (walletNetwork.network || 'unknown'),
        );
      if (walletNet !== network)
        throw new Error(
          'Wrong network: AidTrace is on ' +
            network +
            ' but Freighter is on ' +
            walletNet +
            '. Switch one network and reconnect.',
        );
      const challenge = await api.post<{ message: string; challengeId: string }>(
        '/api/auth/challenge',
        { address, network },
      );
      const signed = await signMessage(challenge.data.message, {
        address,
        networkPassphrase: networkPassphrase(network),
      });
      throwFreighterError(signed);
      if (signed.signerAddress !== address)
        throw new Error('The challenge was signed by a different wallet.');
      const signature = signatureToBase64(signed.signedMessage);
      const verified = await api.post<{ session: Session }>('/api/auth/verify', {
        challengeId: challenge.data.challengeId,
        address,
        network,
        signature,
      });
      setSession(verified.data.session);
      notify('Wallet ownership verified.');
      await loadTransparency();
    } catch (e) {
      const msg = messageOf(e);
      setError(
        /expired or already used/i.test(msg)
          ? 'Challenge expired. Reconnect to request a fresh five-minute challenge.'
          : msg,
      );
    } finally {
      setBusy(false);
    }
  }
  async function selectOrganization(organizationWallet: string) {
    if (!session) return;
    if (organizationWallet === session.activeOrganization) return;
    setOrganizationLoading(true);
    setOrganizationError('');
    try {
      const result = await api.post<{ activeOrganization: string | null }>(
        '/api/organizations/active',
        {
          csrfToken: session.csrfToken,
          organizationWallet,
        },
      );
      if (result.data.activeOrganization !== organizationWallet) {
        throw new Error('The active organization could not be confirmed. Try again.');
      }
      setSession((current) =>
        current ? { ...current, activeOrganization: result.data.activeOrganization } : current,
      );
      setRecords([]);
      setSelected(null);
      setRecordConflictId(null);
      await loadTransparency();
    } catch (cause) {
      setOrganizationError(messageOf(cause));
    } finally {
      setOrganizationLoading(false);
    }
  }
  async function disconnect(everywhere = false) {
    try {
      await api.post(everywhere ? '/api/auth/logout-everywhere' : '/api/auth/logout', {
        csrfToken: session?.csrfToken,
      });
      setSession(null);
      setActivity([]);
      setSelected(null);
      setPage('transparency');
      await loadTransparency();
      notify(everywhere ? 'All sessions for this wallet were signed out.' : 'Wallet disconnected.');
    } catch (e) {
      setError(messageOf(e));
    }
  }
  async function copyAddress() {
    if (!session) return;
    try {
      await navigator.clipboard.writeText(session.address);
      notify('Public address copied.');
    } catch {
      setError('Clipboard is unavailable. Select the public address to copy it.');
    }
  }
  async function copyTransactionHash(hash: string) {
    try {
      await navigator.clipboard.writeText(hash);
      notify('Transaction hash copied.');
    } catch {
      setError('Clipboard is unavailable. Select the transaction hash to copy it.');
    }
  }
  async function saveRecord(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRecordFieldError(null);
    if (!session) {
      setError('Connect your wallet first.');
      return;
    }
    if (!form.recipient.trim()) {
      showRecordFieldError('recipient', recordFormErrorMessages.recipient);
      return;
    }
    if (!form.purpose.trim()) {
      showRecordFieldError('purpose', recordFormErrorMessages.purpose);
      return;
    }
    if (!Number.isFinite(Number(form.amount)) || Number(form.amount) <= 0) {
      showRecordFieldError('amount', recordFormErrorMessages.amount);
      return;
    }
    if (!isAddress(form.recipientAddress)) {
      showRecordFieldError('recipientAddress', recordFormErrorMessages.recipientAddress);
      return;
    }
    if (form.txHash && !/^[0-9a-fA-F]{64}$/.test(form.txHash.trim())) {
      showRecordFieldError('txHash', recordFormErrorMessages.txHash);
      return;
    }
    const submittedSnapshot = {
      ...form,
      csrfToken: session.csrfToken,
      recipient: form.recipient.trim(),
      recipientAddress: form.recipientAddress.trim(),
      purpose: form.purpose.trim(),
      amount: String(form.amount),
      txHash: form.txHash.trim(),
      note: form.note.trim(),
    };
    setBusy(true);
    setError('');
    try {
      await api.post('/api/records', submittedSnapshot);
      setShowForm(false);
      setForm((current) => ({
        ...current,
        recipient: current.recipient === form.recipient ? '' : current.recipient,
        recipientAddress:
          current.recipientAddress === form.recipientAddress ? '' : current.recipientAddress,
        purpose: current.purpose === form.purpose ? '' : current.purpose,
        amount: current.amount === form.amount ? '' : current.amount,
        txHash: current.txHash === form.txHash ? '' : current.txHash,
        note: current.note === form.note ? '' : current.note,
        recipientConsent:
          current.recipientConsent === form.recipientConsent ? false : current.recipientConsent,
      }));
      await loadTransparency();
      notify('Disbursement saved and audit-logged.');
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  async function verifyRecord(record: AidRecord) {
    setVerifyAnnouncement(verificationAnnouncement(labelStatus('pending')));
    setRecords((prev) => prev.map((r) => (r.id === record.id ? { ...r, status: 'pending' } : r)));
    try {
      const r = await api.post<{ record: AidRecord }>(
        '/api/records/' + encodeURIComponent(record.id) + '/verify',
        { csrfToken: session?.csrfToken },
      );
      await refreshRecordAfterAction(record.id, r.data.record);
      setVerifyAnnouncement(verificationAnnouncement(labelStatus(r.data.record.status)));
      notify('Verification check completed: ' + labelStatus(r.data.record.status));
    } catch (e) {
      setVerifyAnnouncement('');
      setError(messageOf(e));
      setRecords((previous) => previous.map((item) => (item.id === record.id ? record : item)));
    }
  }
  async function voidRecord(record: AidRecord) {
    if (!voidReason.trim()) {
      setError('');
      setVoidReasonError('Provide a reason before voiding this record.');
      voidReasonInputRef.current?.focus();
      return;
    }
    setVoidReasonError('');
    try {
      const result = await api.post<{ record: AidRecord }>(
        '/api/records/' + encodeURIComponent(record.id) + '/void',
        {
          csrfToken: session?.csrfToken,
          reason: voidReason.trim(),
        },
      );
      await refreshRecordAfterAction(record.id, result.data.record);
      setVoidReason('');
      setVoidReasonError('');
      setSelected(null);
      setRecordConflictId(null);
      await loadTransparency();
      notify('Record voided; it remains visible with an audit event.');
    } catch (e) {
      setError(messageOf(e));
    }
  }
  async function editRecord(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !session) return;
    setRecordConflictId(null);
    setError('');
    try {
      const r = await api.put<{ record: AidRecord }>(
        '/api/records/' + encodeURIComponent(selected.id),
        {
          csrfToken: session.csrfToken,
          recipient: selected.recipient,
          recipientAddress: selected.recipientAddress,
          purpose: selected.purpose,
          amount: selected.amount,
          asset: selected.asset,
          assetIssuer: selected.assetIssuer || '',
          network: selected.network,
          txHash: selected.txHash,
          date: selected.date,
          note: selected.note,
          recipientConsent: selected.recipientConsent === true,
          // The version this form was loaded with; a newer edit elsewhere makes the server reply 409.
          expectedVersion: selected.version,
        },
      );
      await refreshRecordAfterAction(selected.id, r.data.record);
      notify('Record updated and audit-logged.');
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // Keep the typed input in the form; the user chooses when to reload the latest version.
        setRecordConflictId(selected.id);
        return;
      }
      setError(messageOf(e));
    }
  }
  async function saveRole() {
    if (!session) return;
    try {
      await api.post('/api/admin/roles', {
        csrfToken: session.csrfToken,
        address: roleAddress.trim(),
        role: roleValue,
      });
      setRoleAddress('');
      await loadRoles();
      await loadAudit();
      notify('Wallet role updated and audit-logged.');
    } catch (e) {
      setError(messageOf(e));
    }
  }
  async function removeRole(address: string) {
    if (
      !session ||
      !window.confirm(
        'Remove the explicit role for ' + short(address) + '? It will fall back to Donor.',
      )
    )
      return;
    try {
      await api.delete('/api/admin/roles/' + encodeURIComponent(address), {
        csrfToken: session.csrfToken,
      });
      await loadRoles();
      await loadAudit();
      notify('Wallet role removed and audit-logged.');
    } catch (e) {
      setError(messageOf(e));
    }
  }
  async function saveOrganizationMembership() {
    if (!session) return;
    try {
      await api.post('/api/admin/organization-memberships', {
        csrfToken: session.csrfToken,
        organizationWallet: membershipOrganization,
        memberWallet: memberAddress.trim(),
      });
      setMemberAddress('');
      await loadOrganizationMemberships();
      await loadAudit();
      notify('Organization membership updated and audit-logged.');
    } catch (cause) {
      setError(messageOf(cause));
    }
  }
  async function removeOrganizationMembership(membership: OrganizationMembership) {
    if (
      !session ||
      !window.confirm(
        'Remove ' + short(membership.memberWallet) + ' from ' + membership.organizationName + '?',
      )
    )
      return;
    try {
      await api.delete(
        '/api/admin/organization-memberships/' +
          encodeURIComponent(membership.organizationWallet) +
          '/' +
          encodeURIComponent(membership.memberWallet),
        { csrfToken: session.csrfToken },
      );
      await loadOrganizationMemberships();
      await loadAudit();
      notify('Organization membership removed and audit-logged.');
    } catch (cause) {
      setError(messageOf(cause));
    }
  }

  const filteredAid = useMemo(() => {
    const rows = records.filter(
      (r) =>
        [r.id, r.purpose, r.organization, r.organizationName || '']
          .join(' ')
          .toLowerCase()
          .includes(search.trim().toLowerCase()) &&
        (orgFilter === 'all' || r.organization === orgFilter) &&
        (assetFilter === 'all' || r.asset === assetFilter) &&
        (networkFilter === 'all' || r.network === networkFilter) &&
        (statusFilter === 'all' || r.status === statusFilter) &&
        (!fromDate || r.date >= fromDate) &&
        (!toDate || r.date <= toDate),
    );
    return rows.sort((a, b) => {
      const av =
        sortBy === 'amount'
          ? a.amount
          : sortBy === 'organization'
            ? a.organizationName || a.organization
            : a[sortBy as 'date' | 'recipient' | 'purpose'] || '';
      const bv =
        sortBy === 'amount'
          ? b.amount
          : sortBy === 'organization'
            ? b.organizationName || b.organization
            : b[sortBy as 'date' | 'recipient' | 'purpose'] || '';
      const cmp =
        sortBy === 'amount' ? Number(av) - Number(bv) : String(av).localeCompare(String(bv));
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [
    records,
    search,
    orgFilter,
    assetFilter,
    networkFilter,
    statusFilter,
    fromDate,
    toDate,
    sortBy,
    sortDir,
  ]);
  const activityRangeInvalid = Boolean(activityFrom && activityTo && activityFrom > activityTo);
  const filteredActivity = useMemo(
    () =>
      activity.filter(
        (a) =>
          [a.hash, a.type, a.asset, a.counterparty]
            .join(' ')
            .toLowerCase()
            .includes(search.toLowerCase()) &&
          (activityType === 'all' || a.type === activityType) &&
          (activityRangeInvalid || !activityFrom || a.date.slice(0, 10) >= activityFrom) &&
          (activityRangeInvalid || !activityTo || a.date.slice(0, 10) <= activityTo),
      ),
    [activity, search, activityType, activityFrom, activityTo, activityRangeInvalid],
  );
  const filteredAudit = useMemo(
    () =>
      audit.filter(
        (a) =>
          (auditAction === 'all' || a.action === auditAction) &&
          [a.summary, a.address, a.recordId || '']
            .join(' ')
            .toLowerCase()
            .includes(auditSearch.toLowerCase()),
      ),
    [audit, auditAction, auditSearch],
  );
  const verified = records.filter((r) => r.status === 'verified' && !r.voidedAt);
  const pageCount = Math.max(1, Math.ceil((ledgerTotal || filteredAid.length) / pageSize));
  const visibleAid = filteredAid;
  const ledgerRangeStart = ledgerCursorIndex * pageSize + (visibleAid.length ? 1 : 0);
  const ledgerRangeEnd = ledgerCursorIndex * pageSize + visibleAid.length;
  const canGoLedgerPrevious = ledgerCursorIndex > 0 && !ledgerPageLoading;
  const canGoLedgerNext =
    !ledgerPageLoading && typeof ledgerCursors[ledgerCursorIndex + 1] === 'string';
  const verifiedTotals = ledgerTotals.filter((total) => total.status === 'verified');
  const otherStatusTotals = ledgerTotals
    .filter((total) => total.status !== 'verified')
    .map((total) => `${labelStatus(total.status)}: ${formatAmount(total.amount)} ${total.asset}`);
  const canManageRecords = session?.role === 'admin' || Boolean(session?.activeOrganization);
  const canVoidSelected =
    !!selected &&
    !!session &&
    (session.role === 'admin' ||
      (session.activeOrganization === selected.organization && !!session.activeOrganization));
  const selectedDifferences = selected?.verification?.differences || [];
  const selectedMismatchDetails = selected ? mismatchDetails(selected) : [];
  const environment = describeNetworkEnvironment(network);

  function sortRecords(field: string) {
    if (sortBy === field) setSortDir((current) => (current === 'asc' ? 'desc' : 'asc'));
    else {
      setSortBy(field);
      setSortDir('asc');
    }
  }
  async function exportCsv() {
    const params = new URLSearchParams();
    if (search.trim()) params.set('q', search.trim());
    if (orgFilter !== 'all') params.set('organization', orgFilter);
    if (assetFilter !== 'all') params.set('asset', assetFilter);
    if (networkFilter !== 'all') params.set('network', networkFilter);
    if (statusFilter !== 'all') params.set('status', statusFilter);
    if (fromDate) params.set('from', fromDate);
    if (toDate) params.set('to', toDate);
    const query = params.toString();
    try {
      const result = await api.getAllPages<AidRecord>(
        '/api/transparency' + (query ? '?' + query : ''),
        'records',
      );
      const rows = result.data.records || [];
      const columns = [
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
      const escape = (value: unknown) => '"' + String(value ?? '').replace(/"/g, '""') + '"';
      const csv = [
        columns.join(','),
        ...rows.map((record) =>
          columns.map((column) => escape(record[column as keyof AidRecord])).join(','),
        ),
      ].join('\r\n');
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'aidtrace-records.csv';
      link.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(messageOf(e));
    }
  }

  return (
    <div className={`app${dark ? ' dark' : ''}`}>
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <header className="topbar">
        <a
          className="brand"
          href="#"
          onClick={(event) => {
            event.preventDefault();
            setPage('transparency');
          }}
        >
          <span className="mark">
            <HeartHandshake size={20} />
          </span>
          <span>
            <strong>AidTrace</strong>
            <small>STELLAR AID TRANSPARENCY</small>
          </span>
        </a>
        <div className="top-actions">
          <label className="network-picker">
            Network
            <select
              aria-label="Stellar network"
              value={network}
              onChange={(event) => chooseNetwork(event.target.value)}
            >
              <option value="testnet">Testnet</option>
              <option value="mainnet">Mainnet</option>
            </select>
          </label>
          <button
            className="icon-button"
            aria-label={dark ? 'Use light theme' : 'Use dark theme'}
            onClick={toggleTheme}
          >
            {dark ? <Sun size={16} /> : <Moon size={16} />}
          </button>
          {session ? (
            <>
              <span className="wallet-chip" title={session.address}>
                <Wallet size={13} />
                {short(session.address)}
              </span>
              <button
                className="icon-button"
                aria-label="Copy wallet address"
                title="Copy wallet address"
                onClick={() => void copyAddress()}
              >
                <Copy size={14} />
              </button>
              <span className="role-pill">{session.role}</span>
              <button className="button secondary compact" onClick={() => void disconnect()}>
                <LogOut size={14} />
                Sign out
              </button>
              <button className="button secondary compact" onClick={() => void disconnect(true)}>
                Sign out everywhere
              </button>
            </>
          ) : (
            <button className="button primary" disabled={busy} onClick={() => void connectWallet()}>
              <Wallet size={15} />
              {busy ? 'Connecting…' : 'Connect Freighter'}
            </button>
          )}
        </div>
      </header>

      {session && (
        <OrganizationSwitcher
          organizations={authorizedOrganizations}
          activeOrganization={session.activeOrganization}
          loading={organizationLoading}
          error={organizationError}
          onSelect={(organizationWallet) => void selectOrganization(organizationWallet)}
        />
      )}

      <div className={`network-banner ${network}`} role="status" aria-live="polite">
        {environment.isTestnet ? (
          <CircleAlert size={16} aria-hidden="true" />
        ) : (
          <ShieldCheck size={16} aria-hidden="true" />
        )}
        <span>
          <strong>{environment.label} environment.</strong> {environment.message}
        </span>
      </div>

      <main id="main-content" tabIndex={-1}>
        <section className="hero">
          <p className="eyebrow">
            <ShieldCheck size={14} /> TRANSPARENT AID. PUBLIC EVIDENCE.
          </p>
          <h1>
            Trust, backed by <em>verifiable records.</em>
          </h1>
          <p>
            Explore aid disbursements and compare published details with public Stellar payment
            evidence. A verified payment confirms the transaction fields—not the real-world use of
            funds.
          </p>
          <div className="hero-actions">
            <button
              className="button primary"
              onClick={() =>
                document.getElementById('public-ledger')?.scrollIntoView({ behavior: 'smooth' })
              }
            >
              <ArrowDownToLine size={15} />
              Explore public records
            </button>
            {!session && (
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => void connectWallet()}
              >
                <Wallet size={15} />
                Connect a wallet
              </button>
            )}
          </div>
          <div className="security-note">
            <ShieldCheck size={16} />
            <span>
              <b>Wallet safety:</b> AidTrace only requests a signed login challenge. It never asks
              for a seed phrase or submits payments.
            </span>
          </div>
        </section>

        {error && (
          <div className="alert error" role="alert">
            <CircleAlert size={16} />
            <span>{error}</span>
            <button aria-label="Dismiss error" onClick={() => setError('')}>
              <X size={15} />
            </button>
          </div>
        )}
        <div className="sr-only" role="status" aria-live="polite">
          {verifyAnnouncement}
        </div>
        {toast && (
          <div className="toast" role="status">
            {toast}
          </div>
        )}

        <nav className="tabs" aria-label="AidTrace sections">
          <button
            className={`tab${page === 'transparency' ? ' active' : ''}`}
            onClick={() => setPage('transparency')}
          >
            Public Transparency
          </button>
          {session && (
            <button
              className={`tab${page === 'activity' ? ' active' : ''}`}
              onClick={() => setPage('activity')}
            >
              My Activity
            </button>
          )}
          {session && (session.role === 'beneficiary' || session.role === 'admin') && (
            <button
              className={`tab${page === 'beneficiary' ? ' active' : ''}`}
              onClick={() => setPage('beneficiary')}
            >
              Beneficiary Records
            </button>
          )}
          {session?.role === 'admin' && (
            <button
              className={`tab${page === 'admin' ? ' active' : ''}`}
              onClick={() => setPage('admin')}
            >
              Administration
            </button>
          )}
        </nav>

        {page === 'transparency' && (
          <section className="panel" id="public-ledger">
            <div className="section-head">
              <ProgrammePage recordCount={ledgerTotal} />
              <div className="section-actions">
                <button
                  className="button secondary compact"
                  onClick={() => void loadTransparency()}
                >
                  <RefreshCw size={14} />
                  Refresh
                </button>
                <button
                  className="button secondary compact"
                  onClick={() => void exportCsv()}
                  disabled={!ledgerTotal}
                >
                  <ArrowDownToLine size={14} />
                  Export CSV
                </button>
                {canManageRecords && (
                  <button
                    className="button primary compact"
                    id="add-record"
                    onClick={() => {
                      setFormPristine(form);
                      setRecordFieldError(null);
                      setShowForm(true);
                    }}
                  >
                    <Plus size={14} />
                    Add record
                  </button>
                )}
              </div>
            </div>
            <AccountabilityStates
              counts={{
                payment_verified: 2,
                delivery_reported: 1,
                acknowledged: 1,
                independently_verified: 3,
              }}
            />
            <div className="summary-grid">
              <article>
                <span>Published records</span>
                <b>{records.length}</b>
                <small>Records matching the active filters</small>
              </article>
              <article>
                <span>Verified on-chain</span>
                <b>{verified.length}</b>
                <small>Successful transaction and matching payment fields</small>
              </article>
              <article>
                <span>Organizations</span>
                <b>{organizationOptions.length}</b>
                <small>Wallets that published records</small>
              </article>
              <article>
                <span>Disbursed by asset (verified only)</span>
                <b>
                  {verifiedTotals
                    .map((total) => `${formatAmount(total.amount)} ${total.asset}`)
                    .join(' · ') || '—'}
                </b>
                <small>Only verified records are included in this total.</small>
                {otherStatusTotals.length > 0 && (
                  <small>Other statuses (excluded): {otherStatusTotals.join(' · ')}</small>
                )}
              </article>
            </div>
            <div className="toolbar filters">
              <label className="search">
                <Search size={15} />
                <input
                  aria-label="Search records"
                  placeholder="Search purpose, organization or record"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <select
                aria-label="Filter organization"
                value={orgFilter}
                onChange={(event) => setOrgFilter(event.target.value)}
              >
                <option value="all">All organizations</option>
                {organizationOptions.map((org) => (
                  <option key={org} value={org}>
                    {short(org)}
                  </option>
                ))}
              </select>
              <select
                aria-label="Filter asset"
                value={assetFilter}
                onChange={(event) => setAssetFilter(event.target.value)}
              >
                <option value="all">All assets</option>
                {assetOptions.map((asset) => (
                  <option key={asset}>{asset}</option>
                ))}
              </select>
              <select
                aria-label="Filter network"
                value={networkFilter}
                onChange={(event) => setNetworkFilter(event.target.value)}
              >
                <option value="all">All networks</option>
                <option value="testnet">Testnet</option>
                <option value="mainnet">Mainnet</option>
              </select>
              <select
                aria-label="Filter status"
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.target.value)}
              >
                <option value="all">All statuses</option>
                {(
                  [
                    'verified',
                    'mismatch',
                    'not-found',
                    'unverified',
                    'pending',
                    'voided',
                  ] as Verification[]
                ).map((status) => (
                  <option key={status} value={status}>
                    {labelStatus(status)}
                  </option>
                ))}
              </select>
              <label className="date-filter">
                From
                <input
                  aria-label="From date"
                  type="date"
                  value={fromDate}
                  onChange={(event) => setFromDate(event.target.value)}
                />
              </label>
              <label className="date-filter">
                To
                <input
                  aria-label="To date"
                  type="date"
                  value={toDate}
                  onChange={(event) => setToDate(event.target.value)}
                />
              </label>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>
                      <button className="sort-button" onClick={() => sortRecords('recipient')}>
                        RECIPIENT
                      </button>
                    </th>
                    <th>
                      <button className="sort-button" onClick={() => sortRecords('purpose')}>
                        PURPOSE
                      </button>
                    </th>
                    <th>
                      <button className="sort-button" onClick={() => sortRecords('amount')}>
                        AMOUNT
                      </button>
                    </th>
                    <th>NETWORK</th>
                    <th>
                      <button className="sort-button" onClick={() => sortRecords('date')}>
                        DATE
                      </button>
                    </th>
                    <th>STATUS</th>
                    <th>DETAILS</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <SkeletonRows columns={7} />
                  ) : (
                    visibleAid.map((record) => (
                      <tr key={record.id}>
                        <td>
                          <strong>{record.recipient}</strong>
                          <small className="subcell">{short(record.recipientAddress)}</small>
                        </td>
                        <td>{record.purpose}</td>
                        <td>
                          {formatAmount(record.amount)} {record.asset}
                        </td>
                        <td>{record.network}</td>
                        <td>{record.date}</td>
                        <td>
                          <span className={`status ${record.status}`}>
                            <i />
                            {labelStatus(record.status)}
                          </span>
                        </td>
                        <td>
                          <button
                            className="text-button"
                            data-record-id={record.id}
                            onClick={() => setSelected(record)}
                          >
                            View <ArrowUpRight size={13} />
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {!loading && !visibleAid.length && (
              <div className="empty-state">
                <Search size={22} />
                <b>No records match these filters</b>
                <p>Try changing or clearing the search and filter values.</p>
              </div>
            )}
            <div className="pagination">
              <span>
                {ledgerTotal
                  ? `Showing ${ledgerRangeStart}–${ledgerRangeEnd} of ${ledgerTotal}`
                  : 'No records'}
              </span>
              <div className="pagination-actions">
                <button
                  className="button secondary compact"
                  disabled={!canGoLedgerPrevious}
                  onClick={() => void fetchLedgerPage(ledgerCursorIndex - 1, ledgerCursors)}
                >
                  Previous
                </button>
                <span>
                  Page {ledgerCursorIndex + 1} of {pageCount}
                  {ledgerPageLoading ? ' · Loading…' : ''}
                </span>
                <button
                  className="button secondary compact"
                  disabled={!canGoLedgerNext}
                  onClick={() => void fetchLedgerPage(ledgerCursorIndex + 1, ledgerCursors)}
                >
                  Next
                </button>
                {error && !loading && (
                  <button
                    className="button secondary compact pagination-retry"
                    onClick={() => void fetchLedgerPage(ledgerCursorIndex, ledgerCursors)}
                  >
                    Retry
                  </button>
                )}
              </div>
              {!ledgerHasMore && visibleAid.length > 0 && <p className="list-end">End of list</p>}
            </div>
            <p className="panel-foot">
              A verified payment confirms transaction fields on the Stellar network—not delivery,
              real-world use of funds, or independent programme verification. The hash proves
              integrity, not truth. Money sent and aid delivered are separate measures.
            </p>
          </section>
        )}

        {page === 'activity' && session && (
          <section className="panel">
            <div className="section-head">
              <div>
                <p className="eyebrow">CONNECTED WALLET</p>
                <h2>My Stellar activity</h2>
                <p>Your activity is loaded from the selected public Horizon network.</p>
              </div>
              <div className={`stream-status ${activityStream}`} role="status" aria-live="polite">
                <span className="live-dot" />
                {streamStatusLabel(activityStream)}
              </div>
            </div>
            <ActivityStats address={session.address} network={network} balance={balance} />
            <div className="toolbar">
              <label className="search">
                <Search size={15} />
                <input
                  aria-label="Search activity"
                  placeholder="Search activity"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <select
                aria-label="Filter activity type"
                value={activityType}
                onChange={(event) => setActivityType(event.target.value)}
              >
                <option value="all">All activity</option>
                <option value="sent">Sent</option>
                <option value="received">Received</option>
                <option value="transaction">Other transactions</option>
              </select>
              <label className="date-filter">
                From
                <input
                  type="date"
                  value={activityFrom}
                  onChange={(event) => setActivityFrom(event.target.value)}
                />
              </label>
              <label className="date-filter">
                To
                <input
                  type="date"
                  value={activityTo}
                  onChange={(event) => setActivityTo(event.target.value)}
                />
              </label>
              {activityRangeInvalid && (
                <p className="alert error" role="alert">
                  Invalid range: "From" must be on or before "To".
                </p>
              )}
              <button
                className="button secondary compact"
                onClick={() => void loadActivity(session.address, network)}
              >
                <RefreshCw size={14} />
                Refresh
              </button>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>TYPE</th>
                    <th>AMOUNT</th>
                    <th>COUNTERPARTY</th>
                    <th>DATE</th>
                    <th>STATUS</th>
                    <th>AID RECORD</th>
                    <th>TRANSACTION</th>
                  </tr>
                </thead>
                <tbody>
                  {activityLoading && !activity.length ? (
                    <SkeletonRows columns={7} />
                  ) : (
                    filteredActivity.map((item) => (
                      <tr key={item.id}>
                        <td>{item.type}</td>
                        <td>
                          {formatAmount(item.amount)} {item.asset}
                        </td>
                        <td>{item.counterparty}</td>
                        <td>{item.date ? new Date(item.date).toLocaleString() : '—'}</td>
                        <td>{item.status}</td>
                        <td>
                          {item.publishedRecord ? (
                            <button
                              className="text-button"
                              onClick={() => {
                                setPage('transparency');
                                setSelected(item.publishedRecord || null);
                              }}
                            >
                              View record
                            </button>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>
                          {item.hash ? (
                            <a
                              className="explorer-link"
                              href={explorer(item.network, item.hash)}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Open <ExternalLink size={12} />
                            </a>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {activityHasMore && (
              <div className="activity-pagination">
                <button
                  className="button secondary"
                  disabled={activityPageLoading || activityLoading}
                  onClick={() => void loadActivity(session.address, network, 'older')}
                >
                  {activityPageLoading ? 'Loading older activity…' : 'Load older activity'}
                </button>
              </div>
            )}
            {!activityLoading && !filteredActivity.length && (
              <div className="empty-state">
                <Activity size={22} />
                <b>No activity found</b>
                <p>There are no matching payments for this wallet and network.</p>
              </div>
            )}
          </section>
        )}

        {page === 'beneficiary' &&
          session &&
          (session.role === 'beneficiary' || session.role === 'admin') && (
            <section className="panel">
              <div className="section-head">
                <div>
                  <p className="eyebrow">PRIVATE WALLET VIEW</p>
                  <h2>Records for your wallet</h2>
                  <p>Results are scoped by the server to your connected beneficiary address.</p>
                </div>
                <button
                  className="button secondary compact"
                  onClick={() => void loadBeneficiaryRecords()}
                >
                  <RefreshCw size={14} />
                  Refresh
                </button>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>RECIPIENT</th>
                      <th>PURPOSE</th>
                      <th>AMOUNT</th>
                      <th>DATE</th>
                      <th>STATUS</th>
                      <th>DETAILS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {beneficiaryRecords.map((record) => (
                      <tr key={record.id}>
                        <td>{record.recipient}</td>
                        <td>{record.purpose}</td>
                        <td>
                          {formatAmount(record.amount)} {record.asset}
                        </td>
                        <td>{record.date}</td>
                        <td>
                          <span className={`status ${record.status}`}>
                            <i />
                            {labelStatus(record.status)}
                          </span>
                        </td>
                        <td>
                          <button
                            className="text-button"
                            data-record-id={record.id}
                            onClick={() => setSelected(record)}
                          >
                            View <ArrowUpRight size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!beneficiaryRecords.length && (
                <div className="empty-state">
                  <HeartHandshake size={22} />
                  <b>No beneficiary records yet</b>
                  <p>Records addressed to this wallet will appear here.</p>
                </div>
              )}
            </section>
          )}

        {page === 'admin' && session?.role === 'admin' && (
          <section className="panel admin-panel">
            <div className="section-head">
              <div>
                <p className="eyebrow">ADMINISTRATION</p>
                <h2>Roles and audit history</h2>
                <p>
                  Role assignments, organization memberships and record actions are enforced and
                  recorded by the backend.
                </p>
              </div>
            </div>
            <div className="summary-grid">
              <article>
                <span>Explicit role assignments</span>
                <b>{roles.length}</b>
                <small>Loaded so far</small>
              </article>
              <article>
                <span>Recent audit events</span>
                <b>{audit.length}</b>
                <small>Loaded so far</small>
              </article>
              <article>
                <span>Connected as</span>
                <b className="role-stat">Admin</b>
                <small>{short(session.address)}</small>
              </article>
              <article>
                <span>Security</span>
                <b>
                  <ShieldCheck size={20} />
                </b>
                <small>Administrative operations are server-authorized</small>
              </article>
            </div>
            <form
              className="role-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveRole();
              }}
            >
              <label>
                Wallet address
                <input
                  value={roleAddress}
                  onChange={(event) => setRoleAddress(event.target.value)}
                  placeholder="G…"
                  required
                />
              </label>
              <label>
                Role
                <select
                  value={roleValue}
                  onChange={(event) => setRoleValue(event.target.value as Role)}
                >
                  <option value="donor">Donor</option>
                  <option value="organization">Organization</option>
                  <option value="beneficiary">Beneficiary</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
              <button className="button primary" type="submit">
                <Plus size={14} />
                Assign role
              </button>
            </form>
            <form
              className="role-form membership-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveOrganizationMembership();
              }}
            >
              <label>
                Member wallet
                <input
                  value={memberAddress}
                  onChange={(event) => setMemberAddress(event.target.value)}
                  placeholder="G…"
                  required
                />
              </label>
              <label>
                Organization
                <select
                  value={membershipOrganization}
                  onChange={(event) => setMembershipOrganization(event.target.value)}
                  required
                >
                  <option value="" disabled>
                    Choose an organization
                  </option>
                  {authorizedOrganizations.map((organization) => (
                    <option key={organization.walletAddress} value={organization.walletAddress}>
                      {organization.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="button primary"
                type="submit"
                disabled={!authorizedOrganizations.length}
              >
                <Plus size={14} />
                Grant membership
              </button>
            </form>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>WALLET</th>
                    <th>ROLE</th>
                    <th>UPDATED</th>
                    <th>UPDATED BY</th>
                    <th>ACTION</th>
                  </tr>
                </thead>
                <tbody>
                  {roles.map((item) => (
                    <tr key={item.address}>
                      <td>{short(item.address)}</td>
                      <td>{item.role}</td>
                      <td>{item.updatedAt ? new Date(item.updatedAt).toLocaleString() : '—'}</td>
                      <td>{short(item.updatedBy)}</td>
                      <td>
                        <button
                          className="text-button danger-text"
                          onClick={() => void removeRole(item.address)}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="list-pager">
              {rolesHasMore ? (
                <button
                  className="button secondary compact load-more"
                  disabled={rolesLoading}
                  onClick={() => void loadRoles({ append: true })}
                >
                  {rolesLoading ? 'Loading…' : 'Load more'}
                </button>
              ) : (
                roles.length > 0 && <p className="list-end">End of list</p>
              )}
              {error && roles.length > 0 && (
                <button
                  className="button secondary compact pagination-retry"
                  disabled={rolesLoading}
                  onClick={() => void loadRoles({ append: rolesCursor !== null })}
                >
                  Retry
                </button>
              )}
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>ORGANIZATION</th>
                    <th>MEMBER WALLET</th>
                    <th>GRANTED</th>
                    <th>ACTION</th>
                  </tr>
                </thead>
                <tbody>
                  {organizationMemberships.map((membership) => (
                    <tr key={`${membership.organizationWallet}:${membership.memberWallet}`}>
                      <td>{membership.organizationName}</td>
                      <td>{short(membership.memberWallet)}</td>
                      <td>
                        {membership.createdAt
                          ? new Date(membership.createdAt).toLocaleString()
                          : '—'}
                      </td>
                      <td>
                        <button
                          className="text-button danger-text"
                          onClick={() => void removeOrganizationMembership(membership)}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="toolbar">
              <label className="search">
                <Search size={15} />
                <input
                  aria-label="Search audit log"
                  placeholder="Search audit events"
                  value={auditSearch}
                  onChange={(event) => setAuditSearch(event.target.value)}
                />
              </label>
              <select
                aria-label="Filter audit action"
                value={auditAction}
                onChange={(event) => setAuditAction(event.target.value)}
              >
                <option value="all">All actions</option>
                {auditActionOptions.map((action) => (
                  <option key={action}>{action}</option>
                ))}
              </select>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>ACTION</th>
                    <th>SUMMARY</th>
                    <th>WALLET</th>
                    <th>RECORD</th>
                    <th>TIME</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredAudit.map((item) => (
                    <tr key={item.id}>
                      <td>{item.action}</td>
                      <td>{item.summary}</td>
                      <td>{short(item.address)}</td>
                      <td>{item.recordId || '—'}</td>
                      <td>{new Date(item.createdAt).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!filteredAudit.length && !auditLoading && (
              <div className="empty-state">
                <FileClock size={22} />
                <b>No audit events found</b>
                <p>Audit events will appear here as users interact with AidTrace.</p>
              </div>
            )}
            <div className="list-pager">
              {auditHasMore ? (
                <button
                  className="button secondary compact load-more"
                  disabled={auditLoading}
                  onClick={() => void loadAudit({ append: true })}
                >
                  {auditLoading ? 'Loading…' : 'Load more'}
                </button>
              ) : (
                filteredAudit.length > 0 && <p className="list-end">End of list</p>
              )}
              {error && filteredAudit.length > 0 && (
                <button
                  className="button secondary compact pagination-retry"
                  disabled={auditLoading}
                  onClick={() => void loadAudit({ append: auditCursor !== null })}
                >
                  Retry
                </button>
              )}
            </div>
          </section>
        )}

        <section className="how">
          <h2>How verification works</h2>
          <div className="how-grid">
            <article>
              <span className="mark">
                <Wallet size={17} />
              </span>
              <h3>1. Connect safely</h3>
              <p>
                Sign a one-time challenge to prove wallet ownership. No transaction or secret key is
                requested.
              </p>
            </article>
            <article>
              <span className="mark">
                <BadgeCheck size={17} />
              </span>
              <h3>2. Compare evidence</h3>
              <p>
                The backend checks a successful Stellar transaction and compares the recorded
                payment fields.
              </p>
            </article>
            <article>
              <span className="mark">
                <CheckCircle2 size={17} />
              </span>
              <h3>3. Review the limits</h3>
              <p>
                On-chain matching confirms payment data only; it is not proof of identity or
                real-world impact.
              </p>
            </article>
          </div>
        </section>
      </main>
      <footer className="site-foot">
        AidTrace · Public Stellar payment evidence, not proof of impact.
      </footer>

      {showForm && (
        <div
          className="backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="record-form-heading"
          ref={formDialogRef}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              // Stop the mousedown default action from moving the restored focus to <body>.
              event.preventDefault();
              closeForm();
            }
          }}
        >
          <form
            className="form modal-large"
            onSubmit={saveRecord}
            onInvalidCapture={handleRecordFormInvalid}
          >
            <div className="modal-head">
              <div>
                <p className="eyebrow">PUBLISH AID RECORD</p>
                <h2 id="record-form-heading">New disbursement</h2>
                <p className="muted">
                  Beneficiary details, notes and transaction links are pseudonymous on the public
                  ledger by default.
                </p>
              </div>
              <button
                className="icon-button"
                type="button"
                aria-label="Close form"
                disabled={busy}
                onClick={closeForm}
              >
                <X size={17} />
              </button>
            </div>
            <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
              <div className="form-grid">
                <label>
                  Recipient name
                  <input
                    id="record-recipient"
                    ref={(element) => {
                      recordFieldRefs.current.recipient = element;
                    }}
                    value={form.recipient}
                    onChange={(event) => {
                      setForm({ ...form, recipient: event.target.value });
                      clearRecordFieldError('recipient');
                    }}
                    required
                    maxLength={160}
                    data-validation-field="recipient"
                    aria-invalid={recordFieldError?.field === 'recipient' || undefined}
                    aria-describedby={
                      recordFieldError?.field === 'recipient' ? 'record-recipient-error' : undefined
                    }
                  />
                  {recordFieldError?.field === 'recipient' && (
                    <span className="field-error" id="record-recipient-error">
                      {recordFieldError.message}
                    </span>
                  )}
                </label>
                <label>
                  Beneficiary Stellar address
                  <input
                    id="record-recipient-address"
                    ref={(element) => {
                      recordFieldRefs.current.recipientAddress = element;
                    }}
                    value={form.recipientAddress}
                    onChange={(event) => {
                      setForm({ ...form, recipientAddress: event.target.value });
                      clearRecordFieldError('recipientAddress');
                    }}
                    required
                    maxLength={56}
                    placeholder="G…"
                    data-validation-field="recipientAddress"
                    aria-invalid={recordFieldError?.field === 'recipientAddress' || undefined}
                    aria-describedby={
                      recordFieldError?.field === 'recipientAddress'
                        ? 'record-recipient-address-error'
                        : undefined
                    }
                  />
                  {recordFieldError?.field === 'recipientAddress' && (
                    <span className="field-error" id="record-recipient-address-error">
                      {recordFieldError.message}
                    </span>
                  )}
                </label>
                <label>
                  Purpose
                  <input
                    id="record-purpose"
                    ref={(element) => {
                      recordFieldRefs.current.purpose = element;
                    }}
                    value={form.purpose}
                    onChange={(event) => {
                      setForm({ ...form, purpose: event.target.value });
                      clearRecordFieldError('purpose');
                    }}
                    required
                    maxLength={240}
                    data-validation-field="purpose"
                    aria-invalid={recordFieldError?.field === 'purpose' || undefined}
                    aria-describedby={
                      recordFieldError?.field === 'purpose' ? 'record-purpose-error' : undefined
                    }
                  />
                  {recordFieldError?.field === 'purpose' && (
                    <span className="field-error" id="record-purpose-error">
                      {recordFieldError.message}
                    </span>
                  )}
                </label>
                <label>
                  Amount
                  <input
                    id="record-amount"
                    ref={(element) => {
                      recordFieldRefs.current.amount = element;
                    }}
                    type="number"
                    min="0.0000001"
                    step="0.0000001"
                    value={form.amount}
                    onChange={(event) => {
                      setForm({ ...form, amount: event.target.value });
                      clearRecordFieldError('amount');
                    }}
                    required
                    data-validation-field="amount"
                    aria-invalid={recordFieldError?.field === 'amount' || undefined}
                    aria-describedby={
                      recordFieldError?.field === 'amount' ? 'record-amount-error' : undefined
                    }
                  />
                  {recordFieldError?.field === 'amount' && (
                    <span className="field-error" id="record-amount-error">
                      {recordFieldError.message}
                    </span>
                  )}
                </label>
                <label>
                  Asset
                  <select
                    value={form.asset === 'XLM' || form.asset === 'USDC' ? form.asset : 'other'}
                    onChange={(event) => {
                      setForm({
                        ...form,
                        asset: event.target.value === 'other' ? '' : event.target.value,
                        assetIssuer: event.target.value === 'XLM' ? '' : form.assetIssuer,
                      });
                      clearRecordFieldError('assetCode');
                      clearRecordFieldError('assetIssuer');
                    }}
                  >
                    <option value="XLM">XLM</option>
                    <option value="USDC">USDC</option>
                    <option value="other">Other (enter asset code)</option>
                  </select>
                </label>
                {form.asset !== 'XLM' && (
                  <label>
                    Asset code
                    <input
                      id="record-asset-code"
                      ref={(element) => {
                        assetCodeInputRef.current = element;
                        recordFieldRefs.current.assetCode = element;
                      }}
                      value={form.asset === 'USDC' ? 'USDC' : form.asset}
                      onChange={(event) => {
                        setForm({ ...form, asset: event.target.value.toUpperCase() });
                        clearRecordFieldError('assetCode');
                      }}
                      required
                      maxLength={12}
                      data-validation-field="assetCode"
                      aria-invalid={recordFieldError?.field === 'assetCode' || undefined}
                      aria-describedby={
                        recordFieldError?.field === 'assetCode'
                          ? 'record-asset-code-error'
                          : undefined
                      }
                    />
                    {recordFieldError?.field === 'assetCode' && (
                      <span className="field-error" id="record-asset-code-error">
                        {recordFieldError.message}
                      </span>
                    )}
                  </label>
                )}
                {form.asset !== 'XLM' && (
                  <label>
                    Asset issuer
                    <input
                      id="record-asset-issuer"
                      ref={(element) => {
                        recordFieldRefs.current.assetIssuer = element;
                      }}
                      value={form.assetIssuer}
                      onChange={(event) => {
                        setForm({ ...form, assetIssuer: event.target.value });
                        clearRecordFieldError('assetIssuer');
                      }}
                      required
                      placeholder="G…"
                      data-validation-field="assetIssuer"
                      aria-invalid={recordFieldError?.field === 'assetIssuer' || undefined}
                      aria-describedby={
                        recordFieldError?.field === 'assetIssuer'
                          ? 'record-asset-issuer-error'
                          : undefined
                      }
                    />
                    {recordFieldError?.field === 'assetIssuer' && (
                      <span className="field-error" id="record-asset-issuer-error">
                        {recordFieldError.message}
                      </span>
                    )}
                  </label>
                )}
                <label>
                  Network
                  <select
                    value={form.network}
                    onChange={(event) =>
                      setForm({ ...form, network: event.target.value as Network })
                    }
                  >
                    <option value="testnet">Testnet</option>
                    <option value="mainnet">Mainnet</option>
                  </select>
                </label>
                <label>
                  Disbursement date
                  <input
                    id="record-date"
                    ref={(element) => {
                      recordFieldRefs.current.date = element;
                    }}
                    type="date"
                    value={form.date}
                    onChange={(event) => {
                      setForm({ ...form, date: event.target.value });
                      clearRecordFieldError('date');
                    }}
                    required
                    data-validation-field="date"
                    aria-invalid={recordFieldError?.field === 'date' || undefined}
                    aria-describedby={
                      recordFieldError?.field === 'date' ? 'record-date-error' : undefined
                    }
                  />
                  {recordFieldError?.field === 'date' && (
                    <span className="field-error" id="record-date-error">
                      {recordFieldError.message}
                    </span>
                  )}
                </label>
                <label>
                  Stellar transaction hash (optional)
                  <input
                    id="record-tx-hash"
                    ref={(element) => {
                      recordFieldRefs.current.txHash = element;
                    }}
                    value={form.txHash}
                    onChange={(event) => {
                      setForm({ ...form, txHash: event.target.value });
                      clearRecordFieldError('txHash');
                    }}
                    maxLength={64}
                    placeholder="64 hexadecimal characters"
                    aria-invalid={recordFieldError?.field === 'txHash' || undefined}
                    aria-describedby={
                      recordFieldError?.field === 'txHash' ? 'record-tx-hash-error' : undefined
                    }
                  />
                  {recordFieldError?.field === 'txHash' && (
                    <span className="field-error" id="record-tx-hash-error">
                      {recordFieldError.message}
                    </span>
                  )}
                </label>
                <label className="full">
                  Note
                  <textarea
                    value={form.note}
                    onChange={(event) => setForm({ ...form, note: event.target.value })}
                    maxLength={500}
                    rows={3}
                  />
                </label>
                <label className="full">
                  <input
                    type="checkbox"
                    checked={form.recipientConsent}
                    onChange={(event) =>
                      setForm({ ...form, recipientConsent: event.target.checked })
                    }
                  />{' '}
                  I have explicit consent to publish the beneficiary name, wallet address, note and
                  transaction link.
                </label>
              </div>
            </fieldset>
            <p className="form-hint">
              Only a successful payment with a matching organization source, destination, amount and
              asset can be verified on-chain.
            </p>
            <div className="form-actions">
              <button
                className="button secondary"
                type="button"
                disabled={busy}
                onClick={closeForm}
              >
                Cancel
              </button>
              <button className="button primary" disabled={busy} type="submit">
                <Plus size={14} />
                {busy ? 'Saving…' : 'Publish record'}
              </button>
            </div>
          </form>
        </div>
      )}

      {selected && (
        <div
          className="backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              event.preventDefault();
              closeDetail();
            }
          }}
        >
          <section
            className="form detail-modal modal-large"
            role="dialog"
            aria-modal="true"
            aria-labelledby="record-heading"
            ref={detailDialogRef}
            tabIndex={-1}
          >
            <div className="modal-head">
              <div>
                <p className="eyebrow">AID RECORD DETAILS</p>
                <h2 id="record-heading">{selected.recipient}</h2>
                <p className="muted">{selected.purpose}</p>
              </div>
              <button className="icon-button" aria-label="Close details" onClick={closeDetail}>
                <X size={17} />
              </button>
            </div>
            {recordConflictId === selected.id && (
              <div className="record-conflict" role="alert">
                <span>
                  This record was updated elsewhere. Reload the latest version and try again
                </span>
                <button
                  className="button secondary compact"
                  type="button"
                  onClick={() => void reloadConflictRecord(selected.id)}
                >
                  <RefreshCw size={13} />
                  Reload latest
                </button>
              </div>
            )}
            <dl className="detail-list">
              <div>
                <dt>Amount</dt>
                <dd>
                  {formatAmount(selected.amount)} {selected.asset}
                  {selected.assetIssuer ? ` · issuer ${short(selected.assetIssuer)}` : ''}
                </dd>
              </div>
              <div>
                <dt>Beneficiary</dt>
                <dd>{selected.recipientAddress || 'Pseudonymous by default'}</dd>
              </div>
              <div>
                <dt>Organization</dt>
                <dd>{selected.organizationName || selected.organization}</dd>
              </div>
              <div>
                <dt>Network and date</dt>
                <dd>
                  {selected.network} · {selected.date}
                </dd>
              </div>
              <div className="transaction-detail">
                <dt>Transaction</dt>
                <dd className="transaction-value">
                  {selected.txHash && (
                    <span className="transaction-hash-row">
                      <code className="transaction-hash">{selected.txHash}</code>
                      <button
                        className="icon-button copy-transaction"
                        type="button"
                        aria-label="Copy transaction hash"
                        title="Copy transaction hash"
                        onClick={() => void copyTransactionHash(selected.txHash)}
                      >
                        <Copy size={14} />
                      </button>
                    </span>
                  )}
                  {!selected.txHash &&
                    (!selected.recipientConsent && selected.verification
                      ? 'Hidden for beneficiary privacy'
                      : 'No transaction hash supplied')}
                </dd>
              </div>
              <div>
                <dt>Created</dt>
                <dd>
                  {selected.createdAt ? new Date(selected.createdAt).toLocaleString() : '—'} by{' '}
                  {short(selected.createdBy)}
                </dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd className={`status ${selected.status}`}>
                  <i />
                  {labelStatus(selected.status)}
                </dd>
              </div>
              {selected.verification?.reason && (
                <div>
                  <dt>Verification note</dt>
                  <dd>{selected.verification.reason}</dd>
                </div>
              )}
              {selected.verification?.memo && selected.verification.memoType && (
                <div>
                  <dt>Memo</dt>
                  <dd>
                    {selected.verification.memoType}: {selected.verification.memo}
                  </dd>
                </div>
              )}
              {selected.voidReason && (
                <div>
                  <dt>Void reason</dt>
                  <dd>{selected.voidReason}</dd>
                </div>
              )}
            </dl>
            {selectedDifferences.length > 0 && (
              <div className="diff-box">
                <b>Mismatch details</b>
                <ul>
                  {selectedDifferences.map((difference, index) => (
                    <li key={index}>{difference}</li>
                  ))}
                </ul>
                {selectedMismatchDetails.length > 0 && (
                  <div className="mismatch-comparisons">
                    {selectedMismatchDetails.map((detail) => (
                      <div className="mismatch-row" key={detail.field}>
                        <b>{detail.field}</b>
                        <span>
                          <small>Expected</small>
                          {detail.expected}
                        </span>
                        <span>
                          <small>Found</small>
                          {detail.found}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div className="detail-actions">
              {selected.txHash && (
                <a
                  className="explorer-link"
                  href={selected.verification?.link || explorer(selected.network, selected.txHash)}
                  target="_blank"
                  rel="noreferrer"
                >
                  View on Stellar Expert <ExternalLink size={13} />
                </a>
              )}
              <button
                className="button secondary compact"
                onClick={() => void verifyRecord(selected)}
                disabled={!session}
              >
                <RefreshCw size={14} />
                Verify
              </button>
            </div>
            {session &&
              canManageRecords &&
              (session.role === 'admin' || session.activeOrganization === selected.organization) &&
              !selected.voidedAt && (
                <form className="inline-edit" onSubmit={editRecord}>
                  <h3>Edit record</h3>
                  <label>
                    Recipient
                    <input
                      value={selected.recipient}
                      onChange={(event) =>
                        setSelected({ ...selected, recipient: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    Purpose
                    <input
                      value={selected.purpose}
                      onChange={(event) =>
                        setSelected({ ...selected, purpose: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    Amount
                    <input
                      type="number"
                      step="0.0000001"
                      value={selected.amount}
                      onChange={(event) => setSelected({ ...selected, amount: event.target.value })}
                    />
                  </label>
                  <label>
                    Transaction hash
                    <input
                      value={selected.txHash}
                      onChange={(event) => setSelected({ ...selected, txHash: event.target.value })}
                    />
                  </label>
                  <label className="full">
                    <input
                      type="checkbox"
                      checked={selected.recipientConsent === true}
                      onChange={(event) =>
                        setSelected({ ...selected, recipientConsent: event.target.checked })
                      }
                    />{' '}
                    I have explicit consent to publish beneficiary details and transaction link.
                  </label>
                  <button className="button primary compact" type="submit">
                    Save changes
                  </button>
                </form>
              )}
            {canVoidSelected && !selected.voidedAt && (
              <form
                className="void-box"
                onSubmit={(event) => {
                  event.preventDefault();
                  void voidRecord(selected);
                }}
              >
                <label>
                  Reason for voiding
                  <textarea
                    id="void-reason"
                    ref={voidReasonInputRef}
                    value={voidReason}
                    onChange={(event) => {
                      setVoidReason(event.target.value);
                      setVoidReasonError('');
                    }}
                    onInvalid={(event) => {
                      event.preventDefault();
                      setError('');
                      setVoidReasonError(
                        'Provide a reason of at least five characters before voiding this record.',
                      );
                      event.currentTarget.focus();
                    }}
                    required
                    minLength={5}
                    maxLength={500}
                    rows={2}
                    aria-invalid={voidReasonError ? true : undefined}
                    aria-describedby={voidReasonError ? 'void-reason-error' : undefined}
                  />
                  {voidReasonError && (
                    <span className="field-error" id="void-reason-error">
                      {voidReasonError}
                    </span>
                  )}
                </label>
                <button className="button danger compact" type="submit">
                  Confirm void
                </button>
              </form>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
