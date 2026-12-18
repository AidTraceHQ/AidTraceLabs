# Evaluation: optional on-chain evidence hash anchoring

Status: evaluation only (issue #304). This page is documentation. It changes no production or MVP code, adds no Soroban contract, adds no dependency, and does not touch fund execution.

## Summary and recommendation

**No-go for the MVP and for production. Revisit only if a concrete external-audit requirement appears.**

PostgreSQL plus read-only Horizon already answers the question AidTrace exists to answer: did a matching Stellar payment happen? Anchoring an evidence hash on-chain would add a second question, "did this document exist at this time?", at the cost of a signing key, fees, a new failure mode, and new privacy risk. For the one use case below, a hash stored in PostgreSQL gives most of the integrity value without any of that cost. If a prototype is ever built, it must follow the isolation rules in this page.

## Background

- AidTrace stores records, verification history, and audit events in PostgreSQL. It reads Stellar through Horizon, read-only. See [architecture](architecture.md) and [payment verification](payment-verification.md).
- AidTrace never signs, submits, holds, or releases funds.
- Public records use a consent-aware projection that pseudonymizes the beneficiary and withholds selected identifiers. See [security](security.md).

## What "anchoring" means here

Compute a cryptographic digest (for example SHA-256) of an evidence file or evidence manifest. Publish only that digest, with no other data, in a Stellar transaction (for example a `manage_data` entry or a memo hash) so that anyone can later show that a byte sequence with that digest existed no later than the ledger close time.

## One bounded use case

**Tamper-evidence for a closed record's evidence bundle, for an external auditor.**

When an organization marks a record as closed, the server would build a manifest of the stored evidence (file digests only, sorted, with a record-scoped random salt), hash the manifest, and optionally publish that single digest. Later, an auditor given the same bundle can recompute the digest and see that it matches a value that was fixed on a public ledger at a known time.

### Value

- Shows that a bundle was not altered after anchoring, independent of AidTrace's database and of its operators.
- Gives an auditor a timestamp that does not rely on trusting AidTrace.

### Cost and complexity

- A funded Stellar account whose secret key must be held and rotated. This is a new high-value secret and a new thing to compromise. AidTrace holds no signing keys today.
- Network fees, sequence-number handling, retries, and confirmation tracking. The server would have to submit transactions, which breaks the current "read-only Horizon" boundary.
- A new failure mode: anchor submission can fail or lag while the record is otherwise fine.
- Ongoing work on salt storage, manifest versioning, and re-anchoring when evidence is corrected.
- Testnet resets would invalidate test anchors. Mainnet anchors cannot be deleted.

### Cheaper alternative inside the current architecture

Store the manifest digest and a creation timestamp in PostgreSQL, and include it in the audit event. Export it with the record. This detects accidental changes and casual tampering. It does not protect against someone with database write access, which is the one thing anchoring adds. That gap is only worth the cost if an auditor or funder requires an external timestamp.

## What a hash proves, and what it does not

**A hash is not truth.** A digest proves only that a specific byte sequence existed at or before a point in time. It does not prove that:

- the document is authentic, genuine, or issued by who it claims;
- its contents are accurate or valid;
- the person who submitted it is who they claim to be;
- aid was delivered, received, or used;
- the payment it relates to happened. Payment status continues to come only from the Horizon check.

An anchored hash of a forged document is a permanent timestamp of a forgery. Any UI, export, or doc that mentions an anchor must say so and must never display it as "verified", "certified", or "trusted".

## Privacy guarantees (non-negotiable)

1. **Evidence stays private.** Evidence files and their content stay off-chain, in access-controlled storage, and are never published, linked from, or embedded in a ledger entry.
2. **Nothing but a digest goes on-chain.** No raw file contents, no beneficiary name, wallet, contact details, location, note, record ID, organization name, or any other beneficiary data. Not even encoded, compressed, or encrypted.
3. **The digest must not be derived from a small guessable input.** Hash only files or manifests with enough entropy, and always add a record-scoped random salt that is stored privately (see pre-image attacks below).
4. **The anchor is not part of the public projection.** Anchor details are never shown in the public record view, so that a public record cannot be linked to a ledger entry unless the organization chooses to disclose it to an auditor.
5. **No consent bypass.** Anchoring cannot override the consent-aware projection or reveal anything it withholds.

## Threat model

| Threat                           | Description                                                                                                                                                                                                | Mitigation / position                                                                                                                                                                               |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Correlation and linking          | The anchoring account, ledger time, and fee patterns link anchors to one organization, and to each other. Observers could count records, time them against payments, or tie an anchor to a public payment. | Anchors are optional. Use no shared identifiers across anchors. Accept that the organization and timing are visible; if that is unacceptable for a program, do not anchor. Never anchor per person. |
| Pre-image and dictionary attacks | If the input is small or predictable (a short form, a known template, a name plus ID number), an attacker can hash guesses and confirm a match, which leaks the content.                                   | Anchor only a salted digest of a manifest of file digests. Keep the salt private. Never hash raw personal fields. Do not anchor low-entropy evidence.                                               |
| Key compromise                   | A stolen signing key lets an attacker publish false anchors under the organization's account, or drain its fees balance.                                                                                   | Use a dedicated, minimally funded account with nothing else on it. This account must never be a fund or release account. Document rotation. Treat anchors made after a compromise as untrusted.     |
| False sense of "hash = truth"    | Users, funders, or the public read an anchor as proof the evidence is real or that aid was delivered.                                                                                                      | State the limits in every surface. Use neutral wording ("digest recorded at time T"). Do not show it as a verification status. Do not let it influence `verified`.                                  |
| Permanence                       | Ledger entries cannot be removed. A mistaken or later-disputed anchor stays public forever.                                                                                                                | Only digests are published, so there is nothing to erase. Right-to-erasure is handled by deleting the private evidence and salt, which makes the digest unlinkable.                                 |
| Operator or database tampering   | Someone with database write access alters evidence and the stored digest together.                                                                                                                         | This is the case anchoring helps with, and the main reason to consider it.                                                                                                                          |
| Scope creep into funds           | A signing key in the server is later reused to move money.                                                                                                                                                 | Separate account, separate secret, no payment code path. See isolation below.                                                                                                                       |

## Isolation requirements for any prototype

If a prototype is ever built, all of the following apply:

- **Opt-in and off by default.** Gated by an explicit setting; with it off, AidTrace behaves exactly as it does today.
- **Separate from production and the MVP.** Prototype code lives outside the production request path, runs against Stellar testnet only, and uses its own database or no database. It is not merged into the MVP flows, and the MVP does not depend on it.
- **No access to beneficiary data.** It receives only precomputed digests. It has no database access to beneficiary, recipient, wallet, note, or evidence tables, and it can read no evidence files.
- **No fund execution.** It must not sign, submit, hold, or release funds, must not touch the payment record flow, and must not share a key, account, or code path with any payment function. Its account holds only enough XLM for fees.
- **No Soroban contract and no new on-chain logic.** A plain data entry or memo is the most that would be considered, and this evaluation adds none.
- **No effect on verification.** An anchor, present or missing, never changes a record's verification status.
- **Removable.** Deleting the prototype leaves production behavior and data unchanged.

## Go / no-go

| Question                                                                  | Answer                                                                                                     |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Does anchoring add value beyond PostgreSQL + read-only Horizon today?     | Marginally. Only an external, operator-independent timestamp. Horizon already covers the payment itself.   |
| Is that value worth a signing key, fees, and new privacy risk in the MVP? | No.                                                                                                        |
| Recommendation                                                            | **No-go** for the MVP and production.                                                                      |
| What would change it                                                      | A funder or auditor who requires an independent timestamp of evidence, with a named owner for key custody. |
| Interim step                                                              | Optionally store a salted manifest digest in PostgreSQL and the audit log. No on-chain component.          |

## Out of scope

Evidence file upload and storage, any change to the public projection, any Soroban contract, mainnet anchoring, and any code or dependency change.
