import { createHash, randomUUID } from 'node:crypto';
import type { OrganizationContextResult } from './organization-context.js';
import type { OrganizationCapability, OrganizationMembership } from './organization-policy.js';

export const MAX_EVIDENCE_UPLOAD_BYTES = 10 * 1024 * 1024;

const allowedTransitions: Readonly<Record<EvidenceState, readonly EvidenceState[]>> = {
  uploaded: ['available', 'rejected', 'deleted'],
  available: ['rejected', 'deleted'],
  rejected: ['deleted'],
  deleted: [],
};

const uploadCapability: OrganizationCapability = 'record:create';
const metadataCapability: OrganizationCapability = 'record:read';
const stateCapability: OrganizationCapability = 'record:update';

export type EvidenceState = 'uploaded' | 'available' | 'rejected' | 'deleted';
export type EvidenceStage =
  'payment_verified' | 'delivery_reported' | 'acknowledged' | 'independently_verified';

export type EvidenceUploadMetadata = Readonly<{
  id: string;
  organizationWallet: string;
  contentType: 'application/pdf' | 'image/jpeg' | 'image/png';
  sizeBytes: number;
  sha256: string;
  state: EvidenceState;
  createdAt: string;
  updatedAt: string;
}>;

export type EvidenceAudit = (
  action: string,
  actor: string,
  summary: string,
  metadata?: Record<string, unknown>,
) => Promise<void>;

export interface EvidenceStorage {
  save(metadata: EvidenceUploadMetadata, bytes: Uint8Array): Promise<void>;
  getMetadata(id: string): Promise<EvidenceUploadMetadata | null>;
  transitionState(
    id: string,
    expectedState: EvidenceState,
    nextState: EvidenceState,
    updatedAt: string,
  ): Promise<EvidenceUploadMetadata | null>;
}

export type EvidenceUploadDependencies = {
  storage: EvidenceStorage;
  audit: EvidenceAudit;
  resolveOrganizationContext: (
    walletAddress: string,
    requestedOrgId: string | null | undefined,
  ) => Promise<OrganizationContextResult>;
  getMembership: (
    walletAddress: string,
    organizationWallet: string,
  ) => Promise<OrganizationMembership | null>;
  canPerform: (
    membership: OrganizationMembership | null | undefined,
    organizationWallet: string,
    capability: OrganizationCapability,
  ) => boolean;
  maxBytes?: number;
  now?: () => Date;
};

export class EvidenceUploadError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 413 | 415,
    message: string,
  ) {
    super(message);
    this.name = 'EvidenceUploadError';
  }
}

function detectContentType(bytes: Uint8Array): EvidenceUploadMetadata['contentType'] | null {
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return 'application/pdf';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

async function readBoundedUpload(
  source: AsyncIterable<Uint8Array>,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let sizeBytes = 0;
  for await (const chunk of source) {
    if (!(chunk instanceof Uint8Array)) {
      throw new EvidenceUploadError(400, 'Upload stream must contain byte chunks.');
    }
    sizeBytes += chunk.byteLength;
    if (sizeBytes > maxBytes) {
      throw new EvidenceUploadError(413, 'Evidence upload exceeds the size limit.');
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, sizeBytes);
}

function isEvidenceState(value: unknown): value is EvidenceState {
  return typeof value === 'string' && Object.hasOwn(allowedTransitions, value);
}

function publicMetadata(metadata: EvidenceUploadMetadata): EvidenceUploadMetadata {
  return {
    id: metadata.id,
    organizationWallet: metadata.organizationWallet,
    contentType: metadata.contentType,
    sizeBytes: metadata.sizeBytes,
    sha256: metadata.sha256,
    state: metadata.state,
    createdAt: metadata.createdAt,
    updatedAt: metadata.updatedAt,
  };
}

export function createEvidenceUploadService(dependencies: EvidenceUploadDependencies) {
  const maxBytes = dependencies.maxBytes ?? MAX_EVIDENCE_UPLOAD_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive safe integer.');
  }
  const now = dependencies.now ?? (() => new Date());

  async function authorize(
    actor: string,
    requestedOrgId: string | null | undefined,
    capability: OrganizationCapability,
  ): Promise<string> {
    const context = await dependencies.resolveOrganizationContext(actor, requestedOrgId);
    if (context.error) {
      throw new EvidenceUploadError(context.status, context.message);
    }
    const membership = await dependencies.getMembership(actor, context.organizationWallet);
    if (!dependencies.canPerform(membership, context.organizationWallet, capability)) {
      throw new EvidenceUploadError(403, 'Organization membership does not allow this action.');
    }
    return context.organizationWallet;
  }

  async function authorizeEvidence(
    actor: string,
    evidence: EvidenceUploadMetadata,
    capability: OrganizationCapability,
  ): Promise<void> {
    try {
      const organizationWallet = await authorize(actor, evidence.organizationWallet, capability);
      if (organizationWallet !== evidence.organizationWallet) {
        throw new EvidenceUploadError(403, 'Evidence belongs to a different organization.');
      }
    } catch (error) {
      if (error instanceof EvidenceUploadError) {
        throw new EvidenceUploadError(404, 'Evidence was not found.');
      }
      throw error;
    }
  }

  return {
    async upload(input: {
      actor: string;
      organizationId?: string | null;
      stream: AsyncIterable<Uint8Array>;
    }): Promise<EvidenceUploadMetadata> {
      const organizationWallet = await authorize(
        input.actor,
        input.organizationId,
        uploadCapability,
      );
      const bytes = await readBoundedUpload(input.stream, maxBytes);
      const contentType = detectContentType(bytes);
      if (!contentType) {
        throw new EvidenceUploadError(415, 'Evidence file type is not allowed.');
      }

      const createdAt = now().toISOString();
      const metadata: EvidenceUploadMetadata = {
        id: randomUUID(),
        organizationWallet,
        contentType,
        sizeBytes: bytes.byteLength,
        // A hash proves byte integrity, not truth or authenticity.
        sha256: createHash('sha256').update(bytes).digest('hex'),
        state: 'uploaded',
        createdAt,
        updatedAt: createdAt,
      };
      await dependencies.storage.save(metadata, bytes);
      await dependencies.audit('evidence_uploaded', input.actor, 'Uploaded evidence.', {
        evidenceId: metadata.id,
        organizationWallet,
        state: metadata.state,
        occurredAt: createdAt,
      });
      return metadata;
    },

    async getMetadata(actor: string, evidenceId: string): Promise<EvidenceUploadMetadata> {
      const metadata = await dependencies.storage.getMetadata(evidenceId);
      if (!metadata) throw new EvidenceUploadError(404, 'Evidence was not found.');
      await authorizeEvidence(actor, metadata, metadataCapability);
      return publicMetadata(metadata);
    },

    async changeState(
      actor: string,
      evidenceId: string,
      nextState: EvidenceState,
    ): Promise<EvidenceUploadMetadata> {
      if (!isEvidenceState(nextState)) {
        throw new EvidenceUploadError(400, 'Evidence state is invalid.');
      }
      const existing = await dependencies.storage.getMetadata(evidenceId);
      if (!existing) throw new EvidenceUploadError(404, 'Evidence was not found.');
      await authorizeEvidence(actor, existing, stateCapability);
      if (!allowedTransitions[existing.state].includes(nextState)) {
        throw new EvidenceUploadError(409, 'Evidence state transition is not allowed.');
      }

      const updatedAt = now().toISOString();
      const updated = await dependencies.storage.transitionState(
        evidenceId,
        existing.state,
        nextState,
        updatedAt,
      );
      if (!updated) throw new EvidenceUploadError(409, 'Evidence state changed concurrently.');
      await dependencies.audit('evidence_state_changed', actor, 'Changed evidence state.', {
        evidenceId,
        organizationWallet: existing.organizationWallet,
        fromState: existing.state,
        toState: nextState,
        occurredAt: updatedAt,
      });
      return publicMetadata(updated);
    },

    async recordStage(actor: string, evidenceId: string, stage: EvidenceStage): Promise<void> {
      if (
        stage !== 'payment_verified' &&
        stage !== 'delivery_reported' &&
        stage !== 'acknowledged' &&
        stage !== 'independently_verified'
      ) {
        throw new EvidenceUploadError(400, 'Evidence stage is invalid.');
      }
      const evidence = await dependencies.storage.getMetadata(evidenceId);
      if (!evidence) throw new EvidenceUploadError(404, 'Evidence was not found.');
      await authorizeEvidence(actor, evidence, stateCapability);

      await dependencies.audit('evidence_stage_recorded', actor, 'Recorded evidence stage.', {
        evidenceId,
        stage,
        occurredAt: now().toISOString(),
      });
    },
  };
}
