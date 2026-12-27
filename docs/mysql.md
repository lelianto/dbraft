# MySQL and MariaDB

DBRaft exports MySQL and MariaDB with `mysqldump` or `mariadb-dump`. Install client tools that match or are newer than the server version. Put connection and TLS settings in a private option file with mode `0600` and point `DBRAFT_MYSQL_CONFIG` at it. Set `DBRAFT_MYSQL_DATABASE` to the database name (1–64 ASCII letters, digits, or underscores: `[A-Za-z0-9_]+`).

DBRaft passes the option file with `--defaults-file` as the first argument, so the client reads only that file. The adapter removes `MYSQL_*` and `MARIADB_*` environment variables before running `mysqldump`. Use verified TLS in the option file. Example for MySQL:

```ini
[client]
host=db.example.internal
port=3306
user=backup_reader
password=REPLACE_WITH_SECRET
ssl-ca=/etc/ssl/mysql/ca.pem
ssl-mode=VERIFY_IDENTITY
```

Example for MariaDB:

```ini
[client]
host=db.example.internal
port=3306
user=backup_reader
password=REPLACE_WITH_SECRET
ssl-ca=/etc/ssl/mysql/ca.pem
ssl-verify-server-cert=1
```

Use `mysql` or `mariadb` as needed; DBRaft prefers `mariadb-dump` (falling back to `mysqldump`) for `mariadb`, prefers `mysqldump` (falling back to `mariadb-dump`) for `mysql`, and detects MariaDB to choose compatible flags.

```sh
umask 077
export DBRAFT_MYSQL_CONFIG=/secure/mysql-backup.cnf
export DBRAFT_MYSQL_DATABASE=app
./dbraft mysql -output backups/mysql.sql
./dbraft mariadb -output backups/mariadb.sql
./dbraft check-config -source mysql
./dbraft backup -source mysql
```

For a MariaDB worker use `DBRAFT_SOURCE=mariadb`; otherwise use `DBRAFT_SOURCE=mysql`. The dump runs with `--single-transaction --routines --events --triggers --hex-blob --no-tablespaces --default-character-set=utf8mb4`. For MySQL clients, DBRaft also passes `--set-gtid-purged=OFF` so restore does not require global GTID privileges. It covers tables, rows, indexes, views, triggers, routines, and events. It does not include users, grants, replication settings, binary logs, or server configuration. `--single-transaction` gives a consistent snapshot for InnoDB tables; quiesce writes or use native backup tools when MyISAM or other non-transactional tables are in use.

The database user needs permission to read the schema and data and to see views, triggers, routines, and events. Managed services may restrict routines, events, or `mysqldump` options. Check the provider restrictions before scheduling backups.

MySQL and MariaDB produce plain SQL by default and with `-compression none`. Use `-compression gzip` for a GZIP envelope, optionally specifying a level from 1 through 9. Use a `.sql.gz` path for a compressed local export. `restore-archive` removes this envelope when recovering an encrypted backup. [Backup compression](configuration.md#backup-compression)

## Restore

Recover the encrypted archive to a new private SQL file and load it into a separate empty database. Keep the target option file private and use verified TLS. The target database must be empty.

```sh
umask 077
restore_dir="$(mktemp -d)"
./dbraft restore-archive -id 'REPLACE_WITH_BACKUP_ID' \
  -identity /secure/identity.txt -output "$restore_dir/recovered.sql"
mysql --defaults-file=/secure/mysql-target.cnf --local-infile=0 --binary-mode --database=app_restore < "$restore_dir/recovered.sql"
```

A dump is SQL supplied by the source server. `--local-infile=0` stops it from reading files on the restore host, and `--binary-mode` disables client commands such as `\!`. Keep both options, especially when the source server may be compromised. The dashboard restore always sets them.

The dump keeps the original `DEFINER` on views, triggers, routines, and events. Restore with the same account or grant the target account the privileges needed to set definers. Check tables, views, triggers, routines, events, and representative application queries after restore.

## Live test

Run `bash tests/live/mysql.sh` with `mysql`, `mysqldump`, age, rclone, jq, OpenSSL, and Go on `PATH`. Use disposable source and target databases whose names start with `dbraft_live`. The target database must be empty. The script seeds the fixture, runs a local export, checks negative configuration cases, runs the encrypted backup and archive recovery, restores with `mysql` into the target, and compares data, schema objects, routines, and events.

```sh
export DBRAFT_MYSQL_CONFIG=/secure/dbraft-live-source.cnf
export DBRAFT_MYSQL_DATABASE=dbraft_live
export DBRAFT_MYSQL_TARGET_DATABASE=dbraft_live_target
export DBRAFT_LIVE_SOURCE=mysql   # or mariadb
bash tests/live/mysql.sh
```

Set `DBRAFT_MYSQL_TARGET_CONFIG` when the target uses a different server or account. [Live testing](live-testing.md)
