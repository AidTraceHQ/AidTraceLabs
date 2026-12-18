# AidTrace 2.0 local development guide

This guide is for first-time contributors. It shows how to run AidTrace on your own machine, which checks to run while you work, and how to test with safe synthetic data. It does not change the AidTrace 2.0 workflow, the ten-step MVP meanings, wallet login, or record verification. See [CONTRIBUTING.md](../CONTRIBUTING.md) for claiming issues, branches, and pull requests.

## Safety rules

- **Never use a production database.** Use a local PostgreSQL instance or a disposable Neon development branch for `DATABASE_URL`, and a separate disposable branch for `TEST_DATABASE_URL`. The test bootstrap rejects a test endpoint that matches `PRODUCTION_DATABASE_HOST` or the runtime endpoint.
- **Never use real beneficiary data.** Do not paste real names, wallet addresses, transaction hashes, case notes, or screenshots of real records into the database, tests, issues, or pull requests. Use only synthetic data (see below).
- **AidTrace does not execute payments.** It never signs, submits, holds, or releases funds. Payments happen outside AidTrace in a Stellar wallet; AidTrace records the details and checks them afterward. Do not use real funds. See [payment verification](payment-verification.md).
- **Keep secrets local.** Do not commit `.env` or `.env.local`, database URLs, private keys, seed phrases, signed messages, cookies, or tokens. Login signs a one-use challenge and never needs a private key.
- **Default to testnet.** Leave `DEFAULT_STELLAR_NETWORK=testnet`. A matching verification result does not prove identity, consent, intended use, or real-world impact.

## Prerequisites

- Node.js 20 or newer and npm.
- A local PostgreSQL 16 database. Either use Docker Compose (below) or your own local instance. Docker Compose is not verified on every platform.
- A Stellar wallet set to testnet, such as Freighter, to try wallet login.

## Local services

| Service          | Command                                 | Address                 |
| ---------------- | --------------------------------------- | ----------------------- |
| PostgreSQL       | `docker compose up postgres`            | `localhost:5432`        |
| API (Express)    | `npm run dev:server`                    | `http://localhost:3001` |
| Frontend (Vite)  | `npm run dev:web`                       | `http://localhost:5173` |
| API and frontend | `npm run dev`                           | both of the above       |
| Stellar Horizon  | external testnet, `HORIZON_TESTNET_URL` | not run locally         |

The Vite dev server proxies `/api` requests to the API, so leave `VITE_API_BASE_URL` empty. Tests use Horizon mocks unless a test says otherwise.

## First-time setup

1. Install dependencies with `npm ci`.
2. Run `npm run setup:env`. It creates `.env.local` from `.env.example` and leaves an existing file untouched.
3. In `.env.local`, set `SESSION_SECRET` and `PSEUDONYM_SECRET` to two different random values of at least 32 bytes each. The pseudonym secret must not equal the session secret.
4. Check that `DATABASE_URL` points at your local or disposable development database, not a shared or production one.
5. Apply migrations with `npm run db:migrate`.
6. Optional: set `ADMIN_WALLET` to a Stellar **testnet** public address that you control and run `npm run db:seed-admin`.
7. Start the stack with `npm run dev`, then run `npm run smoke` to confirm `/api/_healthcheck` and `/api/transparency?limit=1` return `200`.

## Synthetic data

Make up every value you enter, and keep it obviously fake:

- Use throwaway Stellar **testnet** accounts you generate yourself, and fund them only with testnet funds.
- Use invented programme names, labels, and amounts such as `Example Programme` or `1000.5 USDC`.
- Prefer the mocked Horizon responses in the tests over real network calls.
- If you need a transaction hash, create it on testnet with your own throwaway accounts. Do not reuse a hash from a real disbursement.
- Remove local data you no longer need by dropping and recreating your local development database.

## Focused checks

Run the narrowest check that covers your change while you work, then run the full gate before opening a pull request. Tests live in `tests/` and use [Vitest](https://vitest.dev/) with [Supertest](https://github.com/ladjs/supertest) for API routes.

| Goal                       | Command                            |
| -------------------------- | ---------------------------------- |
| One test file              | `npx vitest run tests/api.test.ts` |
| Tests matching a name      | `npx vitest run -t "pseudonym"`    |
| All tests                  | `npm test`                         |
| Migration prefix check     | `npm run check:migrations`         |
| Type check                 | `npm run typecheck`                |
| Lint                       | `npm run lint`                     |
| Formatting (check only)    | `npm run format:check`             |
| Smoke test (health routes) | `npm run smoke`                    |
| Production build           | `npm run build`                    |

Database-backed tests need `TEST_DATABASE_URL` (and `TEST_DATABASE_URL_UNPOOLED` for migrations) pointed at a dedicated disposable database. Without it, tests that need a database are not exercised, so set it before relying on a green result. Run `npm run format` to fix formatting problems.

## Before you open a pull request

Run the full gate:

```
npm run check
```

It runs `check:migrations`, `typecheck`, `lint`, `format:check`, `test`, `smoke`, and `build` in order. Paste the result summary into the pull request description, with the output of any focused test you added or changed. For documentation changes, also check each command in your text against the `scripts` section of [package.json](../package.json).

## Related documents

- [CONTRIBUTING.md](../CONTRIBUTING.md)
- [Manual test checklist](manual-test-checklist.md)
- [Payment verification](payment-verification.md)
- [Security notes](security.md)
