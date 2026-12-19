import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEvidenceUploadService,
  type EvidenceAudit,
  type EvidenceStage,
  type EvidenceStorage,
  type EvidenceUploadMetadata,
} from '../server/evidence-upload.js';

const organizationWallet = 'G' + 'A'.repeat(55);
const otherOrganizationWallet = 'G' + 'C'.repeat(55);
const actor = 'G' + 'B'.repeat(55);
const membership = { organizationWallet, role: 'owner' };
const fixedDate = new Date('2026-12-18T12:00:00.000Z');
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);

function makeStorage() {
  const metadata = new Map<string, EvidenceUploadMetadata>();
  const bytesById = new Map<string, Uint8Array>();
  const storage: EvidenceStorage = {
    save: vi.fn(async (item, bytes) => {
      metadata.set(item.id, item);
      bytesById.set(item.id, Buffer.from(bytes));
    }),
    getMetadata: vi.fn(async (id) => metadata.get(id) ?? null),
    transitionState: vi.fn(async (id, expectedState, nextState, updatedAt) => {
      const current = metadata.get(id);
      if (!current || current.state !== expectedState) return null;
      const updated = { ...current, state: nextState, updatedAt };
      metadata.set(id, updated);
      return updated;
    }),
  };
  return { storage, metadata, bytesById };
}

function makeDependencies(
  storage = makeStorage().storage,
  options: { allowed?: boolean; maxBytes?: number; memberOrganizationWallet?: string } = {},
) {
  const memberOrganizationWallet = options.memberOrganizationWallet ?? organizationWallet;
  const audit = vi.fn<EvidenceAudit>(async () => {});
  const dependencies = {
    storage,
    audit,
    resolveOrganizationContext: vi.fn(async (_wallet: string, requestedOrgId?: string | null) => {
      if (requestedOrgId && requestedOrgId !== memberOrganizationWallet) {
        return {
          error: true as const,
          status: 403 as const,
          message: 'Organization context does not match an authorized membership.',
        };
      }
      return {
        error: false as const,
        organizationWallet: memberOrganizationWallet,
        displayName: 'Synthetic Organization',
      };
    }),
    getMembership: vi.fn(async () =>
      options.allowed === false
        ? null
        : { organizationWallet: memberOrganizationWallet, role: membership.role },
    ),
    canPerform: vi.fn(
      (member, target) => options.allowed !== false && member?.organizationWallet === target,
    ),
    maxBytes: options.maxBytes,
    now: () => fixedDate,
  };
  return { dependencies, audit, service: createEvidenceUploadService(dependencies) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('evidence upload service', () => {
  it('detects an allowed type and hashes the received bytes', async () => {
    const fake = makeStorage();
    const { service, audit } = makeDependencies(fake.storage);

    const result = await service.upload({
      actor,
      organizationId: organizationWallet,
      stream: Readable.from([png.subarray(0, 4), png.subarray(4)]),
    });

    expect(result).toMatchObject({
      organizationWallet,
      contentType: 'image/png',
      sizeBytes: png.length,
      sha256: '7f47b756761a46e6d4a4d96f0d8a4448f8449235009d1f3ad1493f5c773c19e8',
      state: 'uploaded',
      createdAt: fixedDate.toISOString(),
    });
    expect(fake.bytesById.get(result.id)).toEqual(png);
    expect(Object.keys(result)).toEqual([
      'id',
      'organizationWallet',
      'contentType',
      'sizeBytes',
      'sha256',
      'state',
      'createdAt',
      'updatedAt',
    ]);
    expect(audit).toHaveBeenCalledWith(
      'evidence_uploaded',
      actor,
      'Uploaded evidence.',
      expect.objectContaining({ state: 'uploaded', occurredAt: fixedDate.toISOString() }),
    );
  });

  it('accepts PDF magic bytes', async () => {
    const fake = makeStorage();
    const { service } = makeDependencies(fake.storage);

    const result = await service.upload({
      actor,
      organizationId: organizationWallet,
      stream: Readable.from([Buffer.from('%PDF-')]),
    });

    expect(result.contentType).toBe('application/pdf');
    expect(result.sizeBytes).toBe(5);
  });

  it('enforces the size limit as chunks arrive and stores no oversized upload', async () => {
    const fake = makeStorage();
    const { service } = makeDependencies(fake.storage, { maxBytes: png.length - 1 });
    const consumed: number[] = [];
    async function* chunks() {
      consumed.push(1);
      yield png.subarray(0, 8);
      consumed.push(2);
      yield png.subarray(8);
      consumed.push(3);
      yield png;
    }

    await expect(
      service.upload({ actor, organizationId: organizationWallet, stream: chunks() }),
    ).rejects.toMatchObject({ status: 413 });
    expect(consumed).toEqual([1, 2]);
    expect(fake.storage.save).not.toHaveBeenCalled();
  });

  it('rejects file content outside the magic-byte allowlist', async () => {
    const fake = makeStorage();
    const { service, audit } = makeDependencies(fake.storage);

    await expect(
      service.upload({
        actor,
        organizationId: organizationWallet,
        stream: Readable.from([Buffer.from('%HTML<script>')]),
      }),
    ).rejects.toMatchObject({ status: 415 });
    expect(fake.storage.save).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('rejects an empty upload', async () => {
    const fake = makeStorage();
    const { service, audit } = makeDependencies(fake.storage);

    await expect(
      service.upload({ actor, organizationId: organizationWallet, stream: Readable.from([]) }),
    ).rejects.toMatchObject({ status: 415 });
    expect(fake.storage.save).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('denies an unauthorized upload before consuming or storing the stream', async () => {
    const fake = makeStorage();
    const { service } = makeDependencies(fake.storage, { allowed: false });
    let consumed = false;
    async function* stream() {
      consumed = true;
      yield png;
    }

    await expect(
      service.upload({ actor, organizationId: organizationWallet, stream: stream() }),
    ).rejects.toMatchObject({ status: 403 });
    expect(consumed).toBe(false);
    expect(fake.storage.save).not.toHaveBeenCalled();
    expect(fake.bytesById.size).toBe(0);
  });

  it('returns metadata only to authorized members', async () => {
    const fake = makeStorage();
    const authorized = makeDependencies(fake.storage);
    const uploaded = await authorized.service.upload({
      actor,
      organizationId: organizationWallet,
      stream: Readable.from([png]),
    });
    const metadata = await authorized.service.getMetadata(actor, uploaded.id);
    expect(metadata).toEqual(uploaded);
    expect(metadata).not.toHaveProperty('bytes');
    const unauthorized = makeDependencies(fake.storage, { allowed: false });

    await expect(unauthorized.service.getMetadata(actor, uploaded.id)).rejects.toMatchObject({
      status: 404,
      message: 'Evidence was not found.',
    });
  });

  it('hides evidence from another organization with the same 404 as a missing ID', async () => {
    const fake = makeStorage();
    const orgA = makeDependencies(fake.storage);
    const uploaded = await orgA.service.upload({
      actor,
      organizationId: organizationWallet,
      stream: Readable.from([png]),
    });
    const orgB = makeDependencies(fake.storage, {
      memberOrganizationWallet: otherOrganizationWallet,
    });

    await expect(orgB.service.getMetadata(actor, uploaded.id)).rejects.toMatchObject({
      status: 404,
      message: 'Evidence was not found.',
    });
    await expect(orgB.service.changeState(actor, uploaded.id, 'deleted')).rejects.toMatchObject({
      status: 404,
      message: 'Evidence was not found.',
    });
    await expect(orgB.service.getMetadata(actor, 'missing-evidence-id')).rejects.toMatchObject({
      status: 404,
      message: 'Evidence was not found.',
    });
    await expect(
      orgB.service.changeState(actor, 'missing-evidence-id', 'deleted'),
    ).rejects.toMatchObject({ status: 404, message: 'Evidence was not found.' });
  });

  it('keeps evidence lifecycle states distinct and audits each permitted transition', async () => {
    const fake = makeStorage();
    const { service, audit } = makeDependencies(fake.storage);
    const uploaded = await service.upload({
      actor,
      organizationId: organizationWallet,
      stream: Readable.from([png]),
    });

    const available = await service.changeState(actor, uploaded.id, 'available');
    const rejected = await service.changeState(actor, uploaded.id, 'rejected');
    const deleted = await service.changeState(actor, uploaded.id, 'deleted');

    expect([uploaded.state, available.state, rejected.state, deleted.state]).toEqual([
      'uploaded',
      'available',
      'rejected',
      'deleted',
    ]);
    expect(audit).toHaveBeenCalledTimes(4);
    expect(audit).toHaveBeenLastCalledWith(
      'evidence_state_changed',
      actor,
      'Changed evidence state.',
      expect.objectContaining({
        fromState: 'rejected',
        toState: 'deleted',
        occurredAt: fixedDate.toISOString(),
      }),
    );
    await expect(service.changeState(actor, uploaded.id, 'available')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('records independent stage events without setting a stage during upload', async () => {
    const fake = makeStorage();
    const { service, audit } = makeDependencies(fake.storage);
    const uploaded = await service.upload({
      actor,
      organizationId: organizationWallet,
      stream: Readable.from([png]),
    });
    const stages: EvidenceStage[] = [
      'payment_verified',
      'delivery_reported',
      'acknowledged',
      'independently_verified',
    ];

    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0]?.[3]).not.toHaveProperty('stage');
    for (const stage of stages) {
      await service.recordStage(actor, uploaded.id, stage);
    }

    const stageEvents = audit.mock.calls.filter(([action]) => action === 'evidence_stage_recorded');
    expect(stageEvents).toHaveLength(stages.length);
    expect(stageEvents.map(([, eventActor, , metadata]) => [eventActor, metadata?.stage])).toEqual(
      stages.map((stage) => [actor, stage]),
    );
    expect(stageEvents.every(([, , , metadata]) => metadata?.evidenceId === uploaded.id)).toBe(
      true,
    );
    expect(
      stageEvents.every(([, , , metadata]) => metadata?.occurredAt === fixedDate.toISOString()),
    ).toBe(true);
    expect(fake.metadata.get(uploaded.id)?.state).toBe('uploaded');
  });
});
