import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createEvidenceAccessService } from '../server/evidence-access.js';
import {
  createInMemoryEvidenceStorage,
  type EvidenceStorageProvider,
  type InMemoryEvidenceStorage,
  evidenceDigestMatches,
} from '../server/evidence-storage.js';
import type { EvidenceAudit, EvidenceUploadMetadata } from '../server/evidence-upload.js';
import { canPerform, type OrganizationMembership } from '../server/organization-policy.js';

const organizationWallet = 'G' + 'A'.repeat(55);
const otherOrganizationWallet = 'G' + 'C'.repeat(55);
const actor = 'G' + 'B'.repeat(55);
const unrelatedActor = 'G' + 'E'.repeat(55);
const fixedDate = new Date('2026-12-20T12:00:00.000Z');
const fileBytes = Buffer.from('private beneficiary evidence payload');
const fileDigest = createHash('sha256').update(fileBytes).digest('hex');

function evidenceMetadata(id: string, bytes: Uint8Array): EvidenceUploadMetadata {
  return {
    id,
    organizationWallet,
    contentType: 'application/pdf',
    sizeBytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    state: 'uploaded',
    createdAt: fixedDate.toISOString(),
    updatedAt: fixedDate.toISOString(),
  };
}

const memberships: Record<string, OrganizationMembership> = {
  [actor]: { organizationWallet, role: 'owner' },
  [unrelatedActor]: { organizationWallet: otherOrganizationWallet, role: 'owner' },
};

function storageFactory(): InMemoryEvidenceStorage {
  return createInMemoryEvidenceStorage({ provider: 'in-memory' });
}

function buildAccessService(storage: InMemoryEvidenceStorage) {
  const audit = vi.fn<EvidenceAudit>(async () => {});
  const getMembership = vi.fn(
    async (wallet: string): Promise<OrganizationMembership | null> => memberships[wallet] ?? null,
  );
  const isAssignedReviewer = vi.fn(async () => false);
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

describe('private evidence storage adapter', () => {
  it('put/get round trips bytes and metadata without exposing a URL', async () => {
    const storage = storageFactory();
    const metadata = evidenceMetadata('ev-1', fileBytes);

    await storage.put(metadata, fileBytes);

    const retrieved = await storage.get('ev-1');
    expect(retrieved).toMatchObject({
      metadata: expect.objectContaining({ id: 'ev-1', organizationWallet, state: 'uploaded' }),
    });
    expect(retrieved!.bytes).toEqual(fileBytes);
    expect((await storage.getMetadata('ev-1'))!.sha256).toBe(fileDigest);
    expect(await storage.getMetadata('missing')).toBeNull();
    expect(await storage.get('missing')).toBeNull();
    expect(storage.size()).toBe(1);
  });

  it('put rejects bytes that do not match the recorded digest and stores nothing', async () => {
    const storage = storageFactory();
    const metadata = evidenceMetadata('ev-2', fileBytes);

    await expect(storage.put(metadata, Buffer.from('different bytes'))).rejects.toThrow(
      'sha256 does not match',
    );
    expect(storage.size()).toBe(0);
    expect(await storage.get('ev-2')).toBeNull();
  });

  it('evidenceDigestMatches confirms integrity and rejects tampered bytes', () => {
    expect(evidenceDigestMatches(fileBytes, fileDigest)).toBe(true);
    expect(evidenceDigestMatches(Buffer.from('tampered bytes'), fileDigest)).toBe(false);
    expect(evidenceDigestMatches(fileBytes, 'not-a-digest')).toBe(false);
  });

  it('keeps evidence lifecycle states distinct through the adapter', async () => {
    const storage = storageFactory();
    const metadata = evidenceMetadata('ev-4', fileBytes);
    await storage.put(metadata, fileBytes);

    const available = await storage.transitionState(
      'ev-4',
      'uploaded',
      'available',
      fixedDate.toISOString(),
    );
    const rejected = await storage.transitionState(
      'ev-4',
      'available',
      'rejected',
      fixedDate.toISOString(),
    );
    const deleted = await storage.transitionState(
      'ev-4',
      'rejected',
      'deleted',
      fixedDate.toISOString(),
    );

    expect([available?.state, rejected?.state, deleted?.state]).toEqual([
      'available',
      'rejected',
      'deleted',
    ]);
    // Going backward is not a permitted transition.
    await expect(
      storage.transitionState('ev-4', 'deleted', 'uploaded', fixedDate.toISOString()),
    ).resolves.toBeNull();
  });

  it('denies anonymous access before any lookup', async () => {
    const storage = storageFactory();
    await storage.put(evidenceMetadata('ev-5', fileBytes), fileBytes);
    const { service, audit } = buildAccessService(storage);

    await expect(service.download(null, 'ev-5')).rejects.toMatchObject({ status: 401 });
    await expect(service.download(null, 'missing')).rejects.toMatchObject({ status: 401 });

    expect(audit).not.toHaveBeenCalled();
  });

  it('returns bytes to an authorized actor with no URL or bucket leakage', async () => {
    const storage = storageFactory();
    await storage.put(evidenceMetadata('ev-6', fileBytes), fileBytes);
    await storage.transitionState('ev-6', 'uploaded', 'available', fixedDate.toISOString());
    const { service } = buildAccessService(storage);

    const result = await service.download(actor, 'ev-6');

    expect(result).toEqual({
      id: 'ev-6',
      contentType: 'application/pdf',
      sizeBytes: fileBytes.byteLength,
      sha256: fileDigest,
      bytes: fileBytes,
    });
    expect(Object.keys(result)).toEqual(['id', 'contentType', 'sizeBytes', 'sha256', 'bytes']);
    expect(JSON.stringify(result)).not.toContain('http');
    expect(JSON.stringify(result)).not.toContain('bucket');
  });

  it('gives an unauthorized actor the same 404 as missing evidence', async () => {
    const storage = storageFactory();
    await storage.put(evidenceMetadata('ev-7', fileBytes), fileBytes);
    const { service, audit } = buildAccessService(storage);

    await expect(service.download(unrelatedActor, 'ev-7')).rejects.toMatchObject({
      status: 404,
      message: 'Evidence was not found.',
    });
    await expect(service.download(unrelatedActor, 'guessed-id')).rejects.toMatchObject({
      status: 404,
      message: 'Evidence was not found.',
    });

    expect(audit).not.toHaveBeenCalled();
  });

  it('does not release evidence that is not in the available state', async () => {
    const storage = storageFactory();
    await storage.put(evidenceMetadata('ev-8', fileBytes), fileBytes);
    await storage.transitionState('ev-8', 'uploaded', 'deleted', fixedDate.toISOString());
    const { service } = buildAccessService(storage);

    await expect(service.download(actor, 'ev-8')).rejects.toMatchObject({ status: 404 });
  });

  it('rejects an unsupported provider name', () => {
    expect(() =>
      createInMemoryEvidenceStorage({ provider: 's3' as EvidenceStorageProvider }),
    ).toThrow('Unsupported evidence storage provider');
  });
});
