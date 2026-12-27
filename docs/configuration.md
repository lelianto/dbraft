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

## Backup compression

Use `-compression default|none|gzip` on local exports, `import`, `backup`, and the named `remote-*` commands. Set `DBRAFT_COMPRESSION` on workers and the dashboard host to apply the same policy there. Pass `-compression-level 1` through `9` or set `DBRAFT_COMPRESSION_LEVEL` when using `gzip`. Explicit GZIP defaults to level 6. Each command flag overrides its corresponding environment setting. Other modes require an empty level.

| Source | Engine default | Explicit `none` | Explicit `gzip` |
| --- | --- | --- | --- |
| PostgreSQL, Supabase, Neon | Native compressed PostgreSQL custom dump | Custom dump with uncompressed data blocks | Native GZIP-compressed data blocks in the custom dump |
| MongoDB | Native GZIP archive from `mongodump` | Native archive without GZIP | Native archive wrapped in standard GZIP |
| SQLite | Plain SQLite snapshot | Plain SQLite snapshot | GZIP-wrapped SQLite snapshot |
| MySQL and MariaDB | Plain SQL | Plain SQL | GZIP-wrapped SQL |
| Local file import | Plain copy | Plain copy | GZIP-wrapped copy |

Add `.gz` to local GZIP output paths for SQLite, MySQL, MariaDB, MongoDB, and imports. PostgreSQL retains the `.dump` format at all levels. Local exports are plaintext even when compressed. Remote backups still use age encryption, read-back SHA-256 verification, and a signed manifest. When compression is explicitly set, the manifest's `Compression` records the method and any level. The default mode preserves legacy archive and manifest formats. Older DBRaft versions may reject manifests with this field, so upgrade recovery hosts before enabling explicit compression.

`restore-archive` automatically removes the GZIP envelope for SQLite and SQL dumps. It preserves the native PostgreSQL and MongoDB formats. Use `mongorestore --gzip` with a compressed MongoDB archive and omit the flag with an uncompressed archive. When decrypting with age alone, use `gzip -d` before restoring a SQLite or SQL dump whose manifest compression method is `gzip`.

In one local WSL run, `dbraft import` compressed a 41,255,556-byte synthetic SQL file containing 200,000 repetitive INSERT statements with seeded random hexadecimal payloads. All GZIP outputs decompressed byte-for-byte to the input. CPU time is process user plus system time from `/usr/bin/time`. Native PostgreSQL archive results and production workloads will differ.

| Mode | Output bytes | CPU time |
| --- | ---: | ---: |
| None | 41,255,556 | 0.16 s |
| GZIP level 1 | 15,704,979 | 1.53 s |
| GZIP level 6 | 14,574,238 | 2.92 s |
| GZIP level 9 | 14,542,867 | 3.47 s |

## Existing deployments

The source tree still builds `./cmd/backup-center` for scripts that expect the old executable name. The new and legacy entry points use the same CLI, flags, and JSON fields.

Existing `BACKUP_*` variables are accepted as aliases for their `DBRAFT_*` counterparts. `DASHBOARD_PASSWORD` and `DASHBOARD_ORIGIN` are aliases for `DBRAFT_DASHBOARD_PASSWORD` and `DBRAFT_DASHBOARD_ORIGIN`. DBRaft uses the canonical value when it is set, even if it is empty. Keep native `PG*`, `RCLONE_*`, and SendMQ variables as configured.

Keep the original worker state directory, age identity, manifest key, and rclone remote name and folder when upgrading. Signed manifests reference the original archive path.

The manifest HMAC key must be a regular file readable by the DBRaft process, with group and other permission bits disabled. Set mode `0400` or `0600` on the key file before upgrading. For a secret mounted read-only, configure the mode and ownership at the mount source. Keep the key contents to preserve access to existing signed manifests.
