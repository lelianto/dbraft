# Configure DBRaft

DBRaft uses command flags and environment variables. Store credentials in private files or your deployment's secret manager.

| Task | Settings |
| --- | --- |
| [PostgreSQL or Supabase](postgresql.md) | `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, `PGPASSFILE`, `PGSSLROOTCERT` |
| [MongoDB](mongodb.md) | `DBRAFT_MONGO_CONFIG` points to a private MongoDB Database Tools YAML file |
| [SQLite](sqlite.md) | `DBRAFT_SQLITE_PATH` points to the SQLite database file |
| [MySQL and MariaDB](mysql.md) | `DBRAFT_MYSQL_CONFIG` points to a private client option file and `DBRAFT_MYSQL_DATABASE` names the database |
| [Encrypted remote backups](remote.md) | `DBRAFT_REMOTE`, `DBRAFT_AGE_RECIPIENT`, `DBRAFT_MANIFEST_KEY_FILE` or `DBRAFT_MANIFEST_KEYRING_FILE`, and rclone's configuration. See [key rotation](key-rotation.md). |
| [Worker](worker.md) | `DBRAFT_SOURCE` (`postgres`, `supabase`, `mongo`, `sqlite`, `mysql`, or `mariadb`), `DBRAFT_STATE_DIR`, `DBRAFT_WORKER_TOKEN`, optional `DBRAFT_MANAGEMENT_TOKEN`, `DBRAFT_LISTEN_ADDR`, and optional `DBRAFT_INTEGRITY_SCAN_CRON`/`_INTERVAL`/`_TIMEZONE`/`_LIMIT` |
| [Dashboard](dashboard.md) | `DBRAFT_DASHBOARD_PASSWORD`, `DBRAFT_DASHBOARD_ORIGIN`, and the [database registry settings](isolation.md) |

## Existing deployments

The source tree still builds `./cmd/backup-center` for scripts that expect the old executable name. The new and legacy entry points use the same CLI, flags, and JSON fields.

Existing `BACKUP_*` variables are accepted as aliases for their `DBRAFT_*` counterparts. `DASHBOARD_PASSWORD` and `DASHBOARD_ORIGIN` are aliases for `DBRAFT_DASHBOARD_PASSWORD` and `DBRAFT_DASHBOARD_ORIGIN`. DBRaft uses the canonical value when it is set, even if it is empty. Keep native `PG*`, `RCLONE_*`, and SendMQ variables as configured.

Keep the original worker state directory, age identity, manifest key, and rclone remote name and folder when upgrading. Signed manifests reference the original archive path.

The manifest HMAC key must be a regular file readable by the DBRaft process, with group and other permission bits disabled. Set mode `0400` or `0600` on the key file before upgrading. For a secret mounted read-only, configure the mode and ownership at the mount source. Keep the key contents to preserve access to existing signed manifests.

## Compression

Compression is configured consistently for every engine with `DBRAFT_COMPRESSION` (`default`, `none`, or `gzip`) and `DBRAFT_COMPRESSION_LEVEL` (`1`–`9`; setting a level implies `gzip`). Local engine commands, `backup`, `remote-<engine>`, and `check-config` also accept `-compression` and `-compression-level`. Setting either flag overrides both environment variables. Workers started with `dbraft serve` use the environment variables. Connections created in the dashboard always use the `default` format.

| Engine | `default` (historical format) | `gzip` | `none` |
| --- | --- | --- | --- |
| PostgreSQL / Supabase / Neon | Compressed custom format (`pg_dump` default) | Native custom-format compression at the level (default `6`) via `--compress=<level>` | `--compress=0` |
| MongoDB | Native `mongodump --gzip` | Native `--gzip` with no level; with a level, a gzip stream at that level around the archive | Plain archive (no `--gzip`) |
| MySQL / MariaDB | Plain SQL | Gzip stream around the SQL (level default `6`) | Plain SQL |
| SQLite | Database file copy | Gzip stream around the database file | Database file copy |
| Files | Plain archive | Gzip stream around the archive | Plain archive |

Invalid modes, levels outside `1`–`9`, and a level combined with `none` are rejected before a backup starts. Higher levels generally produce smaller archives at higher CPU cost; level `1` favors speed and level `9` favors size. Measure representative data with `go test ./internal/compression/ -bench . -benchmem` before changing production defaults.

The effective compression (`algorithm`, `level`, and whether it is native or an outer gzip stream) is recorded in local backup JSON and in the signed remote manifest. Manifests written before this option existed have no compression field and verify exactly as before. DBRaft v0.5.0 and earlier reject manifests that have the field, so upgrade every host that verifies or restores backups before creating new ones.

`restore-archive` and dashboard restores remove the outer gzip stream from MySQL, MariaDB, and SQLite backups, so the recovered file is ready for the engine's restore tool. Decompress local exports, or archives decrypted with `age` alone, yourself (for example `gzip -dc backup.sql.gz | mysql ...`, or `gzip -dc backup.db.gz > backup.db`). MongoDB archives stay compressed after recovery: add `mongorestore --gzip` when the manifest algorithm is `gzip` or the manifest has no compression field. PostgreSQL archives remain `pg_restore` custom-format archives at every setting.
