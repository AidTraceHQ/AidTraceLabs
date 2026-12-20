import { describe, expect, it } from 'vitest';
import {
  ORGANIZATION_CAPABILITIES,
  ORGANIZATION_ROLES,
  canPerform,
  capabilitiesForRole,
  isOrganizationRole,
  type OrganizationCapability,
  type OrganizationRole,
} from '../server/organization-policy.js';

const ORG_A = 'GORGANIZATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ORG_B = 'GORGANIZATIONBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

const EXPECTED: Record<OrganizationRole, OrganizationCapability[]> = {
  owner: [
    'organization:read',
    'record:read',
    'record:create',
    'record:update',
    'record:verify',
    'record:void',
    'audit:read',
    'member:manage',
  ],
  manager: [
    'organization:read',
    'record:read',
    'record:create',
    'record:update',
    'record:verify',
    'record:void',
    'audit:read',
  ],
  recorder: ['organization:read', 'record:read', 'record:create', 'record:update', 'record:verify'],
  auditor: ['organization:read', 'record:read', 'audit:read'],
};

describe('organization membership policy', () => {
  describe.each(ORGANIZATION_ROLES)('role %s', (role) => {
    it.each(ORGANIZATION_CAPABILITIES)('capability %s', (capability) => {
      const expected = EXPECTED[role].includes(capability);
      expect(canPerform({ organizationWallet: ORG_A, role }, ORG_A, capability)).toBe(expected);
    });
  });

  it('covers every role in the expectation table', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...ORGANIZATION_ROLES].sort());
  });

  it('denies every capability when there is no membership', () => {
    for (const capability of ORGANIZATION_CAPABILITIES) {
      expect(canPerform(null, ORG_A, capability)).toBe(false);
      expect(canPerform(undefined, ORG_A, capability)).toBe(false);
    }
  });

  it('denies every capability for unknown roles', () => {
    const unknownRoles = [
      '',
      'admin',
      'OWNER',
      'superuser',
      'toString',
      '__proto__',
      'constructor',
    ];
    for (const role of unknownRoles) {
      expect(isOrganizationRole(role)).toBe(false);
      expect(capabilitiesForRole(role)).toEqual([]);
      for (const capability of ORGANIZATION_CAPABILITIES) {
        expect(canPerform({ organizationWallet: ORG_A, role }, ORG_A, capability)).toBe(false);
      }
    }
    expect(capabilitiesForRole(undefined)).toEqual([]);
    expect(capabilitiesForRole(42)).toEqual([]);
  });

  it('denies a membership in one organization against another organization', () => {
    for (const role of ORGANIZATION_ROLES) {
      for (const capability of ORGANIZATION_CAPABILITIES) {
        expect(canPerform({ organizationWallet: ORG_A, role }, ORG_B, capability)).toBe(false);
      }
    }
  });

  it('denies when the target organization is empty', () => {
    expect(canPerform({ organizationWallet: '', role: 'owner' }, '', 'record:read')).toBe(false);
  });

  it('denies a capability that is not in the policy', () => {
    expect(
      canPerform(
        { organizationWallet: ORG_A, role: 'owner' },
        ORG_A,
        'record:delete' as OrganizationCapability,
      ),
    ).toBe(false);
  });

  it('only lets the owner manage members', () => {
    const allowed = ORGANIZATION_ROLES.filter((role) =>
      canPerform({ organizationWallet: ORG_A, role }, ORG_A, 'member:manage'),
    );
    expect(allowed).toEqual(['owner']);
  });
});
