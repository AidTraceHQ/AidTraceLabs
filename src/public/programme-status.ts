/**
 * programme-status.ts
 *
 * Pure utility functions for public programme record status values.
 * Kept in a separate module so they can be imported by both
 * ProgrammePage.tsx (UI) and the backend/node test environment without
 * requiring JSX compilation.
 */

export type RecordStatus =
  | 'verified'
  | 'mismatch'
  | 'not-found'
  | 'failed'
  | 'reversed'
  | 'duplicate'
  | 'manual-review'
  | 'unverified'
  | 'pending'
  | 'voided';

/** Human-readable label for every status value. Never empty. */
export function statusLabel(status: RecordStatus): string {
  const labels: Record<RecordStatus, string> = {
    verified: 'Verified on-chain',
    mismatch: 'Field mismatch',
    'not-found': 'Not found on-chain',
    failed: 'Transaction failed',
    reversed: 'Payment reversed',
    duplicate: 'Duplicate payment reference',
    'manual-review': 'Manual review required',
    unverified: 'Unverified',
    pending: 'Verification pending',
    voided: 'Voided',
  };
  return labels[status] ?? 'Unknown';
}

/**
 * Monospace symbol for the status.
 * Combined with statusLabel(), this ensures statuses are never conveyed
 * by colour alone — the symbol and text remain readable without CSS.
 */
export function statusSymbol(status: RecordStatus): string {
  const symbols: Record<RecordStatus, string> = {
    verified: '✓',
    mismatch: '≠',
    'not-found': '✗',
    failed: 'F',
    reversed: 'R',
    duplicate: 'D',
    'manual-review': '!',
    unverified: '?',
    pending: '⋯',
    voided: '∅',
  };
  return symbols[status] ?? '?';
}
