/**
 * ProgrammePage — public section header for the transparency ledger.
 *
 * Renders the section description and four plain-language caveats that every
 * public report must display, as specified in docs/public-report-language.md.
 *
 * Rules enforced here:
 *   1. Verified payment is not delivery proof.
 *   2. A transaction hash proves integrity, not truth.
 *   3. Delivery and independent verification are separate from on-chain verification.
 *   4. Money sent and aid delivered are separate measures.
 */

import { ShieldCheck } from 'lucide-react';

export type ProgrammePageProps = {
  /** Total number of records visible under the current filters. */
  recordCount: number;
};

/**
 * ReportCaveats renders the four mandatory plain-language notices.
 * It is exported separately so tests can assert on individual caveat text
 * without rendering the full page header.
 */
export function ReportCaveats() {
  return (
    <div className="report-caveats" data-testid="report-caveats">
      <ul className="report-caveats-list">
        <li data-testid="caveat-payment-not-delivery">
          <strong>Verified payment is not delivery proof.</strong> &ldquo;Verified&rdquo; means the
          payment fields—amount, asset, sender, and recipient wallet—matched a successful Stellar
          transaction. It does not mean aid was received or used for its stated purpose.
        </li>
        <li data-testid="caveat-hash-integrity">
          <strong>A hash proves integrity, not truth.</strong> The transaction hash confirms the
          on-chain record has not been altered. It does not validate the purpose, beneficiary
          description, or note entered by the publishing organisation.
        </li>
        <li data-testid="caveat-delivery-separate">
          <strong>Delivery and independent verification are separate.</strong> A record appearing
          here does not mean an independent audit has taken place. Confirming that aid reached the
          right people requires separate monitoring and evaluation processes outside AidTrace.
        </li>
        <li data-testid="caveat-money-vs-aid">
          <strong>Money sent and aid delivered are separate measures.</strong> Disbursed totals
          represent payments sent on-chain in verified transactions. They are not measures of aid
          delivered, impact achieved, or beneficiaries reached.
        </li>
      </ul>
    </div>
  );
}

/**
 * ProgrammePage is the section header component for the public transparency ledger.
 * It owns the eyebrow label, heading, one-line description, and the ReportCaveats block.
 */
export function ProgrammePage({ recordCount: _recordCount }: ProgrammePageProps) {
  return (
    <div className="programme-page-header">
      <p className="eyebrow">
        <ShieldCheck size={14} /> PUBLIC LEDGER
      </p>
      <h2>Published aid records</h2>
      <p>
        Records are public. Verified means the payment fields matched a successful Stellar
        transaction—not that aid was delivered.
      </p>
      <ReportCaveats />
    </div>
  );
}
