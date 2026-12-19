export function formatAmount(value: string): string {
  const match = /^(\d*)(\.\d+)?$/.exec(value);
  if (!match) return value;

  const [, digits, fraction = ''] = match;
  const whole = digits.replace(/^0+/, '') || '0';
  const firstGroupLength = whole.length % 3 || 3;
  const rest = whole.slice(firstGroupLength).replace(/\d{3}/g, ',$&');
  return whole.slice(0, firstGroupLength) + rest + fraction;
}
