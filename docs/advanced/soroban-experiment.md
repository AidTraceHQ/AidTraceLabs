# Bounded Soroban accountability experiment

Status: proposal only (issue #303). This document evaluates a bounded Soroban experiment. It introduces no Soroban contract, no deployment, no escrow, no dependency changes, and no changes to the MVP or production API.

## Summary and position

**Bounded, testnet-only, and strictly outside the MVP.**

AidTrace's production architecture uses PostgreSQL for aid records, verification history, and audit events, and queries Stellar read-only through Horizon (see [architecture](../architecture.md) and [payment verification](../payment-verification.md)). Adding a Soroban smart contract to the MVP would introduce signing keys, transaction fees, contract maintenance, and new failure modes without helping answer AidTrace's core question: whether a matching Stellar payment occurred.

This proposal defines **one bounded experiment** to evaluate whether a minimal Soroban attestation contract adds external accountability value for AidTrace 2.0, while guaranteeing zero impact on funds, beneficiary privacy, or the MVP.

## One bounded use case

**Append-only attestation of opaque, salted batch-audit commitments for external auditors.**

When an organization closes an internal audit or disbursement-batch review, an isolated experimental CLI/worker (running outside the production API) computes a salted cryptographic commitment (`SHA-256`) over a non-PII manifest of internal batch/audit metadata and records `(commitment_hash, ledger_timestamp)` in a minimal testnet-only Soroban contract.

- **What it stores:** Only a 32-byte commitment digest and a ledger timestamp/sequence.
- **What it proves:** That a specific, salted commitment existed on-chain no later than a given ledger close time, independent of AidTrace's PostgreSQL database.
- **What it does not prove:** It does not prove payment validity (which remains strictly Horizon's responsibility), beneficiary receipt, document authenticity, or aid impact.

## Non-negotiable boundaries (no funds, no beneficiary data)

1. **No fund control or escrow:** The experimental contract has no token/SAC interface, holds no XLM or Stellar assets, cannot sign, initiate, hold, or release payments, and shares no keys or accounts with any payment flow.
2. **No beneficiary data on-chain:** No beneficiary names, wallet addresses, contact details, locations, notes, disbursement amounts, or raw evidence files are ever passed to, stored in, or emitted by the contract—not even encoded or encrypted.
3. **Salted, high-entropy commitments only:** Commitments must be computed from high-entropy manifests with a private, record/batch-scoped random salt stored off-chain so low-entropy inputs cannot be brute-forced.
4. **No effect on verification or public projection:** Contract state never alters `aid_records.status`, never overrides consent-aware public projections, and is never exposed on the public ledger UI.

## Threat model

| Threat                                | Description                                                                                                      | Mitigation / boundary                                                                                                                                |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Scope creep into fund custody**     | A Soroban contract or its signing key is later extended to hold, escrow, or release aid funds.                   | Contract has no asset transfer/SAC logic and holds zero balances beyond fee-sponsoring testnet XLM. Separate account, separate repo/module boundary. |
| **Beneficiary PII leakage**           | Beneficiary names, wallets, or amounts are hashed without salt or included in contract events/storage.           | Only salted 32-byte digests of non-PII batch manifests are permitted. Raw personal fields are never hashed or passed to the experiment.              |
| **Pre-image / dictionary attack**     | An attacker guesses predictable inputs (e.g., `recipient + amount`) and matches them against an on-chain digest. | Require a private random salt per commitment stored off-chain; never commit to low-entropy single fields.                                            |
| **Correlation & timing analysis**     | Repeated invocations from a single testnet account reveal an organization's batch cadence.                       | Experiment is opt-in, testnet-only, and never linked to public record IDs or public API responses.                                                   |
| **Signing key compromise**            | Compromise of the experimental submitter key allows bogus commitments to be appended.                            | Key is isolated to testnet, holds no real funds, and cannot modify production PostgreSQL records or payment verification.                            |
| **False sense of "on-chain = truth"** | Observers mistake an on-chain commitment for verified aid delivery or verified payment.                          | Documentation and any experimental output must label commitments strictly as timestamped digests, never as `verified`.                               |
| **Immutability / testnet reset**      | Mistaken commitments persist until testnet reset, or testnet resets wipe experimental state.                     | No PII is ever committed (so erasure is handled by deleting the private off-chain salt/manifest); testnet resets are expected and harmless.          |

## Separation from production API and MVP

To ensure the MVP and production API remain completely decoupled:

- **Code isolation:** Any future prototype code must live outside `server/` and `src/` (e.g., in an isolated `experiments/` workspace or separate repository) and must not be imported by the Express server, Vite frontend, or migration runner.
- **Process & database isolation:** The experiment must not connect to the production PostgreSQL database with write privileges (and preferably consumes only exported, pre-computed digests).
- **Network isolation:** Strictly **Stellar testnet** only; mainnet deployment is explicitly out of scope.
- **Feature flag / opt-in:** Disabled by default; removing the experiment leaves production behavior, tests, and schema 100% untouched.
- **No MVP dependency:** No MVP milestone, API endpoint, or UI flow depends on this experiment.

## Out of scope

- Deploying or invoking any Soroban contract on testnet or mainnet.
- Escrow, fund custody, programmable disbursement, or payment release logic.
- Any modification to `server/`, `src/`, `migrations/`, or the MVP roadmap.
