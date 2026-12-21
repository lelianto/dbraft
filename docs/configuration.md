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
