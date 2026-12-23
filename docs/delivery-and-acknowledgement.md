# Delivery reporting and beneficiary acknowledgement

This page describes what AidTrace records about aid delivery and about a beneficiary acknowledging
a payment, and what it never claims about either. It is written from `server/records.ts` (record
fields, the consent-aware projection, beneficiary access), `server/auth.ts` (the one-time wallet
challenge), `migrations/018_disbursement_batches.sql` (delivery-reporting batches), and
`migrations/027_disputes.sql` (disputes about a recorded claim). Payment checks are covered separately
in [payment verification](payment-verification.md).

## Reported delivery is not verified delivery

Two kinds of information sit on a record, and they do not support the same conclusions:

- **Reported** details are entered by the organization that creates the record: the recipient,
  purpose, amount, asset, disbursement date, note, any batch membership, and the consent flag
  described below. The organization can edit them until the record is voided. They are claims by
  the reporter, and the reporter can change them.
- **Independently verified** details come from the Stellar payment check. Even a `verified` record
  only means that one successful payment operation on the selected network matched the recorded
  organization wallet, recipient wallet, amount, asset, and issuer.

AidTrace performs no independent delivery check. It stores no delivery date, no confirmation from
the beneficiary that anything arrived, no goods or services evidence, and no usage outcome, and it
draws no conclusion from a batch or a dispute. A record's `verification.status` is the result of a
payment check, never a delivery result. The public summary amounts are money recorded as sent; they
are not a measure of aid delivered, and AidTrace reports no delivery figure. See
[public API](public-api.md).

## The four batch states are labels, not outcomes

Programme-scoped disbursement batches group records for delivery reporting. A batch carries exactly
one state, entered by the organization, and each state means only what this table says:

| State        | Meaning                                                                                                                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `draft`      | The organization is still forming the batch. Membership is grouping only; nothing is implied about any payment or about any delivery.     |
| `open`       | The organization reports the batch as in progress. The label says nothing about whether recorded payments were made or verified.          |
| `reconciled` | The organization reports that it finished reconciling the batch against its own records. The claim is the organization's, not AidTrace's. |
| `cancelled`  | The organization withdrew the batch as a grouping. The label is kept; the linked records are unchanged and still counted in totals.       |

Rules that follow from the implemented schema:

- The states are mutually exclusive: one batch, one state, set by the organization and changeable by
  it. No state is set automatically, and no state is derived from a payment check.
- Do not sum them. Counts and amounts are reported per state and must never be added across states,
  combined into one figure, or presented as a delivery total. Summing states mixes withdrawn and
  in-progress groupings into a number that means nothing.
- Batch totals come from the `disbursement_batch_totals` view, which groups linked records per
  batch and asset and returns record counts and exact stroop sums. The view has no state column and
  sums nothing across states; a cancelled batch's linked records still count until they are
  unlinked.
- This is schema only. Programmes and batches exist as database structures from migration 018. No
  HTTP route reads or writes them, and no route returns a batch total. The routes that exist are
  listed in [API routes](api.md).

## Beneficiary acknowledgement

What exists today is one stored flag:

- `recipient_consent` is a boolean on each aid record, entered by the organization when the record
  is created and changed whenever the record is edited. It is returned as `recipientConsent`. A
  non-boolean value is rejected with `400`.
- The flag controls disclosure, nothing else. Without consent, public responses replace the
  recipient name with a stable pseudonym and withhold the recipient wallet, transaction hash, note,
  and selected verification details. With consent, the record is returned in full.
- Editing the flag raises the record's `version` and resets its payment check to `pending` or
  `unverified`, like any other edit.
- Consent is not gathered from the beneficiary. No beneficiary signature, statement, timestamp, or
  acknowledgement code is stored, and AidTrace keeps no evidence that consent was given. The record
  form asks the creator to confirm that they hold explicit consent; the API stores only the boolean.
- Beneficiary access is read-only. An admin can assign the beneficiary role to a wallet. A
  beneficiary session can list records addressed to its own wallet through `GET /api/beneficiary`,
  and the single-record route reveals private fields to the matching recipient wallet. Beneficiaries
  cannot create, edit, or void records.

What does not exist: a wallet-signed acknowledgement. Exploring signature evidence without
implying that wallet control establishes identity or informed consent is tracked in
[the beneficiary acknowledgement issue](issues/09-beneficiary-wallet-acknowledgment.md). Until such
a change lands and is reviewed, nothing in AidTrace may be described as beneficiary-signed or as
proof of consent.

## One-time codes

AidTrace issues no beneficiary acknowledgement code, and no code of any kind is needed to
acknowledge a record. The only one-time credential behaviour is wallet sign-in:
`POST /api/auth/challenge` returns a message bound to the configured origin, the address, and the
network, with a five-minute expiry. Each challenge is single-use; reuse is rejected, and an expired
challenge must be replaced with a fresh one. Signing that message proves control of the wallet at
that moment. It never proves the signer's identity, beneficiary status, or agreement to anything.

If an acknowledgement code is added later, it must be single-use and expiry-bound, and it must be
treated as a secret: delivered only to its intended holder, never stored in plain text, and never
written to logs, audit rows, or documentation. This page deliberately contains no sample code,
token, or secret value; every example elsewhere in the documentation uses synthetic data only.

## Disputes about delivery

A dispute challenges a recorded claim without changing it. A dispute row names the record it
challenges, the wallet that opened it, a reason, and a claim type of `payment`, `delivery`, or
`evidence`. Its own state is `open`, `under-review`, `resolved`, or `dismissed`; a person sets it,
nothing resolves it automatically, and the original fields of the dispute are never rewritten.
Opening or deciding a dispute writes nothing to the linked record. As with batches, this is schema
only today: migration 027 defines disputes, and no HTTP route exposes them. A delivery dispute is
recorded disagreement, not a finding that delivery did or did not happen.

## What AidTrace never does

- It reports no delivery figure and no delivery status, and it never presents a payment result as
  one.
- It never sums record statuses or batch states into a combined total; each status and each state
  is reported separately.
- It stores no beneficiary signature, consent evidence, or acknowledgement code, and it claims
  neither identity nor informed consent from wallet control.
- Its documentation and examples contain no secrets, tokens, or real beneficiary data.

See also [payment verification](payment-verification.md), the
[payment recording boundary](payment-recording.md), [public API](public-api.md),
[API routes](api.md), [backend design](backend-design.md), and [security](security.md).
