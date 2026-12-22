# Synthetic AidTrace 2.0 demo data

The demo seed (`scripts/seed-aidtrace-demo.ts`) loads fictional organizations,
beneficiaries, and payments into a disposable database so contributors can
exercise the full AidTrace 2.0 workflow without real beneficiary information.

## What is seeded

| Entity        | Count | Notes                                                                              |
| ------------- | ----- | ---------------------------------------------------------------------------------- |
| Organizations | 3     | Horizon Relief, Bright Futures Aid, Safe Harbor Foundation                         |
| Beneficiaries | 5     | Fully fictional people                                                             |
| Payments      | 12    | Aid records spanning verified, mismatch, not-found, unverified, and pending states |

Every wallet address is derived from a fixed seed string using SHA-256, so the
addresses are valid Stellar public keys but do not belong to real people.
Every payment, name, purpose, and transaction hash is synthetic.

## How to run

```bash
# Requires a disposable (non-production) database.
DATABASE_URL=postgresql://localhost/aidtrace_demo npm run db:seed-demo
```

Expected output:

```
Demo seed complete: 3 organizations, 5 beneficiaries, 12 payments.
```

The command is also available as `npm run db:seed-demo`.

## Safety properties

**Repeatable.** Every insert uses `ON CONFLICT`, so running the seed again
updates the same rows instead of duplicating them. Running it twice returns the
same counts.

**Refuses production targets.** The seed aborts when `NODE_ENV=production` or
when the `DATABASE_URL` looks like a production target (contains `production`,
`prod.`, or `-prod`). It is intended for local and disposable review databases
only.

**Fictional only.** All organizations, payments, and beneficiaries are
synthetic. No real beneficiary names, addresses, or transaction data are
introduced.

**Privacy boundary preserved.** The seed does not change the ten-step MVP
meanings, does not create a public bucket or unauthenticated URL, and does not
weaken the existing consent-aware public record projection. Beneficiary
personal data stays off-chain.

**Funding and delivery states remain distinct.** Each aid record keeps funding
(asset code, issuer, and amount) separate from delivery (disbursement date and
verification status), so the two dimensions stay independently meaningful.

## Source

- `scripts/seed-aidtrace-demo.ts` — the seed implementation.
- `tests/seed-aidtrace-demo.test.ts` — repeat runs and production guard.
