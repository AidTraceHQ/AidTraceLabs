import { describe, expect, it, vi } from 'vitest';
import { createEvidenceAccessService } from '../server/evidence-access.js';
import type { EvidenceAudit, EvidenceUploadMetadata } from '../server/evidence-upload.js';
import { canPerform, type OrganizationMembership } from '../server/organization-policy.js';

const organizationWallet = 'G' + 'A'.repeat(55);
const otherOrganizationWallet = 'G' + 'C'.repeat(55);
const owner = 'G' + 'B'.repeat(55);
const reviewer = 'G' + 'D'.repeat(55);
const unrelatedMember = 'G' + 'E'.repeat(55);
const fixedDate = new Date('2026-12-19T12:00:00.000Z');
const fileBytes = Buffer.from('%PDF-synthetic beneficiary secret');
const storageKey = 'private-bucket/evidence-1.pdf';
const notFound = { status: 404, message: 'Evidence was not found.' };

// The storage row carries a key that must never reach a caller.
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

const memberships: Record<string, OrganizationMembership> = {
  [owner]: { organizationWallet, role: 'owner' },
  [unrelatedMember]: { organizationWallet: otherOrganizationWallet, role: 'owner' },
};

function setup(stored: EvidenceUploadMetadata = evidence) {
  const storage = {
    getMetadata: vi.fn(async (id: string) => (id === stored.id ? stored : null)),
    readBytes: vi.fn(async (): Promise<Uint8Array | null> => fileBytes),
  };
  const audit = vi.fn<EvidenceAudit>(async () => {});
  const getMembership = vi.fn(
    async (wallet: string): Promise<OrganizationMembership | null> => memberships[wallet] ?? null,
  );
  const isAssignedReviewer = vi.fn(
    async (wallet: string, evidenceId: string) => wallet === reviewer && evidenceId === stored.id,
  );
  const service = createEvidenceAccessService({
    storage,
    audit,
    getMembership,
    canPerform,
    isAssignedReviewer,
    now: () => fixedDate,
  });
  return { service, storage, audit, getMembership, isAssignedReviewer };
}

describe('evidence access service', () => {
  it.each([
    ['the submitting organization owner', owner, 'organization'],
    ['an assigned reviewer', reviewer, 'reviewer'],
  ])('returns the file to %s and audits it', async (_label, actor, accessBasis) => {
    const { service, audit } = setup();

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
          accessBasis,
          occurredAt: fixedDate.toISOString(),
        },
      ],
    ]);
  });

  it('keeps the storage key out of the response and the audit event', async () => {
    const { service, audit } = setup();

    const result = await service.download(owner, evidence.id);

    expect(JSON.stringify(result)).not.toContain(storageKey);
    expect(JSON.stringify(audit.mock.calls)).not.toContain(storageKey);
    expect(JSON.stringify(audit.mock.calls)).not.toContain('beneficiary secret');
  });

  it('rejects an anonymous request before any lookup', async () => {
    const { service, storage, audit } = setup();

    await expect(service.download(null, evidence.id)).rejects.toMatchObject({ status: 401 });

    expect(storage.getMetadata).not.toHaveBeenCalled();
    expect(storage.readBytes).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('gives an unrelated member the same error as missing evidence', async () => {
    const { service, storage, audit } = setup();

    await expect(service.download(unrelatedMember, evidence.id)).rejects.toMatchObject(notFound);
    await expect(service.download(unrelatedMember, 'guessed-id')).rejects.toMatchObject(notFound);

    expect(storage.readBytes).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('rejects a reviewer who is assigned to different evidence', async () => {
    const { service, storage, isAssignedReviewer } = setup();
    isAssignedReviewer.mockImplementation(async (_wallet, id) => id === 'evidence-2');

    await expect(service.download(reviewer, evidence.id)).rejects.toMatchObject(notFound);

    expect(isAssignedReviewer).toHaveBeenCalledWith(reviewer, evidence.id);
    expect(storage.readBytes).not.toHaveBeenCalled();
  });

  it('rejects a member whose organization role is unknown', async () => {
    const { service, storage, getMembership } = setup();
    getMembership.mockResolvedValue({ organizationWallet, role: 'unknown' });

    await expect(service.download(owner, evidence.id)).rejects.toMatchObject(notFound);

    expect(storage.readBytes).not.toHaveBeenCalled();
  });

  it.each(['uploaded', 'rejected', 'deleted'] as const)(
    'does not release evidence in the %s state',
    async (state) => {
      const { service, storage, audit } = setup({ ...evidence, state });

      await expect(service.download(owner, evidence.id)).rejects.toMatchObject(notFound);

      expect(storage.readBytes).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    },
  );

  it('does not audit a download when the file is missing', async () => {
    const { service, storage, audit } = setup();
    storage.readBytes.mockResolvedValue(null);

    await expect(service.download(owner, evidence.id)).rejects.toMatchObject(notFound);

    expect(audit).not.toHaveBeenCalled();
  });

  it('releases no file when the audit event cannot be written', async () => {
    const { service, audit } = setup();
    audit.mockRejectedValue(new Error('audit unavailable'));

    await expect(service.download(owner, evidence.id)).rejects.toThrow('audit unavailable');
  });
});
