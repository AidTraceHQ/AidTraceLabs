import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatRecordDate, formatTimestamp } from '../src/date-format.js';

describe('record dates and activity timestamps', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps the disbursement day when local time is still the previous day', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    expect(formatRecordDate('2026-01-05', 'en-US')).toBe('01/05/2026');
    expect(formatTimestamp('2026-01-05T00:15:00Z', 'en-US').replace(/\s/g, ' ')).toBe(
      '01/04/2026, 04:15:00 PM',
    );
  });

  it('uses the viewer’s locale and lets a timestamp cross into the next month', () => {
    vi.stubEnv('TZ', 'Asia/Tokyo');
    expect(formatRecordDate('2024-02-29', 'de-DE')).toBe('29.02.2024');
    expect(formatTimestamp('2024-02-29T23:15:30Z', 'de-DE')).toBe('01.03.2024, 08:15:30');
  });

  it('does not silently move invalid disbursement dates into the next month', () => {
    expect(formatRecordDate('2025-02-29')).toBe('—');
    expect(formatRecordDate('')).toBe('—');
    expect(formatTimestamp('')).toBe('—');
    expect(formatTimestamp('invalid')).toBe('—');
  });
});
