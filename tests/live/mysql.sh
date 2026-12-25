#!/usr/bin/env bash
# Live MySQL and MariaDB test for self-hosted servers and managed services.
#
# Source: DBRAFT_MYSQL_CONFIG (private MySQL/MariaDB client option file) and
# DBRAFT_MYSQL_DATABASE (must start with dbraft_live).
# Target: DBRAFT_MYSQL_TARGET_CONFIG (defaults to the source config) and
# DBRAFT_MYSQL_TARGET_DATABASE (defaults to <source>_target). The target
# database must exist and be empty.
# Optional: DBRAFT_LIVE_SOURCE=mysql|mariadb, DBRAFT_LIVE_PROVIDER=label.
set -Eeuo pipefail
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tests/live/lib.sh
source "$script_dir/lib.sh"

live_require_env DBRAFT_MYSQL_CONFIG DBRAFT_MYSQL_DATABASE

source_name="${DBRAFT_LIVE_SOURCE:-mysql}"
case "$source_name" in
  mysql|mariadb) ;;
  *) live_die "DBRAFT_LIVE_SOURCE must be mysql or mariadb" ;;
esac

if [[ "$source_name" == "mariadb" ]] && command -v mariadb >/dev/null 2>&1; then
  mysql_bin="mariadb"
elif command -v mysql >/dev/null 2>&1; then
  mysql_bin="mysql"
elif command -v mariadb >/dev/null 2>&1; then
  mysql_bin="mariadb"
else
  live_die "missing required tool: mysql or mariadb"
fi
if ! command -v mysqldump >/dev/null 2>&1 && ! command -v mariadb-dump >/dev/null 2>&1; then
  live_die "missing required tool: mysqldump or mariadb-dump"
fi
provider_label="${DBRAFT_LIVE_PROVIDER:-$source_name}"
live_require_file "$DBRAFT_MYSQL_CONFIG" DBRAFT_MYSQL_CONFIG

DBRAFT_MYSQL_TARGET_CONFIG="${DBRAFT_MYSQL_TARGET_CONFIG:-$DBRAFT_MYSQL_CONFIG}"
DBRAFT_MYSQL_TARGET_DATABASE="${DBRAFT_MYSQL_TARGET_DATABASE:-${DBRAFT_MYSQL_DATABASE}_target}"
export DBRAFT_MYSQL_TARGET_CONFIG DBRAFT_MYSQL_TARGET_DATABASE
live_require_file "$DBRAFT_MYSQL_TARGET_CONFIG" DBRAFT_MYSQL_TARGET_CONFIG

[[ "$DBRAFT_MYSQL_DATABASE" =~ ^dbraft_live[A-Za-z0-9_]*$ ]] \
  || live_die "DBRAFT_MYSQL_DATABASE must start with dbraft_live"
[[ "$DBRAFT_MYSQL_TARGET_DATABASE" =~ ^dbraft_live[A-Za-z0-9_]*$ ]] \
  || live_die "DBRAFT_MYSQL_TARGET_DATABASE must start with dbraft_live"
if [[ "$DBRAFT_MYSQL_CONFIG" == "$DBRAFT_MYSQL_TARGET_CONFIG" && "$DBRAFT_MYSQL_DATABASE" == "$DBRAFT_MYSQL_TARGET_DATABASE" ]]; then
  live_die "target database must differ from the source database when using the same config"
fi

mysql_source() {
  "$mysql_bin" --defaults-file="$DBRAFT_MYSQL_CONFIG" --database="$DBRAFT_MYSQL_DATABASE" \
    --default-character-set=utf8mb4 --batch --skip-column-names --raw "$@"
}
mysql_target() {
  "$mysql_bin" --defaults-file="$DBRAFT_MYSQL_TARGET_CONFIG" --database="$DBRAFT_MYSQL_TARGET_DATABASE" \
    --default-character-set=utf8mb4 --batch --skip-column-names --raw "$@"
}

live_setup
mysql_seeded=""
mysql_target_used=""

live_extra_cleanup() {
  if [[ -n "${mysql_seeded:-}" ]]; then
    mysql_source <"$script_dir/mysql-cleanup.sql" >/dev/null 2>&1 || true
  fi
  if [[ -n "${mysql_target_used:-}" ]]; then
    mysql_target <"$script_dir/mysql-cleanup.sql" >/dev/null 2>&1 || true
  fi
}

live_info "Provider: $provider_label (source=$source_name db=$DBRAFT_MYSQL_DATABASE target=$DBRAFT_MYSQL_TARGET_DATABASE)"

mysql_source -e 'SELECT 1' >/dev/null \
  || live_die "cannot connect to the source MySQL/MariaDB database"
mysql_target -e 'SELECT 1' >/dev/null \
  || live_die "cannot connect to the target MySQL/MariaDB database"

target_objects="$(mysql_target -e "SELECT
  (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()) +
  (SELECT COUNT(*) FROM information_schema.routines WHERE routine_schema = DATABASE()) +
  (SELECT COUNT(*) FROM information_schema.events WHERE event_schema = DATABASE())")" \
  || live_die "cannot inspect the target database"
[[ "$target_objects" == "0" ]] \
  || live_die "target database $DBRAFT_MYSQL_TARGET_DATABASE is not empty; use an empty disposable target"

"$DBRAFT_TEST_BIN" check-config -source "$source_name" || live_die "check-config failed"

unsafe_config="$live_dir/unsafe.cnf"
cp "$DBRAFT_MYSQL_CONFIG" "$unsafe_config"
chmod 0644 "$unsafe_config"
if DBRAFT_MYSQL_CONFIG="$unsafe_config" "$DBRAFT_TEST_BIN" backup -source "$source_name" >/dev/null 2>&1; then
  live_die "backup accepted a publicly readable MySQL config"
fi
if DBRAFT_MYSQL_DATABASE='bad-name' "$DBRAFT_TEST_BIN" backup -source "$source_name" >/dev/null 2>&1; then
  live_die "backup accepted an invalid database name"
fi

if ! mysql_source <"$script_dir/mysql-fixture.sql" >"$live_dir/fixture.log" 2>&1; then
  cat "$live_dir/fixture.log" >&2
  live_die "cannot seed the MySQL fixture"
fi
mysql_seeded=1

"$DBRAFT_TEST_BIN" "$source_name" -output "$live_dir/local.sql" >/dev/null \
  || live_die "local MySQL export failed"
grep -F 'dbraft_live_records' "$live_dir/local.sql" >/dev/null \
  || live_die "local MySQL export is missing the fixture table"

mysql_source -e 'ANALYZE TABLE dbraft_live_records' >/dev/null \
  || live_die "cannot refresh source table statistics"
source_state="$(mysql_source <"$script_dir/mysql-verify.sql")" \
  || live_die "source verification query failed"
[[ -n "$source_state" ]] || live_die "source verification returned no data"

live_remote_roundtrip "$source_name" "recovered.sql"
grep -F 'dbraft_live_records' "$live_restored_archive" >/dev/null \
  || live_die "restored archive is not a MySQL logical dump"

worker_id="worker-$source_name-$(date -u +%Y%m%dT%H%M%S)-$(openssl rand -hex 4)"
live_worker_restore "$source_name" "$worker_id" "worker-recovered.sql"
worker_archive="$live_worker_restored_archive"
grep -F 'dbraft_live_records' "$worker_archive" >/dev/null \
  || live_die "worker archive is not a MySQL logical dump"

live_gzip_roundtrip "$source_name" "gzip.sql"

for archive in "$live_restored_archive" "$worker_archive" "$live_gzip_archive"; do
  if [[ -n "$mysql_target_used" ]]; then
    mysql_target <"$script_dir/mysql-cleanup.sql" >/dev/null 2>&1 \
      || live_die "cannot clear the MySQL target before the next restore"
  fi
  mysql_target_used=1
  if ! mysql_target --local-infile=0 --binary-mode <"$archive" >"$live_dir/restore.log" 2>&1; then
    cat "$live_dir/restore.log" >&2
    live_die "mysql restore into the target database failed"
  fi

  mysql_target -e 'ANALYZE TABLE dbraft_live_records' >/dev/null \
    || live_die "cannot refresh target table statistics"
  target_state="$(mysql_target <"$script_dir/mysql-verify.sql")" \
    || live_die "target verification query failed"
  printf '%s\n' "$source_state" >"$live_dir/source-state.txt"
  printf '%s\n' "$target_state" >"$live_dir/target-state.txt"
  if ! diff -u "$live_dir/source-state.txt" "$live_dir/target-state.txt" >&2; then
    live_die "restored MySQL data differs from the source fixture"
  fi
done

live_print_summary "$provider_label"
