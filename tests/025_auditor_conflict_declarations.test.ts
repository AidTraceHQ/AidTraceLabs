import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const sql = readFileSync(resolve(process.cwd(), 'migrations/025_auditor_conflict_declarations.sql'), 'utf8');

describe('auditor conflict declarations (#279)', () => {
  it('records declaration, actor, time and optional reason', () => {
    expect(sql).toMatch(/declared BOOLEAN/);
    expect(sql).toMatch(/declared_by TEXT/);
    expect(sql).toMatch(/declared_at TIMESTAMPTZ/);
    expect(sql).toMatch(/reason TEXT/);
  });
  it('retains changes and appends an audit event per state change', () => {
    expect(sql).toMatch(/auditor_conflict_declaration_events/);
    expect(sql).toMatch(/actor TEXT/);
  });
  it('blocks undeclared assignments from review', () => {
    expect(sql).toMatch(/require_conflict_declaration/);
  });
});
