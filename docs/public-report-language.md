# Public report language and evidence limits

This document defines the plain-language caveats that every public AidTrace report must include.
The goal is to prevent readers from treating a payment record or transaction hash as proof of
delivery or as a statement about the real-world use of aid.

## Mandatory caveats

### 1 — Verified payment is not delivery proof

> "Verified" means the payment fields in this record—amount, asset, sender, and recipient
> wallet—matched a successful transaction on the Stellar network. It does not mean aid was
> received, used for its stated purpose, or that delivery was independently confirmed.

A verified status is a statement about on-chain data integrity, not about events in the
real world.

### 2 — Hash proves integrity, not truth

> The transaction hash proves that the on-chain record has not been altered since it was
> submitted. It does not prove that the purpose, beneficiary description, or note fields
> in the aid record are accurate.

Organisation staff enter record fields before or after a payment is made. Those fields are
published as submitted; AidTrace does not independently verify their content.

### 3 — Delivery and independent verification are separate

> Delivery confirmation and independent programme verification are outside the scope of
> AidTrace. A record appearing here does not mean an independent audit has taken place.

AidTrace records what was published and whether it matches the blockchain. Confirming that
aid reached the right people, in the right form, at the right time, requires separate
monitoring, evaluation, and reporting processes.

### 4 — Money sent and aid delivered are separate measures

> The disbursed total shown here represents money sent on-chain. It is not a measure of
> aid delivered, impact achieved, or beneficiaries reached.

The public ledger sums verified payments. That figure does not account for failed delivery,
returns, diversions, or in-kind aid not reflected in Stellar transactions.

## Public field allowlist

The transparency endpoint (`GET /api/transparency`) applies a privacy projection before
returning any record. The following fields are always visible to the public:

**Record-level**

| Field              | Description                                                 |
| ------------------ | ----------------------------------------------------------- |
| `id`               | Unique record identifier                                    |
| `amount`           | Disbursed amount (formatted)                                |
| `asset`            | Asset code (e.g. USDC)                                      |
| `assetIssuer`      | Asset issuer address, when present                          |
| `createdAt`        | Timestamp the record was created                            |
| `createdBy`        | Wallet that created the record                              |
| `date`             | Disbursement date                                           |
| `network`          | Stellar network (`testnet` or `mainnet`)                    |
| `note`             | Empty string when consent is withheld                       |
| `organization`     | Publishing organisation wallet                              |
| `organizationName` | Display name of the organisation                            |
| `purpose`          | Stated purpose of the disbursement                          |
| `recipient`        | Pseudonym (`Beneficiary-{12-hex}`) when consent is withheld |
| `recipientAddress` | Empty string when consent is withheld                       |
| `recipientConsent` | Whether the beneficiary consented to public identification  |
| `status`           | Verification status                                         |
| `txHash`           | Empty string when consent is withheld                       |
| `updatedAt`        | Last-updated timestamp                                      |
| `version`          | Record version counter                                      |

**Verification sub-object** (when present)

| Field           | Description                                            |
| --------------- | ------------------------------------------------------ |
| `amount`        | Amount found on-chain                                  |
| `asset`         | Asset found on-chain                                   |
| `assetIssuer`   | Asset issuer found on-chain                            |
| `checkedAt`     | Timestamp of the last verification check               |
| `differences`   | List of field names that did not match                 |
| `network`       | Stellar network the transaction was checked on         |
| `reason`        | Human-readable explanation of the verification outcome |
| `sourceAccount` | Sending account found on-chain                         |
| `status`        | `verified`, `mismatch`, `not-found`, or `unverified`   |

**Fields always withheld** when `recipientConsent` is `false`

- `recipient` real name → replaced with stable HMAC pseudonym
- `recipientAddress` → empty string
- `txHash` → empty string
- `note` → empty string
- `verification.destination`
- `verification.link`
- `verification.createdAt`
- `verification.ledger`
- `verification.memo`
- `verification.memoType`
- `verification.reference`

Beneficiary data and evidence files never appear in public API responses.

## Separation of concerns

| Measure                  | What it means                                            |
| ------------------------ | -------------------------------------------------------- |
| Money sent               | The total disbursed on-chain in verified transactions    |
| Aid delivered            | Whether the beneficiary received the aid as intended     |
| Independent verification | Third-party audit or monitoring — outside AidTrace scope |

These three measures are distinct. A record appearing as "verified" on this ledger satisfies
only the first criterion.

## Placement in the UI

Caveats must appear:

1. In the section description beneath the "Published aid records" heading (one sentence).
2. In a dedicated `<ReportCaveats>` block rendered by `ProgrammePage` before the records
   table, containing all four numbered caveats above.
3. In the `panel-foot` element at the bottom of the public ledger panel.

The language must not be hidden behind a collapsed control or placed solely in a tooltip.
