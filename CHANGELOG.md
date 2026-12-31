# Changelog

## Unreleased

- Added opt-in scheduled restore drills for standalone PostgreSQL and SQLite workers. Overview and Recovery show the latest result, backup age, and drill duration. Optional RPO and RTO objectives raise alerts, and failed drills record a non-sensitive reason. PostgreSQL drills refuse to run on the source instance. Retention protects the last successfully restored backup.
- Added Context Timeline for local Codex and Claude Code sessions. Browse Git-linked checkpoints and local test results, or use read-only MCP to prepare a handoff. [Context Timeline setup](https://github.com/lelianto/dbraft/blob/main/docs/context-quickstart.md)
- Added a prerelease of the CLI on npm. Install it with `npm install @dbraft/cli@next`. Context Timeline is also listed in the MCP Registry.
- The homepage now shows how to install the CLI from npm, with short animations that explain backup, scheduling, and cutover. Headers, dropdowns, dialogs, and the mobile menu move more smoothly. All animations respect the reduced motion setting.

## v0.6.0 (2026-12-26)

### Backup and recovery

- Added `DBRAFT_COMPRESSION` and `DBRAFT_COMPRESSION_LEVEL`, with matching CLI flags, to choose gzip or no compression. Defaults keep the existing archive formats. Update recovery hosts before enabling an explicit mode. Thanks to [sathiya6060](https://github.com/lelianto/dbraft/pull/161) for contributing configurable GZIP.
- Added a PowerShell helper to the Recovery Kit for offline restores on Windows.
- Hardened MySQL and MariaDB recovery to enforce TLS settings and avoid overwriting staged backup files.

### Scheduling and retention

- Added schedule presets and a timezone-aware backup calendar that shows recorded runs and missed slots.
- Added versioned workspace retention templates and storage usage history.

### Alerts and web

- Added Gotify, Pushover, and ntfy alert destinations.
- Added Discord, Slack, and Telegram alerts to personal Google workspaces. Operators approve each service with `DBRAFT_ALERT_HOSTS`.
- Added link previews to the landing page and public changelog.

## v0.5.0 (2026-12-25)

- Security: MySQL and MariaDB restores now disable local file reads and client commands in dumps. Personal Google workspaces refuse MySQL and MariaDB connections, including saved ones.

### Backup and recovery

- Added full destination integrity scans that check stored archives against their signed manifests.
- Added an offline Recovery Kit download and time-limited, single-use links for encrypted archives and manifests.
- Added manifest key inspection, verification, and safe retirement, plus key and age recipient rotation from the dashboard.
- Added MySQL, MariaDB, and SQLite connections to the dashboard.
- Added connection deletion, storage detach, migration checks, and infrastructure policy export to the dashboard.
- Fixed dashboard backups and exports for MySQL, MariaDB, and SQLite, including hosts that ship the MariaDB client.
- Fixed restores into PostgreSQL 16 and older with newer client tools. The container image now ships PostgreSQL 18 client tools.
- Added grandfather-father-son retention with daily, weekly, monthly, and yearly keep counts. The preview shows why each backup is kept. Update the worker and dashboard together, because older workers refuse tiered retention.
- Interrupted local exports no longer leave a partial plaintext dump, and integrity scans can run longer than five minutes.

### Monitoring and access

- Added a backup health summary covering backup freshness, verified recovery, storage, and worker status.
- Added Discord, Slack, and Telegram alerts with bounded retries and a record of the last delivery.
- Added configurable storage quota alerts with deduplication and recovery notices.
- Expanded redacted audit logging with filters, pagination, and JSON or CSV export.
- Personal Google workspaces can keep accounts and audit events in PostgreSQL.

### Installation

- Added a single-container image and a Docker Compose quickstart.
- Added a cron wrapper for scheduled CLI backups.

### Interface

- Added this public changelog page, linked from the landing page and dashboard.
- Refreshed the dashboard and public page with a white canvas, Mona Sans, pill buttons, and a highlighted panel for backup health and setup steps.
- Grouped dashboard navigation into Protect and Restore, moved the setup guide to the top of Connections, and added database logos to the connection catalog.
- Moved the mobile dashboard navigation into a menu behind a sticky header, and shortened the mobile connection catalog.

## v0.4.0 (2026-12-17)

- Added selective PostgreSQL backups, dependency discovery, provider metadata, and encrypted restore.
- Added PostgreSQL migration with masking, restart checkpoints, reconciliation, cutover, and rollback.
- Added native cron and interval schedules in the dashboard.
- Added encrypted backup and restore coverage for MySQL, MariaDB, and SQLite.
- Added a public landing page and an opt-in Google signup flow backed by isolated personal workspaces.

## v0.3.0 (2026-12-16)

- Added dashboard onboarding and a connection catalog for Neon, Supabase, PostgreSQL, and MongoDB, with each saved connection mapped to its backup provider and folder.
- Added managed backup destinations for Google Drive, S3-compatible storage, and existing rclone remotes. The dashboard can open a Drive folder and shows archive usage separately from provider quota.
- Added configuration checks, local exports, encrypted backup runs with per-run timeout, signed-manifest verification, and restore into a separate empty managed database.
- Added explicit retention deletion after a preview and HTTPS webhook delivery for failures and late backups.
- Added a managed SendMQ delivery route and dashboard controls for paused schedules and trial runs. Live scheduling requires a SendMQ key with schedule permissions.
- Added a shared responsive dashboard layout, a pure-black dark theme, and lightweight Light and Dark empty-state illustrations.

## v0.2.0 (2026-12-16)

- Added `dbraft check-config` to validate local tools, encryption settings, and the configured rclone remote before running an encrypted backup.
- Encrypted backup and recovery now require the manifest HMAC key to be a regular file with group and other permission bits disabled.
- `dbraft backup` returns an ID for `dbraft restore-archive -id`, which retrieves and verifies the manifest from the configured remote. Added a full MongoDB restore drill with synthetic documents.
- Renamed the project to DBRaft and introduced the `dbraft` command with branded help and a version command.
- Added `DBRAFT_*` configuration names while retaining the legacy executable build target and environment variables.
- Applied the supplied visual identity to the README and dashboard and reorganized installation, CLI, configuration, and recovery guidance.
- Documented live Google Drive restore drills for PostgreSQL 17, MongoDB 7, Neon PostgreSQL 17, and the Supabase SQL Editor. All restored fixtures matched their sources.

## v0.1.0 (2026-12-16)

[First open-source release](https://github.com/lelianto/dbraft/releases/tag/v0.1.0), published under the Backup Center name. Includes local logical exports, encrypted remote backups with signed manifests, archive recovery, and the optional worker and dashboard.
