# Changelog

All notable changes to AidTrace are documented here. This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses semantic versioning for releases.

## [0.1.0] - Unreleased

### Added

- Self-hosted Express API backed by PostgreSQL, with schema migrations and an admin seed command.
- Stellar wallet challenge authentication, role-aware record management, and transaction verification through Horizon.
- Public transparency and beneficiary record views with consent-aware data projection.
- Automated API, verification, utility, and frontend tests.
- Repository contribution, security, and community guidance.
- Rate-limited, schema-validated record reconciliation (`POST /api/records/:id/reconcile`) that checks a payment reference only on the selected network and with complete payment details; a transaction hash alone never produces `verified`.
- Batch Reconciliation tab showing recorded, verified and unresolved payment totals per asset for a batch, with accessible loading, empty and error states and no delivery count.
- Batch reconciliation summaries (`GET /api/batches/:id/reconciliation`) with exact per-asset recorded, verified, unresolved and voided totals, scoped to the batch's organization and network; no delivery figure is reported.
- Explicit `duplicate` verification status for a transaction reference already held by another active record on the same network, so one transaction is never counted as several payments. Create and edit return `409` with `"code": "duplicate_reference"` without identifying the other record.

### Known limitations

- No Soroban contract is part of this release.
- Browser-level Freighter journeys and production deployment have not been independently verified.
- A verified payment does not establish beneficiary identity, consent, or intended use of funds.
