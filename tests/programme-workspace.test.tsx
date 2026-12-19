import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProgrammeWorkspace, type Programme } from '../src/programmes/ProgrammeWorkspace.js';

const programmes: Programme[] = [
  {
    id: 'prog-1',
    organizationWallet: 'GOrgOne123456789012345678901234567',
    name: 'Emergency Relief 2026',
    startDate: '2026-01-01T00:00:00Z',
    endDate: '2026-12-31T00:00:00Z',
    committedAmount: 10_000,
    approvedAmount: 8_000,
    allocatedAmount: 5_000,
    disbursedAmount: 2_000,
    version: 1,
    createdBy: 'GAdmin123456789012345678901234567',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: undefined,
  },
  {
    id: 'prog-2',
    organizationWallet: 'GOrgTwo123456789012345678901234567',
    name: 'Rural Health 2026',
    startDate: '2026-02-01T00:00:00Z',
    endDate: '2026-11-30T00:00:00Z',
    committedAmount: 5_000,
    approvedAmount: 4_000,
    allocatedAmount: 3_000,
    disbursedAmount: 1_000,
    version: 2,
    createdBy: 'GAdmin123456789012345678901234567',
    createdAt: '2026-02-01T00:00:00Z',
    updatedAt: '2026-06-01T00:00:00Z',
  },
];

describe('ProgrammeWorkspace', () => {
  it('renders programme names and four separate funding stages', () => {
    const element = ProgrammeWorkspace({
      programmes,
      loading: false,
      error: '',
    });
    const markup = renderToStaticMarkup(element);

    expect(markup).toContain('Emergency Relief 2026');
    expect(markup).toContain('Rural Health 2026');
    expect(markup).toContain('Committed');
    expect(markup).toContain('Approved');
    expect(markup).toContain('Allocated');
    expect(markup).toContain('Disbursed');
    expect(markup).toContain('10,000');
    expect(markup).toContain('8,000');
    expect(markup).toContain('5,000');
    expect(markup).toContain('2,000');
  });

  it('keeps funding stages separate from delivery/undisbursed', () => {
    const element = ProgrammeWorkspace({
      programmes,
      loading: false,
      error: '',
    });
    const markup = renderToStaticMarkup(element);

    expect(markup).toContain('Undisbursed');
    expect(markup).toContain('8,000');
    expect(markup).toContain('4,000');
  });

  it('shows programme dates', () => {
    const element = ProgrammeWorkspace({
      programmes,
      loading: false,
      error: '',
    });
    const markup = renderToStaticMarkup(element);

    expect(markup).toContain('2026-01-01');
    expect(markup).toContain('2026-12-31');
    expect(markup).toContain('2026-02-01');
    expect(markup).toContain('2026-11-30');
  });

  it('shows version on each programme card', () => {
    const element = ProgrammeWorkspace({
      programmes,
      loading: false,
      error: '',
    });
    const markup = renderToStaticMarkup(element);

    expect(markup).toContain('v1');
    expect(markup).toContain('v2');
  });

  it('shows loading state', () => {
    const element = ProgrammeWorkspace({
      programmes: [],
      loading: true,
      error: '',
    });
    const markup = renderToStaticMarkup(element);

    expect(markup).toContain('programme-workspace-loading');
  });

  it('shows empty state when no programmes', () => {
    const element = ProgrammeWorkspace({
      programmes: [],
      loading: false,
      error: '',
    });
    const markup = renderToStaticMarkup(element);

    expect(markup).toContain('No programmes');
    expect(markup).toContain(
      'No funding programmes are available for the active organization.',
    );
  });

  it('shows error state with retry button', () => {
    const element = ProgrammeWorkspace({
      programmes: [],
      loading: false,
      error: 'Failed to load programmes.',
    });
    const markup = renderToStaticMarkup(element);

    expect(markup).toContain('Failed to load programmes.');
    expect(markup).toContain('Retry');
    expect(markup).toContain('role="alert"');
  });

  it('does not render programme content in error state', () => {
    const element = ProgrammeWorkspace({
      programmes,
      loading: false,
      error: 'Something went wrong.',
    });
    const markup = renderToStaticMarkup(element);

    expect(markup).not.toContain('Emergency Relief 2026');
    expect(markup).not.toContain('Committed');
  });
});
