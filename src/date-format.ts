const dateFields = { year: 'numeric', month: '2-digit', day: '2-digit' } as const;

export function formatRecordDate(value: string, locale?: string): string {
  // A disbursement day has no time zone. Parse and display it in UTC.
  const day = new Date(value + 'T00:00:00Z');
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value) return '—';
  return day.toLocaleDateString(locale, { ...dateFields, timeZone: 'UTC' });
}

export function formatTimestamp(value: string, locale?: string): string {
  const instant = new Date(value);
  if (!value || Number.isNaN(instant.getTime())) return '—';
  return instant.toLocaleString(locale, {
    ...dateFields,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
