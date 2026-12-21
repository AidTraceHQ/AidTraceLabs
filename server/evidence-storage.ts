import { createHash } from 'node:crypto';
import type { EvidenceState, EvidenceUploadMetadata } from './evidence-upload.js';
import type { EvidenceDownloadStorage } from './evidence-access.js';

const stateTransitions: Readonly<Record<EvidenceState, readonly EvidenceState[]>> = {
  uploaded: ['available', 'rejected', 'deleted'],
  available: ['rejected', 'deleted'],
  rejected: ['deleted'],
  deleted: [],
};

const digestPattern = /^[0-9a-fA-F]{64}$/;

export type EvidenceStorageProvider = 'in-memory';

export interface PrivateEvidenceStorageOptions {
  provider: EvidenceStorageProvider;
}

/** A privately retrieved evidence object: metadata plus the stored bytes. */
export type RetrievedEvidence = Readonly<{
  metadata: EvidenceUploadMetadata;
  bytes: Uint8Array;
}>;

/**
 * Verifies that `bytes` hash to `sha256`. A matching digest proves byte
 * integrity only: it says nothing about truth, authenticity, or contents.
 */
export function evidenceDigestMatches(bytes: Uint8Array, sha256: string): boolean {
  if (!digestPattern.test(sha256)) return false;
  return createHash('sha256').update(bytes).digest('hex') === sha256;
}

/**
 * In-memory private evidence storage adapter.
 *
 * Evidence is private by default. Bytes are keyed by evidence id and are never
 * published through a public bucket or an unauthenticated URL. Callers must be
 * authorized by the surrounding service (see createEvidenceUploadService and
 * createEvidenceAccessService) before anything is read or written.
 *
 * This is the default provider. Swap in another provider (S3, GCS, Azure,
 * on-prem) by implementing the same interface; the provider name and any
 * connection settings are passed through `PrivateEvidenceStorageOptions`, and
 * no provider may create a public bucket or hand out unauthenticated URLs.
 */
export class InMemoryEvidenceStorage implements EvidenceDownloadStorage {
  private readonly metadata = new Map<string, EvidenceUploadMetadata>();
  private readonly bytesById = new Map<string, Uint8Array>();

  /**
   * Privately stores evidence bytes under its evidence id. The supplied sha256
   * must match the bytes exactly; otherwise nothing is stored.
   */
  async put(metadata: EvidenceUploadMetadata, bytes: Uint8Array): Promise<void> {
    if (!evidenceDigestMatches(bytes, metadata.sha256)) {
      throw new Error('Evidence sha256 does not match the supplied bytes.');
    }
    this.metadata.set(metadata.id, metadata);
    this.bytesById.set(metadata.id, Buffer.from(bytes));
  }

  /**
   * Privately reads evidence bytes by id. Returns null when the id is unknown
   * or the stored bytes no longer match their recorded digest, so a corrupted
   * or tampered object is never returned.
   */
  async get(id: string): Promise<RetrievedEvidence | null> {
    const metadata = this.metadata.get(id);
    const bytes = this.bytesById.get(id);
    if (!metadata || !bytes) return null;
    if (!evidenceDigestMatches(bytes, metadata.sha256)) return null;
    return { metadata, bytes };
  }

  async save(metadata: EvidenceUploadMetadata, bytes: Uint8Array): Promise<void> {
    await this.put(metadata, bytes);
  }

  async getMetadata(id: string): Promise<EvidenceUploadMetadata | null> {
    const result = await this.get(id);
    return result ? result.metadata : null;
  }

  async readBytes(id: string): Promise<Uint8Array | null> {
    const result = await this.get(id);
    return result ? result.bytes : null;
  }

  async transitionState(
    id: string,
    expectedState: EvidenceState,
    nextState: EvidenceState,
    updatedAt: string,
  ): Promise<EvidenceUploadMetadata | null> {
    const current = this.metadata.get(id);
    if (!current || current.state !== expectedState) return null;
    if (!stateTransitions[current.state].includes(nextState)) return null;
    const updated = { ...current, state: nextState, updatedAt };
    this.metadata.set(id, updated);
    return updated;
  }

  /** Number of stored evidence objects. */
  size(): number {
    return this.metadata.size;
  }
}

/** Creates the default in-memory private evidence storage provider. */
export function createInMemoryEvidenceStorage(
  options: PrivateEvidenceStorageOptions,
): InMemoryEvidenceStorage {
  if (options.provider !== 'in-memory') {
    throw new Error('Unsupported evidence storage provider: ' + options.provider);
  }
  return new InMemoryEvidenceStorage();
}
