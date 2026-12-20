import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const sql = readFileSync(resolve(process.cwd(), 'migrations/023_delivery_records.sql'), 'utf8');

describe('delivery records schema (#270)', () => {
  it('keeps payment status separate from delivery state', () => {
    expect(sql).toMatch(/payment_status TEXT/);
    expect(sql).toMatch(/delivery_state TEXT/);
  });
  it('references programme and pseudonymous beneficiary', () => {
    expect(sql).toMatch(/programme_id UUID/);
    expect(sql).toMatch(/beneficiary_pseudonym TEXT/);
  });
  it('excludes personal data and evidence from the public view', () => {
    const view = sql.slice(sql.indexOf('public_delivery_records'));
    expect(view).not.toMatch(/beneficiary_pseudonym/);
    expect(view).not.toMatch(/evidence/);
  });
});
