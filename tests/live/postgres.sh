#!/usr/bin/env bash
# Live PostgreSQL-family test. Works with any provider that gives a direct
# libpq connection with verified TLS: self-hosted, Neon, Supabase, RDS, Aurora,
# Cloud SQL, or Azure Database for PostgreSQL.
#
# Source: PGHOST PGPORT PGUSER PGDATABASE PGPASSFILE PGSSLROOTCERT
# Target (defaults to source host/user/CA and <PGDATABASE>_target):
#   TARGET_PGHOST TARGET_PGPORT TARGET_PGUSER TARGET_PGDATABASE
#   TARGET_PGPASSFILE TARGET_PGSSLROOTCERT
set -Eeuo pipefail
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tests/live/lib.sh
source "$script_dir/lib.sh"

live_require_env PGHOST PGPORT PGUSER PGDATABASE PGPASSFILE PGSSLROOTCERT

source_name="${DBRAFT_LIVE_SOURCE:-postgres}"
case "$source_name" in
  postgres|supabase) ;;
  *) live_die "DBRAFT_LIVE_SOURCE must be postgres or supabase" ;;
esac
provider_label="${DBRAFT_LIVE_PROVIDER:-postgres}"
export PGSSLMODE=verify-full PGCONNECT_TIMEOUT=15

for key in PGPASSFILE PGSSLROOTCERT; do
  eval "value=\${$key}"
  live_require_file "$value" "$key"
done

TARGET_PGHOST="${TARGET_PGHOST:-$PGHOST}"
TARGET_PGPORT="${TARGET_PGPORT:-$PGPORT}"
TARGET_PGUSER="${TARGET_PGUSER:-$PGUSER}"
TARGET_PGDATABASE="${TARGET_PGDATABASE:-${PGDATABASE}_target}"
TARGET_PGPASSFILE="${TARGET_PGPASSFILE:-$PGPASSFILE}"
TARGET_PGSSLROOTCERT="${TARGET_PGSSLROOTCERT:-$PGSSLROOTCERT}"
export TARGET_PGHOST TARGET_PGPORT TARGET_PGUSER TARGET_PGDATABASE TARGET_PGPASSFILE TARGET_PGSSLROOTCERT
live_require_file "$TARGET_PGPASSFILE" TARGET_PGPASSFILE
live_require_file "$TARGET_PGSSLROOTCERT" TARGET_PGSSLROOTCERT
[[ "$TARGET_PGHOST:$TARGET_PGPORT:$TARGET_PGDATABASE" != "$PGHOST:$PGPORT:$PGDATABASE" ]] \
  || live_die "target database must differ from source host/port/database"

live_require_tools psql pg_dump pg_restore

psql_source() {
  psql -X -q -v ON_ERROR_STOP=1 "$@"
}
psql_target() {
  PGHOST="$TARGET_PGHOST" PGPORT="$TARGET_PGPORT" PGUSER="$TARGET_PGUSER" \
  PGDATABASE="$TARGET_PGDATABASE" PGPASSFILE="$TARGET_PGPASSFILE" \
  PGSSLROOTCERT="$TARGET_PGSSLROOTCERT" PGSSLMODE=verify-full \
  psql -X -q -v ON_ERROR_STOP=1 "$@"
}
dbraft_restore_target() {
  PGHOST="$TARGET_PGHOST" PGPORT="$TARGET_PGPORT" PGUSER="$TARGET_PGUSER" \
  PGDATABASE="$TARGET_PGDATABASE" PGPASSFILE="$TARGET_PGPASSFILE" \
  PGSSLROOTCERT="$TARGET_PGSSLROOTCERT" PGSSLMODE=verify-full \
  "$DBRAFT_TEST_BIN" restore "$@"
}

live_extra_cleanup() {
  if [[ -n "${live_pg_seeded:-}" ]]; then
    psql_source -At -c 'DROP SCHEMA IF EXISTS dbraft_live CASCADE' >/dev/null 2>&1 || true
  fi
  if [[ -n "${live_pg_target_used:-}" ]]; then
    psql_target -At -c 'DROP SCHEMA IF EXISTS dbraft_live CASCADE' >/dev/null 2>&1 || true
  fi
}

live_setup
live_info "Provider: $provider_label (source=$source_name)"

# Connectivity and preconditions before any fixture is created.
psql_source -At -c 'SELECT 1' >/dev/null || live_die "cannot connect to source PostgreSQL with verified TLS"
psql_target -At -c 'SELECT 1' >/dev/null || live_die "cannot connect to target PostgreSQL with verified TLS"
if [[ "$(psql_target -At -c "SELECT count(*) FROM information_schema.schemata WHERE schema_name = 'dbraft_live'")" != "0" ]]; then
  live_die "target database $TARGET_PGDATABASE already contains schema dbraft_live; use an empty disposable target"
fi

"$DBRAFT_TEST_BIN" check-config -source "$source_name" || live_die "check-config failed"

# Negative: an unrelated CA must be rejected by the backup command.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=dbraft-live-wrong-ca' \
  -keyout "$live_dir/wrong-ca.key" -out "$live_dir/wrong-ca.crt" >/dev/null 2>&1 \
  || live_die "cannot generate an unrelated CA certificate"
if PGSSLROOTCERT="$live_dir/wrong-ca.crt" "$DBRAFT_TEST_BIN" backup -source "$source_name" >/dev/null 2>&1; then
  live_die "backup succeeded with an unrelated CA certificate"
fi

# Negative: missing password entry must fail on password-authenticated servers.
if [[ "${DBRAFT_LIVE_PASSWORD_AUTH:-1}" == "1" ]]; then
  empty_passfile="$live_dir/empty-pgpass"
  : >"$empty_passfile"
  chmod 0600 "$empty_passfile"
  if PGPASSFILE="$empty_passfile" "$DBRAFT_TEST_BIN" backup -source "$source_name" >/dev/null 2>&1; then
    live_die "backup succeeded without a database password (set DBRAFT_LIVE_PASSWORD_AUTH=0 for trust auth)"
  fi
fi

psql_source -f "$script_dir/postgres-fixture.sql" >/dev/null || live_die "cannot seed the PostgreSQL fixture"
live_pg_seeded=1

source_state="$(psql_source -At -f "$script_dir/postgres-verify.sql")" || live_die "source verification query failed"
[[ -n "$source_state" ]] || live_die "source verification returned no data"

live_remote_roundtrip "$source_name" "recovered.dump"
pg_restore --list "$live_restored_archive" >/dev/null || live_die "restored archive is not a valid pg_restore archive"

live_pg_target_used=1
dbraft_restore_target -id "$live_backup_id" -identity "$DBRAFT_AGE_IDENTITY" \
  -target-db "$TARGET_PGDATABASE" >/dev/null \
  || live_die "dbraft restore into the target database failed"
if dbraft_restore_target -id "$live_backup_id" -identity "$DBRAFT_AGE_IDENTITY" \
    -target-db "$TARGET_PGDATABASE" >/dev/null 2>&1; then
  live_die "dbraft restore accepted a target database that is not empty"
fi

target_state="$(psql_target -At -f "$script_dir/postgres-verify.sql")" || live_die "target verification query failed"
printf '%s\n' "$source_state" >"$live_dir/source-state.txt"
printf '%s\n' "$target_state" >"$live_dir/target-state.txt"
if ! diff -u "$live_dir/source-state.txt" "$live_dir/target-state.txt" >&2; then
  live_die "restored data differs from the source fixture"
fi

live_print_summary "$provider_label"
