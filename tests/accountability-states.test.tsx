import { Children, isValidElement, type MouseEvent, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AccountabilityStates } from '../src/delivery/AccountabilityStates.js';

function markup(counts: Parameters<typeof AccountabilityStates>[0]['counts']): string {
  return renderToStaticMarkup(AccountabilityStates({ counts }));
}

function buttonElements(element: React.ReactElement): React.ReactElement[] {
  return Children.toArray(
    (element.props as Record<string, unknown>).children as ReactNode[],
  ).filter(
    (child): child is React.ReactElement => isValidElement(child) && child.type === 'button',
  );
}

function attributeOf(element: React.ReactElement, attribute: string): string {
  const value = (element.props as Record<string, unknown>)[attribute];
  return typeof value === 'string' ? value : '';
}

describe('AccountabilityStates', () => {
  it('renders each of the four states with a separate label and symbol', () => {
    const counts: Parameters<typeof AccountabilityStates>[0]['counts'] = {
      payment_verified: 3,
      delivery_reported: 2,
      acknowledged: 1,
      independently_verified: 4,
    };
    const element = AccountabilityStates({ counts });
    if (!element || !isValidElement(element)) {
      throw new Error('AccountabilityStates did not render.');
    }
    const buttons = buttonElements(element);
    expect(buttons).toHaveLength(4);
    const markupString = renderToStaticMarkup(element);
    expect(markupString).toContain('Payment verified');
    expect(markupString).toContain('Delivery reported');
    expect(markupString).toContain('Acknowledged');
    expect(markupString).toContain('Independently verified');
    // Each button label includes the count, so counts are not merged.
    expect(markupString).toContain('Payment verified: 3 records');
    expect(markupString).toContain('Delivery reported: 2 records');
    expect(markupString).toContain('Acknowledged: 1 record');
    expect(markupString).toContain('Independently verified: 4 records');
  });

  it('keeps counts separate and never adds them together', () => {
    const counts: Parameters<typeof AccountabilityStates>[0]['counts'] = {
      payment_verified: 1,
      delivery_reported: 2,
      acknowledged: 3,
      independently_verified: 4,
    };
    const element = AccountabilityStates({ counts });
    if (!element || !isValidElement(element)) {
      throw new Error('AccountabilityStates did not render.');
    }
    const markupString = renderToStaticMarkup(element);
    // Every individual count appears.
    expect(markupString).toContain('1 record');
    expect(markupString).toContain('2 record');
    expect(markupString).toContain('3 record');
    expect(markupString).toContain('4 records');
    // The combined total (10) must not appear anywhere.
    expect(markupString).not.toContain('10');
  });

  it('renders nothing when no counts are provided', () => {
    expect(markup({})).toBe('');
    expect(markup({ payment_verified: 0 })).toBe('');
  });

  it('uses distinct text labels that work without colour', () => {
    const counts: Parameters<typeof AccountabilityStates>[0]['counts'] = {
      payment_verified: 1,
      delivery_reported: 1,
      acknowledged: 1,
      independently_verified: 1,
    };
    const element = AccountabilityStates({ counts });
    if (!element || !isValidElement(element)) {
      throw new Error('AccountabilityStates did not render.');
    }
    const buttons = buttonElements(element);
    const ariaLabels = buttons.map((b) => attributeOf(b, 'aria-label'));
    expect(new Set(ariaLabels).size).toBe(4);
    for (const ariaLabel of ariaLabels) {
      expect(ariaLabel).not.toBe('');
    }
  });

  it('labels every state distinctly with symbol and text', () => {
    const counts: Parameters<typeof AccountabilityStates>[0]['counts'] = {
      payment_verified: 1,
      delivery_reported: 1,
      acknowledged: 1,
      independently_verified: 1,
    };
    const element = AccountabilityStates({ counts });
    if (!element || !isValidElement(element)) {
      throw new Error('AccountabilityStates did not render.');
    }
    const buttons = buttonElements(element);
    const symbolTexts: string[] = [];
    const labelTexts: string[] = [];
    for (const b of buttons) {
      const spans = Children.toArray(
        (b.props as Record<string, unknown>).children as ReactNode[],
      ).filter((c): c is React.ReactElement => isValidElement(c) && c.type === 'span');
      symbolTexts.push(renderToStaticMarkup(spans[0]));
      labelTexts.push(renderToStaticMarkup(spans[1]));
    }
    expect(new Set(symbolTexts).size).toBe(4);
    expect(new Set(labelTexts).size).toBe(4);
  });

  it('renders focusable buttons with distinct aria-labels for keyboard access', () => {
    const counts: Parameters<typeof AccountabilityStates>[0]['counts'] = {
      payment_verified: 1,
      acknowledged: 1,
    };
    const element = AccountabilityStates({ counts });
    if (!element || !isValidElement(element)) {
      throw new Error('AccountabilityStates did not render.');
    }
    const markupString = renderToStaticMarkup(element);
    const buttonMatches = markupString.match(/<button[^>]*type="button"/g);
    expect(buttonMatches).toHaveLength(2);
    expect(markupString).toContain('aria-label="Payment verified: 1 record"');
    expect(markupString).toContain('aria-label="Acknowledged: 1 record"');
  });

  it('calls onStateSelect with the chosen state on click', () => {
    const onStateSelect = vi.fn();
    const counts: Parameters<typeof AccountabilityStates>[0]['counts'] = {
      payment_verified: 1,
      delivery_reported: 1,
    };
    const element = AccountabilityStates({ counts, onStateSelect });
    if (!element || !isValidElement(element)) {
      throw new Error('AccountabilityStates did not render.');
    }
    const buttons = buttonElements(element);
    const paymentButton = buttons.find((b) =>
      attributeOf(b, 'aria-label').startsWith('Payment verified'),
    );
    if (!paymentButton) throw new Error('Payment button was not found.');
    const onClick = (paymentButton.props as Record<string, unknown>).onClick;
    if (typeof onClick !== 'function') {
      throw new Error('Payment button click handler was not found.');
    }
    onClick({
      preventDefault: () => {},
    } as unknown as MouseEvent<HTMLButtonElement>);
    expect(onStateSelect).toHaveBeenCalledWith('payment_verified');
    expect(onStateSelect).not.toHaveBeenCalledWith('delivery_reported');
  });
});
