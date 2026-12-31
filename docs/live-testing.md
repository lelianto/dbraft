# Live provider tests

The scripts in `tests/live/` test DBRaft backup and restore against real databases with synthetic data. The scripts do not store credentials. All credentials are read from the environment or private files, and temporary files are created with permission `0600`.

Every live test does the following:

1. Checks the required tools and the connection with verified TLS.
2. Rejects a wrong CA and, for PostgreSQL with password authentication, rejects an empty password.
3. Loads synthetic fixtures into the `dbraft_live` schema/database.
4. Runs an encrypted backup, a restore by ID, and a restore by manifest, and compares the two results.
5. Rejects a modified manifest and a wrong age identity, without leaving decrypted files behind.
6. Restores to an empty target database (PostgreSQL through `dbraft restore`, other engines with native tools), then compares a snapshot of the data, sequences, views, triggers, indexes, and RLS with the source.
7. Deletes the test schema/database, the remote objects that belong to the test, and temporary folders.

The default storage is the rclone `local` backend in a temporary folder. To test cloud storage (S3, Google Drive, R2, and others), set `DBRAFT_REMOTE` and `RCLONE_CONFIG` (or the `RCLONE_CONFIG_<REMOTE>_*` variables) before running a script.

## Prerequisites

- Bash, `go` (unless `DBRAFT_TEST_BIN` points to a built binary), `age`, `age-keygen`, `rclone`, `jq`, `openssl`.
- PostgreSQL: `psql`, `pg_dump`, `pg_restore` at least at the server's major version. `pg_dump` must be compatible with the server.
- MongoDB: `mongosh`, `mongodump`, `mongorestore`.
- SQLite: `sqlite3` with online backup support.
- MySQL/MariaDB: `mysql` and `mysqldump`. For MariaDB, use the matching client.
- A source database where test schemas/databases may be created, and a separate empty target database.
- A disposable project or cluster. Do not run these scripts on a production database.

## Neon

Get the direct URL from the Neon **Connect** page. Turn off connection pooling. The host must end in `.neon.tech` without `-pooler`, and the port is `5432`.

Prepare a `pgpass` file and the Neon CA. The `pgpass` file uses the format `host:5432:database:user:password`. To use it for both source and target, put `*` in the database column.

```sh
export PGHOST="ep-example.ap-southeast-1.aws.neon.tech"
export PGPORT=5432
export PGUSER="backup_reader"
export PGDATABASE="dbraft_live"
export PGPASSFILE="$HOME/.config/dbraft/live-pgpass"
export PGSSLROOTCERT="$HOME/.config/dbraft/neon-ca.crt"
export TARGET_PGDATABASE="dbraft_live_target"   # empty database, created beforehand or in a separate project/branch
bash tests/live/neon.sh
```

If the target uses another project or branch, also set `TARGET_PGHOST`, `TARGET_PGPORT`, `TARGET_PGUSER`, `TARGET_PGPASSFILE`, and `TARGET_PGSSLROOTCERT`.

## Supabase

Use a **Direct connection** or the **Session pooler** on port `5432`. Do not use the transaction pooler on port `6543`. Include the `.PROJECT_REF` suffix in the pooler username when you use the session pooler. Download the Supabase CA if the server does not trust it yet.

```sh
export PGHOST="db.PROJECT_REF.supabase.co"      # or the session pooler host
export PGPORT=5432
export PGUSER="backup_reader.PROJECT_REF"       # match the host in use
export PGDATABASE="postgres"
export PGPASSFILE="$HOME/.config/dbraft/live-pgpass"
export PGSSLROOTCERT="$HOME/.config/dbraft/supabase-ca.crt"
export TARGET_PGDATABASE="dbraft_live_target"   # separate empty project or database
bash tests/live/supabase.sh
```

`dbraft supabase` exports only the PostgreSQL objects that the backup role can access. Global roles, Storage, and managed schemas are not included. The fixture uses the `dbraft_live` schema, so the role in use must be able to create and restore that schema.

## Other managed PostgreSQL (RDS, Aurora, Cloud SQL, Azure)

```sh
export DBRAFT_LIVE_PROVIDER="aws-rds-postgres"   # free-form label for the report
export PGHOST="db-instance.example.ap-southeast-1.rds.amazonaws.com"
export PGPORT=5432
export PGUSER="backup_reader"
export PGDATABASE="dbraft_live"
export PGPASSFILE="$HOME/.config/dbraft/live-pgpass"
export PGSSLROOTCERT="$HOME/.config/dbraft/rds-global-bundle.pem"
export TARGET_PGDATABASE="dbraft_live_target"
bash tests/live/postgres.sh
```

For Aurora, point `PGHOST` to the writer endpoint. For Cloud SQL or Azure, use the provider's official endpoint and CA. If the server uses passwordless authentication (trust), set `DBRAFT_LIVE_PASSWORD_AUTH=0`.

## MongoDB and MongoDB Atlas

The source and target URIs define the connections and may point to the same test cluster. The script creates two disposable database names with a random ID per run, then cleans up the databases that it created. The test account needs permission to create, read, restore, and delete both temporary databases. For an SRV URI with credentials, set `authSource` explicitly to match the cluster configuration. `DBRAFT_MONGO_CONFIG` is created automatically for the temporary source database.

```sh
export DBRAFT_LIVE_PROVIDER="mongodb-atlas"
export DBRAFT_MONGO_URI='mongodb+srv://backup_test:PASSWORD@cluster.example.mongodb.net/?authSource=admin&retryWrites=true&w=majority'
export DBRAFT_MONGO_TARGET_URI="$DBRAFT_MONGO_URI"
bash tests/live/mongo.sh
```

Limit Atlas **Network Access** to the address of the test server. Do not put a URI that contains a password in Git, tickets, or chat.

## SQLite

The script creates a temporary database in the test folder by default. To test a database file on the host, set `DBRAFT_SQLITE_PATH` to a disposable SQLite file. The script runs a parallel transaction writer during the backup, checks `PRAGMA integrity_check`, fixture data, views, triggers, sequences, and the parallel write invariant, then restores to a new target file with `sqlite3 .restore`.

```sh
bash tests/live/sqlite.sh
```

This script also runs in PR CI (`tests/live/sqlite.sh`).

## MySQL and MariaDB

Prepare two disposable databases whose names start with `dbraft_live`: one for the source and one empty target. The target database defaults to `${DBRAFT_MYSQL_DATABASE}_target` and uses the same option file. Set `DBRAFT_MYSQL_TARGET_CONFIG` and `DBRAFT_MYSQL_TARGET_DATABASE` if the target is on another server or account. The option file must be private (`chmod 0600`), use verified TLS, and follow the format in [MySQL and MariaDB](mysql.md). The test account needs permission to create views, triggers, procedures, functions, and events.

```sh
export DBRAFT_MYSQL_CONFIG="$HOME/.config/dbraft/mysql-live.cnf"
export DBRAFT_MYSQL_DATABASE=dbraft_live
export DBRAFT_MYSQL_TARGET_DATABASE=dbraft_live_target
export DBRAFT_LIVE_SOURCE=mysql      # or mariadb
export DBRAFT_LIVE_PROVIDER=mysql    # report label
bash tests/live/mysql.sh
```

The script rejects publicly readable config files and invalid database names, then restores data, views, triggers, procedures, functions, and events to the target.

## Test cloud storage

The live scripts use `DBRAFT_REMOTE`. If the variable is set, the scripts use your rclone configuration and delete the test objects when finished.

```sh
export RCLONE_CONFIG="$HOME/.config/dbraft/rclone.conf"
export DBRAFT_REMOTE="s3:my-dbraft-bucket/live-tests"
bash tests/live/neon.sh
```

For a bucket with Object Lock, deletion of test objects may be refused until the retention period ends. Use a dedicated test bucket and record any objects left behind.

## Live CI workflow

`.github/workflows/live-providers.yml` runs weekly and can be started manually with the provider input: `all`, `neon`, `supabase`, `managed-postgres`, or `mongodb-atlas`.

The workflow does not run for pull requests. Each job is active only if its repository variable is `1`:

| Job | Variable | Secrets (Environment `live-test`) |
| --- | --- | --- |
| Neon | `DBRAFT_LIVE_NEON` | `NEON_PGHOST`, `NEON_PGUSER`, `NEON_PGDATABASE`, `NEON_PGPASSFILE`, `NEON_PGSSLROOTCERT`, `NEON_TARGET_PGDATABASE` |
| Supabase | `DBRAFT_LIVE_SUPABASE` | `SUPABASE_PGHOST`, `SUPABASE_PGPORT`, `SUPABASE_PGUSER`, `SUPABASE_PGDATABASE`, `SUPABASE_PGPASSFILE`, `SUPABASE_PGSSLROOTCERT`, `SUPABASE_TARGET_PGDATABASE` |
| Managed PostgreSQL | `DBRAFT_LIVE_POSTGRES` | `POSTGRES_PGHOST`, `POSTGRES_PGPORT`, `POSTGRES_PGUSER`, `POSTGRES_PGDATABASE`, `POSTGRES_PGPASSFILE`, `POSTGRES_PGSSLROOTCERT`, `POSTGRES_TARGET_PGDATABASE`, optional `POSTGRES_PROVIDER_LABEL` |
| MongoDB Atlas | `DBRAFT_LIVE_MONGO` | `MONGO_ATLAS_URI`, `MONGO_ATLAS_TARGET_URI` |

Go CI runs the SQLite, MySQL, and MariaDB live tests on pushes and pull requests. The MySQL and MariaDB jobs use separate container servers with TLS, a temporary CA and credentials, and the local rclone backend. Each job creates encrypted backups through the CLI and the worker, then compares both restore results with the source fixture. Manual tests remain available with a private option file for other test servers.

`*_PGPASSFILE` and `*_PGSSLROOTCERT` hold file contents, not paths. The workflow writes them to temporary files with permission `0600`. The passfile must cover the target database, for example with `*` in the database column. For a target on a different host or user, run the script manually with the `TARGET_*` variables.

Enable the `live-test` environment with reviewers if live credentials need manual approval.

## Record evidence

Record results in [docs/validation.md](validation.md): date, commit, provider, path (CLI or dashboard), result, backup and restore duration, and a link to the CI log. The scripts print a one-line summary:

```text
PASS neon: backup=12s restore=4s id=postgres-20261216T030000Z-...
```

Do not copy output that contains credentials or connection strings into documents.
