# Changelog

All notable changes to AidTrace are documented here. This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses semantic versioning for releases.

## [0.1.0] - Unreleased

### Added

- Self-hosted Express API backed by PostgreSQL, with schema migrations and an admin seed command.
- Stellar wallet challenge authentication, role-aware record management, and transaction verification through Horizon.
- Public transparency and beneficiary record views with consent-aware data projection.
- Automated API, verification, utility, and frontend tests.
- Repository contribution, security, and community guidance.
- Auditable milestone workflow: an explicit transition table (invalid transitions return 409), independent review before a reported deliverable is verified, separate committed/approved/allocated/disbursed amounts with append-only corrections, and an audit event with actor and time for every change.
- Funding budget invariants (approved ≤ committed, allocated ≤ approved, disbursed ≤ allocated), enforced by the service and by a database trigger, with a PostgreSQL integration suite for the funding lifecycle.

### Known limitations

- No Soroban contract is part of this release.
- Browser-level Freighter journeys and production deployment have not been independently verified.
- A verified payment does not establish beneficiary identity, consent, or intended use of funds.
