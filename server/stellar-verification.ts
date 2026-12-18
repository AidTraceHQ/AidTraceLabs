import { URL } from 'node:url';

export type Network = 'testnet' | 'mainnet';
export type AidPayment = {
  network: Network;
  txHash: string;
  organizationWallet: string;
  recipientWallet: string;
  amountStroops: string;
  assetCode: string;
  assetIssuer: string | null;
};

export type Verification = {
  status: 'verified' | 'mismatch' | 'not-found' | 'unverified' | 'pending' | 'duplicate';
  checkedAt: string;
  // Network and transaction reference the result was checked against. Absent on results
  // stored before they were persisted.
  network?: Network;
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
  memoType?: MemoType;
};

type MemoType = 'text' | 'id' | 'hash' | 'return';

type HorizonTransaction = {
  successful?: boolean;
  ledger?: number;
  created_at?: string;
  source_account?: string;
  memo_type?: string;
  memo?: string;
};

type HorizonOperation = Record<string, unknown> & { paging_token?: string };

const operationPageSize = 200;
const operationPageLimit = 20;
// A 200-operation page is far smaller than this; the bound stops a misconfigured or
// compromised Horizon endpoint from forcing an unbounded buffer before parsing.
export const HORIZON_MAX_RESPONSE_BYTES = 1024 * 1024;
const amountPattern = /^(\d+)(?:\.(\d{1,7}))?$/;
const memoTypes: ReadonlySet<string> = new Set<MemoType>(['text', 'id', 'hash', 'return']);
// Stellar memos are at most 28 bytes (text) or 32 bytes base64-encoded (hash/return);
// this bound only guards storage against an unexpected Horizon response.
const memoMaxLength = 128;

function horizonUrl(network: Network): URL {
  const configured =
    network === 'mainnet'
      ? process.env.HORIZON_MAINNET_URL || 'https://horizon.stellar.org'
      : process.env.HORIZON_TESTNET_URL || 'https://horizon-testnet.stellar.org';
  const url = new URL(configured);
  if (
    (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Configured Horizon URL must be a trusted HTTP(S) base URL.');
  }
  return new URL(url.toString().replace(/\/+$/, '') + '/');
}

function toStroops(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = amountPattern.exec(value);
  if (!match) return null;
  try {
    return (
      BigInt(match[1]) * 10_000_000n +
      BigInt((match[2] || '').padEnd(7, '0') || '0')
    ).toString();
  } catch {
    return null;
  }
}

function amountFromStroops(value: string): string {
  const stroops = BigInt(value);
  const whole = (stroops / 10_000_000n).toString();
  const fraction = (stroops % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return fraction ? whole + '.' + fraction : whole;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function operationDestination(operation: HorizonOperation): string {
  const type = text(operation.type);
  return (
    text(operation.to) ||
    text(operation.destination) ||
    (type === 'create_account' ? text(operation.account) : '')
  );
}

function operationAsset(operation: HorizonOperation): { code: string; issuer: string } {
  const type = text(operation.type);
  const assetType =
    type === 'path_payment_strict_send'
      ? text(operation.destination_asset_type)
      : text(operation.asset_type);
  if (assetType === 'native' || type === 'create_account') return { code: 'XLM', issuer: '' };
  return {
    code:
      type === 'path_payment_strict_send'
        ? text(operation.destination_asset_code).toUpperCase()
        : text(operation.asset_code).toUpperCase(),
    issuer:
      type === 'path_payment_strict_send'
        ? text(operation.destination_asset_issuer)
        : text(operation.asset_issuer),
  };
}

function operationAmount(operation: HorizonOperation): string {
  return text(operation.type) === 'create_account'
    ? text(operation.starting_balance)
    : text(operation.type) === 'path_payment_strict_send'
      ? text(operation.destination_amount)
      : text(operation.amount);
}

function operationSource(operation: HorizonOperation, transaction: HorizonTransaction): string {
  return (
    text(operation.from) ||
    text(operation.funder) ||
    text(operation.source_account) ||
    text(transaction.source_account)
  );
}

// Reads at most HORIZON_MAX_RESPONSE_BYTES, cancelling the stream as soon as the bound is
// exceeded, so an oversized body is never fully buffered or parsed.
async function readBoundedBody(response: Response): Promise<string | null> {
  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text) > HORIZON_MAX_RESPONSE_BYTES ? null : text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > HORIZON_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function getJson<T>(
  url: URL,
  signal?: AbortSignal,
): Promise<{ response: Response; data?: T }> {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      : AbortSignal.timeout(10_000),
  });
  if (!response.ok) return { response };
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > HORIZON_MAX_RESPONSE_BYTES) {
    return { response };
  }
  try {
    const text = await readBoundedBody(response);
    if (text === null) return { response };
    return { response, data: JSON.parse(text) as T };
  } catch {
    return { response };
  }
}

function isMemoType(value: unknown): value is MemoType {
  return typeof value === 'string' && memoTypes.has(value);
}

/**
 * Capture-only: the memo is reported as on-chain evidence and never affects matching.
 * `none`, unknown types, and missing/non-string/empty values yield no memo fields.
 * An id memo is a uint64, so it stays a string (Number loses precision past 2^53);
 * hash/return memos keep Horizon's base64 encoding. NUL characters are removed because
 * PostgreSQL TEXT cannot store them and the insert would otherwise fail the verification.
 */
function transactionMemo(transaction: HorizonTransaction): Pick<Verification, 'memo' | 'memoType'> {
  const { memo_type: memoType } = transaction;
  if (!isMemoType(memoType) || typeof transaction.memo !== 'string') return {};
  const memo = transaction.memo.replaceAll('\u0000', '').slice(0, memoMaxLength);
  return memo ? { memo, memoType } : {};
}

function explorerLink(network: Network, txHash: string): string {
  return (
    (network === 'mainnet'
      ? 'https://stellar.expert/explorer/public/tx/'
      : 'https://stellar.expert/explorer/testnet/tx/') + encodeURIComponent(txHash)
  );
}

const networks: ReadonlySet<string> = new Set<Network>(['testnet', 'mainnet']);
const transactionHashPattern = /^[0-9a-f]{64}$/i;

export function isNetwork(value: unknown): value is Network {
  return typeof value === 'string' && networks.has(value);
}

/** Returns why the payment cannot be checked at all, or null when it is complete. */
function incompletePaymentReason(record: AidPayment): string | null {
  if (!isNetwork(record.network)) return 'The selected network is not supported.';
  if (!transactionHashPattern.test(record.txHash)) {
    return 'The transaction reference is not a 64-character hexadecimal hash.';
  }
  if (!record.organizationWallet) return 'The organization wallet is missing.';
  if (!record.recipientWallet) return 'The recipient wallet is missing.';
  if (!/^[1-9]\d*$/.test(record.amountStroops ?? '')) {
    return 'The recorded amount is missing or not a positive amount.';
  }
  if (!record.assetCode) return 'The recorded asset is missing.';
  return null;
}

/**
 * Answers whether another active (non-voided) record already claims this transaction reference
 * on this network. It returns only a boolean, so no other record, and no other tenant's data,
 * ever reaches the verifier or its result.
 */
export type ReferenceClaimCheck = (reference: {
  network: Network;
  txHash: string;
}) => Promise<boolean>;

export type CheckOptions = {
  signal?: AbortSignal;
  /** Required so that no caller can verify a payment without the duplicate-reference guard. */
  isReferenceClaimedElsewhere: ReferenceClaimCheck;
};

export const DUPLICATE_REFERENCE_REASON =
  'This transaction reference is already recorded for another payment on the selected network.';

/**
 * Checks a payment and stamps the result with the network and transaction reference it was
 * checked against, so every stored result is self-describing.
 */
export async function checkTransaction(
  record: AidPayment,
  options: CheckOptions,
): Promise<Verification> {
  const result = await runCheck(record, options);
  if (isNetwork(record.network)) result.network = record.network;
  if (record.txHash) result.reference = record.txHash;
  return result;
}

async function runCheck(record: AidPayment, options: CheckOptions): Promise<Verification> {
  const checkedAt = new Date().toISOString();
  if (!record.txHash) {
    return {
      status: 'unverified',
      checkedAt,
      differences: [],
      reason: 'No transaction hash was supplied.',
    };
  }
  const incomplete = incompletePaymentReason(record);
  if (incomplete) {
    return { status: 'unverified', checkedAt, differences: [], reason: incomplete };
  }
  // One transaction is one payment: a reference another active record already claims on this
  // network is reported as a duplicate and never reaches Horizon, so it cannot become verified.
  // The lookup failing is not evidence of uniqueness, so it fails closed as pending.
  let claimedElsewhere: unknown;
  try {
    claimedElsewhere = await options.isReferenceClaimedElsewhere({
      network: record.network,
      txHash: record.txHash.toLowerCase(),
    });
  } catch {
    claimedElsewhere = undefined;
  }
  if (claimedElsewhere !== true && claimedElsewhere !== false) {
    return {
      status: 'pending',
      checkedAt,
      differences: [],
      reason: 'Could not confirm that the transaction reference is unique. Retry verification.',
    };
  }
  if (claimedElsewhere) {
    return {
      status: 'duplicate',
      checkedAt,
      differences: [DUPLICATE_REFERENCE_REASON],
      reason: DUPLICATE_REFERENCE_REASON,
    };
  }
  let base: URL;
  try {
    base = horizonUrl(record.network);
  } catch {
    return {
      status: 'pending',
      checkedAt,
      differences: [],
      reason: 'Horizon is not configured correctly.',
    };
  }

  const transactionUrl = new URL('transactions/' + encodeURIComponent(record.txHash), base);
  let transactionResponse: Response;
  let transaction: HorizonTransaction | undefined;
  try {
    const result = await getJson<HorizonTransaction>(transactionUrl, options.signal);
    transactionResponse = result.response;
    transaction = result.data;
  } catch {
    return {
      status: 'pending',
      checkedAt,
      differences: [],
      reason: 'Horizon is unavailable. Retry verification.',
    };
  }
  if (transactionResponse.status === 404) {
    return {
      status: 'not-found',
      checkedAt,
      differences: [],
      reason: 'Hash was not found on the selected network.',
    };
  }
  if (!transactionResponse.ok || !transaction) {
    return {
      status: 'pending',
      checkedAt,
      differences: [],
      reason: 'Horizon returned an unreadable or unsuccessful transaction response. Retry later.',
    };
  }

  const link = explorerLink(record.network, record.txHash);
  if (transaction.successful === false) {
    return {
      status: 'mismatch',
      checkedAt,
      differences: ['Transaction is marked unsuccessful on Stellar.'],
      ledger: transaction.ledger,
      createdAt: transaction.created_at,
      sourceAccount: transaction.source_account,
      link,
      ...transactionMemo(transaction),
    };
  }
  if (transaction.successful !== true) {
    return {
      status: 'pending',
      checkedAt,
      differences: [],
      reason: 'Horizon did not confirm transaction success.',
    };
  }

  const operations: HorizonOperation[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < operationPageLimit; page += 1) {
    const operationsUrl = new URL(
      'transactions/' + encodeURIComponent(record.txHash) + '/operations',
      base,
    );
    operationsUrl.searchParams.set('limit', String(operationPageSize));
    operationsUrl.searchParams.set('order', 'asc');
    if (cursor) operationsUrl.searchParams.set('cursor', cursor);

    let response: Response;
    let pageRecords: HorizonOperation[] | undefined;
    try {
      const result = await getJson<{ _embedded?: { records?: HorizonOperation[] } }>(
        operationsUrl,
        options.signal,
      );
      response = result.response;
      pageRecords = result.data?._embedded?.records;
    } catch {
      return {
        status: 'pending',
        checkedAt,
        differences: [],
        reason: 'Horizon operations endpoint is unavailable.',
      };
    }
    if (!response.ok || !Array.isArray(pageRecords)) {
      return {
        status: 'pending',
        checkedAt,
        differences: [],
        reason: 'Could not read transaction operations from Horizon.',
      };
    }
    operations.push(...pageRecords);
    if (pageRecords.length < operationPageSize) break;
    cursor = pageRecords[pageRecords.length - 1]?.paging_token;
    if (!cursor) {
      return {
        status: 'pending',
        checkedAt,
        differences: [],
        reason: 'Horizon operation pagination was incomplete.',
      };
    }
    if (page === operationPageLimit - 1) {
      return {
        status: 'pending',
        checkedAt,
        differences: [],
        reason: 'Transaction has more operations than the verification limit.',
      };
    }
  }

  const payments = operations.filter((operation) =>
    [
      'payment',
      'create_account',
      'path_payment_strict_receive',
      'path_payment_strict_send',
    ].includes(text(operation.type)),
  );
  const expectedAmount = record.amountStroops;
  const expectedAsset = record.assetCode.toUpperCase();
  const hasExpectedIssuer = expectedAsset === 'XLM' || !!record.assetIssuer;
  const differences: string[] = [];
  let destinationMatch = false;
  let amountMatch = false;
  let assetMatch = false;
  let issuerMatch = false;
  let sourceMatch = false;
  let bestCandidate:
    | {
        score: number;
        sourceAccount: string;
        destination: string;
        amount: string;
        assetCode: string;
        assetIssuer: string;
      }
    | undefined;

  for (const operation of payments) {
    const destination = operationDestination(operation);
    const rawAmount = operationAmount(operation);
    const amount = toStroops(rawAmount);
    const asset = operationAsset(operation);
    const source = operationSource(operation, transaction);
    const matchesDestination = destination === record.recipientWallet;
    const matchesAmount = amount === expectedAmount;
    const matchesAsset = asset.code === expectedAsset;
    const matchesIssuer = expectedAsset === 'XLM' || asset.issuer === record.assetIssuer;
    const matchesSource = source === record.organizationWallet;

    destinationMatch ||= matchesDestination;
    amountMatch ||= matchesAmount;
    assetMatch ||= matchesAsset;
    issuerMatch ||= matchesIssuer;
    sourceMatch ||= matchesSource;

    const score =
      Number(matchesDestination) +
      Number(matchesAmount) +
      Number(matchesAsset) +
      Number(matchesIssuer) +
      Number(matchesSource);
    if (!bestCandidate || score > bestCandidate.score) {
      bestCandidate = {
        score,
        sourceAccount: source,
        destination,
        amount: amount ? amountFromStroops(amount) : rawAmount,
        assetCode: asset.code,
        assetIssuer: asset.issuer,
      };
    }

    if (matchesDestination && matchesAmount && matchesAsset && matchesIssuer && matchesSource) {
      return {
        status: 'verified',
        checkedAt,
        differences: [],
        ledger: transaction.ledger,
        createdAt: transaction.created_at,
        sourceAccount: source,
        destination,
        amount: amountFromStroops(expectedAmount),
        asset: asset.code,
        assetIssuer: asset.issuer || undefined,
        link,
        ...transactionMemo(transaction),
      };
    }
  }

  if (!payments.length) differences.push('No payment operation was found in this transaction.');
  else {
    if (!destinationMatch) differences.push('Destination differs from the recorded beneficiary.');
    if (!amountMatch) differences.push('Amount differs from the recorded amount.');
    if (!assetMatch) differences.push('Asset differs from the recorded asset.');
    else if (!issuerMatch) differences.push('Asset issuer differs from the recorded issuer.');
    if (!sourceMatch) differences.push('Payment source differs from the organization wallet.');
    if (!differences.length)
      differences.push('No single payment operation matches all recorded fields.');
  }
  if (!hasExpectedIssuer) differences.push('A non-native recorded asset requires an issuer.');
  return {
    status: 'mismatch',
    checkedAt,
    differences,
    ledger: transaction.ledger,
    createdAt: transaction.created_at,
    sourceAccount: bestCandidate?.sourceAccount || transaction.source_account,
    destination: bestCandidate?.destination || undefined,
    amount: bestCandidate?.amount || undefined,
    asset: bestCandidate?.assetCode || undefined,
    assetIssuer: bestCandidate?.assetIssuer || undefined,
    link,
    ...transactionMemo(transaction),
  };
}
