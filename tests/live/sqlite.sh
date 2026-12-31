#!/usr/bin/env bash
# Live SQLite test. Uses sqlite3 on a real host database file. By default it
# creates a disposable database in the temporary test directory. Set
# DBRAFT_SQLITE_PATH to an existing disposable database file to test that host.
set -Eeuo pipefail
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tests/live/lib.sh
source "$script_dir/lib.sh"

live_require_tools sqlite3

live_setup
provider_label="${DBRAFT_LIVE_PROVIDER:-sqlite}"
if [[ -z "${DBRAFT_SQLITE_PATH:-}" ]]; then
  export DBRAFT_SQLITE_PATH="$live_dir/source.sqlite"
  sqlite3 -batch -bail "$DBRAFT_SQLITE_PATH" 'PRAGMA user_version = 0;' >/dev/null \
    || live_die "cannot create a disposable SQLite database"
else
  live_require_file "$DBRAFT_SQLITE_PATH" DBRAFT_SQLITE_PATH
fi
source_path="$DBRAFT_SQLITE_PATH"
sqlite_seeded=""
sqlite_writer_pid=""

live_extra_cleanup() {
  if [[ -n "${sqlite_writer_pid:-}" ]]; then
    kill "$sqlite_writer_pid" >/dev/null 2>&1 || true
    wait "$sqlite_writer_pid" 2>/dev/null || true
  fi
  if [[ -n "${sqlite_seeded:-}" ]]; then
    sqlite3 -batch -bail "$source_path" \
      'DROP VIEW IF EXISTS dbraft_live_active_records; DROP TABLE IF EXISTS dbraft_live_events; DROP TABLE IF EXISTS dbraft_live_records; DROP TABLE IF EXISTS dbraft_live_ledger;' \
      >/dev/null 2>&1 || true
  fi
}

live_info "Provider: $provider_label (source=$source_path)"

"$DBRAFT_TEST_BIN" check-config -source sqlite || live_die "check-config failed"
if DBRAFT_SQLITE_PATH="$live_dir/missing.sqlite" "$DBRAFT_TEST_BIN" backup -source sqlite >/dev/null 2>&1; then
  live_die "backup succeeded for a missing SQLite database"
fi
if DBRAFT_SQLITE_PATH="$live_dir" "$DBRAFT_TEST_BIN" backup -source sqlite >/dev/null 2>&1; then
  live_die "backup accepted a directory as a SQLite database"
fi

sqlite3 -batch -bail -cmd '.timeout 5000' "$source_path" <"$script_dir/sqlite-fixture.sql" >/dev/null \
  || live_die "cannot seed the SQLite fixture"
sqlite_seeded=1

"$DBRAFT_TEST_BIN" sqlite -output "$live_dir/local.sqlite" >/dev/null \
  || live_die "local sqlite export failed"
[[ "$(sqlite3 -batch -bail "$live_dir/local.sqlite" 'SELECT COUNT(*) FROM dbraft_live_records;')" == "3" ]] \
  || live_die "local SQLite export is missing fixture rows"

# Start a transactional writer that keeps changing the ledger invariant while
# the encrypted backup runs. The snapshot must stay consistent and pass
# integrity_check after recovery.
writer_stop="$live_dir/writer.stop"
writer_log="$live_dir/writer.log"
: >"$writer_log"
(
  while [[ ! -e "$writer_stop" ]]; do
    sqlite3 -batch -bail -cmd '.timeout 5000' "$source_path" \
      'BEGIN IMMEDIATE; UPDATE dbraft_live_ledger SET balance = 1000 - balance, reserved = balance, writes = writes + 1 WHERE id = 1; COMMIT;' \
      >>"$writer_log" 2>&1 || exit 1
  done
) &
sqlite_writer_pid=$!
sleep 0.2
if ! kill -0 "$sqlite_writer_pid" 2>/dev/null; then
  cat "$writer_log" >&2
  sqlite_writer_pid=""
  live_die "concurrent SQLite writer did not start"
fi

live_remote_roundtrip sqlite "recovered.sqlite"

worker_id="worker-sqlite-$(date -u +%Y%m%dT%H%M%S)-$(openssl rand -hex 4)"
live_worker_restore sqlite "$worker_id" "worker-recovered.sqlite"
worker_archive="$live_worker_restored_archive"

: >"$writer_stop"
if ! wait "$sqlite_writer_pid"; then
  cat "$writer_log" >&2
  sqlite_writer_pid=""
  live_die "concurrent SQLite writer failed"
fi
sqlite_writer_pid=""
if [[ -s "$writer_log" ]]; then
  cat "$writer_log" >&2
  live_die "concurrent SQLite writer reported errors"
fi
final_writes="$(sqlite3 -batch -bail "$source_path" 'SELECT writes FROM dbraft_live_ledger WHERE id = 1;')"
[[ "$final_writes" =~ ^[0-9]+$ && "$final_writes" -gt 0 ]] \
  || live_die "concurrent SQLite writer did not commit any writes"

for archive in "$live_restored_archive" "$worker_archive"; do
  [[ "$(sqlite3 -batch -bail "$archive" 'PRAGMA integrity_check;')" == "ok" ]] \
    || live_die "restored SQLite archive failed integrity_check"
  [[ "$(sqlite3 -batch -bail "$archive" \
    'SELECT CASE WHEN balance + reserved = 1000 AND writes >= 0 THEN 1 ELSE 0 END FROM dbraft_live_ledger WHERE id = 1;')" == "1" ]] \
    || live_die "SQLite backup snapshot violated the concurrent-write invariant"
done

source_state="$(sqlite3 -batch -bail -noheader "$source_path" <"$script_dir/sqlite-verify.sql")" \
  || live_die "source verification query failed"
[[ -n "$source_state" ]] || live_die "source verification returned no data"

for archive in "$live_restored_archive" "$worker_archive"; do
  target_path="$live_dir/target-$(basename "$archive")"
  [[ ! -e "$target_path" ]] || live_die "SQLite target database already exists"
  (
    cd "$live_dir"
    sqlite3 -batch -bail "$(basename "$target_path")" ".restore '$(basename "$archive")'"
  ) >"$live_dir/restore.log" 2>&1 \
    || { cat "$live_dir/restore.log" >&2; live_die "sqlite3 restore into the target database failed"; }

  target_state="$(sqlite3 -batch -bail -noheader "$target_path" <"$script_dir/sqlite-verify.sql")" \
    || live_die "target verification query failed"
  printf '%s\n' "$source_state" >"$live_dir/source-state.txt"
  printf '%s\n' "$target_state" >"$live_dir/target-state.txt"
  if ! diff -u "$live_dir/source-state.txt" "$live_dir/target-state.txt" >&2; then
    live_die "restored SQLite data differs from the source fixture"
  fi
done

# A gzip backup must come back as a database that sqlite3 opens directly.
live_gzip_roundtrip sqlite "gzip.sqlite"
[[ "$(sqlite3 -batch -bail -noheader "$live_gzip_archive" <"$script_dir/sqlite-verify.sql")" == "$source_state" ]] \
  || live_die "restored gzip SQLite data differs from the source fixture"

# Reuse the successful worker record and its encrypted archive. The standalone
# scheduler must validate the recovered database and report that backup ID.
live_require_tools python3
drill_port="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
drill_token="$(openssl rand -hex 32)"
DBRAFT_SOURCE=sqlite DBRAFT_STATE_DIR="$live_dir/worker-$worker_id-state" DBRAFT_SUPERVISED="" \
  DBRAFT_LISTEN_ADDR="127.0.0.1:$drill_port" DBRAFT_WORKER_TOKEN="$(openssl rand -hex 32)" DBRAFT_MANAGEMENT_TOKEN="$drill_token" \
  DBRAFT_SCHEDULE_CRON="" DBRAFT_SCHEDULE_INTERVAL="" DBRAFT_SCHEDULE_TIMEZONE="" \
  DBRAFT_RESTORE_DRILL_CRON="" DBRAFT_RESTORE_DRILL_INTERVAL=3s DBRAFT_RESTORE_DRILL_TIMEZONE="" \
  DBRAFT_RESTORE_DRILL_IDENTITY="$DBRAFT_AGE_IDENTITY" \
  DBRAFT_RESTORE_DRILL_CHECK='SELECT count(*) = 3 FROM dbraft_live_records' \
  "$DBRAFT_TEST_BIN" serve >"$live_dir/sqlite-drill.log" 2>&1 &
live_worker_pid=$!
drill_verified=""
for _ in {1..60}; do
  if curl -fsS --max-time 5 -H "Authorization: Bearer $drill_token" \
      "http://127.0.0.1:$drill_port/manage/restore-drills" 2>/dev/null |
      jq -e --arg id "$worker_id" '.lastSuccess.backupId == $id and .lastSuccess.status == "succeeded"' >/dev/null; then
    drill_verified=1
    break
  fi
  kill -0 "$live_worker_pid" 2>/dev/null || break
  sleep 0.5
done
if [[ -z "$drill_verified" ]]; then
  cat "$live_dir/sqlite-drill.log" >&2
  live_die "scheduled SQLite restore drill failed"
fi
kill "$live_worker_pid"
wait "$live_worker_pid"
live_worker_pid=""
live_info "Scheduled encrypted SQLite restore drill passed"

live_print_summary "$provider_label"
