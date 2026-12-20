import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { capabilitiesForRole, ORGANIZATION_ROLES } from '../server/organization-policy.js';

const doc = readFileSync(new URL('../docs/organizations-and-access.md', import.meta.url), 'utf8');
const apiTable = readFileSync(new URL('../docs/api.md', import.meta.url), 'utf8');
const recordsSource = readFileSync(new URL('../server/records.ts', import.meta.url), 'utf8');
const docsDir = fileURLToPath(new URL('../docs/', import.meta.url));

/**
 * Acceptance test for docs/organizations-and-access.md.
 *
 * The document is the deliverable, so these tests pin it to implemented behavior instead of
 * prose: every API path it names must exist in the route table, its capability matrix must
 * equal server/organization-policy.ts, every denial message must be the literal the route
 * returns, and every relative link must resolve.
 */
describe('organizations and access documentation', () => {
  it('mentions only API routes that exist in the route table', () => {
    const paths = [...doc.matchAll(/\/api\/[A-Za-z0-9:/_-]+/g)].map((match) => match[0]);
    expect(paths.length).toBeGreaterThan(0);
    for (const path of new Set(paths)) {
      expect(apiTable, `docs/api.md must document ${path}`).toContain(path);
    }
    for (const path of [
      '/api/organizations',
      '/api/organizations/active',
      '/api/admin/organization-memberships',
    ]) {
      expect(doc).toContain(path);
    }
  });

  it('documents exactly the policy roles with exactly their granted capabilities', () => {
    const documentedRoles = [...doc.matchAll(/^\| `(owner|manager|recorder|auditor)` +\|/gm)].map(
      (match) => match[1],
    );
    expect(new Set(documentedRoles)).toEqual(new Set(ORGANIZATION_ROLES));

    for (const role of ORGANIZATION_ROLES) {
      const row = doc.match(new RegExp('^\\| `' + role + '` +\\|.*$', 'm'))?.[0];
      expect(row, `the doc must have a capability row for ${role}`).toBeDefined();
      const cells = row!.split('|').map((cell) => cell.trim());
      const documented = [...cells[2]!.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
      expect(documented).toEqual(capabilitiesForRole(role).slice());
    }
  });

  it('keeps member management owner-only and denies unknown roles', () => {
    expect(doc).toContain('Only `owner` holds `member:manage`.');
    expect(doc).toContain('Unknown roles and missing memberships receive no capabilities');
    expect(doc).toContain('a membership in one organization grants nothing in another');
  });

  it('does not promise per-member organization roles the routes do not enforce', () => {
    expect(doc).toMatch(/not\s+persisted/);
    expect(doc).toMatch(/not enforced by the HTTP routes/);
    expect(recordsSource).not.toContain('organization:read');
    expect(recordsSource).not.toContain('member:manage');
  });

  it('documents the exact denial and boundary messages the routes return', () => {
    const messages = [
      'You are not a member of that organization.',
      'A valid organization wallet or null is required.',
      'Your wallet role is not permitted to perform this action.',
      'Organizations can edit only their own records.',
      'Organizations can void only their own records.',
      'Organization not found.',
      'Valid organization and member wallet addresses are required.',
      'Organization membership not found.',
      'Session expired. Reconnect Freighter to continue.',
      'CSRF check failed. Refresh the app and retry.',
      'Write rate limit reached. Retry in a minute.',
    ];
    for (const message of messages) {
      expect(doc, `the doc must quote "${message}"`).toContain('`' + message + '`');
      expect(recordsSource, `server/records.ts must still return "${message}"`).toContain(
        "'" + message + "'",
      );
    }
    for (const action of [
      'organization_context_selected',
      'organization_membership_granted',
      'organization_membership_revoked',
    ]) {
      expect(doc).toContain('`' + action + '`');
      expect(recordsSource).toContain("'" + action + "'");
    }
  });

  it('states the tenant-isolation boundaries the backend tests exercise', () => {
    expect(doc).toContain('never taken from the request body');
    expect(doc).toContain('constrain `organization_wallet`');
    expect(doc).toContain('`activeOrganization: null`');
    expect(doc).toContain('`X-Organization-Id`');
    expect(doc).toMatch(/There is no[\s\S]{0,40}`X-Organization-Id` header/);
    expect(doc).toContain('renders exactly that server-derived list');
    expect(doc).toMatch(/Hidden controls are not a security[\s\S]{0,10}boundary/);
  });

  it('resolves every relative link to an existing document', () => {
    const links = [...doc.matchAll(/\]\(([^)#\s]+?)(?:#[^)\s]*)?\)/g)]
      .map((match) => match[1])
      .filter((target) => !/^[a-z]+:/.test(target));
    expect(links.length).toBeGreaterThan(0);
    for (const target of new Set(links)) {
      expect(existsSync(docsDir + target), `missing docs/${target}`).toBe(true);
    }
  });
});
