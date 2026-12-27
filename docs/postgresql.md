# PostgreSQL and Supabase (experimental)
Install pg_dump of a compatible version (at least the server major version).
Set PGHOST, PGPORT, PGUSER, PGDATABASE, PGPASSFILE and PGSSLROOTCERT.
Use a private password file (0600 on Unix), a trusted CA certificate and a database role with sufficient read access. TLS verify-full is mandatory.
For Supabase use the direct endpoint or session pooler on port 5432, not transaction pooler.
Run:
  go run ./cmd/dbraft postgres -output local.dump
  go run ./cmd/dbraft supabase -output local.dump
Output is a custom-format logical dump of accessible database objects, not a complete Supabase project backup. Global roles, Storage object bytes, project settings and external secrets are not included. Managed schemas may require special permissions and restore procedures. Do not restore blindly into a live project.
These local commands produce plaintext files. Use synthetic data in a private directory. For encrypted uploads, follow the [Google Drive quickstart](remote.md) or the worked [end-to-end Supabase backup and restore example](supabase-example.md). Validate with `pg_restore --list` and a disposable restore. The automated restore drill uses a disposable TLS PostgreSQL server.

PostgreSQL, Supabase, and Neon retain the native custom dump format. The default uses pg_dump's default compression. Use `-compression none` for uncompressed data blocks or `-compression gzip -compression-level 1` through `9` to tune native compression. All modes use `pg_restore` directly on the recovered dump. [Backup compression](configuration.md#backup-compression)
