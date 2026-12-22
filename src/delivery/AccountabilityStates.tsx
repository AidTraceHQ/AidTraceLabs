import type { MouseEvent } from 'react';
import './accountability.css';

export type AccountabilityState =
  'payment_verified' | 'delivery_reported' | 'acknowledged' | 'independently_verified';

export type AccountabilityStateEntry = Readonly<{
  label: string;
  count: number;
}>;

export type AccountabilityStatesProps = Readonly<{
  counts: Readonly<Partial<Record<AccountabilityState, number>>>;
  onStateSelect?: (state: AccountabilityState) => void;
}>;

const ACCOUNTABILITY_STATES: Readonly<Record<AccountabilityState, string>> = {
  payment_verified: 'Payment verified',
  delivery_reported: 'Delivery reported',
  acknowledged: 'Acknowledged',
  independently_verified: 'Independently verified',
} as const;

const ACCOUNTABILITY_SYMBOLS: Readonly<Record<AccountabilityState, string>> = {
  payment_verified: 'P',
  delivery_reported: 'D',
  acknowledged: 'A',
  independently_verified: 'V',
} as const;

function orderedStates(counts: AccountabilityStatesProps['counts']): AccountabilityState[] {
  const order: AccountabilityState[] = [
    'payment_verified',
    'delivery_reported',
    'acknowledged',
    'independently_verified',
  ];
  return order.filter((state) => typeof counts[state] === 'number' && counts[state]! > 0);
}

export function AccountabilityStates({ counts, onStateSelect }: AccountabilityStatesProps) {
  const states = orderedStates(counts);

  function handleSelect(state: AccountabilityState, event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    onStateSelect?.(state);
  }

  if (states.length === 0) return null;

  return (
    <section className="accountability-states" aria-label="Delivery accountability">
      <span className="accountability-states-heading sr-only">
        Delivery accountability states are shown separately and are never added together.
      </span>
      {states.map((state) => {
        const count = counts[state]!;
        const label = ACCOUNTABILITY_STATES[state];
        const symbol = ACCOUNTABILITY_SYMBOLS[state];
        return (
          <button
            key={state}
            type="button"
            className="accountability-state"
            aria-label={`${label}: ${count} record${count === 1 ? '' : 's'}`}
            onClick={(event) => handleSelect(state, event)}
          >
            <span className="accountability-state-symbol" aria-hidden="true">
              {symbol}
            </span>
            <span className="accountability-state-label">{label}</span>
            <span className="accountability-state-count">{count}</span>
          </button>
        );
      })}
    </section>
  );
}

export { ACCOUNTABILITY_STATES };
