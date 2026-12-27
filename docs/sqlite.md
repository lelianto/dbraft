# SQLite

DBRaft backs up a SQLite database file with the `sqlite3` command-line tool. The export uses the SQLite online backup API, produces a single self-contained database snapshot that stays consistent while other connections write, and checks `PRAGMA integrity_check` before publishing the snapshot.

Install a recent `sqlite3` CLI and give the DBRaft process read access to the database file and any active WAL files. For WAL-mode databases, SQLite also requires write permission on the `-shm` file (and the database directory if `-shm` must be created) even when opening with `-readonly`. Set `DBRAFT_SQLITE_PATH` to the database file path. For a remote backup, also configure [age and rclone](remote.md).

```sh
umask 077
export DBRAFT_SQLITE_PATH=/srv/app/data.sqlite
./dbraft sqlite -output backups/sqlite.db
./dbraft check-config -source sqlite
./dbraft backup -source sqlite
```

For a local export, `-output` is a new plaintext SQLite database file. For a worker, set `DBRAFT_SOURCE=sqlite`.

SQLite snapshots use no compression by default. Use `-compression gzip` and optionally `-compression-level 1` through `9` to wrap the snapshot in GZIP. Use a `.db.gz` filename for a compressed local export. `restore-archive` automatically removes this envelope from an encrypted backup before you open it in SQLite. [Backup compression](configuration.md#backup-compression)

The snapshot includes tables, rows, indexes, views, triggers, and `sqlite_sequence`. A commit that lands after the snapshot point is not in that backup. Virtual tables need the same loadable extensions on the recovery host. `sqlite3` must be available on the backup host.

## Restore

Recover the encrypted archive to a new private file, check it, and restore into a separate empty target. Never restore over a live database file.

```sh
umask 077
restore_dir="$(mktemp -d)"
./dbraft restore-archive -id 'REPLACE_WITH_BACKUP_ID' \
  -identity /secure/identity.txt -output "$restore_dir/recovered.sqlite"
sqlite3 -batch -bail "$restore_dir/recovered.sqlite" 'PRAGMA integrity_check;'
test ! -e "$restore_dir/target.sqlite"
sqlite3 -batch -bail "$restore_dir/target.sqlite" ".restore '$restore_dir/recovered.sqlite'"
```

Check representative rows, views, triggers, and application queries on the restored database before replacing the original database. Stop writers on the target database while restoring.

## Live test

Run `bash tests/live/sqlite.sh` with `sqlite3`, age, rclone, jq, OpenSSL, and Go on `PATH`. By default the script creates a disposable database in a temporary folder. Set `DBRAFT_SQLITE_PATH` to an existing disposable database file to test that host. The script covers a local export, an encrypted backup while a transactional writer runs, recovery by ID and manifest, integrity and concurrent-write invariants, and a restore into a separate target database. [Live testing](live-testing.md)
