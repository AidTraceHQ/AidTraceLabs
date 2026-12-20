import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const sql = readFileSync(resolve(process.cwd(), 'migrations/024_auditor_assignments.sql'), 'utf8');

describe('auditor assignments schema (#277)', () => {
  it('links programme, auditor, assigning actor, state and timestamps', () => {
    expect(sql).toMatch(/programme_id UUID/);
    expect(sql).toMatch(/auditor_wallet TEXT/);
    expect(sql).toMatch(/assigning_actor TEXT/);
    expect(sql).toMatch(/state TEXT/);
    expect(sql).toMatch(/created_at TIMESTAMPTZ/);
  });
  it('retains history after revocation', () => {
    expect(sql).toMatch(/auditor_assignment_versions/);
  });
  it('hides public identity unless authorized', () => {
    expect(sql).toMatch(/public_identity_visible BOOLEAN NOT NULL DEFAULT FALSE/);
  });
});
