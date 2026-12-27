<h1 align="center">
  <img src="./assets/brand/dbraft-readme.png" alt="DBRaft" width="412" height="128">
</h1>

<p align="center"><strong>Back up on your terms.</strong></p>

DBRaft is an open-source, self-hosted database backup, recovery, and PostgreSQL migration platform. Connect a database over verified TLS, export locally or upload `age`-encrypted archives with HMAC-SHA256 signed manifests to S3-compatible storage, Google Drive, or `rclone`, verify integrity before recovery, and restore into an empty target database.

[Features & Code Map](#feature-matrix-code-dashboard-and-proof) · [Dashboard Map](#dashboard-navigation-map) · [Validation & Proof](#validation-and-proof) · [Documentation Index](#documentation-index) · [Roadmap](docs/roadmap.md) · [Discussions](https://github.com/lelianto/dbraft/discussions)

[Context Timeline for local coding agents](#context-timeline-for-local-coding-agents) · [npm distribution plan](docs/npm-cli-plan.md) · [Agent documentation index](web/public/llms.txt)

## Context Timeline for local coding agents

Switch between **Codex and Claude Code** without re-explaining the work. DBRaft saves selected local session evidence alongside Git checkpoints so you can recover decisions, test results, and the next recorded action. Browse saved sessions in **Agents → Context Timeline**, copy a Markdown handoff into a new session, or connect the local read-only MCP server. The timeline works without a database connection.

[Set up Context Timeline](docs/context-quickstart.md) · [See the dashboard preview](web/public/brand/context-timeline.webp)

---

## Why DBRaft?

- **Encrypted by default for remote storage.** Every remote upload is `age`-encrypted before leaving the host, read back to verify size and SHA-256, and paired with an HMAC-SHA256 signed manifest.
- **Fail-closed safety.** Never overwrites existing backup files, refuses populated restore targets, enforces TLS verification, and isolates each managed connection and Google workspace.
- **CLI + Web Dashboard + Loopback Workers.** Use the single Go binary directly on Linux/macOS or operate managed connections, schedules, recovery, and masked PostgreSQL migrations from the Next.js dashboard.

---

## Feature Matrix: Code, Dashboard, and Proof

Every implemented capability is mapped directly to its dashboard screen, source code, and verification evidence.

| Feature | Where in Dashboard | Where in Code | Proof / Evidence |
| --- | --- | --- | --- |
| **Database connections & TLS onboarding** (PostgreSQL, Neon, Supabase, MongoDB; plus SQLite & MySQL/MariaDB in CLI/worker) | **Connections** (`#connections` → *Supported databases*, *Saved connections*, *Edit credentials*) | [internal/postgres/](internal/postgres/), [internal/mongo/](internal/mongo/), [internal/mysql/](internal/mysql/), [internal/sqlite/](internal/sqlite/), [connections API](web/app/api/connections/route.ts), [connections.tsx](web/components/connections.tsx) | `go test -race ./...`, live CI for SQLite/MySQL/MariaDB, live Neon/Supabase/MongoDB checks ([docs/validation.md](docs/validation.md)) |
| **Encrypted remote backup storage** (`age` + HMAC-SHA256 signed manifests; AWS S3 / S3-compatible, Google Drive OAuth, host `rclone`) | **Connections** (`#connections` → *Manage* → *Backup storage*) | [internal/remote/](internal/remote/), [internal/storage/](internal/storage/), [storage API](web/app/api/connections/storage/), [connection-setup.tsx](web/components/connection-setup.tsx) | Live production AWS S3 E2E on `dbraft.com` (verified `age-encryption.org/v1` ciphertext, zero plaintext) & live Google Drive drill ([docs/validation.md](docs/validation.md)) |
| **Local exports, manual backups & selective PostgreSQL workflows** (`full`, `schema-only`, `data-only`, `selective` with dependency discovery, provider metadata) | **Overview** (`#overview` → *Run backup*), **Backup** (`#backup`), **Connections** (`#connections` → *Backup tools* → local dump export) | [internal/backup/](internal/backup/), [logical.go](internal/postgres/logical.go), [dependencies.go](internal/postgres/dependencies.go), [provider_metadata.go](internal/cli/provider_metadata.go), [backup API](web/app/api/backup/route.ts), [workflows API](web/app/api/workflows/route.ts), [postgres-workflows.tsx](web/components/postgres-workflows.tsx) | `tests/restore-drill.sh`, `tests/mongo-restore-drill.sh`, live production backup & export on `dbraft.com` ([docs/validation-plan-1-2.md](docs/validation-plan-1-2.md)) |
| **Manifest verification, decrypted download & empty-target restore** (single-transaction PostgreSQL restore, MongoDB restore, offline CLI recovery) | **Recovery** (`#recovery` → verify & download manifest), **Connections** (`#connections` → *Backup tools* → verify, download decrypted dump, restore) | [recovery.go](internal/remote/recovery.go), [signature.go](internal/remote/signature.go), [restore_empty.go](internal/postgres/restore_empty.go), [recovery API](web/app/api/recovery/route.ts), [operations API](web/app/api/connections/operations/route.ts), [recovery.tsx](web/components/recovery.tsx), [connection-tools.tsx](web/components/connection-tools.tsx) | Live production S3 + Neon restore on `dbraft.com` (both workspaces verified row-for-row via SQL) & CLI Drive drills ([docs/validation.md](docs/validation.md)) |
| **Built-in worker scheduling & SendMQ delivery** (`dbraft serve` cron with IANA timezone & Go intervals, SendMQ trial-gated schedules, idempotency, restart reconciliation) | **Schedules** (`#schedules` → *Worker schedule* & *SendMQ schedules*) | [internal/scheduler/](internal/scheduler/), [internal/worker/](internal/worker/), [native-schedule API](web/app/api/connections/native-schedule/route.ts), [schedules API](web/app/api/schedules/route.ts), [native-schedule.tsx](web/components/native-schedule.tsx), [schedules.tsx](web/components/schedules.tsx) | Concurrent production `20s` interval schedules across 2 workspaces on `dbraft.com`, `tests/restore-drill.sh`, `tests/trigger-proxy.sh` ([docs/validation.md](docs/validation.md)) |
| **Masked PostgreSQL migration, checkpoint resume & libpq cutover/rollback** (scratch DB masking, `strictPII`, pre-commit reconciliation, drift-checked cutover & rollback) | **Migration** (`#migration`) | [internal/portability/](internal/portability/), [migrate.go](internal/cli/migrate.go), [workflows.ts](web/lib/workflows.ts), [workflows API](web/app/api/workflows/route.ts), [postgres-workflows.tsx](web/components/postgres-workflows.tsx) | Live production masked migration + `initialize` → `cutover` → `rollback` on `dbraft.com` (verified deterministic `@masked.invalid` emails in Neon) + P1/P2 regression drills ([docs/validation-plan-1-2.md](docs/validation-plan-1-2.md)) |
| **Retention policy & webhook alerts** (dry-run preview, explicit `DELETE` confirmation, failed/stalled/overdue alerts) | **Retention** (`#retention`), **Overview** (`#overview`), **Connections** (`#connections` → *External backup alerts*) | [internal/retention/](internal/retention/), [management.go](internal/worker/management.go), [manage API](web/app/api/manage/route.ts), [notifications API](web/app/api/connections/notifications/route.ts), [management.tsx](web/components/management.tsx), [connection-alerts.tsx](web/components/connection-alerts.tsx) | [plan_test.go](internal/retention/plan_test.go), [management.test.mjs](web/tests/management.test.mjs), live worker `history`/`storage`/`alerts`/`retention-dry-run` on `dbraft.com` |
| **Personal Google Workspaces & worker isolation** (verified Google OIDC ID token, per-subject workspace state, encrypted credentials at rest, loopback-only worker per connection) | `/dashboard` (authenticated workspace + **Log out** in top bar), `/` (public landing when `DBRAFT_PUBLIC_LANDING=1`) | [google-workspace-auth.ts](web/lib/google-workspace-auth.ts), [workspace-context.ts](web/lib/workspace-context.ts), [managed-connections.ts](web/lib/managed-connections.ts), [managed-worker.ts](web/lib/managed-worker.ts), [proxy.ts](web/proxy.ts) | [workspaces.test.mjs](web/tests/workspaces.test.mjs) + live two-account bidirectional production isolation audit on `dbraft.com` (11/11 and 13/13 cross-account routes returned `404`; post-cleanup check failed closed with `422`) |
| **Manifest key rotation keyring** (sign with active key ID, verify older archives with retired keys) | CLI & Worker (`DBRAFT_MANIFEST_KEYRING_FILE`) | [signature.go](internal/remote/signature.go), [signature_test.go](internal/remote/signature_test.go) | Unit & signature tests in `go test -race ./...` ([docs/key-rotation.md](docs/key-rotation.md)) |
| **CLI ecosystem, ODRS v1 & SDK helpers** (`check-config`, `adapters`, `scope`, `migrate-check`, `iac`, `odrs-spec`, `mcp-check`) | CLI only | [cli.go](internal/cli/cli.go), [roadmap_commands.go](internal/cli/roadmap_commands.go), [pkg/odrs/](pkg/odrs/), [pkg/sdk/v1/](pkg/sdk/v1/), [internal/ecosystem/](internal/ecosystem/) | [roadmap_commands_test.go](internal/cli/roadmap_commands_test.go), [odrs_test.go](pkg/odrs/odrs_test.go), [sdk_test.go](pkg/sdk/v1/sdk_test.go) |

---

## Supported Databases

| Source | CLI local command | Dashboard support | Native restore tool | Live validation status |
| --- | --- | --- | --- | --- |
| [PostgreSQL](docs/postgresql.md) | `dbraft postgres -output backups/postgres.dump` | Connections, Backup, Migration, Schedules, Recovery | `pg_restore` | Verified (CI drill + live Plan 1–2) |
| [Neon PostgreSQL](docs/postgresql.md) | `dbraft postgres -output backups/neon.dump` | Connections, Backup, Migration, Schedules, Recovery | `pg_restore` (direct endpoint, TLS `verify-full`) | Verified (live production E2E on `dbraft.com` + live Drive & Plan 1–2 drills) |
| [Supabase PostgreSQL](docs/postgresql.md) | `dbraft supabase -output backups/supabase.dump` | Connections, Backup, Migration, Schedules, Recovery | `pg_restore` / SQL Editor | Verified via Session pooler (live Plan 1–2 drill + Drive SQL Editor restore) |
| [MongoDB](docs/mongodb.md) | `dbraft mongo -output backups/mongo.archive.gz` | Connections, Backup, Schedules, Recovery | `mongorestore --gzip` | Verified (local TLS instance + Drive CLI drill + staging dashboard) |
| [SQLite](docs/sqlite.md) | `dbraft sqlite -output backups/sqlite.db` | CLI & worker | `sqlite3 .restore` | Verified (automated live CI with concurrent writes) |
| [MySQL and MariaDB](docs/mysql.md) | `dbraft mysql -output backups/mysql.sql` (`mariadb` also supported) | CLI & worker | `mysql` / `mariadb` | Verified (automated live TLS CI for MySQL 8.4 & MariaDB 11.4) |

Recover each archive with a compatible database engine. See [docs/validation.md](docs/validation.md) for dated logs and remaining untested managed services.

---

## Quickstart

### 1. Install and run a first CLI export

Install with `go install github.com/lelianto/dbraft/cmd/dbraft@latest` or follow the [installation guide](docs/installation.md) for prebuilt Linux/macOS binaries and native database tool prerequisites. The quickstart below builds from source and runs a synthetic import with no database required:

```sh
go build -o dbraft ./cmd/dbraft
mkdir -p backups
printf 'id,value\n1,example\n' > backups/example.csv
./dbraft import -input backups/example.csv -output backups/example.backup
```

The command prints `Path`, `Bytes`, and `SHA256` as JSON and refuses to overwrite an existing output file.

### 2. Encrypted remote backup & recovery (CLI)

Configure `DBRAFT_REMOTE`, `DBRAFT_AGE_RECIPIENT`, and `DBRAFT_MANIFEST_KEY_FILE` (mode `0400`/`0600`), keeping a separate offline copy of the private `age` identity and manifest key. See [Google Drive setup](docs/remote.md), [configuration](docs/configuration.md), and [CLI reference](docs/cli-reference.md).

```sh
# Validate tools, keys, and remote configuration
./dbraft check-config -source postgres

# Export, encrypt with age, verify ciphertext read-back, and upload signed manifest
./dbraft backup -source postgres

# Recover by backup ID (or -manifest /path/to/manifest.json) to a new local file
umask 077
restore_dir="$(mktemp -d)"
./dbraft restore-archive -id 'REPLACE_WITH_BACKUP_ID' \
  -identity /secure/identity.txt -output "$restore_dir/recovered.dump"

# Or restore a PostgreSQL archive directly into an existing empty target database
./dbraft restore -id 'REPLACE_WITH_BACKUP_ID' \
  -identity /secure/identity.txt -target-db restore_target
```

Use `-source supabase`, `mongo`, `sqlite`, `mysql`, or `mariadb` for other engines. See [docs/recovery.md](docs/recovery.md) for engine-specific restore commands.

### 3. Run the dashboard locally

Install Node 22.13+ and the native client tools for the databases you connect (`psql`/`pg_dump`/`pg_restore`, `mongosh`/`mongodump`/`mongorestore`, `age`, `age-keygen`, `rclone`).

```sh
go build -o dbraft ./cmd/dbraft
export DBRAFT_LOCAL_BINARY="$(pwd)/dbraft"
export DBRAFT_MANAGEMENT_STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/dbraft"
export DBRAFT_MANAGED_KEY_FILE="$DBRAFT_MANAGEMENT_STATE_DIR/managed.key"
export DBRAFT_DASHBOARD_ORIGIN='http://127.0.0.1:3000'
umask 077
mkdir -p "$DBRAFT_MANAGEMENT_STATE_DIR"
test -s "$DBRAFT_MANAGED_KEY_FILE" || (set -C; openssl rand -out "$DBRAFT_MANAGED_KEY_FILE" 32)
test -s "$DBRAFT_MANAGEMENT_STATE_DIR/dashboard-password" || (set -C; openssl rand -hex 32 > "$DBRAFT_MANAGEMENT_STATE_DIR/dashboard-password")
export DBRAFT_DASHBOARD_PASSWORD="$(cat "$DBRAFT_MANAGEMENT_STATE_DIR/dashboard-password")"
cd web
npm ci
npm run build
npm run start -- --hostname 127.0.0.1 --port 3000
```

Open [http://127.0.0.1:3000/#connections](http://127.0.0.1:3000/#connections) and sign in as `admin` using the password in `$DBRAFT_MANAGEMENT_STATE_DIR/dashboard-password`. Use **Color theme** in the top bar for **System**, **Light**, or **Dark** mode.

- [Panduan onboarding database & Google Drive (Bahasa Indonesia)](docs/dashboard-onboarding.md)
- [Dashboard server settings & Personal Google Workspaces](docs/dashboard.md)

---

## Dashboard Navigation Map

In self-hosted mode, views live at `/#<view>`. When `DBRAFT_PUBLIC_LANDING=1` or `DBRAFT_GOOGLE_WORKSPACES=1` is enabled (as on `dbraft.com`), the public landing page is served at `/` and the authenticated dashboard lives at `/dashboard#<view>`. The release history at `/changelog` is public in every mode.

| Sidebar View | Route Hash | What You Can Do | Backing Component & API |
| --- | --- | --- | --- |
| **Overview** | `#overview` | Inspect backup history, encrypted storage bytes/quota, worker alerts, and trigger **Run backup** (with optional execution ID & timeout). | [management.tsx](web/components/management.tsx), [dashboard.tsx](web/components/dashboard.tsx), `/api/manage`, `/api/backup` |
| **Connections** | `#connections` | Follow **Backup setup guide**, connect Neon/Supabase/PostgreSQL/MongoDB over verified TLS, rotate credentials, add extra destinations, configure **Backup storage** (AWS S3 / Google Drive / `rclone` + `age` keygen), run **Backup tools** (config check, local dump export, browser dump copy, manifest verify, decrypted download, restore to empty DB), and configure **External backup alerts**. | [connections.tsx](web/components/connections.tsx), [connection-setup.tsx](web/components/connection-setup.tsx), [connection-tools.tsx](web/components/connection-tools.tsx), [connection-alerts.tsx](web/components/connection-alerts.tsx), `/api/connections/*` |
| **Schedules** | `#schedules` | Configure built-in **Worker schedule** (Go interval or cron + IANA timezone) and inspect recent `local_schedule` runs; or manage SendMQ schedules (trial, activate after worker succeeds, pause, cancel). | [native-schedule.tsx](web/components/native-schedule.tsx), [schedules.tsx](web/components/schedules.tsx), `/api/connections/native-schedule`, `/api/schedules` |
| **Recovery** | `#recovery` | List remote encrypted backups, verify HMAC-SHA256 manifests and ciphertext integrity, download verified `.age.json` manifests, and open Google Drive folders. | [recovery.tsx](web/components/recovery.tsx), `/api/recovery` |
| **Backup** | `#backup` | Run full or selective PostgreSQL encrypted backups (`schema-only`, `data-only`, `selective`, dependency discovery, optional provider metadata) and monitor `export` → `upload` → `verify` stages. | [postgres-workflows.tsx](web/components/postgres-workflows.tsx), `/api/workflows` |
| **Migration** | `#migration` | Run masked PostgreSQL migrations using saved source, empty target, and scratch connections; upload JSON masking policy; track reconciliation; resume checkpoints; and execute `initialize` → `cutover` → `rollback` on the libpq service file. | [postgres-workflows.tsx](web/components/postgres-workflows.tsx), `/api/workflows` |
| **Retention** | `#retention` | Save minimum-keep and max-age rules, preview eligible verified backups (dry-run), and delete only after explicit selection and typing `DELETE`. | [management.tsx](web/components/management.tsx), `/api/manage` |

> **Deployment mode note (Personal Google Workspaces on `dbraft.com`):** When `DBRAFT_GOOGLE_WORKSPACES=1` is active, each verified Google account receives an isolated workspace directory (`workspaces/<subject-hash>`). Connections use public IPv4 PostgreSQL or MongoDB Atlas SRV endpoints with public TLS certificates and per-connection AWS S3 or Google Drive credentials. Host-level integrations (`rclone` host config, SendMQ managed trigger `DBRAFT_MANAGED_TRIGGER_ORIGIN`, generic alert webhooks, and custom S3 endpoints) are intentionally disabled by [web/lib/env.ts](web/lib/env.ts) in this mode. Discord, Slack, and Telegram alerts are available when `DBRAFT_ALERT_HOSTS` lists their hosts.

### Dashboard Previews

![DBRaft supported providers and saved connections with backup destinations](assets/dashboard/connections.png)

![DBRaft verified recovery point and signed manifest download](assets/dashboard/recovery.png)

---

## Validation and Proof

All evidence logs are maintained in [docs/validation.md](docs/validation.md) and [docs/validation-plan-1-2.md](docs/validation-plan-1-2.md).

### Live Production & Staging Proof Summary

| Environment & Date | Scope Tested (Synthetic Data) | Verified Result |
| --- | --- | --- |
| **Production `dbraft.com` (2026-12-17)** | Two real Google workspaces + live Neon PostgreSQL + live AWS S3 (`ap-southeast-2`, prefix-scoped STS credentials) | Full E2E passed: `age` keygen & S3 storage, concurrent loopback `dbraft serve` workers, local `PGDMP` export, manual & workflow backups, live management views (`history`, `storage`, `alerts`, `retention-dry-run`), HMAC+SHA-256 verification, decrypted download, real restore into empty target DBs (verified row-for-row via SQL in both workspaces), concurrent `20s` native interval schedules, masked PostgreSQL migration (`strictPII` + verified deterministic `@masked.invalid` emails) + `initialize` → `cutover` → `rollback`, direct S3 inspection confirming only `age-encryption.org/v1` ciphertext + `.age.json` manifests, bidirectional live cross-account isolation (`11/11` and `13/13` endpoints returned `404`), and fail-closed `422` check after full AWS/Neon cleanup. |
| **Live Neon & Supabase Plan 1–2 (2026-12-17)** | Selective backup, restore, checkpoint resume, masked migration, and libpq cutover/rollback against live Neon PostgreSQL 17 and Supabase PostgreSQL 17 (Session pooler port 5432) | Passed on both hosted providers; populated-target restore rejected, masked target rows and original source rows verified, cutover and rollback switched new libpq sessions cleanly. ([details](docs/validation-plan-1-2.md)) |
| **Automated Live CI (2026-12-16)** | SQLite (concurrent writes), MySQL 8.4.13 (CLI + TLS worker), MariaDB 11.4.14 (CLI + TLS worker) | All passed in GitHub Actions Linux with native restore verification. ([details](docs/validation.md#uji-live-otomatis)) |
| **Live Google Drive & SendMQ Staging (2026-12-16)** | CLI Drive drills (PostgreSQL 17, MongoDB 7, Neon 17, Supabase SQL Editor), staging dashboard (Neon → Drive → Neon restore; MongoDB TLS → restore), SendMQ HTTPS proxy trial + automatic run | All restored fixtures matched; Drive verified `.age` + `.age.json` sidecar matching manifest size. ([details](docs/validation.md#bukti-manual-16-desember-2026)) |

### Reproducible Local Verification Commands

```sh
# Go unit, race, and static checks
go test ./...
go vet ./...
go test -race -count=1 ./...

# Local end-to-end drills (Linux / WSL with local PostgreSQL, MongoDB, age, rclone)
bash tests/restore-drill.sh          # PostgreSQL TLS, selective backup, restore, worker supervision, masked migration & P1/P2 regressions
bash tests/mongo-restore-drill.sh    # MongoDB encrypted backup, metadata inventory & native restore
bash tests/live/sqlite.sh            # SQLite snapshot integrity under concurrent writes
bash tests/live/mysql.sh             # MySQL / MariaDB live TLS backup & restore
bash tests/trigger-proxy.sh          # Caddy public/private delivery route isolation
bash tests/install-checksum.sh       # Offline release install & SHA-256 verification smoke test
bash tests/cron-wrapper.sh           # Self-hosted cron wrapper, 0600 guard, encrypted backup & flock overlap test

# Dashboard build, typecheck, API, isolation, and Chromium browser suites
cd web
npm ci
npm run build
npm run typecheck
npm test                             # API, workspace isolation, and landing suites
npx playwright install --only-shell chromium
DBRAFT_BROWSER_TEST=1 npm test       # End-to-end Chromium suite
```

CI workflows: [Go CI](.github/workflows/ci.yml) · [Dashboard CI](.github/workflows/web.yml) · [Live Providers CI](.github/workflows/live-providers.yml)

### Known Coverage Limits (Not Yet Live-Tested)

- S3 Object Lock enforcement (`COMPLIANCE` / `GOVERNANCE` retention rejection).
- Dashboard-driven SendMQ schedule management using a live API key with `schedules:read` and `schedules:write`.
- Direct `pg_restore` connection to Supabase (Session pooler and SQL Editor paths are tested).
- Live provider drills on AWS RDS/Aurora, MongoDB Atlas, Google Cloud SQL, Azure Database, and other S3-compatible backends (R2, B2, MinIO, GCS, Azure Blob).
- AWS deployment templates in [deploy/aws/](deploy/aws/README.md) with EventBridge Scheduler.

---

## Architecture & Repository Layout

```text
cmd/dbraft/          CLI & worker entrypoint (`dbraft`)
internal/
  backup/            Atomic local export pipeline (no overwrite, SHA-256)
  cli/               CLI commands (`backup`, `restore`, `migrate`, `serve`, `check-config`, roadmap commands)
  postgres/          PostgreSQL & Supabase export, dependency graph, empty-target restore
  mongo/             MongoDB export & metadata inventory
  mysql/ sqlite/     MySQL/MariaDB & SQLite export adapters
  remote/ storage/   age encryption, rclone transport, HMAC-SHA256 manifest signing & keyring
  scheduler/ worker/ Built-in cron/interval scheduler, HTTP worker, idempotency, restart reconciliation
  retention/         Verified-only retention planning & dry-run
  portability/       PostgreSQL masking, checkpointing, reconciliation, libpq cutover & rollback
pkg/
  odrs/ sdk/v1/      Open Data Resilience Standard (ODRS v1) & SDK contracts
web/
  app/api/           Authenticated dashboard API routes (per-workspace isolated when Google Workspaces enabled)
  components/        Dashboard UI views (`Overview`, `Connections`, `Schedules`, `Recovery`, `Backup`, `Migration`, `Retention`)
  lib/               Google OIDC verification, workspace context, encrypted connection store, loopback worker manager
  tests/             API, multi-tenant workspace isolation, landing, and Playwright browser tests
tests/               End-to-end restore drills, proxy isolation drill, and live provider scripts (`tests/live/`)
deploy/              Caddy delivery-only trigger proxies and AWS deployment templates
docs/                Operator, engine, security, and validation documentation
```

---

## Documentation Index

| Category | Guides |
| --- | --- |
| **Getting Started** | [Installation](docs/installation.md) · [Configuration](docs/configuration.md) · [CLI Reference](docs/cli-reference.md) · [Dashboard Setup](docs/dashboard.md) · [Dashboard Onboarding (ID)](docs/dashboard-onboarding.md) |
| **Databases** | [PostgreSQL, Neon & Supabase](docs/postgresql.md) · [PostgreSQL Masked Migration](docs/postgresql-migration.md) · [MongoDB](docs/mongodb.md) · [MySQL & MariaDB](docs/mysql.md) · [SQLite](docs/sqlite.md) |
| **Storage, Recovery & Security** | [Google Drive Setup](docs/remote.md) · [Recovery Guide](docs/recovery.md) · [Manifest Key Rotation](docs/key-rotation.md) · [Worker & Workspace Isolation](docs/isolation.md) · [Worker Contract](docs/worker.md) · [Management API](docs/management.md) · [ODRS v1 Spec](docs/odrs-v1.md) |
| **Testing & Validation** | [Validation Evidence Log (ID)](docs/validation.md) · [Plan 1 & Plan 2 Validation](docs/validation-plan-1-2.md) · [Live Provider Testing (ID)](docs/live-testing.md) · [Scheduled Backup Rollout Plan (ID)](docs/production-scheduled-backup-plan.md) |
| **Deployment & Planning** | [AWS Deployment](deploy/aws/README.md) · [Managed SendMQ Proxy](deploy/managed-trigger.caddy) · [Roadmap](docs/roadmap.md) · [Development Plan (ID)](docs/development-plan.md) |

---

## Contributing, Security & License

- **Contributing:** See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks and [BRAND.md](BRAND.md) for logo assets and naming conventions.
- **Security:** Never commit credentials, real dumps, OAuth tokens, or encryption keys. See [SECURITY.md](SECURITY.md) for private vulnerability reporting.
- **License:** DBRaft is available under the [MIT License](LICENSE).
