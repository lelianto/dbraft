# Scheduler worker

Set `DBRAFT_WORKER_TOKEN` to a random secret of at least 32 characters, `DBRAFT_STATE_DIR` to a private persistent directory, `DBRAFT_SOURCE` to `supabase`, `postgres`, `mongo`, `sqlite`, `mysql`, or `mariadb`, and configure the matching database and remote environment variables. Follow the [remote setup](remote.md) to create a private per-database manifest HMAC key and set `DBRAFT_MANIFEST_KEY_FILE`, or set `DBRAFT_MANIFEST_KEYRING_FILE` to rotate keys with a [keyring](key-rotation.md). Keep an independent `DBRAFT_MANAGEMENT_TOKEN` of at least 32 characters for private management requests. See [database isolation](isolation.md) for routing.

Run `dbraft serve`. The default listen address is `127.0.0.1:8080`. Configure SendMQ to POST to the worker's public HTTPS `/backup` with `Authorization: Bearer TOKEN`. The worker uses the stable `X-SendMQ-Delivery-Id` to derive its execution ID as `smq-` plus the SHA-256 hex digest. SendMQ job and attempt headers are informational. Dashboard manual requests supply `Idempotency-Key`; IDs of the form `smq-` followed by 64 lowercase hex digits are reserved for SendMQ. Get an execution record via `GET /backup` with the execution ID in `Idempotency-Key`.

Use one worker process per database and keep its state on a persistent local filesystem. The worker takes an exclusive lock on the state directory. SendMQ requests get `202` after the execution record is persisted. A duplicate gets `202` during execution or the saved successful record afterward. A different execution gets `503` while the worker is busy. Dashboard-initiated backups run synchronously.

Set `DBRAFT_COMPRESSION` and optional `DBRAFT_COMPRESSION_LEVEL` to configure exports before encryption. The worker validates the setting during startup. [Backup compression](configuration.md#backup-compression)

On startup, the worker reconciles interrupted SendMQ executions using their original execution IDs. It records success for a verified archive and manifest, or reruns an export when the persisted record proves upload never started and both remote objects are absent. Partial, invalid, inaccessible, or uncertain upload state causes that execution to fail closed. Older records without an upload marker require a valid remote archive or manual reconciliation. A failed replay returns `409`. Inspect the worker history and remote folder before starting a new execution after failure. Synchronous executions that were interrupted remain visible in the stalled alert list.

The worker limits scheduled attempts to 30 minutes. A manual dashboard run defaults to 30 minutes and can use a timeout up to two hours. A terminal backup failure emits a structured error with `event=backup_failed` and the execution ID. Log collectors can route these events to the deployment's notification system. The dashboard polls the private worker alert feed every 30 seconds while the database view is open. The feed includes failures in the past 24 hours and executions still running after their deadline.

## Built-in scheduling

Set one of these variables on the worker and run `dbraft serve` with the usual database, encryption, and remote configuration.

- `DBRAFT_SCHEDULE_CRON='0 2 * * *'` runs daily at 02:00. The standard fields are minute, hour, day of month, month, and day of week. A sixth field specifies seconds **at the beginning**. Cron defaults to UTC. Set `DBRAFT_SCHEDULE_TIMEZONE=Asia/Jakarta` to use an IANA timezone.
- `DBRAFT_SCHEDULE_INTERVAL=6h` runs on a fixed cadence measured from scheduler startup after worker recovery. The first backup starts after one interval. Intervals use Go duration syntax and must be at least one second.
- `DBRAFT_SCHEDULE_PRESET=daily DBRAFT_SCHEDULE_AT=02:30 DBRAFT_SCHEDULE_TIMEZONE=Asia/Jakarta` runs daily at 02:30 local time. `hourly` runs at the start of each hour and takes no time or day. `weekdays` runs Monday through Friday. `weekly` also requires `DBRAFT_SCHEDULE_DAY` as `MON` through `SUN`. `monthly` requires a day from `1` through `31` and skips months without that day. All presets except `hourly` require a 24-hour `HH:MM` time.

Run `dbraft check-schedule -preset daily -at 02:30 -timezone Asia/Jakarta` to print the effective cron and the next three slots. The dashboard's worker schedule form saves the chosen preset with the encrypted workspace connection and displays the same preview with local UTC offsets. For cron and presets, daylight saving transitions skip a local time that does not occur and can run a repeated local time twice.

The built-in scheduler uses the worker's encrypted backup pipeline and shares its single execution slot with manual and SendMQ backups. It skips slots that pass while a backup is running or the worker is offline. IDs such as `sched-20261216T020000Z` identify slots in UTC and are reserved for the scheduler. The worker persists the reservation and upload boundary, reconciles interrupted executions on restart, and exposes the resulting backup IDs through the history and recovery endpoints. Use `dbraft restore -id ID` to recover a scheduled PostgreSQL backup.

## Integrity scans

Run `dbraft integrity-scan [-limit N]` to walk `DBRAFT_REMOTE` and verify every `.age` archive against its signed `.age.json` manifest. The scan reports healthy backup IDs plus issues for missing archives, missing manifests, invalid manifests, signature failures, checksum mismatches, unreadable objects, and unexpected objects. It never deletes or modifies remote data. `-limit` bounds the number of backup IDs processed (default 1000, maximum 20000); the report marks `truncated: true` when the destination has more entries. The command prints the JSON report and exits non-zero when any issue is found.

The worker exposes the same scan through the management API and can run it on a schedule independently from backups:

- `GET /manage/integrity` returns `{"available": bool, "report": ...}` for the last persisted summary.
- `POST /manage/integrity/scan?limit=N` runs a scan and persists the result.
- `DBRAFT_INTEGRITY_SCAN_CRON`, `DBRAFT_INTEGRITY_SCAN_INTERVAL`, and `DBRAFT_INTEGRITY_SCAN_TIMEZONE` configure the schedule using the same rules as `DBRAFT_SCHEDULE_*`. Scheduled scans require `DBRAFT_MANAGEMENT_TOKEN`.
- `DBRAFT_INTEGRITY_SCAN_LIMIT` sets the scheduled scan limit (1–20000).

Scans share the worker execution slot with backups and retention deletion, so a scan is skipped or returns `409` while a backup is running. Integrity issues appear in `GET /manage/alerts` as `integrity-*` alerts with the affected backup ID.

## Scheduled restore drills

An opt-in standalone PostgreSQL worker can restore its most recent completed backup into a temporary database and run an application-specific check after the restore commits. The worker refuses to start when the drill host and port match the source `PGHOST` or `PGHOSTADDR` and `PGPORT`, because drills create and drop databases. This comparison cannot detect two hostnames for the same server. Configure a separate PostgreSQL instance for drills, with access limited to operators authorized to handle the restored data. Use a dedicated login with `CREATEDB` and the drill instance's TLS CA. In the dedicated password file, use `*` for the database field and scope the entry to the drill host, port, and user so it also matches generated database names. The worker ends its remaining sessions on that database and drops it after validation, including after a validation failure or graceful cancellation. If a process is killed before cleanup completes, review the worker logs and check for orphaned `dbraft_drill_*` databases on the drill instance.

```sh
export DBRAFT_RESTORE_DRILL_CRON='0 4 * * *'
export DBRAFT_RESTORE_DRILL_TIMEZONE='Asia/Jakarta'
export DBRAFT_RESTORE_DRILL_IDENTITY='/path/to/drill-age-identity'
export DBRAFT_RESTORE_DRILL_PGHOST='drill-postgres.example.internal'
export DBRAFT_RESTORE_DRILL_PGPORT='5432'
export DBRAFT_RESTORE_DRILL_PGUSER='dbraft_drill'
export DBRAFT_RESTORE_DRILL_PGDATABASE='postgres'
export DBRAFT_RESTORE_DRILL_PGPASSFILE='/path/to/drill.pgpass'
export DBRAFT_RESTORE_DRILL_PGSSLROOTCERT='/path/to/drill-ca.pem'
export DBRAFT_RESTORE_DRILL_CHECK='SELECT count(*) > 0 FROM public.recovery_fixture'
```

The check is operator-supplied SQL. Use a single scalar boolean `SELECT` without a trailing semicolon. Choose an invariant for your application, such as expected relationships or the presence of a known record. Use a private temporary filesystem for the decrypted archive and protect the age identity with the worker user's permissions. The recovery deadline is 30 minutes, and both ciphertext and decoded archive size are limited to 10 GiB.

You can use `DBRAFT_RESTORE_DRILL_INTERVAL` instead of cron. Schedule the drill outside the backup window because both jobs use the same worker execution slot. A drill waits up to 30 minutes for a running job to finish before it records a missed slot. A backup that comes due during a drill is skipped. When both use intervals and come due together, the backup runs first. The drill uses the newest successfully completed backup from this worker's persistent history. Archives produced by a separate CLI invocation have no worker history record. A failure on the selected archive stays visible for that run.

For a standalone SQLite worker, use the same schedule and identity settings. The worker opens the recovered database read-only in its private temporary directory and checks SQLite integrity. Set `DBRAFT_RESTORE_DRILL_CHECK` to a query returning one integer value of `1` when the restored data passes. PostgreSQL connection settings are unnecessary for SQLite drills.

Set `DBRAFT_RESTORE_DRILL_RPO` and `DBRAFT_RESTORE_DRILL_RTO` to Go durations of at least `1s`, such as `26h` and `15m`, to flag a successful drill whose backup age or duration exceeds the objective. Both are optional. A drill that exceeds an objective still counts as a successful restore for retention.

The dashboard **Overview** shows the latest drill result. The **Recovery** page and private `GET /manage/restore-drills` endpoint show the latest 20 attempts and the last successful drill, with any configured objectives. The backup age uses the recorded start of the backup as the recovery-point estimate. Duration includes archive recovery, database restore, validation, and cleanup.

A failed attempt records one of these reasons instead of tool or database output: `archive-unverified` (missing or invalid manifest, or ciphertext that does not match it), `archive-unavailable` (storage could not be read), `archive-too-large`, `decryption-failed` (for example, the wrong age identity), `target-unavailable` (the temporary database could not be created), `restore-failed`, `validation-failed`, `cleanup-failed`, `timeout`, or `worker-stopping`. A missed slot records `worker-busy` (another job held the worker for the whole wait) or `worker-stopping`.

The private `GET /manage/alerts` feed reports the latest attempt as `restore-drill-failed`, `restore-drill-missed`, `restore-drill-rpo-exceeded`, or `restore-drill-rto-exceeded`. The worker also logs `event=restore_drill_failed`, `restore_drill_missed`, or `restore_drill_objective_exceeded` for log-based notification routing. Use independent monitoring of the last successful drill to detect worker downtime.

Retention protects the backup ID from the last successful drill. The preview lists this protection, and confirmed deletion checks it again before removing any selected backup.

## Monitoring

Run the freshness probe from independent monitoring on the private network. Send `GET /manage/backup-freshness?maxAgeSeconds=93600` with the management bearer token. The example gives a daily backup two hours of slack. Choose the age limit from the backup interval and the agreed RPO. A `200` reports `fresh` with the last successful built-in or SendMQ execution ID and its start and finish timestamps. A `503` reports `missing` or `stale`, or a management error. Alert on non-`200` responses and connection failures. The probe uses the worker execution history, so SendMQ trials count toward freshness. Use SendMQ run history for per-schedule delivery monitoring and run periodic restores to confirm recovery.

The SendMQ architecture describes the [stable delivery identity and at-least-once contract](https://github.com/lelianto/sendmq/blob/836a7c7250be4d2dbb309749a6fa139233f23d02/ARCHITECTURE.md). The schedule request shapes and paused activation flow follow the [SendMQ HTTP API](https://sendmq.com/docs).
