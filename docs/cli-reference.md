# CLI reference

Run `dbraft --help` for the available commands or `dbraft --version` to identify the build. Releases show the stamped release version. Source builds show the version reported by Go when available, or `DBRaft devel` for an unversioned build.

| Command | Result |
| --- | --- |
| `dbraft import -input FILE -output FILE` | Copies an existing export to a new local file |
| `dbraft postgres -output FILE` | Exports a PostgreSQL database |
| `dbraft supabase -output FILE` | Exports a Supabase PostgreSQL database |
| `dbraft mongo -output FILE` | Exports a gzip-compressed MongoDB archive |
| `dbraft sqlite -output FILE` | Exports a consistent SQLite database snapshot |
| `dbraft mysql -output FILE` | Exports a MySQL or MariaDB SQL dump |
| `dbraft mariadb -output FILE` | Exports a MariaDB SQL dump |
| `dbraft backup -source SOURCE [-timeout DURATION]` | Exports, encrypts, uploads, and verifies a database backup with an automatically generated name |
| `dbraft check-config -source SOURCE [-timeout DURATION]` | Checks local tools and settings for encrypted backups |
| `dbraft remote-postgres -name NAME.age` | Creates a remote PostgreSQL backup with an explicit name |
| `dbraft remote-supabase -name NAME.age` | Creates a remote Supabase backup with an explicit name |
| `dbraft remote-mongo -name NAME.age` | Creates a remote MongoDB backup with an explicit name |
| `dbraft remote-sqlite -name NAME.age` | Creates a remote SQLite backup with an explicit name |
| `dbraft remote-mysql -name NAME.age` | Creates a remote MySQL backup with an explicit name |
| `dbraft remote-mariadb -name NAME.age` | Creates a remote MariaDB backup with an explicit name |
| `dbraft verify -manifest FILE` | Checks the manifest signature and remote ciphertext |
| `dbraft restore-archive -manifest FILE -identity FILE -output FILE` | Recovers the logical dump to a new local file |
| `dbraft restore-archive -id ID -identity FILE -output FILE` | Fetches and authenticates the manifest from `DBRAFT_REMOTE` and recovers the dump to a new local file |
| `dbraft restore (-id ID \| -manifest FILE) -identity FILE -target-db NAME [-timeout DURATION]` | Restores an encrypted PostgreSQL backup directly into an existing empty database |
| `dbraft integrity-scan [-limit N] [-timeout DURATION]` | Verifies every stored archive and signed manifest in `DBRAFT_REMOTE`, reporting missing, tampered, orphaned, or unexpected objects without modifying them |
| `dbraft migrate -target-db NAME -mask-policy FILE [-checkpoint-dir DIR] [-resume] [-timeout DURATION]` | Migrates PostgreSQL with masking, pre-commit reconciliation, and optional resume. See [PostgreSQL migration](postgresql-migration.md) |
| `dbraft migrate-route -target-db NAME -mask-policy FILE -checkpoint-dir DIR` | Initializes a private libpq service file pointing at the source |
| `dbraft migrate-cutover -target-db NAME -mask-policy FILE -checkpoint-dir DIR -confirm-quiesced` | Switches the service file to the reconciled PostgreSQL target |
| `dbraft migrate-rollback -target-db NAME -mask-policy FILE -checkpoint-dir DIR -confirm-quiesced` | Switches the service file back to the source after checking for drift |
| `dbraft serve` | Starts the configured backup worker and optional [local cron or interval schedule](worker.md#built-in-scheduling) |

`backup -source` accepts `postgres`, `supabase`, `mongo`, `sqlite`, `mysql`, or `mariadb`. The default timeout is 30 minutes. Durations use Go syntax, such as `2h`. See [configuration](configuration.md) for the prerequisites.

### PostgreSQL dump scope

The local `postgres` and `supabase` commands, their named remote variants, and `backup -source postgres|supabase` accept the same options.

- `-mode full` exports structure and data and is the default. Use `-mode schema-only` for definitions, `-mode data-only` for data to load into an existing schema, or `-mode selective` to require an explicit selection.
- Repeat `-schema SCHEMA` or `-table SCHEMA.TABLE` to limit any mode to named objects. Pick one selector type per backup. Names are case-sensitive simple identifiers, and the backup fails if any selection matches nothing. Qualify table names to identify the intended schema.
- Add `-include-dependencies` to discover dependencies with `psql` using the same TLS settings and database snapshot as `pg_dump`. Table selectors must use `schema.table` with this option.
- Dependency-aware backups include definitions from the selected and discovered schemas. For modes that include data, table rows come from the selected relations and their catalog-linked view inputs, foreign-key targets, and partition or inheritance families. Each included table contributes all its rows. Other table definitions and sequence state can be present in the archive.
- Dependencies that PostgreSQL cannot track in its catalogs, such as dynamic SQL or references inside string-bodied functions, require explicit scope or target preparation. Cluster roles and tablespaces, extension packages, external foreign servers, and provider-managed resources can require setup on the target.

```bash
dbraft postgres -mode selective -schema reporting -output reporting.dump
dbraft backup -source postgres -mode data-only -table reporting.events -table reporting.accounts
dbraft backup -source postgres -mode selective -table reporting.events -include-dependencies
```

Restore custom dumps with `pg_restore --exit-on-error --single-transaction --dbname=TARGET FILE`. Use a separate target database and prepare the matching schema before restoring a data-only archive. See [recovery](recovery.md).

### Provider metadata in encrypted backups

Use `-metadata` with `backup` or a named `remote-*` command to package the native dump and a checksummed `provider-metadata.json` in one encrypted ZIP. DBRaft uploads the bundle only after both exports succeed. The regular backup format and worker backups continue to use the native dump.

| Flags | Configuration and inventory |
| --- | --- |
| `-source supabase -metadata supabase` | Set `DBRAFT_SUPABASE_PROJECT_REF` and `DBRAFT_SUPABASE_API_TOKEN` for the source project. Use Management API read permissions for the project, buckets, and Edge Functions. Exports project details, bucket descriptors, and function descriptors. |
| `-source postgres -metadata neon` | Set `DBRAFT_NEON_PROJECT_ID` and `DBRAFT_NEON_API_KEY` for the source project. Exports project branch IDs, role names per branch, and endpoint IDs per branch. |
| `-source mongo -metadata mongodb` | Requires `mongosh` and a private `DBRAFT_MONGO_CONFIG` with a single `uri:` entry that names the source database. Use a plain or double-quoted URI. The connection needs collection and index listing permissions. Exports collection names, index names, validators, view names, and time-series collection names. |

The inventory is collected separately from the database snapshot. Match the hosted project ID to the database being backed up. The Supabase inventory covers descriptors. Auth users, Storage object contents, Edge Function source, webhook and cron settings, and provider secrets require separate procedures. MongoDB roles and Atlas cluster settings are outside this inventory.

For these backups, pass a new `.zip` path to `restore-archive -output`, extract the ZIP to a private directory, and restore `database.dump` with `pg_restore`, `database.archive.gz` with `mongorestore --gzip`, or an uncompressed `database.archive` with `mongorestore`. The provider JSON is an inventory for recovery planning. Native restore does not apply it.

`check-config` accepts the same source names and defaults to a 10-second deadline. It checks for the dump tool (`pg_dump`, `mongodump`, `sqlite3`, or `mysqldump`/`mariadb-dump`), age, and rclone on `PATH`, reads the manifest key, tests the age recipient with empty input, and checks that rclone lists the configured remote. Database connectivity, remote access and write permissions, and archive recovery require a backup and restore drill.

Commands that write or recover an archive return JSON on stdout. `Path`, `Bytes`, and `SHA256` describe the output. The automatic-name `backup` command also returns `Manifest` and `ID`. Pass that `ID` back to `restore-archive` or use an existing archive's basename without `.age`. Remote backup digests describe ciphertext. `verify` exits successfully without writing a result on stdout. Errors and interactive progress go to stderr. DBRaft uses plain text without color codes.

Local engine commands, `backup`, `remote-<engine>`, and `check-config` accept `-compression default|none|gzip` and `-compression-level 1..9` (a level implies `gzip`). Defaults preserve each engine's historical archive format; see [Configuration](configuration.md#compression) for per-engine behavior and restore compatibility.
