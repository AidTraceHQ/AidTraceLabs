import type { EvidenceAudit, EvidenceUploadMetadata } from './evidence-upload.js';
import type { EvidenceDownload, EvidenceDownloadStorage } from './evidence-access.js';

export type AuditorEvidenceAccessBasis = 'auditor';

export interface AuditorEvidenceAccessDependencies {
  storage: EvidenceDownloadStorage;
  audit: EvidenceAudit;
  /** Programmes the organization runs, newest first. */
  listProgrammes: (organizationWallet: string) => Promise<string[]>;
  /** True only while the wallet holds an active assignment for the programme. */
  hasActiveAssignment: (reviewerWallet: string, programmeId: string) => Promise<boolean>;
  /** True when the wallet is a member of the organization and therefore conflicted. */
  isOrganizationMember: (walletAddress: string, organizationWallet: string) => Promise<boolean>;
  now?: () => Date;
}

export class AuditorEvidenceAccessError extends Error {
  constructor(
    readonly status: 401 | 404,
    message: string,
  ) {
    super(message);
    this.name = 'AuditorEvidenceAccessError';
  }
}

function notFound(): AuditorEvidenceAccessError {
  return new AuditorEvidenceAccessError(404, 'Evidence was not found.');
}

export function createAuditorEvidenceAccessService(
  dependencies: AuditorEvidenceAccessDependencies,
) {
  const now = dependencies.now ?? (() => new Date());

  async function accessBasis(
    actor: string,
    evidence: EvidenceUploadMetadata,
  ): Promise<AuditorEvidenceAccessBasis | null> {
    if (await dependencies.isOrganizationMember(actor, evidence.organizationWallet)) return null;
    const programmeIds = await dependencies.listProgrammes(evidence.organizationWallet);
    for (const programmeId of programmeIds) {
      if (await dependencies.hasActiveAssignment(actor, programmeId)) return 'auditor';
    }
    return null;
  }

  return {
    /**
     * Returns a file to an assigned, non-conflicted auditor for evidence of an organization whose
     * programme they actively review. Read-only: no upload, edit or delete path exists here.
     * `actor` is the wallet from the verified session, or null when there is no session.
     */
    async download(actor: string | null, evidenceId: string): Promise<EvidenceDownload> {
      if (!actor) throw new AuditorEvidenceAccessError(401, 'Sign in to access evidence.');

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

export type AuditorEvidenceAccessService = ReturnType<typeof createAuditorEvidenceAccessService>;
