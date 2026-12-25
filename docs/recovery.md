# Recovery

Remote backups store an age-encrypted archive and a JSON sidecar. The worker streams the archive back, compares SHA-256 and size, and then writes the HMAC-signed manifest. The HMAC authenticates manifest fields. Keep a trusted copy separately to protect access to the metadata if the remote is unavailable. A failed verification or manifest upload can leave an orphan encrypted object.

Use the `ID` printed by `dbraft backup` or the backup ID from the dashboard. For an older backup, use the archive basename without `.age`. Set `DBRAFT_REMOTE` to the original rclone remote name and folder and `DBRAFT_MANIFEST_KEY_FILE` to the matching private key. The recovery host also needs the age identity paired with the backup recipient.

```sh
umask 077
restore_dir="$(mktemp -d)"
./dbraft restore-archive -id 'REPLACE_WITH_BACKUP_ID' \
  -identity /secure/identity.txt -output "$restore_dir/recovered.dump"
```

DBRaft authenticates the remote manifest and checks the downloaded ciphertext before publishing the decrypted file. IDs accept up to 100 letters, digits, underscores, or hyphens. To recover with a trusted manifest from the dashboard or an independent copy, pass `-manifest /path/to/manifest.json` in place of `-id`. For manifests signed with a key ID, configure the same [manifest keyring](key-rotation.md) on the recovery host; retired keys must stay available while older backups are inside the retention window.

## Direct PostgreSQL restore

Create an empty target database and give the restore account permission to create the restored objects. Configure `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSFILE`, and `PGSSLROOTCERT` for a single TCP server. Specify the target database explicitly. DBRaft verifies TLS and uses the same PostgreSQL session and transaction for the empty-target check and restore.

```sh
./dbraft restore -id 'REPLACE_WITH_BACKUP_ID' \
  -identity /secure/identity.txt -target-db restore_target
```

Use `-manifest /secure/manifest.json` in place of `-id` for a trusted local manifest. Only restore archives made by sources you trust, since PostgreSQL archives can run code with the restore account's privileges. Keep application writers disconnected from the target. An advisory lock serializes DBRaft restores to the same database. DBRaft rejects existing user schemas or objects, retains ownership with the restore account, and skips restoring source ACLs. A restore error before commit rolls back the transaction.

The command needs compatible `pg_restore` and `psql` tools and private temporary disk space for the decrypted archive. It accepts PostgreSQL custom dumps, including those wrapped with provider inventory. Use `restore-archive` for other engines or when the target must be prepared in advance, such as for a data-only restore.

## Manual restore

Keep the decrypted dump in a private local directory. For PostgreSQL or Supabase, use compatible tools and connect only to an isolated disposable database. Set `PGHOST`, `PGPORT`, `PGUSER`, and `PGDATABASE` for that target before restoring.

```sh
pg_restore --list "$restore_dir/recovered.dump"
pg_restore --exit-on-error --no-owner --no-privileges --dbname="$PGDATABASE" "$restore_dir/recovered.dump"
```

Check representative rows and application queries in the restored database. For MongoDB, follow the [MongoDB recovery notes](mongodb.md).

For SQLite, recover the archive to a new `.sqlite` file, check `PRAGMA integrity_check`, and restore with `sqlite3 target.sqlite ".restore recovered.sqlite"` into a new target file. Stop writers on the target and never overwrite a live database file. For MySQL or MariaDB, recover the archive to a new `.sql` file and load it with `mysql --defaults-file=/secure/target.cnf --database=target_db < recovered.sql` into an empty disposable database. [SQLite](sqlite.md) · [MySQL and MariaDB](mysql.md)

## Windows offline recovery

Use Windows PowerShell 5.1 or PowerShell 7 on Windows. Install `age.exe` and the matching native database client on `PATH`. The helper is included in the Recovery Kit ZIP with its digest in `SHA256SUMS.txt`. No running dashboard, worker, or network connection to backup storage is needed after downloading the ciphertext.

1. On a trusted DBRaft host, verify the backup and obtain the Recovery Kit. Record the SHA-256 of the kit, the helper, and the exact `manifest.age.json` file in a separate trusted location. Keep the age identity in a separate vault. The manifest and helper digests are also listed inside the kit. Use that list after checking the kit against the independently recorded digest.
2. On Windows, compare `(Get-FileHash -LiteralPath 'C:\Recovery\recovery-kit.zip' -Algorithm SHA256).Hash` with the recorded ZIP digest. Extract it and compare the helper's SHA-256 with the authenticated checksum list before executing it. The helper checks the manifest against the independently recorded SHA-256 before reading the archive metadata. It then checks the archive size and SHA-256 before invoking age.
3. Create a private folder on a local NTFS volume. Use Windows Security properties to disable inheritance and allow only your user, SYSTEM, and Administrators. Put the age identity and any client credentials in similarly protected folders. Keep recovery material out of shared and synced folders. Use a separate, empty target with application writers disconnected.
4. For SQLite, install `sqlite3.exe` and run the helper with a new target file. Supply the recorded manifest digest through `$manifestDigest`. The helper runs `PRAGMA integrity_check` and publishes the recovered database only if the check succeeds.

```powershell
& 'C:\Recovery\kit\Restore-DBRaft.ps1' -Engine sqlite `
    -Archive 'C:\Recovery\backup.age' -Manifest 'C:\Recovery\kit\manifest.age.json' `
    -ManifestSHA256 $manifestDigest -Identity 'C:\Recovery\private\identity.txt' `
    -WorkDirectory 'C:\Recovery\private' -Target 'C:\Recovery\private\recovered.sqlite'
```

For other engines, use the same verification arguments and change the engine and target:

| Engine | Prerequisites and target |
| --- | --- |
| `postgres` | Install `pg_restore.exe` and `psql.exe`. Set `PGHOST`, optional `PGPORT`, `PGUSER`, `PGPASSFILE`, and `PGSSLROOTCERT` for the isolated TLS target. Set `-Target` to an existing empty database. The empty-target check and restore are in one transaction. |
| `mysql` / `mariadb` | Install the corresponding `mysql.exe` or `mariadb.exe`. Supply `-ClientConfig` for your isolated recovery server and `-MySQLCAFile` for its trusted CA. Use absolute paths and connect to a hostname covered by the server certificate. Set `-Target` to a prefix such as `recovered`. The helper creates a database with that prefix and a random suffix, then prints its name. Use a recovery account that can create the staging database and restore its objects. |
| `mongo` | Install `mongosh.exe` and `mongorestore.exe`. Start a disposable standalone MongoDB listener bound to loopback only, with the port specified by `-MongoPort` (default 27017). Supply `-SourceDatabase` from the archive and set `-Target` to a new destination namespace. The helper checks the target and restores only the selected source namespace. |
| `archive` | Set `-Target` to a new file in a private directory to export the authenticated age plaintext for manual recovery. |

After running a restore, verify representative rows before using the recovered database. MySQL and MariaDB attempts use a new staging database with certificate and hostname verification. If an import fails, review the staging name in the error and discard that database if it was created. If MongoDB fails while applying data, start the next attempt with a fresh disposable target. Keep the decrypted file private in archive mode and remove it when it is no longer needed.

Run `powershell.exe -NoProfile -File tests/windows-recovery.ps1` from a Windows checkout with age, age-keygen, and SQLite on `PATH` to exercise a synthetic offline recovery and verify rejection of modified data and existing targets. Run `powershell.exe -NoProfile -File tests/windows-recovery-mysql.ps1` to verify TLS and staging behavior with fixture clients.

The retention preview discovers archives and manifests in the selected database's folder. It rechecks each signed manifest and its remote bytes. It keeps every unverified archive, the configured minimum of verified backups, and every verified backup within the configured age limit. It uses the signed verification timestamp as the age reference. The preview reports candidate IDs. An administrator can explicitly select and confirm deletion from the dashboard. The worker recalculates the saved policy, rejects a batch that includes any ineligible ID, and stops on the first remote failure. If removing an archive and its sidecar is interrupted, an unverified remainder may need operator reconciliation. [Dashboard](dashboard.md)

Pipeline tests use real age and the rclone local backend. The PostgreSQL integration test is opt-in.


Run `bash tests/restore-drill.sh` from a checkout with PostgreSQL server and client tools, age, rclone, openssl, curl, jq, and Python 3 installed. The drill runs the compiled worker, a disposable TLS PostgreSQL fixture, and a local rclone remote. It verifies restart reconciliation, repeated deliveries, archive retrieval by ID, and restoration of known rows into a separate database. It also checks the alert feed after a failed backup. CI runs the drill with synthetic data.
