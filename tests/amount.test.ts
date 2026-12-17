import { describe, expect, it } from 'vitest';
import { formatAmount } from '../src/amount.js';

describe('formatAmount', () => {
  it.each([
    ['0', '0'],
    ['999', '999'],
    ['1000', '1,000'],
    ['1000.5', '1,000.5'],
    ['00001000.50', '1,000.50'],
    ['.5', '0.5'],
    ['0.0000001', '0.0000001'],
    ['9007199254740993.0012300', '9,007,199,254,740,993.0012300'],
    ['', '0'],
    ['—', '—'],
  ])('formats "%s" as "%s"', (input, expected) => {
    expect(formatAmount(input)).toBe(expected);
  });
});
