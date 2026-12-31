# v1.0 Release Gate and Readiness Levels

This document is the single release-gate checklist for inviting external users to trust DBRaft with important data. Update the status and evidence links whenever a gate is verified. Evidence belongs in [validation.md](validation.md) and [validation-plan-1-2.md](validation-plan-1-2.md); provider test levels and phases remain in [development-plan.md](development-plan.md).

## Readiness levels

| Level | Entry criteria |
| --- | --- |
| **Experimental** | Prototype or untested integration. May change or break without notice; not recommended for important data. |
| **Alpha** | Core flows exist and pass local unit tests; known gaps are documented. Breaking changes and schema migrations may still occur. |
| **Beta** | Supported paths pass automated tests and at least one live or local end-to-end drill; backup format, manifest, and recovery procedures are documented; known coverage limits are published. External onboarding is limited and failures may still require maintainer help. |
| **Production candidate** | All core reliability, security, and operations gates below pass, except external user acceptance and soak testing. Upgrade and rollback are tested, a security review is complete, and known limitations are documented. |
| **General availability (GA)** | Production candidate plus at least 5 external users completing onboarding, backup, and restore without founder help, a safe recovery-material procedure, and at least 30 days of soak testing. |

A release may not be tagged GA while any mandatory gate below is unchecked. A provider is only advertised in the README after its live validation gate passes.

## Release-gate checklist

### Core reliability

- [ ] All supported databases pass backup and restore E2E. Evidence: automated Go/CI drills for PostgreSQL, MongoDB, SQLite, MySQL, and MariaDB; live provider results in [validation.md](validation.md). Remaining live providers are listed under "Not yet tested".
- [ ] Restored data and schema match the documented backup scope. Evidence: shared fixtures and verification queries in `tests/live/`, plus restore drill outputs in [validation.md](validation.md).
- [ ] No silent backup failures. Evidence: worker records, failure events, alerts, and fail-closed upload checks; see [worker.md](worker.md).
- [ ] Corrupted archives are always rejected. Evidence: signature verification, SHA-256 read-back, integrity scan tests (`TestScanReportsIntegrityIssues`), and restore negative tests.
- [ ] Populated-target restore is rejected per policy. Evidence: PostgreSQL and MongoDB restore drills and dashboard restore tests.
- [ ] Offline disaster recovery succeeds. Evidence: the [local MinIO test](validation.md#automated-live-tests) restores a separate ciphertext copy with native tools while the worker and object store are offline. Qualification on a replacement host remains open. See [recovery instructions](recovery.md).

### Security

- [ ] No unresolved critical/high vulnerabilities. Evidence: CI security workflow and dependency audit output.
- [ ] Workspace isolation passes all tests. Evidence: `web/tests/workspaces.test.mjs` and the live two-account isolation audit in [validation.md](validation.md).
- [ ] No credential leakage in logs, errors, or artifacts. Evidence: redaction tests in Go and web suites, audit log tests, and workspace isolation audit.
- [ ] TLS verification is enforced. Evidence: PostgreSQL/MySQL TLS drills and wrong-CA negative tests.
- [ ] Encryption and key rotation are tested. Evidence: age ciphertext checks, manifest keyring tests, and [key-rotation.md](key-rotation.md).
- [ ] Retention cannot delete the last recoverable backup. Evidence: retention requires `minKeep >= 2`, dry-run preview, explicit `DELETE` confirmation, unverified-backup protection, and worker busy/drain guards. A worker with successful drill history protects the backup from the last successful drill.

### Operations

- [ ] Fresh Docker Compose install succeeds. Evidence: `tests/container-smoke.sh` and [docker-quickstart.md](docker-quickstart.md).
- [ ] Upgrade and rollback are tested. Evidence: the [local MinIO worker drill](validation.md#automated-live-tests) exercised state reuse and restoring the same encrypted backup before and after rollback. Qualification of the complete deployment remains open. See [installation](installation.md).
- [ ] Worker restart and recovery are tested. Evidence: worker restart reconciliation tests and [worker.md](worker.md).
- [ ] Failure notifications work. Evidence: external webhook tests and live alert evidence. SMTP and additional notification adapters remain tracked in open issues.
- [ ] Storage failures and network interruptions are tested. Evidence: MinIO S3-compatible live test, storage failure tests, and integrity scan detection tests.
- [ ] Troubleshooting documentation is available. Evidence: [installation.md](installation.md), [recovery.md](recovery.md), [worker.md](worker.md), and [configuration.md](configuration.md).

### User acceptance

- [ ] At least 5 external users complete onboarding.
- [ ] A user can back up without founder help.
- [ ] A user can restore without founder help.
- [ ] Recovery material is stored safely.
- [ ] Known limitations are published. Evidence: the "Known Coverage Limits" and "Not yet tested" sections in [README.md](../README.md) and [validation.md](validation.md).
- [ ] At least 30 days of soak testing completed before GA.

## Current assessment

Last reviewed: 2026-12-21.

| Area | Level | Basis |
| --- | --- | --- |
| Core backup and restore (PostgreSQL, Neon, Supabase pooler, MongoDB, SQLite, MySQL, MariaDB) | **Beta** | Automated Go/CI drills and live provider evidence in [validation.md](validation.md); direct `pg_restore` to Supabase, RDS/Aurora, Cloud SQL, Azure, and Atlas remain unverified. |
| Remote storage (S3, Google Drive, rclone/MinIO) | **Beta** | Live AWS S3 and Google Drive evidence plus automated MinIO CI; S3 Object Lock and additional S3-compatible backends remain unverified. |
| Integrity scanning | **Beta** | Full destination scan, worker endpoint, scheduled scan, alerts, dashboard action, and local end-to-end tests with real rclone fixtures (`TestScanReportsIntegrityIssues`, `TestIntegrityScanEndpointAndPersistence`). |
| Dashboard and workspaces | **Beta** | Build, typecheck, API, mobile UX, and workspace isolation suites pass; team roles, invitations, SSO/MFA, and scoped API keys are not implemented. |
| Worker and scheduling | **Beta** | Restart reconciliation, idempotency, scheduling, and management tests pass; multi-instance shared registry and cloud schedulers are not validated. |
| Notification integrations | **Alpha** | Generic HTTPS webhook with allowlisted hosts, deduplication, and quota alerts; SMTP and native chat adapters are not implemented. |
| Deployment templates | **Alpha** | Docker Compose/container and AWS examples exist; the AWS stack has not been validated live. |
| Additional engines and features (SQL Server, Redis/Valkey, D1, file backup, shared tenancy) | **Experimental** | Tracked as open issues; not advertised as supported until implemented and tested. |
| User acceptance and soak testing | **Alpha** | No external-user onboarding evidence or 30-day soak record yet. |

The repository is not yet at **Production candidate** or **GA**: the remaining live-provider checks, security review, upgrade/rollback tests, notifications, and user-acceptance criteria above are still open.
