import type { EvidenceAudit, EvidenceStorage, EvidenceUploadMetadata } from './evidence-upload.js';
import type { OrganizationCapability, OrganizationMembership } from './organization-policy.js';

const downloadCapability: OrganizationCapability = 'record:read';

export type EvidenceAccessBasis = 'organization' | 'reviewer';

/** The file returned to an authorized caller. It never carries a storage key or URL. */
export type EvidenceDownload = Readonly<{
  id: string;
  contentType: EvidenceUploadMetadata['contentType'];
  sizeBytes: number;
  sha256: string;
  bytes: Uint8Array;
}>;

export interface EvidenceDownloadStorage extends Pick<EvidenceStorage, 'getMetadata'> {
  /** Reads a file by evidence ID. The storage key stays inside the adapter. */
  readBytes(id: string): Promise<Uint8Array | null>;
}

export type EvidenceAccessDependencies = {
  storage: EvidenceDownloadStorage;
  audit: EvidenceAudit;
  getMembership: (
    walletAddress: string,
    organizationWallet: string,
  ) => Promise<OrganizationMembership | null>;
  canPerform: (
    membership: OrganizationMembership | null | undefined,
    organizationWallet: string,
    capability: OrganizationCapability,
  ) => boolean;
  /** True only while the wallet has an active review assignment covering this evidence. */
  isAssignedReviewer: (walletAddress: string, evidenceId: string) => Promise<boolean>;
  now?: () => Date;
};

export class EvidenceAccessError extends Error {
  constructor(
    readonly status: 401 | 404,
    message: string,
  ) {
    super(message);
    this.name = 'EvidenceAccessError';
  }
}

// Missing, unavailable and unauthorized evidence look the same, so a guessed ID reveals nothing.
function notFound(): EvidenceAccessError {
  return new EvidenceAccessError(404, 'Evidence was not found.');
}

export function createEvidenceAccessService(dependencies: EvidenceAccessDependencies) {
  const now = dependencies.now ?? (() => new Date());

  async function accessBasis(
    actor: string,
    evidence: EvidenceUploadMetadata,
  ): Promise<EvidenceAccessBasis | null> {
    const membership = await dependencies.getMembership(actor, evidence.organizationWallet);
    if (dependencies.canPerform(membership, evidence.organizationWallet, downloadCapability)) {
      return 'organization';
    }
    return (await dependencies.isAssignedReviewer(actor, evidence.id)) ? 'reviewer' : null;
  }

  return {
    /**
     * Returns a file to the submitting organization or an assigned reviewer.
     * `actor` is the wallet from the verified session, or null when there is no session.
     */
    async download(actor: string | null, evidenceId: string): Promise<EvidenceDownload> {
      if (!actor) throw new EvidenceAccessError(401, 'Sign in to access evidence.');

      const evidence = await dependencies.storage.getMetadata(evidenceId);
      if (!evidence) throw notFound();
      const basis = await accessBasis(actor, evidence);
      if (!basis || evidence.state !== 'available') throw notFound();

      const bytes = await dependencies.storage.readBytes(evidence.id);
      if (!bytes) throw notFound();

      // Audit before returning: if the event cannot be written, no file is released.
      await dependencies.audit('evidence_downloaded', actor, 'Downloaded evidence.', {
        evidenceId: evidence.id,
        organizationWallet: evidence.organizationWallet,
        accessBasis: basis,
        occurredAt: now().toISOString(),
      });

      return {
        id: evidence.id,
        contentType: evidence.contentType,
        sizeBytes: evidence.sizeBytes,
        sha256: evidence.sha256,
        bytes,
      };
    },
  };
}
