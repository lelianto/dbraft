# DBRaft development plan 2027

This document sets the development direction of DBRaft from v0.3.0 to v1.0. The release gate checklist and readiness assessment are maintained in the [release gate](release-gate.md). It focuses on three things: expanding database and storage support, testing every provider with real services, and opening a deployment path on AWS. The project principles remain: self-hosted, no third-party Go dependencies, fail closed, never overwrite backups, and never upload an unencrypted export.

## 1. Current state

Running and tested:

- Local exports of PostgreSQL, Neon, Supabase, and MongoDB. Encrypted backups (age) with HMAC-SHA256 manifests to an rclone remote. Restore by ID with integrity verification.
- Dashboard: managed connections, Neon/Supabase/PostgreSQL/MongoDB onboarding, Google Drive/OAuth and S3-compatible storage (fixture), SendMQ schedules (trial and pause), retention with confirmation, webhooks, restore to a separate empty database.
- A worker with SendMQ delivery idempotency, restart reconciliation, a 30-minute time limit, and freshness alerts.
- CI: `go test -race`, `go vet`, `tests/restore-drill.sh`, `tests/trigger-proxy.sh`, web build and tests including Chromium.

Gaps to close (from the README and roadmap):

- Backup from a hosted Supabase source and direct `pg_restore` to Supabase are not tested yet.
- SendMQ schedules from the dashboard with a real key scoped to `schedules:read`/`schedules:write` are not tested yet.
- S3-compatible storage is tested only with fixtures. There is no live test against S3 or Object Lock yet.
- Neon/Supabase/AWS/Atlas are not in the automated test path yet. Current evidence comes from manual drills.
- One admin account for all databases. No per-database roles or audit log yet.
- A manifest key rotation keyring is available in the CLI and worker, but it has not been tested through a separate end-to-end drill and is not in the dashboard yet.
- The managed worker registry is kept in the dashboard's process memory, so it supports only one instance.
- SQLite and MySQL/MariaDB adapters are available in the CLI and worker, but neither has live test evidence yet. Cloud SQL, Azure Database, and MongoDB Atlas are also untested.
- Basic AWS deployment artifacts exist in `deploy/aws/`, but they do not cover Object Lock, KMS, ECS/Fargate with EFS, or live S3 tests.

## 2. Goals and principles

v1.0 goals:

1. One reliable command and one reliable dashboard flow for PostgreSQL (self-hosted, Neon, Supabase, RDS/Aurora, Cloud SQL, Azure), MongoDB (self-hosted, Atlas), and MySQL/MariaDB.
2. Every provider advertised in the README passes live tests against the real service before release.
3. Backups can be stored in Google Drive, AWS S3 (including Object Lock), and other S3-compatible storage.
4. Operators can grant access per database, rotate manifest keys, and view an audit trail.
5. An AWS deployment path is available as a ready-to-use example: image, IAM, secrets, scheduler, and alerts.

Principles:

- Live tests use synthetic data, disposable accounts and projects, and credentials in a secret manager. No credentials, dumps, or tokens in Git.
- Every new feature must have failure path tests: wrong credentials, missing permissions, wrong CA, timeout, modified archive, interrupted upload.
- Old archive and manifest formats must stay recoverable.
- A new provider enters the README only after it passes the live test gate.

## 3. Provider matrix and required test status

Test levels:

- **Required for release**: must pass before a release tag. Evidence is stored in `docs/validation.md`.
- **Required regularly**: run at least weekly in live CI and before a release.
- **Optional**: tested when there is a related change.

| Provider / path | Service | Level | Minimum scenario | Pass criteria |
| --- | --- | --- | --- | --- |
| Self-hosted PostgreSQL | CI container | Required for release | Encrypted backup to local rclone, restore to an empty DB | All rows, schemas, sequences, RLS match |
| Neon PostgreSQL | Real Neon project | Required for release | Backup through CLI and dashboard, restore to a separate project/branch, direct `verify-full` endpoint, limited read role | Data matches, time recorded, connection without CA rejected |
| Supabase PostgreSQL | Real Supabase project | Required for release | Backup from a Supabase source, direct restore through `pg_restore` and through the dashboard to an empty project, test direct connection and session pooler | Data matches; managed schema limits documented; clear permission failures |
| AWS RDS PostgreSQL | Small RDS instance | Required for release | Backup with the RDS CA bundle, read-only role, restore to an empty DB instance | Data matches, wrong CA rejected, `pg_dump` version matches the server |
| AWS Aurora PostgreSQL | Small Aurora cluster | Required regularly | Same as RDS, including reads through the writer endpoint | Data matches, no changes to the source cluster |
| Self-hosted MongoDB | CI container | Required for release | Encrypted backup, restore to an empty DB | All documents and types match |
| MongoDB Atlas | Real Atlas cluster | Required for release | Backup with a read-only user and IP access list, restore to a separate DB | Documents match, user without permission rejected |
| MySQL / MariaDB | CI container + one managed instance | Required for release (once the feature exists) | Backup and restore with `mysqldump`/`mysql` | All tables, triggers, views match |
| Google Drive | Test account | Required for release | Existing flow | Already proven; repeat for each release |
| AWS S3 | Real bucket | Required for release | Backup to S3 with limited IAM, manifest verification, restore | Ciphertext and manifest match, excessive IAM rejected |
| S3 Object Lock | Real bucket in compliance/governance mode | Required for release (once the feature exists) | Deleting an object before retention ends must fail; retention after expiry succeeds | Deletion refused according to policy |
| Other S3-compatible (R2, B2, MinIO, GCS, Azure Blob) | Test account/bucket | Required regularly | Basic backup and restore | Data matches, backend limits documented |
| Google Cloud SQL | Small instance | Optional | Basic backup and restore | Data matches |
| Azure Database for PostgreSQL | Small instance | Optional | Basic backup and restore | Data matches |

General pass criteria for all restore tests:

- The number of rows/documents equals the fixture.
- The hash per row (or table checksum) equals the source.
- Schemas, primary keys, indexes, sequences, triggers, and RLS status match the fixture.
- `NULL` values, timestamps, booleans, and non-ASCII text are intact.
- The restore runs on an empty target database. DBRaft does not overwrite existing objects.
- Backup and restore duration are recorded in the release evidence.

## 4. Test strategy

### 4.1 Test layers

1. **Unit and fixtures (every PR).** Already in CI: `go test -race ./...`, `go vet ./...`, `tests/restore-drill.sh`, `tests/trigger-proxy.sh`, web build and Playwright tests.
2. **Live integration (scheduled and manual).** New scripts in `tests/live/` that follow the `<provider>.sh` pattern. Each script:
   - reads credentials from the environment or a secret manager;
   - creates the standard synthetic fixture;
   - runs `dbraft check-config`, `backup`, manifest verification, `restore-archive`, then a native restore to an empty target;
   - compares data with the shared verification files (`tests/live/postgres-verify.sql`, `tests/live/mongo-verify.js`);
   - cleans up test resources (drops schemas/DBs, deletes objects, revokes keys);
   - exits with a nonzero status if any criterion fails.
3. **Dashboard end-to-end (manual per release).** Provider onboarding, backup, recovery point verification, restore to an empty target, retention, alerts. Results are recorded in `docs/validation.md`.
4. **Required negative tests.** Wrong CA, wrong password, role without read permission, wrong worker token, modified archive, truncated ciphertext, unavailable storage, timeout during upload, delivery replay. Behavior must fail closed.

### 4.2 Standard fixtures

One PostgreSQL fixture is used for all providers: a table with a primary key, `text`, `integer`, `boolean`, `timestamptz`, `numeric`, `jsonb`, `bytea`, a sequence, one `NULL` row, non-ASCII text, a view, an index, a trigger, and RLS on a separate table. One MongoDB fixture contains all basic types and nested documents. The SQLite fixture covers tables, indexes, views, triggers, sequences, and a parallel write test. The MySQL/MariaDB fixture covers tables, indexes, views, triggers, procedures, functions, and events.

### 4.3 Live CI workflow

- `.github/workflows/live-providers.yml` with `workflow_dispatch` and a weekly schedule. A matrix per provider, with secrets stored in the `live-test` GitHub Environment.
- PR jobs do not use live credentials. PRs run only layer 1.
- Releases run the required-for-release matrix and store logs, duration, and commit in `docs/validation.md`.
- Costs are controlled: smallest instances/buckets, one project per provider, resources deleted after tests, and budget alerts at the providers.

### 4.4 Release evidence

`docs/validation.md` contains a table: date, commit/tag, provider, path (CLI/dashboard/worker), result, backup duration, restore duration, log link. A release is not published if any "Required for release" provider has no evidence.

## 5. Development phases

This order puts testing of the hosted PostgreSQL providers already advertised in the README first, then storage/AWS, then security, then new database engines.

### Phase 0 — Live testing foundation (2 weeks, target v0.3.x)

- Add `tests/live/` with Neon, Supabase, and self-hosted scripts, plus shared fixture and verification helpers.
- Add a manual/weekly live CI workflow with a GitHub Environment and approval for releases.
- Create `docs/validation.md` and move the December 16, 2026 evidence there.
- Fix small gaps found during the first live tests.

Done when: Neon and Supabase pass automatically in live CI with synthetic data, without manual steps.

### Phase 1 — Complete hosted PostgreSQL (3–4 weeks, target v0.4)

- Test and fix backups of hosted Supabase sources (`dbraft supabase` and dashboard connections), including direct connection, the IPv4 session pooler, and the Supabase CA.
- Test direct restore through `pg_restore` to Supabase, Neon, and managed PostgreSQL. Update the documents: what is not included (global roles, Storage, managed schemas) and the recommended procedure.
- Add explicit support for managed restore targets (RDS, Aurora, Cloud SQL, Azure) with guidance on CAs, tool versions, and connection parameters.
- Add AWS RDS/Aurora to the matrix and dashboard onboarding.
- Improve handling of metadata that cannot be written during a restore to a managed service (for example, extensions or roles managed by the provider) and document the outcome.

Done when: Neon, Supabase, RDS, Aurora, and self-hosted pass live tests and are listed in the README.

### Phase 2 — Cloud storage and AWS foundation (3–4 weeks, target v0.5)

- Live test Google Drive, AWS S3, and at least two other S3-compatible backends (R2, MinIO/B2). Document the backend differences.
- rclone S3 configuration for AWS: region, endpoint, IAM profile, and immutable writes.
- S3 Object Lock validation: governance/compliance mode, per-object retention, deletion refusal. Separate write, recovery read, and delete credentials.
- Add an AWS deployment example in `deploy/aws/`: Dockerfile, ECS/Fargate task or EC2 systemd, least-privilege IAM policy (per bucket prefix), Secrets Manager, SSM parameters, and CloudWatch alarms for failed/late backups.
- Add an AWS scheduler option: EventBridge Scheduler calls a private worker endpoint (an alternative to SendMQ) with a stable delivery ID.
- Optional KMS integration: the age key envelope stays, and KMS only protects local keys or secrets.

Done when: a worker on AWS can back up and restore end to end to S3 with Object Lock and limited IAM, and this path is recorded in `docs/validation.md`.

### Phase 3 — Security, governance, and operations (4 weeks, target v0.6)

- Per-database roles in the dashboard (admin, operator, viewer) with API route restrictions, never writing secrets to the audit log.
- Persistent audit log for sign-ins, connection changes, backups, restores, schedules, and retention.
- Manifest key ID and keyring: new manifests contain a key ID, verification tries the matching key, and the rotation procedure is tested before the format changes.
- Scheduled restore drills to a cloud target, with the last success time, duration, and RPO/RTO metrics in the dashboard.
- Move the managed worker registry to shared persistent state so that the dashboard can run more than one instance.
- Optional internal queue/scheduling without SendMQ for installations that do not use external services.

Done when: key rotation is tested with old and new backups, roles and audit are tested, and cloud restore drills run automatically.

### Phase 4 — Other database engines (4–6 weeks, target v0.7)

- MongoDB Atlas: live tests, read-only role, IP access list, restore to a separate DB, documentation.
- MySQL/MariaDB: new source and restore (`mysqldump`/`mysql`), fixture, dashboard, worker, drill script, live tests.
- Google Cloud SQL and Azure Database for PostgreSQL: basic live tests.
- Expand the provider matrix in the README only for those that have passed.

Done when: MySQL/MariaDB and Atlas pass live tests, and every engine has a drill script that runs in CI.

### Phase 5 — Hardening toward v1.0 (3–4 weeks)

- Load and large data tests: duration, temporary disk usage, timeouts, worker behavior during slow uploads.
- Upgrade and compatibility tests: old backup formats can be verified and restored after all changes.
- Self-run audit of security, dependencies, and operations documentation.
- Release v1.0 with recent live test evidence for every "Required for release" provider.

## 6. Priorities and schedule summary

| Phase | Focus | Target |
| --- | --- | --- |
| 0 | Live testing foundation | v0.3.x |
| 1 | Neon, Supabase, RDS/Aurora | v0.4 |
| 2 | S3, Object Lock, AWS deployment | v0.5 |
| 3 | Roles, audit, key rotation, cloud drills | v0.6 |
| 4 | Atlas, MySQL/MariaDB, Cloud SQL/Azure | v0.7 |
| 5 | Hardening and v1.0 | v1.0 |

## 7. Non-goals (for now)

- Physical backups or PITR/WAL archiving. DBRaft remains a logical backup tool. PITR is the responsibility of the database or provider.
- A managed SaaS control plane. DBRaft still runs on the user's infrastructure.
- Data migration between database engines.
- Support for DynamoDB, Redis, or other non-relational databases before MySQL and Atlas are stable.
- Storing encryption keys on the server. The age key stays offline, and KMS is only optional for protecting secrets.

## 8. Risks and mitigation

- **Managed service limits**: some roles and schemas cannot be written or read. Mitigation: document the limits, test direct restores, and provide the `--no-owner --no-privileges` options already in use.
- **Tool version mismatch**: `pg_dump` must be at least the server's major version. Mitigation: a version check in `check-config`, live tests, and clear error messages.
- **Live test costs**: use the smallest resources, shut them down automatically, delete them after tests, and limit the schedule.
- **Secret leaks**: all secrets in a GitHub Environment/secret manager, synthetic data, rotation after tests, and log checks.
- **Provider changes**: APIs and hosting limits can change. Mitigation: weekly live CI detects regressions earlier.

## 9. Implementation status

- **Phase 0 (done, waiting for live tests):** `tests/live/` scripts for Neon, Supabase, managed PostgreSQL, and MongoDB/Atlas; synthetic fixtures; the `.github/workflows/live-providers.yml` workflow; the [live provider test](live-testing.md) guide; the [validation](validation.md) evidence log.
- **Phase 2 (partial):** AWS deployment example in `deploy/aws/` (Dockerfile, EC2 systemd, per-prefix S3 IAM policy, EventBridge Scheduler forwarder Lambda, alert guide). Not done: Object Lock, KMS, ECS/Fargate with EFS, and live S3 tests.
- **Phase 3 (partial):** manifest key rotation is implemented: version 2 manifests with a key ID and `DBRAFT_MANIFEST_KEYRING_FILE`. Version 1 manifests can still be verified. See [manifest key rotation](key-rotation.md). Not done: per-database roles, audit log, scheduled cloud drills, multi-instance registry, internal scheduler.
- **Phases 1 and 5:** not started. Phase 1 needs Neon/Supabase/AWS credentials for live tests.
- **Phase 4 (partial):** SQLite and MySQL/MariaDB adapters for backup and archive restore exist in the CLI and worker, including fixtures and the live scripts `tests/live/sqlite.sh` and `tests/live/mysql.sh`. Not done: MySQL/MariaDB live test evidence, dashboard, Atlas, Cloud SQL, Azure.

## 10. Next steps

1. Approve the provider matrix and test levels in section 3.
2. Fill in the secrets and variables for the live workflow, then run the Neon and Supabase jobs.
3. Record results in `docs/validation.md` and fix findings before Phase 1.
4. Validate the AWS deployment with a test S3 bucket and synthetic data.
