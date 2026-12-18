import { Children, isValidElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ApiTimeoutError } from '../src/api.js';
import {
  ReconciliationPanel,
  fetchBatchReconciliation,
  isBatchReconciliation,
  reconciliationAnnouncement,
  runReconciliationLoad,
  type BatchReconciliation,
  type ReconciliationState,
  type ReconciliationTotal,
} from '../src/disbursements/ReconciliationPanel.js';

const issuerOne = 'GAISSUERONEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const issuerTwo = 'GBISSUERTWOBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

function total(recordCount: number, amountStroops: string): ReconciliationTotal {
  const padded = amountStroops.padStart(8, '0');
  const whole = padded.slice(0, -7).replace(/^0+(?=\d)/, '');
  const fraction = padded.slice(-7).replace(/0+$/, '');
  return { recordCount, amountStroops, amount: fraction ? whole + '.' + fraction : whole };
}

const zero = total(0, '0');
const noUnresolved = {
  mismatch: zero,
  'not-found': zero,
  unverified: zero,
  pending: zero,
  duplicate: zero,
};

// Mixed statuses across three assets, including one code from two issuers and a sum above 2^53.
const mixed: BatchReconciliation = {
  batch: { id: 'batch-2026-12', network: 'testnet', state: 'open' },
  scope: { asset: null, assetIssuer: null },
  basis: 'payment-verification',
  deliveryReported: false,
  assets: [
    {
      assetCode: 'USDC',
      assetIssuer: issuerOne,
      recorded: total(3, '18446744073719551614'),
      verified: total(2, '18446744073709551614'),
      unresolved: {
        ...total(1, '10000000'),
        byStatus: { ...noUnresolved, mismatch: total(1, '10000000') },
      },
      voided: zero,
    },
    {
      assetCode: 'USDC',
      assetIssuer: issuerTwo,
      recorded: total(1, '30000000'),
      verified: zero,
      unresolved: {
        ...total(1, '30000000'),
        byStatus: { ...noUnresolved, duplicate: total(1, '30000000') },
      },
      voided: zero,
    },
    {
      assetCode: 'XLM',
      assetIssuer: null,
      recorded: total(4, '130000001'),
      verified: total(2, '100000001'),
      unresolved: {
        ...total(2, '30000000'),
        byStatus: {
          ...noUnresolved,
          pending: total(1, '25000000'),
          unverified: total(1, '5000000'),
        },
      },
      voided: total(1, '40000000'),
    },
  ],
};

function render(state: ReconciliationState, batchId = 'batch-2026-12') {
  return renderToStaticMarkup(
    <ReconciliationPanel
      batchId={batchId}
      state={state}
      onBatchIdChange={vi.fn()}
      onLoad={vi.fn()}
    />,
  );
}

/** Text of each table row as "measure | records | amount", per asset article. */
function tables(markup: string): string[][] {
  return markup
    .split('<article')
    .slice(1)
    .map((article) =>
      [...article.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].slice(1).map((row) =>
        [...row[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)]
          .map((cell) =>
            cell[1]
              .replace(/<span aria-hidden="true">[^<]*<\/span>/g, '')
              .replace(/<[^>]+>/g, '')
              .trim(),
          )
          .join(' | '),
      ),
    );
}

function findAll(node: ReactNode, predicate: (element: ReactElement) => boolean): ReactElement[] {
  const found: ReactElement[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement(child)) return;
    if (predicate(child)) found.push(child);
    found.push(...findAll((child.props as { children?: ReactNode }).children, predicate));
  });
  return found;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ReconciliationPanel with mixed statuses', () => {
  const markup = render({ status: 'ready', batchId: 'batch-2026-12', summary: mixed });

  it('shows recorded, verified and unresolved amounts as separate rows per asset', () => {
    expect(tables(markup)).toEqual([
      [
        'Recorded | 3 records | 1,844,674,407,371.9551614',
        'Verified on-chain | 2 records | 1,844,674,407,370.9551614',
        'Unresolved | 1 record | 1',
        'Field mismatch | 1 record | 1',
        'Voided, not in recorded | 0 records | 0',
      ],
      [
        'Recorded | 1 record | 3',
        'Verified on-chain | 0 records | 0',
        'Unresolved | 1 record | 3',
        'Duplicate payment reference | 1 record | 3',
        'Voided, not in recorded | 0 records | 0',
      ],
      [
        'Recorded | 4 records | 13.0000001',
        'Verified on-chain | 2 records | 10.0000001',
        'Unresolved | 2 records | 3',
        'Unverified | 1 record | 0.5',
        'Verification pending | 1 record | 2.5',
        'Voided, not in recorded | 1 record | 4',
      ],
    ]);
  });

  it('flags assets that need review in text, not colour alone', () => {
    expect(markup).toContain('1 of 3 need review');
    expect(markup).toContain('1 of 1 need review');
    expect(markup).toContain('2 of 4 need review');
    expect(markup).toContain('class="is-unresolved needs-review"');
  });

  it('labels each asset and keeps same-code issuers apart', () => {
    expect(markup).toContain(`title="${issuerOne}"`);
    expect(markup).toContain(`title="${issuerTwo}"`);
    expect(markup).toContain('<span class="sr-only">issued by </span>GAIS…AAAA');
    expect(markup).toContain('Amount (XLM)');
    expect(markup.match(/<caption class="sr-only">/g)).toHaveLength(3);
    expect(markup.match(/<th scope="row">/g)?.length).toBeGreaterThan(0);
  });

  it('shows batch context and the delivery disclaimer', () => {
    expect(markup).toContain('<dd>batch-2026-12</dd>');
    expect(markup).toContain('<dd>Testnet</dd>');
    expect(markup).toContain('<dd>open</dd>');
    expect(markup).toContain('it is not proof of delivery, and AidTrace does not count deliveries');
  });

  it('infers no delivery count from payment totals', () => {
    // No table cell, heading or status badge reports deliveries.
    expect(markup).not.toMatch(/<(th|td|h3|dt|dd)[^>]*>[^<]*deliver/i);
    expect(markup).not.toMatch(/\d[\d,.]*\s*(records?\s+)?deliver/i);
    for (const row of tables(markup).flat()) expect(row).not.toMatch(/deliver/i);
  });
});

describe('ReconciliationPanel states', () => {
  it('idle: invites a batch ID and keeps an empty live region ready', () => {
    const markup = render({ status: 'idle' }, '');
    expect(markup).toContain('Choose a batch');
    expect(markup).toContain('<label for="reconciliation-batch-id">Batch ID</label>');
    expect(markup).toContain('aria-describedby="reconciliation-batch-hint"');
    expect(markup).toContain('<p class="sr-only" role="status" aria-live="polite"></p>');
  });

  it('loading: announces politely, marks the region busy and disables submit', () => {
    const markup = render({ status: 'loading', batchId: 'batch-2026-12' });
    expect(markup).toContain(
      '<p class="sr-only" role="status" aria-live="polite">Loading reconciliation for batch batch-2026-12.</p>',
    );
    expect(markup).toContain('aria-busy="true"');
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Loading…<\/button>/);
    expect(markup).toContain('class="reconciliation-spinner" aria-hidden="true"');
  });

  it('empty: says the batch has no linked records and announces it', () => {
    const markup = render({
      status: 'ready',
      batchId: 'batch-empty',
      summary: { ...mixed, batch: { ...mixed.batch, id: 'batch-empty' }, assets: [] },
    });
    expect(markup).toContain('No linked records');
    expect(markup).toContain('Batch batch-empty has no linked records.');
    expect(markup).not.toContain('<table');
    expect(markup).toContain('aria-busy="false"');
  });

  it('error: uses an alert, marks the input invalid and offers a retry', () => {
    const markup = render({
      status: 'error',
      batchId: 'batch-2026-12',
      message: 'No batch with that ID is available to your organization.',
    });
    expect(markup).toMatch(
      /<div class="reconciliation-error" role="alert"><p>No batch with that ID is available to your organization\.<\/p><button[^>]*>Try again<\/button>/,
    );
    expect(markup).toContain('aria-invalid="true"');
  });

  it('error for an invalid batch ID offers no retry', () => {
    const markup = render({ status: 'error', batchId: 'bad id!', message: 'Enter a batch ID.' });
    expect(markup).toContain('role="alert"');
    expect(markup).not.toContain('Try again');
  });

  it('retry and submit both load the batch', () => {
    const onLoad = vi.fn();
    const errorElement = ReconciliationPanel({
      batchId: 'typed-id',
      state: { status: 'error', batchId: 'batch-2026-12', message: 'Failed.' },
      onBatchIdChange: vi.fn(),
      onLoad,
    });
    const [retry] = findAll(
      errorElement,
      (element) =>
        element.type === 'button' && (element.props as { type?: string }).type === 'button',
    );
    (retry.props as { onClick: () => void }).onClick();
    expect(onLoad).toHaveBeenLastCalledWith('batch-2026-12');

    const [form] = findAll(errorElement, (element) => element.type === 'form');
    const preventDefault = vi.fn();
    (form.props as { onSubmit: (event: FormEvent<HTMLFormElement>) => void }).onSubmit({
      preventDefault,
    } as unknown as FormEvent<HTMLFormElement>);
    expect(preventDefault).toHaveBeenCalled();
    expect(onLoad).toHaveBeenLastCalledWith('typed-id');
  });

  it('announces the number of assets once loaded', () => {
    expect(reconciliationAnnouncement({ status: 'ready', batchId: 'b', summary: mixed })).toBe(
      'Reconciliation loaded for batch b: 3 assets.',
    );
    expect(reconciliationAnnouncement({ status: 'error', batchId: 'b', message: 'x' })).toBe('');
  });
});

describe('runReconciliationLoad', () => {
  it('moves from loading to ready with the trimmed batch ID', async () => {
    const states: ReconciliationState[] = [];
    const fetcher = vi.fn(async () => mixed);
    await runReconciliationLoad('  batch-2026-12 ', fetcher, (state) => states.push(state));
    expect(fetcher).toHaveBeenCalledWith('batch-2026-12');
    expect(states.map((state) => state.status)).toEqual(['loading', 'ready']);
  });

  it('rejects an invalid batch ID without a request', async () => {
    const states: ReconciliationState[] = [];
    const fetcher = vi.fn(async () => mixed);
    await runReconciliationLoad('bad id!', fetcher, (state) => states.push(state));
    expect(fetcher).not.toHaveBeenCalled();
    expect(states).toEqual([
      expect.objectContaining({ status: 'error', message: expect.stringMatching(/64 letters/) }),
    ]);
  });

  it.each([
    [
      new ApiError('GET', '/api/batches/x/reconciliation', 404, 'Batch not found.'),
      /No batch with that ID/,
    ],
    [new ApiError('GET', '/api/batches/x/reconciliation', 401, 'expired'), /session has expired/],
    [new ApiTimeoutError('GET', '/api/batches/x/reconciliation', 15000), /took too long/],
    [new Error('network down'), /could not be loaded/],
  ])('maps %s to an actionable message', async (failure, message) => {
    const states: ReconciliationState[] = [];
    await runReconciliationLoad(
      'batch-1',
      async () => {
        throw failure;
      },
      (state) => states.push(state),
    );
    const last = states.at(-1)!;
    expect(last.status).toBe('error');
    expect(last.status === 'error' && last.message).toMatch(message);
  });
});

describe('fetchBatchReconciliation', () => {
  function stubResponse(body: unknown, status = 200) {
    vi.stubGlobal('window', { location: { origin: 'http://localhost:5173' } });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('reads the batch summary route with an encoded ID', async () => {
    const fetchMock = stubResponse(mixed);
    await expect(fetchBatchReconciliation('batch-2026-12')).resolves.toEqual(mixed);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toMatch(/\/api\/batches\/batch-2026-12\/reconciliation$/);
    expect(init.method).toBe('GET');
  });

  it.each([
    ['a delivery figure', { ...mixed, deliveryReported: true }],
    ['another basis', { ...mixed, basis: 'delivery' }],
    [
      'a float amount',
      {
        ...mixed,
        assets: [
          { ...mixed.assets[2], recorded: { recordCount: 4, amountStroops: 13.5, amount: '13.5' } },
        ],
      },
    ],
    [
      'a missing status breakdown',
      { ...mixed, assets: [{ ...mixed.assets[2], unresolved: total(2, '30000000') }] },
    ],
  ])('rejects a summary with %s', async (_label, body) => {
    expect(isBatchReconciliation(body)).toBe(false);
    stubResponse(body);
    await expect(fetchBatchReconciliation('batch-2026-12')).rejects.toThrow(/expected format/);
  });
});
