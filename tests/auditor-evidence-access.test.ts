import { describe, expect, it, vi } from 'vitest';
import { createAuditorEvidenceAccessService } from '../server/auditor-evidence-access.js';
import type { EvidenceAudit, EvidenceUploadMetadata } from '../server/evidence-upload.js';

const organizationWallet = 'G' + 'A'.repeat(55);
const otherOrganizationWallet = 'G' + 'C'.repeat(55);
const auditor = 'G' + 'B'.repeat(55);
const member = 'G' + 'D'.repeat(55);
const fixedDate = new Date('2026-12-19T12:00:00.000Z');
const fileBytes = Buffer.from('%PDF-synthetic beneficiary secret');
const storageKey = 'private-bucket/evidence-1.pdf';
const notFound = { status: 404, message: 'Evidence was not found.' };

const evidence: EvidenceUploadMetadata & { storageKey: string } = {
  id: 'evidence-1',
  organizationWallet,
  contentType: 'application/pdf',
  sizeBytes: fileBytes.length,
  sha256: 'a'.repeat(64),
  state: 'available',
  createdAt: fixedDate.toISOString(),
  updatedAt: fixedDate.toISOString(),
  storageKey,
};

function setup(
  overrides: {
    stored?: EvidenceUploadMetadata;
    activeAssignments?: Record<string, 'active' | 'declined' | 'revoked'>;
    members?: string[];
    programmes?: Record<string, string[]>;
  } = {},
) {
  const stored = overrides.stored ?? evidence;
  const activeAssignments = new Map(
    Object.entries(overrides.activeAssignments ?? {}).map(([key, state]) => [key, state]),
  );
  const members = new Set(overrides.members ?? []);
  const programmes = new Map(Object.entries(overrides.programmes ?? {}));

  const storage = {
    getMetadata: vi.fn(async (id: string) => (id === stored.id ? stored : null)),
    readBytes: vi.fn(async (): Promise<Uint8Array | null> => fileBytes),
  };
  const audit = vi.fn<EvidenceAudit>(async () => {});
  const listProgrammes = vi.fn(
    async (organizationWallet: string) => programmes.get(organizationWallet) ?? [],
  );
  const hasActiveAssignment = vi.fn(
    async (wallet: string, programmeId: string) =>
      activeAssignments.get(`${wallet}|${programmeId}`) === 'active',
  );
  const isOrganizationMember = vi.fn(async (wallet: string, organizationWallet: string) =>
    members.has(`${organizationWallet}|${wallet}`),
  );
  const service = createAuditorEvidenceAccessService({
    storage,
    audit,
    listProgrammes,
    hasActiveAssignment,
    isOrganizationMember,
    now: () => fixedDate,
  });
  return {
    service,
    storage,
    audit,
    listProgrammes,
    hasActiveAssignment,
    isOrganizationMember,
    stored,
  };
}

describe('auditor evidence access service', () => {
  it.each([
    ['an assigned auditor', auditor],
    ['an assigned auditor reviewing a different programme of the same organization', auditor],
  ])('returns the file to %s and audits it', async (_label, actor) => {
    const { service, audit } = setup({
      activeAssignments: { [`${actor}|prog-water`]: 'active' },
      programmes: { [organizationWallet]: ['prog-water', 'prog-food'] },
    });

    const result = await service.download(actor, evidence.id);

    expect(result).toEqual({
      id: evidence.id,
      contentType: 'application/pdf',
      sizeBytes: fileBytes.length,
      sha256: evidence.sha256,
      bytes: fileBytes,
    });
    expect(audit.mock.calls).toEqual([
      [
        'evidence_downloaded',
        actor,
        'Downloaded evidence.',
        {
          evidenceId: evidence.id,
          organizationWallet,
          accessBasis: 'auditor',
          occurredAt: fixedDate.toISOString(),
        },
      ],
    ]);
  });

  it('keeps the storage key out of the response and the audit event', async () => {
    const { service, audit } = setup({
      activeAssignments: { [`${auditor}|prog-water`]: 'active' },
      programmes: { [organizationWallet]: ['prog-water'] },
    });

    const result = await service.download(auditor, evidence.id);

    expect(JSON.stringify(result)).not.toContain(storageKey);
    expect(JSON.stringify(result)).not.toContain('beneficiary secret');
    expect(JSON.stringify(audit.mock.calls)).not.toContain(storageKey);
    expect(JSON.stringify(audit.mock.calls)).not.toContain('beneficiary secret');
  });

  it('rejects an anonymous request before any lookup', async () => {
    const { service, storage, audit } = setup({
      activeAssignments: { [`${auditor}|prog-water`]: 'active' },
      programmes: { [organizationWallet]: ['prog-water'] },
    });

    await expect(service.download(null, evidence.id)).rejects.toMatchObject({ status: 401 });

    expect(storage.getMetadata).not.toHaveBeenCalled();
    expect(storage.readBytes).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('gives an unassigned auditor the same error as missing evidence', async () => {
    const { service, storage, audit } = setup({
      activeAssignments: {},
      programmes: { [organizationWallet]: ['prog-water'] },
    });

    await expect(service.download(auditor, evidence.id)).rejects.toMatchObject(notFound);
    await expect(service.download(auditor, 'guessed-id')).rejects.toMatchObject(notFound);

    expect(storage.readBytes).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('rejects a conflicted auditor even when an assignment exists', async () => {
    const { service, storage, audit, isOrganizationMember } = setup({
      activeAssignments: { [`${member}|prog-water`]: 'active' },
      members: [`${organizationWallet}|${member}`],
      programmes: { [organizationWallet]: ['prog-water'] },
    });

    await expect(service.download(member, evidence.id)).rejects.toMatchObject(notFound);

    expect(isOrganizationMember).toHaveBeenCalledWith(member, organizationWallet);
    expect(storage.readBytes).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('rejects an auditor whose assignment is declined', async () => {
    const { service, storage, audit, hasActiveAssignment } = setup({
      activeAssignments: { [`${auditor}|prog-water`]: 'declined' },
      programmes: { [organizationWallet]: ['prog-water'] },
    });

    await expect(service.download(auditor, evidence.id)).rejects.toMatchObject(notFound);

    expect(hasActiveAssignment).toHaveBeenCalledWith(auditor, 'prog-water');
    expect(storage.readBytes).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('rejects an auditor whose assignment is revoked', async () => {
    const { service, storage, audit } = setup({
      activeAssignments: { [`${auditor}|prog-water`]: 'revoked' },
      programmes: { [organizationWallet]: ['prog-water'] },
    });

    await expect(service.download(auditor, evidence.id)).rejects.toMatchObject(notFound);

    expect(storage.readBytes).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('does not grant evidence of another organization from an assignment elsewhere', async () => {
    const { service, storage, audit } = setup({
      activeAssignments: { [`${auditor}|prog-shelter`]: 'active' },
      programmes: {
        [organizationWallet]: ['prog-water'],
        [otherOrganizationWallet]: ['prog-shelter'],
      },
    });

    await expect(service.download(auditor, evidence.id)).rejects.toMatchObject(notFound);

    expect(storage.readBytes).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it.each(['uploaded', 'rejected', 'deleted'] as const)(
    'does not release evidence in the %s state',
    async (state) => {
      const { service, storage, audit } = setup({
        stored: { ...evidence, state },
        activeAssignments: { [`${auditor}|prog-water`]: 'active' },
        programmes: { [organizationWallet]: ['prog-water'] },
      });

      await expect(service.download(auditor, evidence.id)).rejects.toMatchObject(notFound);

      expect(storage.readBytes).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    },
  );

  it('does not audit a download when the file is missing', async () => {
    const { service, storage, audit } = setup({
      stored: { ...evidence, state: 'available' },
      activeAssignments: { [`${auditor}|prog-water`]: 'active' },
      programmes: { [organizationWallet]: ['prog-water'] },
    });
    storage.readBytes.mockResolvedValue(null);

    await expect(service.download(auditor, evidence.id)).rejects.toMatchObject(notFound);

    expect(audit).not.toHaveBeenCalled();
  });

  it('releases no file when the audit event cannot be written', async () => {
    const { service, audit } = setup({
      activeAssignments: { [`${auditor}|prog-water`]: 'active' },
      programmes: { [organizationWallet]: ['prog-water'] },
    });
    audit.mockRejectedValue(new Error('audit unavailable'));

    await expect(service.download(auditor, evidence.id)).rejects.toThrow('audit unavailable');
  });

  it('describes access neutrally and makes no finding about the organization', async () => {
    const { service, audit } = setup({
      activeAssignments: { [`${auditor}|prog-water`]: 'active' },
      programmes: { [organizationWallet]: ['prog-water'] },
    });

    await service.download(auditor, evidence.id);

    const recorded = JSON.stringify(audit.mock.calls);
    expect(recorded).not.toMatch(/fraud|guilty|misconduct/i);
  });

  it('exposes read-only access only', async () => {
    const { service } = setup({
      activeAssignments: { [`${auditor}|prog-water`]: 'active' },
      programmes: { [organizationWallet]: ['prog-water'] },
    });

    expect(Object.keys(service)).toEqual(['download']);
  });
});
