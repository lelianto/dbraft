# DBRaft validation evidence

This document stores live test evidence per provider. A release is not published if a provider marked **Required for release** in the [development plan](development-plan.md) has no recent evidence. See [live provider tests](live-testing.md) for how to run the tests. Readiness status per area and the v1.0 gate checklist are in the [release gate](release-gate.md).

## Automated live tests

The following tests run on GitHub Actions Linux with synthetic fixtures and the local rclone backend. The duration columns have a resolution of one second and record the CLI backup and the archive fetch by ID. The native restore to a separate target is verified after the archive is fetched.

| Date | Commit/tag | Provider | Path | Result | Backup | Restore | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-16 | `5018d22` | SQLite | CLI | Passed, snapshot integrity and parallel writes verified | <1 s | <1 s | [Go CI](https://github.com/lelianto/dbraft/actions/runs/49810738825) |
| 2026-12-16 | `2f11040` | MySQL 8.4.13 | CLI and worker over TLS | Passed, restore results of both archives match the source fixture | 1 s | <1 s | [MySQL job](https://github.com/lelianto/dbraft/actions/runs/49811462015/job/153469334651) |
| 2026-12-16 | `2f11040` | MariaDB 11.4.14 | CLI and worker over TLS | Passed, restore results of both archives match the source fixture | <1 s | <1 s | [MariaDB job](https://github.com/lelianto/dbraft/actions/runs/49811462015/job/153469334452) |
| 2026-12-18 | `ci.yml` (`minio-s3`) | MinIO S3-compatible (TLS + prefix-scoped user) | CLI + `rclone` S3 + `recovery-kit` + PostgreSQL restore | Passed in CI (`tests/live/minio.sh`): only `age-encryption.org/v1` ciphertext + `.age.json` manifests are stored; the restore to an empty target matches `postgres-verify.sql`; a non-empty target, a modified manifest, a wrong secret, and a prefix outside the policy are rejected | <5 s | <5 s | `tests/live/minio.sh` |

A local test on December 31, 2026 ran a scheduled restore drill to a separate PostgreSQL 18 instance, with archives from MinIO over TLS. A synthetic archive was restored to a temporary database, and a validation query ran after the commit. The test also confirmed rejection of the source instance as a drill target, deletion of the temporary database including when the worker is stopped during validation, successful history after a restart, retention protection, and an alert when the validation query fails on purpose. A copy of the encrypted archive was restored with `age` and `pg_restore` while the worker and MinIO were stopped. The regular path is covered by `minio-s3` in CI. [Test script](../tests/live/minio.sh)

The local upgrade and rollback test uses the binary from `0623e95` as the initial version. The initial worker created a backup, the new worker restored and validated that backup, then the initial worker read the history again, verified the archive, and restored it. To repeat the scenario, run the same script with `DBRAFT_PREVIOUS_TEST_BIN` pointing to the initial binary and `DBRAFT_TEST_BIN` pointing to the new binary.

A local SQLite test on the same date also restored an encrypted archive created while a write transaction was in progress. A standalone worker ran a scheduled drill and recorded the ID of the archive that passed the integrity check and data query. [SQLite test script](../tests/live/sqlite.sh)

## Mobile UX validation and dashboard health summary (UX-08)

Supported mobile viewports, validated automatically with Playwright Chromium (`DBRAFT_BROWSER_TEST=1 npm test` in `web.yml`):

| Viewport | Device profile | Validated flow | Result |
| --- | --- | --- | --- |
| `360×800` | Small-screen Android | Onboarding, connection form and errors without leaking secrets, saving a connection, Overview + Backup health summary, Run backup modal (`Escape` + screen bounds), Recovery verification + Download Recovery Kit, editing Schedules, Retention `DELETE` confirmation, keyboard navigation (`Skip to content`) | Passed (`web/tests/mobile-ux.test.mjs`): 0 horizontal overflow (`scrollWidth <= innerWidth`), all primary/navigation/modal touch targets `>= 44px` |
| `390×844` | iPhone 14 | All flows above | Passed (`web/tests/mobile-ux.test.mjs`): 0 horizontal overflow, touch targets `>= 44px` |
| `768×1024` / Desktop | Tablet & desktop | Provider grid with at most 4 columns per row, collapsible sidebar, tables & pagination | Passed (`web/tests/management.test.mjs`, `web/tests/health-summary.test.mjs`) |

## Manual evidence, December 16, 2026

Synthetic data. The Google Drive remote uses an OAuth client with the `drive.file` scope.

| Date | Provider / path | Scenario | Result | Duration | Notes |
| --- | --- | --- | --- | --- | --- |
| 2026-12-16 | PostgreSQL 17 (local) | CLI backup to Drive, `pg_restore` to a separate database | Passed, 3 rows match | - | CLI drill |
| 2026-12-16 | MongoDB 7 (local) | CLI backup to Drive, `mongorestore` to a separate database | Passed, 2 documents match | - | CLI drill |
| 2026-12-16 | Neon PostgreSQL 17 | CLI backup to Drive, `pg_restore` over TLS to a separate project | Passed, 3 rows match | - | CLI drill |
| 2026-12-16 | Supabase Free | CLI backup to Drive, SQL from the archive run through SQL Editor | Passed, 3 rows match | - | Not a direct `pg_restore`; backup from a hosted Supabase source not yet tested |
| 2026-12-16 | Neon + dashboard + Google Drive | Dashboard onboarding, backup, manifest verification, restore to an empty database | Passed, 2 rows match | Backup 41.2 s; restore 22.1 s | Staging test |
| 2026-12-16 | Local MongoDB + dashboard | Encrypted backup to local storage, restore to a separate database | Passed, 2 documents match | - | Staging test |
| 2026-12-16 | SendMQ + worker + Drive | Trial and one automatic schedule through an HTTPS proxy, restore to a separate Neon | Passed, 2 rows match | Restore 10.9 s | The Console key does not have the schedule scope yet; dashboard schedules with real SendMQ not yet tested |

## Production and live end-to-end evidence, December 17, 2026

Synthetic data on disposable accounts and resources, all cleaned up after the tests. Details of the Plan 1 and Plan 2 tests are in [validation-plan-1-2.md](validation-plan-1-2.md).

| Date | Provider / path | Scenario | Result | Notes |
| --- | --- | --- | --- | --- |
| 2026-12-17 | Production `dbraft.com` (2 Personal Google Workspaces) + Neon PostgreSQL + AWS S3 (`ap-southeast-2`) | TLS connection onboarding, `age` key generation, S3 storage with STS credentials limited per prefix, local `PGDMP` export, manual & workflow backups, live management views (`history`, `storage`, `alerts`, `retention-dry-run`), HMAC+SHA-256 manifest verification, decrypted download, and restore to an empty database in both workspaces | Passed; all source rows match through SQL in both target databases; a direct check of the S3 bucket found only encrypted objects (`age-encryption.org/v1`) and `.age.json` manifests | All AWS S3/IAM resources and Neon databases/roles deleted; the `check` test after cleanup failed closed (`422`) |
| 2026-12-17 | Production `dbraft.com` + Neon + AWS S3 | Built-in recurring schedule (`native-schedule` interval `20s`) running in parallel in two workspaces at once | Passed; both workers triggered automatic backups (`Trigger: "local_schedule"`) to their own S3 prefixes, then both were turned off cleanly (`schedule: null`) | Isolated loopback worker per connection |
| 2026-12-17 | Production `dbraft.com` + Neon | PostgreSQL migration with masking (`strictPII: true`, masking of the `email` column) + the libpq route cycle `initialize` -> `cutover` -> `rollback` | Passed (`reconciled: true`); SQL queries on the target confirm intact data and deterministically masked emails (`@masked.invalid`) without leaking original values | Service file isolated in the workspace directory of the related account |
| 2026-12-17 | Production `dbraft.com` (two-way cross-account isolation audit with workers & schedules active) | Cross-account access Account 2 -> Account 1 (11 endpoints including cross-target restore & workflow) and Account 1 -> Account 2 (13 endpoints including cross-target restore) | Passed; all cross-account endpoints return `404`, with zero leaks in the connection list, history, workflow, and recovery | Single-host integrations (Google Drive OAuth, SendMQ, External Alerts) are intentionally disabled in Google Workspaces mode |
| 2026-12-17 | Live Neon PostgreSQL 17 & Supabase PostgreSQL 17 (Session pooler port 5432) | Selective backup, restore to an empty database, rejection of a non-empty target, checkpoint resume, masked migration, and libpq cutover & rollback | Passed on Neon and Supabase | Full details in [validation-plan-1-2.md](validation-plan-1-2.md) |

## Dashboard and CLI end-to-end evidence, December 25, 2026

Synthetic data on disposable databases that were deleted after the tests. Storage uses an rclone `local` remote. The dashboard ran from a production build on the test computer with the real DBRaft binary: create a connection, check, backup workflow, export, restore, and rejection of a wrong confirmation, a wrong age identity, and a non-empty target.

| Date | Provider / path | Scenario | Result |
| --- | --- | --- | --- |
| 2026-12-25 | Neon PostgreSQL 17.12 (direct endpoint, TLS `verify-full`) | `tests/live/neon.sh` with `dbraft restore`, then the dashboard flow above | Passed; data, sequences, views, triggers, indexes, and RLS match |
| 2026-12-25 | Supabase PostgreSQL 17.12 (Session pooler port 5432, TLS `verify-full`) | `tests/live/supabase.sh` with `dbraft restore`, then the dashboard flow above | Passed; data, sequences, views, triggers, indexes, and RLS match |
| 2026-12-25 | PostgreSQL 16 and 17, MySQL 8.4, MariaDB 11.4, MongoDB 8.0 (local containers, TLS) | `tests/live/` scripts and the dashboard flow above | Passed; data matches |

## Local storage integrity tests

| Date | Scenario | Result | Command |
| --- | --- | --- | --- |
| 2026-12-21 | Full destination scan with healthy objects, modified ciphertext, missing manifest, missing archive, wrong manifest signature, damaged manifest, and unknown objects; `-limit` bound; context cancellation; clean destination | Passed: every problem is reported with the correct kind and backup ID; healthy objects verified; clean scan `OK`; no objects changed | `go test ./internal/remote -run TestScanReportsIntegrityIssues -count=1` |
| 2026-12-21 | Worker endpoints `GET/POST /manage/integrity*`, persistence across restarts, `integrity-*` alerts, limit validation, and rejection while the worker is busy | Passed | `go test ./internal/worker -run TestIntegrityScanEndpointAndPersistence -count=1` |
| 2026-12-21 | Dashboard API `view=integrity` and `action=integrity-scan` including auth, origin, and limit validation | Passed | `node --test web/tests/management.test.mjs` |

## Retention safety (RT-01 to RT-10)

Retention never deletes on its own. A deletion needs a fresh dry run on the worker, the exact IDs from that dry run, and the word `DELETE`. Tests use fixed timestamps and in-memory or local `rclone` storage. Evidence from 2027-01-01.

| ID | Scenario | Expected behavior | Test |
| --- | --- | --- | --- |
| RT-01 | Minimum keep | The newest `minKeep` verified backups are kept for `minimum`, whatever their age. `minKeep` below 2 is rejected. | `go test ./internal/retention -run TestRT01` |
| RT-02 | Maximum age eligibility | Only backups strictly older than the maximum age can be candidates. A backup exactly at the limit is `recent`. | `go test ./internal/retention -run TestRT02` |
| RT-03 | Dry run does not delete | Repeated previews, and a preview sent with a deletion body, call no delete. | `go test ./internal/worker -run TestRT03` |
| RT-04 | Unverified backup protection | Unverified backups are never candidates and do not count toward the minimum. Selecting one returns `409`. | `go test ./internal/retention -run TestRT04`, `go test ./internal/worker -run TestRT04` |
| RT-05 | Backup in use | The worker refuses deletion with `503` while a backup, restore drill or integrity scan holds its lock. The dashboard refuses with `409` while it restores or downloads a selected backup, including an encrypted recovery link, and refuses a restore or download of a backup that retention is deleting. | `go test ./internal/worker -run TestRT05`, `node --test web/tests/backup-leases.test.mjs`, `node --test web/tests/retention-downloads.test.mjs` |
| RT-06 | Failure during deletion | Deletion stops at the first failure and reports the exact `deleted` list and the `unresolved` ID. The next dry run shows what is left. | `go test ./internal/worker -run TestRT06` |
| RT-07 | Incremental chain dependency | Any backup that remains, including a candidate or an unverified copy, keeps every ancestor (`dependency`), so a chain is deleted from its newest end. A missing parent, a loop, or a parent that is not older fails closed with no plan. Current archives are all full backups, so the worker does not yet set parents. | `go test ./internal/retention -run TestRT07` |
| RT-08 | Last recoverable backup | Old copies within the minimum, the last restore-tested backup, and inventories with fewer than two verified copies produce no candidates. | `go test ./internal/retention -run TestRT08` |
| RT-09 | Object Lock cannot be bypassed | A provider refusal is not retried and stops the run. A refused archive stays verifiable. If only the manifest is refused, the backup is reported as unverified instead of recoverable. No bypass header is sent. Live S3 Object Lock is tracked in #29. | `go test ./internal/worker -run TestRT09`, `go test ./internal/remote -run TestRT09` |
| RT-10 | Cross-workspace deletion | A workspace cannot preview, change the policy for, or delete backups of another workspace's connection (`404`). | `node --test web/tests/workspaces.test.mjs` |

Selections cannot be forged: a wrong confirmation, unknown fields, invalid or duplicate IDs, more than 100 IDs, a weaker policy in the query, and IDs outside the fresh dry run are all rejected (`go test ./internal/worker -run TestRetentionSelectionCannotBeForged`).

The dashboard leases cover one dashboard process. A restore run with the CLI on another host is not visible to retention, so pause retention while restoring by hand.

## Restore correctness (RS-01 to RS-15)

Every failure case must exit with an error, publish no output file, and leave the target database unchanged. Archive-level tests use a local `rclone` destination with real `age` encryption. PostgreSQL cases run in CI through `tests/restore-drill.sh` and `tests/live/minio.sh`. Archive-level evidence from 2027-01-01.

| ID | Scenario | Expected behavior | Test |
| --- | --- | --- | --- |
| RS-01 | Empty target | `dbraft restore` by ID and by manifest fills an empty database, and the rows match. | `tests/restore-drill.sh` (`restore_direct_by_id`, `restore_direct_by_manifest`), `tests/live/minio.sh` |
| RS-02 | Populated target | A target with a table or user-defined default privileges is refused and keeps its data. | `tests/restore-drill.sh` (`restore_direct_occupied`, `restore_direct_default_acl`), `tests/live/minio.sh` |
| RS-03 | Wrong key | The wrong `age` identity fails with `ErrDecryption`. A manifest signed with another manifest key fails before download. | `go test ./internal/remote -run TestRS03` |
| RS-04 | Corrupted archive | A flipped byte, truncation, an extra byte, or an empty object fails verification and every restore path. | `go test ./internal/remote -run TestRS04` |
| RS-05 | Modified manifest | A change to the size, digest, path, time, key ID, compression record, or signature, or a missing signature, is refused. Unknown fields in a local manifest are refused. | `go test ./internal/remote -run TestRS05`, `tests/live/minio.sh` |
| RS-06 | Older format | Default archives still write the version 1 manifest shape, which restores. Version 1 and keyring version 2 manifests both restore after rotation. | `go test ./internal/remote -run 'TestRS06\|TestPipelineKeyringRotation'` |
| RS-07 | Different database | A backup of `backup_source` restores into `restore_target` and other named databases. The dashboard refuses a restore into the source address. | `tests/restore-drill.sh` |
| RS-08 | Without the dashboard | Restores use the CLI only. | `tests/restore-drill.sh` |
| RS-09 | Without a DBRaft server | `restore-archive` and `restore` run with no worker process. A manual run on 2026-12-31 also restored a copy with `age` and `pg_restore` while the worker and MinIO were stopped. | `tests/restore-drill.sh`, manual evidence above |
| RS-10 | After source host loss | Partly covered. Recovery needs only the identity, the manifest key, and the archive with its manifest. The offline Recovery Kit is built and checked from a real MinIO backup. A full rebuild on a new host is a manual step in [recovery.md](recovery.md). | `tests/live/minio.sh` |
| RS-11 | Interrupted restore | Cancelling during the download returns `context.Canceled` promptly and leaves no file. A PostgreSQL restore that fails partway is rolled back and the target stays empty. | `go test ./internal/remote -run TestRS11`, `tests/restore-drill.sh` (`restore_direct_rollback`) |
| RS-12 | Incompatible version | Manifest versions other than 1 and 2 are refused, even with a valid signature. | `go test ./internal/remote -run TestRS12` |
| RS-13 | Resource bounds | A bounded restore refuses ciphertext above the limit before decrypting and accepts an archive at the limit. | `go test ./internal/remote -run TestRS13` |
| RS-14 | Key rotation | Partly covered. Backups signed before and after a manifest key rotation verify and restore. Rotating the `age` identity is not tested: older archives need the older identity. | `go test ./internal/remote -run TestPipelineKeyringRotation` |
| RS-15 | Concurrent restores | Four restores of one backup to separate files all succeed. Two restores to the same file produce one success and no overwrite. Two database restores into one target produce exactly one success. | `go test ./internal/remote -run TestRS15`, `tests/restore-drill.sh` (`restore_direct_race`) |

## Backup correctness (BK-01 to BK-16)

The shared fixtures are `tests/live/<engine>-fixture.sql` (or `.js` for MongoDB), and the matching `-verify` file prints a snapshot that must be equal on the source and the restored copy. The failure cases BK-14 to BK-16 must exit with an error and leave no remote object or temporary file behind. Evidence from 2027-01-01.

| ID | Scenario | Engines and result | Test |
| --- | --- | --- | --- |
| BK-01 | Empty database | SQLite with no tables and with an empty table backs up, restores, and passes `integrity_check`. | `go test ./tests -run TestBK01` |
| BK-02 | Populated data | PostgreSQL, SQLite, MySQL, MariaDB and MongoDB snapshots match after restore. | `tests/live/minio.sh`, `tests/live/sqlite.sh`, `tests/restore-drill.sh`, live provider scripts |
| BK-03 | Concurrent writes | SQLite: a transactional writer runs during the backup and the restored ledger invariant holds. Not yet covered for other engines. | `tests/live/sqlite.sh` |
| BK-04 | Large database memory bounds | Not covered. Exports stream to a staged file, but no test measures memory on a large database. | None |
| BK-05 | Unicode | Partly covered: accented text in the PostgreSQL, SQLite and MySQL fixtures. Emoji are not in the fixtures yet. | Live fixtures |
| BK-06 | Binary data | `bytea` and `BLOB` values match by digest. | Live fixtures |
| BK-07 | Foreign keys | PostgreSQL: foreign keys restore, and a selective archive that misses a referenced table is rolled back. | `tests/restore-drill.sh` |
| BK-08 | Views | Views match in every fixture. Materialized views are not covered. | Live fixtures |
| BK-09 | Functions and triggers | Trigger functions and triggers match (PostgreSQL, SQLite, MySQL). A MySQL stored procedure is included. | Live fixtures |
| BK-10 | Sequences and auto-increment | The PostgreSQL identity sequence state and SQLite `AUTOINCREMENT` match. | Live fixtures |
| BK-11 | Roles and permissions | PostgreSQL row-level security and policies match. Roles are excluded: `pg_dump` does not export cluster roles. | Live fixtures |
| BK-12 | Selective table backup | PostgreSQL `-mode selective` with `-table` or `-schema` restores only the selected objects. | `tests/restore-drill.sh` |
| BK-13 | Dependency discovery | PostgreSQL types, referenced tables, views, and partitions in other schemas are included. | `tests/restore-drill.sh` |
| BK-14 | Disk full | A file size limit below the export size makes `backup` and `remote-sqlite` fail with nothing uploaded and no temporary file left. A later run succeeds. | `go test ./tests -run TestBK14` |
| BK-15 | Wrong credentials | PostgreSQL with an empty or wrong password file fails, uploads nothing, and does not print the password. Wrong storage credentials fail against MinIO. | `tests/restore-drill.sh`, `tests/live/minio.sh` |
| BK-16 | Missing native tool | `check-config`, `backup`, `remote-<engine>`, and `serve` stop before any export when the engine tool is missing. The worker no longer starts without it. | `go test ./tests -run TestBK16` |

## Not yet tested

- Direct `pg_restore` (direct connection) to Supabase (the Session pooler on port 5432 and SQL Editor paths are tested).
- Dashboard schedules with real SendMQ scoped to `schedules:read` and `schedules:write`.
- Live tests of AWS RDS/Aurora, MongoDB Atlas, and Cloud SQL/Azure.
- S3 Object Lock validation (`COMPLIANCE`/`GOVERNANCE`) against object deletion before the retention period ends (real AWS S3 backup/verification/restore passed on 2026-12-17).
- Backup to R2, B2, GCS, or Azure Blob (MinIO S3-compatible is tested automatically through `tests/live/minio.sh` in CI).
- A worker from the AWS deployment (`deploy/aws/`) and EventBridge Scheduler.
