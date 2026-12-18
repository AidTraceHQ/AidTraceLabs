# Published Accountability Summary Contract

This document defines the stable, public response contract for the accountability summary exposed alongside the public transparency API. It lets readers distinguish funding stages, payment checks, delivery, acknowledgement, and review, while exposing only approved information.

The summary is an explicit field allowlist. Beneficiary data, evidence files, and internal record identifiers are never part of a public response. Money sent and aid delivered remain separate measures: no field combines payment state with delivery state, and no total merges committed, approved, allocated, disbursed, and verified amounts into a single figure.

## Response shape

```json
{
  "summary": {
    "funding": {
      "committed": "1000.00",
      "approved": "800.00",
      "allocated": "500.00",
      "disbursed": "200.00"
    },
    "payments": {
      "verified": "150.00"
    },
    "delivery": null
  }
}
```

All monetary values are strings of decimal units (not stroops), matching the existing public API amount convention.

## Fields

| Field                       | Source                                       | Meaning                                                                                                                                  |
| --------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `summary.funding.committed` | Funding commitment history `committedAmount` | Total amount the organization has committed to the programme.                                                                            |
| `summary.funding.approved`  | Funding commitment history `approvedAmount`  | Subset of the committed amount approved for disbursement.                                                                                |
| `summary.funding.allocated` | Funding commitment history `allocatedAmount` | Subset of the approved amount allocated to specific aid records.                                                                         |
| `summary.funding.disbursed` | Funding commitment history `disbursedAmount` | Subset of the allocated amount sent via disbursement batches.                                                                            |
| `summary.payments.verified` | Verified payment totals (`moneySent`)        | Amount of disbursed funds matched to a verified on-chain transaction. Separate from `disbursed`: a disbursement may not yet be verified. |
| `summary.delivery`          | None reported                                | Always `null`. Aid delivered is a separate measure and is not inferred from payment movement.                                            |

## Stage separation

`committed`, `approved`, `allocated`, `disbursed`, and `verified` are reported as independent fields. Advancing one stage does not imply the others have advanced: a committed amount is not automatically approved, an approved amount is not automatically allocated, an allocated amount is not automatically disbursed, and a disbursed amount is not automatically verified.

No field combines payment and delivery states. There is no `total`, `spent`, `reached`, or `delivered` figure that merges these stages. `aid delivered` is never reported as a number.

## What is never exposed

- beneficiary names, wallets, or IDs
- evidence files and their storage keys
- internal record identifiers and audit metadata
- any combined payment-and-delivery total

## Consistency with other public routes

This contract mirrors the privacy rules of `GET /api/transparency` and `GET /api/public/programmes/:id`: public fields are allowlisted, beneficiary data and evidence files stay private, and money sent stays separate from aid delivered. See [Public API](public-api.md).
