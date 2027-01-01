#!/usr/bin/env bash
set -Eeuo pipefail
trap 'printf "Restore drill failed at line %s\n" "$LINENO" >&2' ERR

repo_dir="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$(pg_config --bindir):$PATH"
for tool in initdb pg_ctl pg_dump pg_restore psql openssl age age-keygen rclone jq curl python3; do
  command -v "$tool" >/dev/null
done
umask 077
fixture="$(mktemp -d "${TMPDIR:-/tmp}/dbraft-drill-XXXXXXXX")"
worker_pid=""
cleanup() {
  if [[ -n "$worker_pid" ]]; then
    kill "$worker_pid" 2>/dev/null || true
    wait "$worker_pid" 2>/dev/null || true
  fi
  if [[ -f "$fixture/pg/postmaster.pid" ]]; then
    pg_ctl -D "$fixture/pg" -m immediate -w stop >/dev/null || true
  fi
  rm -rf "$fixture"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

reserve_ports() {
  python3 - <<'PY'
from socket import AF_INET, SOCK_STREAM, socket

with socket(AF_INET, SOCK_STREAM) as database, socket(AF_INET, SOCK_STREAM) as worker:
    database.bind(("127.0.0.1", 0))
    worker.bind(("127.0.0.1", 0))
    print(database.getsockname()[1], worker.getsockname()[1])
PY
}

read -r postgres_port worker_port < <(reserve_ports)
unset PGSERVICE PGSERVICEFILE PGPASSWORD PGHOSTADDR PGOPTIONS
# Keep the worker on the disposable fixture even when invoked from a configured shell.
unset DBRAFT_REMOTE DBRAFT_AGE_RECIPIENT DBRAFT_MANIFEST_KEY_FILE DBRAFT_MANIFEST_KEYRING_FILE DBRAFT_SOURCE \
  DBRAFT_WORKER_TOKEN DBRAFT_MANAGEMENT_TOKEN DBRAFT_STATE_DIR DBRAFT_LISTEN_ADDR
unset DBRAFT_SCHEDULE_CRON DBRAFT_SCHEDULE_INTERVAL DBRAFT_SCHEDULE_TIMEZONE \
  BACKUP_SCHEDULE_CRON BACKUP_SCHEDULE_INTERVAL BACKUP_SCHEDULE_TIMEZONE
export PGHOST=127.0.0.1 PGPORT="$postgres_port" PGUSER=backup_fixture PGDATABASE=postgres
export PGSSLMODE=verify-full PGCONNECT_TIMEOUT=3
export PGSSLROOTCERT="$fixture/pg/server.crt" PGPASSFILE="$fixture/pgpass"
touch "$PGPASSFILE"
initdb --pgdata="$fixture/pg" --username="$PGUSER" --auth-host=trust --auth-local=trust --no-locale >/dev/null
printf '%s\n' 'hostssl backup_source drill_reader 127.0.0.1/32 scram-sha-256' \
  'host all drill_reader 127.0.0.1/32 reject' >"$fixture/reader-hba.conf"
cat "$fixture/pg/pg_hba.conf" >>"$fixture/reader-hba.conf"
mv "$fixture/reader-hba.conf" "$fixture/pg/pg_hba.conf"
openssl req -new -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=127.0.0.1' \
  -addext 'subjectAltName=IP:127.0.0.1' -out "$PGSSLROOTCERT" -keyout "$fixture/pg/server.key" \
  2>"$fixture/openssl.log"
pg_ctl -D "$fixture/pg" -l "$fixture/postgres.log" \
  -o "-p $PGPORT -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c ssl=on" -w start >/dev/null
psql -X -v ON_ERROR_STOP=1 -c 'CREATE DATABASE backup_source' -c 'CREATE DATABASE restore_target' >/dev/null
export PGDATABASE=backup_source
expected='1:restore-check|2:second-fixture-row'
psql -X -v ON_ERROR_STOP=1 \
  -c 'CREATE TABLE drill_rows (id integer PRIMARY KEY, value text NOT NULL)' \
  -c "INSERT INTO drill_rows VALUES (1, 'restore-check'), (2, 'second-fixture-row')" >/dev/null
reader_password="$(openssl rand -hex 24)"
psql -X -v ON_ERROR_STOP=1 -v "reader_password=$reader_password" >/dev/null <<'SQL'
CREATE ROLE drill_reader LOGIN PASSWORD :'reader_password';
GRANT CONNECT ON DATABASE backup_source TO drill_reader;
GRANT USAGE ON SCHEMA public TO drill_reader;
GRANT SELECT ON TABLE drill_rows TO drill_reader;
SQL
printf '127.0.0.1:%s:backup_source:drill_reader:%s\n' "$PGPORT" "$reader_password" >"$PGPASSFILE"
unset reader_password
export PGUSER=drill_reader
[[ "$(psql -XAt -v ON_ERROR_STOP=1 -c 'SELECT current_user')" == "$PGUSER" ]]
if PGHOST=localhost PGHOSTADDR=127.0.0.1 psql -XAt -c 'SELECT 1' >"$fixture/check.log" 2>&1; then
  printf 'Connection accepted a mismatched TLS hostname\n' >&2
  exit 1
fi
grep -F 'does not match host name' "$fixture/check.log" >/dev/null
touch "$fixture/wrong-pgpass"
if PGPASSFILE="$fixture/wrong-pgpass" psql -XwAt -c 'SELECT 1' >"$fixture/check.log" 2>&1; then
  printf 'Connection accepted missing credentials\n' >&2
  exit 1
fi
grep -F 'no password supplied' "$fixture/check.log" >/dev/null

export BACKUP_WORKER_TOKEN="$(openssl rand -hex 32)"
export BACKUP_MANAGEMENT_TOKEN="$(openssl rand -hex 32)"
export BACKUP_SOURCE=postgres BACKUP_STATE_DIR="$fixture/state" BACKUP_LISTEN_ADDR="127.0.0.1:$worker_port"
export BACKUP_MANIFEST_KEY_FILE="$fixture/manifest.key"
export RCLONE_CONFIG="$fixture/rclone.conf" RCLONE_CONFIG_DRILL_TYPE=local
export BACKUP_REMOTE="drill:$fixture/remote"
mkdir "$BACKUP_STATE_DIR"
touch "$RCLONE_CONFIG"
openssl rand -out "$BACKUP_MANIFEST_KEY_FILE" 32
age-keygen -o "$fixture/identity" 2>"$fixture/age.log"
export BACKUP_AGE_RECIPIENT="$(age-keygen -y "$fixture/identity")"
(cd "$repo_dir" && go build -o "$fixture/dbraft" ./cmd/dbraft)
mkfifo "$fixture/worker-parent"
worker_files="$(mktemp -d "$fixture/dbraft-worker-XXXXXXXX")"
TMPDIR="$fixture" DBRAFT_EPHEMERAL_DIR="$worker_files" DBRAFT_SUPERVISED=1 DBRAFT_LISTEN_ADDR=127.0.0.1:0 DBRAFT_STATE_DIR="$fixture/supervised-state" \
  "$fixture/dbraft" serve <"$fixture/worker-parent" >"$fixture/supervised-address" 2>"$fixture/supervised.log" &
worker_pid=$!
exec 9>"$fixture/worker-parent"
for _ in {1..50}; do
  [[ -s "$fixture/supervised-address" ]] && break
  sleep 0.1
done
supervised_address="$(cat "$fixture/supervised-address")"
[[ "$supervised_address" == 127.0.0.1:* ]]
curl -fsS --max-time 5 -H "Authorization: Bearer $BACKUP_MANAGEMENT_TOKEN" \
  "http://$supervised_address/manage/history" | jq -e 'length == 0' >/dev/null
exec 9>&-
for _ in {1..50}; do
  kill -0 "$worker_pid" 2>/dev/null || break
  sleep 0.1
done
if kill -0 "$worker_pid" 2>/dev/null; then
  printf 'Supervised worker stayed alive after its parent stream closed\n' >&2
  exit 1
fi
wait "$worker_pid"
worker_pid=""
[[ ! -e "$worker_files" ]]
manual_remote="drill:$fixture/manual"
DBRAFT_REMOTE="$manual_remote" PGHOST="$fixture/no-database-socket" \
  "$fixture/dbraft" check-config -source postgres
[[ ! -e "$fixture/manual" ]]
if DBRAFT_REMOTE="dbraft-drill-unconfigured:$fixture/manual" \
  "$fixture/dbraft" check-config -source postgres >"$fixture/check.log" 2>&1; then
  printf 'Configuration check accepted an unknown remote\n' >&2
  exit 1
fi
grep -F 'remote missing from the rclone configuration' "$fixture/check.log" >/dev/null
manual_result="$(DBRAFT_REMOTE="$manual_remote" DBRAFT_MANIFEST_KEY_FILE="$BACKUP_MANIFEST_KEY_FILE" \
  "$fixture/dbraft" backup -source postgres)"
manual_name="$(jq -er --arg remote "$manual_remote/" '
  .Path | select(startswith($remote)) | ltrimstr($remote) |
  select(test("^postgres-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{32}[.]age$"))
' <<<"$manual_result")"
# Check that the command returns a matching manifest and can restore its pair.
jq -e --arg name "$manual_name" '.ID == ($name | rtrimstr(".age")) and .Manifest == (.Path + ".json") and .Bytes > 0' \
  <<<"$manual_result" >/dev/null
chmod 0644 "$BACKUP_MANIFEST_KEY_FILE"
if "$fixture/dbraft" restore-archive -manifest "$fixture/manual/$manual_name.json" \
  -identity "$fixture/identity" -output "$fixture/manual.dump" >"$fixture/check.log" 2>&1; then
  printf 'Restore accepted a publicly readable manifest key\n' >&2
  exit 1
fi
grep -F 'private regular file' "$fixture/check.log" >/dev/null
[[ ! -e "$fixture/manual.dump" ]]
chmod 0600 "$BACKUP_MANIFEST_KEY_FILE"
"$fixture/dbraft" restore-archive -manifest "$fixture/manual/$manual_name.json" \
  -identity "$fixture/identity" -output "$fixture/manual.dump" >/dev/null
pg_restore --list "$fixture/manual.dump" | grep -F 'TABLE DATA public drill_rows' >/dev/null
DBRAFT_REMOTE="$manual_remote" "$fixture/dbraft" restore-archive -id "${manual_name%.age}" \
  -identity "$fixture/identity" -output "$fixture/by-id.dump" >/dev/null
cmp "$fixture/manual.dump" "$fixture/by-id.dump"

# BK-15: wrong or missing database credentials fail closed and upload nothing.
manual_objects="$(find "$fixture/manual" -type f | wc -l | tr -d ' ')"
printf '127.0.0.1:%s:backup_source:drill_reader:wrong-password\n' "$PGPORT" >"$fixture/wrong-password-pgpass"
for passfile in "$fixture/wrong-pgpass" "$fixture/wrong-password-pgpass"; do
  if DBRAFT_REMOTE="$manual_remote" PGPASSFILE="$passfile" "$fixture/dbraft" backup -source postgres \
      >"$fixture/credentials.log" 2>&1; then
    printf 'Backup succeeded with wrong database credentials\n' >&2
    exit 1
  fi
  if grep -F 'wrong-password' "$fixture/credentials.log" >/dev/null; then
    printf 'Backup error output contains the database password\n' >&2
    exit 1
  fi
done
[[ "$(find "$fixture/manual" -type f | wc -l | tr -d ' ')" == "$manual_objects" ]]

worker_url="http://$BACKUP_LISTEN_ADDR"
delivery_auth="Authorization: Bearer $BACKUP_WORKER_TOKEN"
management_auth="Authorization: Bearer $BACKUP_MANAGEMENT_TOKEN"

start_worker() {
  "$fixture/dbraft" serve >>"$fixture/worker.log" 2>&1 &
  worker_pid=$!
  for _ in {1..100}; do
    if curl -fsS --max-time 2 -H "$management_auth" "$worker_url/manage/history" >/dev/null 2>&1; then
      return
    fi
    kill -0 "$worker_pid" || break
    sleep 0.1
  done
  cat "$fixture/worker.log" >&2
  return 1
}

stop_worker() {
  kill "$worker_pid"
  wait "$worker_pid" || true
  worker_pid=""
}

delivery_id() {
  local digest
  digest="$(printf '%s' "$1" | openssl dgst -sha256 -r)"
  printf 'smq-%s\n' "${digest%% *}"
}

await_status() {
  local id="$1" want="$2" status
  for _ in {1..150}; do
    status="$(curl -fsS --max-time 2 -H "$delivery_auth" -H "Idempotency-Key: $id" \
      "$worker_url/backup" | jq -er .Status)"
    case "$status" in
      "$want") return ;;
      failed|succeeded) break ;;
    esac
    sleep 0.2
  done
  printf 'Execution %s ended in %s, expected %s\n' "$id" "$status" "$want" >&2
  cat "$fixture/worker.log" >&2
  return 1
}

post_delivery() {
  curl -fsS --max-time 5 -o "$fixture/delivery.json" -w '%{http_code}' -X POST \
    -H "$delivery_auth" -H "X-SendMQ-Delivery-Id: $1" -H "X-SendMQ-Attempt: $2" "$worker_url/backup"
}

await_replay() {
  for _ in {1..25}; do
    if [[ "$(post_delivery "$1" 2)" == 200 ]]; then
      return
    fi
    sleep 0.1
  done
  printf 'Delivery %s never replayed its completed record\n' "$1" >&2
  return 1
}

seed_interrupted() {
  jq -n --arg id "$1" --arg uploadState "$2" \
    '{ID: $id, Status: "running", UploadState: $uploadState, Started: "2026-01-01T00:00:00Z", Finished: "0001-01-01T00:00:00Z"}' \
    >"$BACKUP_STATE_DIR/$1.json"
}

interrupted="$(delivery_id fixture-interrupted)"
seed_interrupted "$interrupted" pending
start_worker
await_status "$interrupted" succeeded
await_replay fixture-interrupted

fresh="$(delivery_id fixture-normal)"
[[ "$(post_delivery fixture-normal 1)" == 202 ]]
await_status "$fresh" succeeded
await_replay fixture-normal
cmp "$fixture/delivery.json" "$BACKUP_STATE_DIR/$fresh.json"
curl -fsS --max-time 5 -H "$management_auth" "$worker_url/manage/backup-freshness?maxAgeSeconds=900" \
  | jq -e --arg id "$fresh" '.status == "fresh" and .id == $id' >/dev/null

original_manifest="$fixture/remote/$fresh.age.json"
jq -e --arg destination "$BACKUP_REMOTE" --slurpfile manifest "$original_manifest" \
  '.UploadState == "started" and .UploadPlan.Destinations == [$destination] and .UploadPlan.SHA256 == $manifest[0].SHA256' \
  "$BACKUP_STATE_DIR/$fresh.json" >/dev/null
cp "$original_manifest" "$fixture/original-manifest.json"
stop_worker
# Keep the persisted upload plan when simulating a crash before the final status write.
jq '.Status = "running" | .Finished = "0001-01-01T00:00:00Z"' \
  "$BACKUP_STATE_DIR/$fresh.json" >"$fixture/interrupted.json"
mv "$fixture/interrupted.json" "$BACKUP_STATE_DIR/$fresh.json"
start_worker
await_status "$fresh" succeeded
cmp "$original_manifest" "$fixture/original-manifest.json"
[[ "$(find "$fixture/remote" -type f | wc -l | tr -d ' ')" == 4 ]]

curl -fsS --max-time 15 -X POST -H "$management_auth" "$worker_url/manage/recovery?id=$fresh" \
  | jq -e '.manifest' >"$fixture/verified-manifest.json"
"$fixture/dbraft" restore-archive -manifest "$fixture/verified-manifest.json" \
  -identity "$fixture/identity" -output "$fixture/recovered.dump"
PGUSER=backup_fixture pg_restore --exit-on-error --no-owner --no-privileges --dbname=restore_target "$fixture/recovered.dump"
actual="$(PGUSER=backup_fixture psql -X -At -d restore_target -c "SELECT string_agg(id::text || ':' || value, '|' ORDER BY id) FROM drill_rows")"
[[ "$actual" == "$expected" ]]

# Start Plan 2 migration fixture.
(
  export PGUSER=backup_fixture
  psql -Xq -v ON_ERROR_STOP=1 -c 'CREATE DATABASE migrate_source' \
    -c 'CREATE DATABASE migrate_masked' -c 'CREATE DATABASE migrate_rejected' \
    -c 'CREATE DATABASE migrate_resume'
  psql -Xq -v ON_ERROR_STOP=1 -d migrate_source <<'SQL'
CREATE SCHEMA app;
CREATE TABLE app.customers (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text NOT NULL UNIQUE, display_name text NOT NULL, notes text, category text NOT NULL
);
CREATE TABLE app.orders (
  id bigint PRIMARY KEY, customer_id bigint NOT NULL REFERENCES app.customers(id), total numeric(8,2)
);
CREATE INDEX order_customer_idx ON app.orders(customer_id);
CREATE VIEW app.order_totals AS SELECT id, total FROM app.orders;
ALTER TABLE app.orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY order_policy ON app.orders USING (true);
INSERT INTO app.customers(email,display_name,notes,category) VALUES
  ('alice@example.test','Alice','private note','retail'),
  ('bob@example.test','Bob',NULL,'wholesale');
INSERT INTO app.orders VALUES (9,1,19.95),(3,2,42.00);
SQL
  export PGDATABASE=migrate_source
  export DBRAFT_MIGRATE_SCRATCH_PGHOST="$PGHOST" DBRAFT_MIGRATE_SCRATCH_PGPORT="$PGPORT"
  export DBRAFT_MIGRATE_SCRATCH_PGUSER="$PGUSER" DBRAFT_MIGRATE_SCRATCH_PGDATABASE=postgres
  export DBRAFT_MIGRATE_SCRATCH_PGPASSFILE="$PGPASSFILE" DBRAFT_MIGRATE_SCRATCH_PGSSLROOTCERT="$PGSSLROOTCERT"
  export DBRAFT_MIGRATE_TARGET_PGHOST="$PGHOST" DBRAFT_MIGRATE_TARGET_PGPORT="$PGPORT"
  export DBRAFT_MIGRATE_TARGET_PGUSER="$PGUSER"
  export DBRAFT_MIGRATE_TARGET_PGPASSFILE="$PGPASSFILE" DBRAFT_MIGRATE_TARGET_PGSSLROOTCERT="$PGSSLROOTCERT"
  cat >"$fixture/mask.json" <<'JSON'
{
  "targetEnvironment": "test",
  "strictPII": true,
  "requiredColumns": ["app.customers.email", "app.customers.display_name", "app.customers.notes"],
  "rules": [
    {"table":"app.customers","column":"email","strategy":"email"},
    {"table":"app.customers","column":"display_name","strategy":"redact"},
    {"table":"app.customers","column":"notes","strategy":"nullify"},
    {"table":"app.customers","column":"category","strategy":"constant","constant":"synthetic 'category'"}
  ]
}
JSON
  "$fixture/dbraft" migrate -target-db migrate_masked -mask-policy "$fixture/mask.json" \
    | jq -e '.committed and (.target == "migrate_masked") and .diff.reconciled and (.tables == 2) and (.rows == 4) and (.maskRules == 4) and (.sourceSha256 != .maskedSha256)' >/dev/null
  psql_migrated() { psql -XAt -v ON_ERROR_STOP=1 -d migrate_masked "$@"; }
  [[ "$(psql_migrated -c "SELECT count(*) FROM app.customers WHERE email LIKE '%@masked.invalid' AND display_name='[REDACTED]' AND notes IS NULL AND category='synthetic ''category'''")" == 2 ]]
  [[ "$(psql_migrated -c "SELECT string_agg(id::text || ':' || customer_id::text || ':' || total::text, '|' ORDER BY id) FROM app.orders")" == '3:2:42.00|9:1:19.95' ]]
  [[ "$(psql -XAt -c "SELECT email || ':' || display_name FROM app.customers WHERE id=1")" == 'alice@example.test:Alice' ]]
  [[ "$(psql_migrated -c "SELECT to_regclass('app.order_customer_idx') IS NOT NULL AND (SELECT relrowsecurity FROM pg_class WHERE oid='app.orders'::regclass)")" == t ]]
  [[ "$(psql_migrated -c "WITH inserted AS (INSERT INTO app.customers(email,display_name,category) VALUES ('other@masked.invalid','[REDACTED]','synthetic') RETURNING id) SELECT id FROM inserted")" == 3 ]]

  jq '.rules += [{"table":"app.customers","column":"typo","strategy":"redact"}]' \
    "$fixture/mask.json" >"$fixture/bad-mask.json"
  if "$fixture/dbraft" migrate -target-db migrate_rejected -mask-policy "$fixture/bad-mask.json" \
      >"$fixture/migrate-rejected.log" 2>&1; then
    printf 'Migration accepted a rule for a missing column\n' >&2
    exit 1
  fi
  grep -F 'missing column' "$fixture/migrate-rejected.log" >/dev/null
  [[ "$(psql -XAt -d migrate_rejected -c "SELECT to_regnamespace('app') IS NULL")" == t ]]

  # Hold the same advisory lock as the target restore so interruption occurs
  # after a durable masked checkpoint but before any target changes.
  state="$fixture/migrate-checkpoint"
  PGAPPNAME=dbraft_resume_gate psql -Xq -v ON_ERROR_STOP=1 -d migrate_resume \
    -c 'SELECT pg_advisory_lock(1463890273, 1146241364); SELECT pg_sleep(120)' >"$fixture/migrate-gate.log" 2>&1 &
  gate_pid=$!
  lock_count() {
    psql -XAt -v ON_ERROR_STOP=1 -d postgres -c \
      "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND classid=1463890273 AND objid=1146241364 AND database=(SELECT oid FROM pg_database WHERE datname='migrate_resume') AND granted=$1"
  }
  for _ in {1..40}; do
    [[ "$(lock_count true)" == 1 ]] && break
    sleep 0.1
  done
  [[ "$(lock_count true)" == 1 ]]
  "$fixture/dbraft" migrate -target-db migrate_resume -mask-policy "$fixture/mask.json" \
    -checkpoint-dir "$state" >"$fixture/migrate-interrupted.log" 2>&1 &
  migrate_pid=$!
  ready=""
  for _ in {1..120}; do
    if [[ -f "$state/checkpoint.json" ]] && jq -e '.stage == "ready"' "$state/checkpoint.json" >/dev/null &&
        [[ "$(lock_count false)" == 1 ]]; then
      ready=1
      break
    fi
    kill -0 "$migrate_pid" 2>/dev/null || break
    sleep 0.25
  done
  if [[ -z "$ready" ]]; then
    cat "$fixture/migrate-interrupted.log" >&2
    kill -TERM "$migrate_pid" 2>/dev/null || true
    wait "$migrate_pid" 2>/dev/null || true
    exit 1
  fi
  if "$fixture/dbraft" migrate -target-db migrate_resume -mask-policy "$fixture/mask.json" \
      -checkpoint-dir "$state" -resume >"$fixture/migrate-locked.log" 2>&1; then
    printf 'Migration allowed concurrent use of a checkpoint\n' >&2
    exit 1
  fi
  grep -F 'checkpoint is locked' "$fixture/migrate-locked.log" >/dev/null
  kill -KILL "$migrate_pid"
  wait "$migrate_pid" 2>/dev/null || true
  psql -XAt -v ON_ERROR_STOP=1 -d postgres -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='migrate_resume' AND application_name='dbraft_resume_gate'" >/dev/null
  wait "$gate_pid" 2>/dev/null || true
  [[ "$(psql -XAt -d migrate_resume -c "SELECT to_regnamespace('app') IS NULL")" == t ]]
  cp "$state/checkpoint.json" "$fixture/ready-checkpoint.json"
  masked_hash="$(jq -er '.report.maskedSha256' "$fixture/ready-checkpoint.json")"
  route_action() {
    local action="$1"
    shift
    "$fixture/dbraft" "$action" -target-db migrate_resume -mask-policy "$fixture/mask.json" \
      -checkpoint-dir "$state" "$@"
  }
  if route_action migrate-cutover -confirm-quiesced >"$fixture/cutover-early.log" 2>&1; then
    printf 'Cutover accepted a migration before reconciliation and commit\n' >&2
    exit 1
  fi
  grep -F 'requires a committed and reconciled checkpoint' "$fixture/cutover-early.log" >/dev/null
  [[ ! -e "$state/pg_service.conf" ]]

  cp "$state/masked.dump" "$fixture/masked-checkpoint-copy"
  printf 'tampered' >>"$state/masked.dump"
  if "$fixture/dbraft" migrate -target-db migrate_resume -mask-policy "$fixture/mask.json" \
      -checkpoint-dir "$state" -resume >"$fixture/migrate-tampered.log" 2>&1; then
    printf 'Migration resumed from a modified checkpoint archive\n' >&2
    exit 1
  fi
  grep -F 'archive integrity check failed' "$fixture/migrate-tampered.log" >/dev/null
  mv "$fixture/masked-checkpoint-copy" "$state/masked.dump"
  jq '.rules[0].strategy = "hash"' "$fixture/mask.json" >"$fixture/changed-mask.json"
  if "$fixture/dbraft" migrate -target-db migrate_resume -mask-policy "$fixture/changed-mask.json" \
      -checkpoint-dir "$state" -resume >"$fixture/migrate-changed.log" 2>&1; then
    printf 'Migration resumed with a different masking policy\n' >&2
    exit 1
  fi
  grep -F 'checkpoint does not match' "$fixture/migrate-changed.log" >/dev/null
  psql -Xq -v ON_ERROR_STOP=1 -c "UPDATE app.customers SET email = 'changed-after-checkpoint@example.test' WHERE id=1"
  "$fixture/dbraft" migrate -target-db migrate_resume -mask-policy "$fixture/mask.json" \
    -checkpoint-dir "$state" -resume | jq -e --arg hash "$masked_hash" '.committed and (.maskedSha256 == $hash) and .diff.reconciled' >/dev/null
  [[ "$(psql -XAt -d migrate_resume -c "SELECT count(*) FROM app.customers WHERE email LIKE '%@masked.invalid'")" == 2 ]]
  [[ ! -e "$state/masked.dump" ]]

  # Model a local checkpoint write lost after PostgreSQL committed.
  cp "$fixture/ready-checkpoint.json" "$state/checkpoint.json"
  "$fixture/dbraft" migrate -target-db migrate_resume -mask-policy "$fixture/mask.json" \
    -checkpoint-dir "$state" -resume | jq -e '.committed and .diff.reconciled' >/dev/null
  jq -e '.stage == "complete"' "$state/checkpoint.json" >/dev/null
  route_action migrate-route | jq -e '.active == "source" and .changed' >/dev/null
  service_database() {
    PGSERVICEFILE="$state/pg_service.conf" psql -XAt -v ON_ERROR_STOP=1 'service=dbraft' -c 'SELECT current_database()'
  }
  [[ "$(service_database)" == migrate_source ]]
  if route_action migrate-cutover -confirm-quiesced >"$fixture/cutover-drift.log" 2>&1; then
    printf 'Cutover accepted a source modified after export\n' >&2
    exit 1
  fi
  grep -F 'source drift check' "$fixture/cutover-drift.log" >/dev/null
  [[ "$(service_database)" == migrate_source ]]
  psql -Xq -v ON_ERROR_STOP=1 -c "UPDATE app.customers SET email = 'alice@example.test' WHERE id=1"
  route_action migrate-cutover -confirm-quiesced | jq -e '.active == "target" and .changed' >/dev/null
  [[ "$(service_database)" == migrate_resume ]]

  psql -Xq -v ON_ERROR_STOP=1 -d migrate_resume -c "UPDATE app.orders SET total=99 WHERE id=9"
  if route_action migrate-rollback -confirm-quiesced >"$fixture/rollback-drift.log" 2>&1; then
    printf 'Rollback accepted target writes after cutover\n' >&2
    exit 1
  fi
  grep -F 'target drift check' "$fixture/rollback-drift.log" >/dev/null
  [[ "$(service_database)" == migrate_resume ]]
  psql -Xq -v ON_ERROR_STOP=1 -d migrate_resume -c "UPDATE app.orders SET total=19.95 WHERE id=9"
  psql -Xq -v ON_ERROR_STOP=1 -d migrate_resume -c "SELECT nextval('app.customers_id_seq')" >/dev/null
  if route_action migrate-rollback -confirm-quiesced >"$fixture/rollback-sequence.log" 2>&1; then
    printf 'Rollback accepted sequence drift after cutover\n' >&2
    exit 1
  fi
  grep -F 'sequence state differs' "$fixture/rollback-sequence.log" >/dev/null
  psql -Xq -v ON_ERROR_STOP=1 -d migrate_resume -c "SELECT setval('app.customers_id_seq',2,true)" >/dev/null
  psql -Xq -v ON_ERROR_STOP=1 -d migrate_resume -c \
    'CREATE OR REPLACE VIEW app.order_totals AS SELECT id, (total+100)::numeric(8,2) AS total FROM app.orders'
  if route_action migrate-rollback -confirm-quiesced >"$fixture/rollback-view.log" 2>&1; then
    printf 'Rollback accepted a changed view definition\n' >&2
    exit 1
  fi
  grep -F 'view definitions differ' "$fixture/rollback-view.log" >/dev/null
  [[ "$(service_database)" == migrate_resume ]]
  psql -Xq -v ON_ERROR_STOP=1 -d migrate_resume -c 'CREATE OR REPLACE VIEW app.order_totals AS SELECT id, total FROM app.orders'
  route_action migrate-rollback -confirm-quiesced | jq -e '.active == "source" and .changed' >/dev/null
  [[ "$(service_database)" == migrate_source ]]
  [[ "$(psql -XAt -d migrate_resume -c "SELECT count(*) FROM app.customers WHERE email LIKE '%@masked.invalid'")" == 2 ]]
  printf 'Plan 2 cutover and rollback switched libpq connections and refused unreconciled or changed data.\n'
  printf 'Checkpoint resume passed after interruption, archive tampering, and a previously committed restore.\n'

  psql -Xq -v ON_ERROR_STOP=1 -d migrate_source <<'SQL'
CREATE TABLE app.subscriptions (email text REFERENCES app.customers(email) ON UPDATE CASCADE);
CREATE TABLE app.audit (previous_email text);
CREATE FUNCTION app.log_subscription_change() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN INSERT INTO app.audit VALUES (OLD.email); RETURN NEW; END;
$fn$;
CREATE TRIGGER audit_subscription AFTER UPDATE ON app.subscriptions
FOR EACH ROW EXECUTE FUNCTION app.log_subscription_change();
INSERT INTO app.subscriptions VALUES ('alice@example.test');
SQL
  if "$fixture/dbraft" migrate -target-db migrate_rejected -mask-policy "$fixture/mask.json" \
      >"$fixture/migrate-cascade.log" 2>&1; then
    printf 'Migration accepted masking that could expose original values through a cascade trigger\n' >&2
    exit 1
  fi
  grep -F 'app.customers.email could trigger a foreign-key ON UPDATE action' "$fixture/migrate-cascade.log" >/dev/null
  [[ "$(psql -XAt -d migrate_rejected -c "SELECT to_regnamespace('app') IS NULL")" == t ]]
  [[ "$(psql -XAt -d migrate_source -c "SELECT count(*) FROM app.audit")" == 0 ]]
  psql -Xq -v ON_ERROR_STOP=1 -d migrate_source \
    -c 'DROP TABLE app.subscriptions' -c 'DROP FUNCTION app.log_subscription_change()' -c 'DROP TABLE app.audit'

  psql -Xq -v ON_ERROR_STOP=1 -d migrate_source <<'SQL'
CREATE FUNCTION app.database_label() RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT current_database()::text';
CREATE TABLE app.drift (id integer PRIMARY KEY, label text GENERATED ALWAYS AS (app.database_label()) STORED);
INSERT INTO app.drift(id) VALUES (1);
SQL
  if "$fixture/dbraft" migrate -target-db migrate_rejected -mask-policy "$fixture/mask.json" \
      >"$fixture/migrate-drift.log" 2>&1; then
    printf 'Migration accepted target data that differed from the masked staging database\n' >&2
    exit 1
  fi
  grep -F 'migration reconciliation failed' "$fixture/migrate-drift.log" >/dev/null
  grep -F 'checksum differs' "$fixture/migrate-drift.log" >/dev/null
  [[ "$(psql -XAt -d migrate_rejected -c "SELECT to_regnamespace('app') IS NULL")" == t ]]
  [[ "$(psql -XAt -d postgres -c "SELECT count(*) FROM pg_database WHERE datname LIKE 'dbraft_migrate_%'")" == 0 ]]
  printf 'Plan 2 migration restored masked data, reconciled it, and cleaned up scratch databases.\n'
)
# End Plan 2 migration fixture.

run_scheduled_case() (
  local kind="$1" cron="$2" interval="$3" dir="$fixture/scheduler-$1" record backup_id=""
  mkdir -p "$dir/state"
  export DBRAFT_SCHEDULE_CRON="$cron" DBRAFT_SCHEDULE_INTERVAL="$interval" DBRAFT_SCHEDULE_TIMEZONE=""
  export DBRAFT_STATE_DIR="$dir/state" DBRAFT_REMOTE="drill:$dir/remote" DBRAFT_LISTEN_ADDR=127.0.0.1:0
  export DBRAFT_SUPERVISED=0
  "$fixture/dbraft" serve >"$dir/worker.log" 2>&1 &
  local scheduler_pid=$!
  trap 'kill "$scheduler_pid" 2>/dev/null || true; wait "$scheduler_pid" 2>/dev/null || true' EXIT
  for _ in {1..120}; do
    for record in "$dir"/state/sched-*.json; do
      [[ -f "$record" ]] || continue
      if backup_id="$(jq -er 'select(.Status == "succeeded" and .Trigger == "local_schedule") | .ID' "$record")"; then
        break 2
      fi
    done
    kill -0 "$scheduler_pid" 2>/dev/null || break
    sleep 0.25
  done
  if [[ -z "$backup_id" ]]; then
    cat "$dir/worker.log" >&2
    printf 'No verified backup from %s schedule\n' "$kind" >&2
    exit 1
  fi
  kill -TERM "$scheduler_pid"
  wait "$scheduler_pid"
  trap - EXIT
  [[ -f "$dir/remote/$backup_id.age" && -f "$dir/remote/$backup_id.age.json" ]]
  PGUSER=backup_fixture "$fixture/dbraft" restore -id "$backup_id" -identity "$fixture/identity" \
    -target-db "restore_scheduled_$kind" >/dev/null
  [[ "$(PGUSER=backup_fixture psql -XAt -d "restore_scheduled_$kind" \
    -c "SELECT string_agg(id::text || ':' || value, '|' ORDER BY id) FROM drill_rows")" == "$expected" ]]
  printf 'Scheduled %s backup restored: %s\n' "$kind" "$backup_id"
)

PGUSER=backup_fixture psql -Xq -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE restore_scheduled_interval' -c 'CREATE DATABASE restore_scheduled_cron'
run_scheduled_case interval "" "1s"
run_scheduled_case cron "*/2 * * * * *" ""

(
  export PGUSER=backup_fixture
  psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE restore_operator LOGIN;
CREATE DATABASE restore_direct_by_id OWNER restore_operator;
CREATE DATABASE restore_direct_by_manifest;
CREATE DATABASE restore_direct_occupied;
CREATE DATABASE restore_direct_default_acl;
CREATE DATABASE restore_direct_rollback;
CREATE DATABASE restore_direct_race;
ALTER DATABASE restore_direct_race SET default_transaction_isolation = 'repeatable read';
CREATE DATABASE restore_direct_tampered;
SQL
  psql -Xq -v ON_ERROR_STOP=1 -d restore_direct_occupied -c 'CREATE TABLE sentinel(value text)' \
    -c "INSERT INTO sentinel VALUES ('keep me')"
  PGUSER=restore_operator "$fixture/dbraft" restore -id "$fresh" -identity "$fixture/identity" -target-db restore_direct_by_id \
    | jq -e '.Restored and .Database == "restore_direct_by_id"' >/dev/null
  "$fixture/dbraft" restore -manifest "$fixture/verified-manifest.json" -identity "$fixture/identity" \
    -target-db restore_direct_by_manifest >/dev/null
  for target in restore_direct_by_id restore_direct_by_manifest; do
    [[ "$(psql -XAt -d "$target" -c "SELECT string_agg(id::text || ':' || value, '|' ORDER BY id) FROM drill_rows")" == "$expected" ]]
  done
  if "$fixture/dbraft" restore -id "$fresh" -identity "$fixture/identity" \
      -target-db restore_direct_occupied >"$fixture/occupied.log" 2>&1; then
    printf 'Direct restore accepted a non-empty target\n' >&2
    exit 1
  fi
  grep -F 'target is not empty' "$fixture/occupied.log" >/dev/null
  [[ "$(psql -XAt -d restore_direct_occupied -c 'SELECT value FROM sentinel')" == 'keep me' ]]
  [[ "$(psql -XAt -d restore_direct_occupied -c "SELECT to_regclass('public.drill_rows') IS NULL")" == t ]]
  psql -Xq -v ON_ERROR_STOP=1 -d restore_direct_default_acl \
    -c 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC'
  if "$fixture/dbraft" restore -id "$fresh" -identity "$fixture/identity" \
      -target-db restore_direct_default_acl >"$fixture/default-acl.log" 2>&1; then
    printf 'Direct restore accepted a target with user-defined default privileges\n' >&2
    exit 1
  fi
  grep -F 'target is not empty' "$fixture/default-acl.log" >/dev/null
  [[ "$(psql -XAt -d restore_direct_default_acl -c "SELECT to_regclass('public.drill_rows') IS NULL")" == t ]]

  # Both restores use the same target. Only the first may observe it empty.
  direct_race() {
    "$fixture/dbraft" restore -id "$fresh" -identity "$fixture/identity" -target-db restore_direct_race
  }
  direct_race >"$fixture/race-a.log" 2>&1 &
  first=$!
  direct_race >"$fixture/race-b.log" 2>&1 &
  second=$!
  successes=0
  if wait "$first"; then successes=$((successes + 1)); fi
  if wait "$second"; then successes=$((successes + 1)); fi
  [[ "$successes" == 1 ]]
  grep -F 'target is not empty' "$fixture/race-a.log" "$fixture/race-b.log" >/dev/null
  [[ "$(psql -XAt -d restore_direct_race -c 'SELECT count(*) FROM drill_rows')" == 2 ]]

  psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE restore_parent(id integer PRIMARY KEY);
CREATE TABLE restore_child(id integer REFERENCES restore_parent);
INSERT INTO restore_parent VALUES (1);
INSERT INTO restore_child VALUES (1);
SQL
  DBRAFT_REMOTE="$manual_remote" "$fixture/dbraft" remote-postgres -mode selective \
    -table public.restore_child -name missing-dependency.age >/dev/null
  if DBRAFT_REMOTE="$manual_remote" "$fixture/dbraft" restore -id missing-dependency \
      -identity "$fixture/identity" -target-db restore_direct_rollback >"$fixture/rollback.log" 2>&1; then
    printf 'Direct restore accepted an archive with a missing dependency\n' >&2
    exit 1
  fi
  grep -E 'could not (apply PostgreSQL archive|finish PostgreSQL restore)|PostgreSQL restore failed' "$fixture/rollback.log" >/dev/null
  [[ "$(psql -XAt -d restore_direct_rollback -c "SELECT to_regclass('public.restore_child') IS NULL")" == t ]]
)

(
  export PGUSER=backup_fixture
  psql -Xq -v ON_ERROR_STOP=1 -c 'CREATE DATABASE restore_metadata_supabase' \
    -c 'CREATE DATABASE restore_metadata_neon' -c 'CREATE DATABASE restore_direct_metadata'
  cd "$repo_dir"
  DBRAFT_HOSTED_METADATA_FIXTURE="$fixture" DBRAFT_REMOTE="drill:$fixture/hosted-metadata" \
    go test -count=1 -v ./internal/cli -run '^TestHostedMetadataBackup$'
  DBRAFT_REMOTE="drill:$fixture/hosted-metadata" "$fixture/dbraft" restore -id metadata-neon \
    -identity "$fixture/identity" -target-db restore_direct_metadata >/dev/null
  [[ "$(psql -XAt -d restore_direct_metadata -c 'SELECT count(*) FROM drill_rows')" == 2 ]]
)

# Use separate targets for schema selection and staged table recovery.
(
  export PGUSER=backup_fixture
  psql -X -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE SCHEMA selected;
CREATE TABLE selected."Records" (id integer PRIMARY KEY, value text NOT NULL);
INSERT INTO selected."Records" VALUES (1, 'selected row');
CREATE TABLE selected.records (id integer PRIMARY KEY);
INSERT INTO selected.records VALUES (2);
CREATE DATABASE restore_schema_scope;
CREATE DATABASE restore_table_scope;
CREATE DATABASE restore_named_scope;
CREATE SCHEMA dependency_root;
CREATE SCHEMA dependency_parent;
CREATE SCHEMA dependency_types;
CREATE SCHEMA dependency_partitions;
CREATE TYPE dependency_types.status AS ENUM ('ready', 'done');
CREATE TABLE dependency_parent.regions (id integer PRIMARY KEY);
CREATE TABLE dependency_parent.accounts (
  id integer PRIMARY KEY, region_id integer REFERENCES dependency_parent.regions
);
CREATE TABLE dependency_parent.out_of_scope (value text);
CREATE TABLE dependency_root.events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id integer REFERENCES dependency_parent.accounts,
  status dependency_types.status DEFAULT 'ready'::dependency_types.status
);
CREATE VIEW dependency_root.event_summary AS
  SELECT e.id, r.id AS region_id, e.status FROM dependency_root.events e
  JOIN dependency_parent.accounts a ON a.id = e.account_id
  JOIN dependency_parent.regions r ON r.id = a.region_id;
CREATE TABLE dependency_root.measurements (day date, value integer) PARTITION BY RANGE (day);
CREATE TABLE dependency_partitions.measurements_2026 PARTITION OF dependency_root.measurements
  FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
INSERT INTO dependency_parent.regions VALUES (3);
INSERT INTO dependency_parent.accounts VALUES (7, 3);
INSERT INTO dependency_parent.out_of_scope VALUES ('must stay out of the archive');
INSERT INTO dependency_root.events (account_id) VALUES (7);
INSERT INTO dependency_root.measurements VALUES ('2026-12-16', 42);
CREATE DATABASE restore_dependencies;
CREATE DATABASE restore_dependency_definitions;
SQL

  "$fixture/dbraft" postgres -mode selective -schema selected -output "$fixture/schema-scope.dump" >/dev/null
  pg_restore --exit-on-error --single-transaction --dbname=restore_schema_scope "$fixture/schema-scope.dump"
  [[ "$(psql -XAt -d restore_schema_scope -c "SELECT value FROM selected.\"Records\" WHERE id=1")" == 'selected row' ]]
  [[ "$(psql -XAt -d restore_schema_scope -c "SELECT to_regclass('public.drill_rows') IS NULL")" == t ]]

  DBRAFT_REMOTE="$manual_remote" "$fixture/dbraft" remote-postgres -mode selective \
    -table selected.Records -name plan1-selective.age >/dev/null
  DBRAFT_REMOTE="$manual_remote" "$fixture/dbraft" restore-archive -id plan1-selective \
    -identity "$fixture/identity" -output "$fixture/named-scope.dump" >/dev/null
  psql -Xq -v ON_ERROR_STOP=1 -d restore_named_scope -c 'CREATE SCHEMA selected'
  pg_restore --exit-on-error --single-transaction --dbname=restore_named_scope "$fixture/named-scope.dump"
  [[ "$(psql -XAt -d restore_named_scope -c 'SELECT value FROM selected."Records" WHERE id=1')" == 'selected row' ]]
  [[ "$(psql -XAt -d restore_named_scope -c "SELECT to_regclass('selected.records') IS NULL")" == t ]]

  "$fixture/dbraft" postgres -mode schema-only -table selected.Records -output "$fixture/table-schema.dump" >/dev/null
  psql -Xq -v ON_ERROR_STOP=1 -d restore_table_scope -c 'CREATE SCHEMA selected'
  pg_restore --exit-on-error --single-transaction --dbname=restore_table_scope "$fixture/table-schema.dump"
  [[ "$(psql -XAt -d restore_table_scope -c 'SELECT count(*) FROM selected."Records"')" == 0 ]]

  selected_backup="$("$fixture/dbraft" backup -source postgres -mode data-only -table selected.Records)"
  selected_id="$(jq -er '.ID' <<<"$selected_backup")"
  "$fixture/dbraft" restore-archive -id "$selected_id" -identity "$fixture/identity" \
    -output "$fixture/table-data.dump" >/dev/null
  pg_restore --exit-on-error --single-transaction --dbname=restore_table_scope "$fixture/table-data.dump"
  [[ "$(psql -XAt -d restore_table_scope -c 'SELECT value FROM selected."Records" WHERE id=1')" == 'selected row' ]]
  [[ "$(psql -XAt -d restore_table_scope -c "SELECT to_regclass('selected.records') IS NULL")" == t ]]

  dependency_backup="$("$fixture/dbraft" backup -source postgres -mode selective \
    -table dependency_root.event_summary -table dependency_root.measurements -include-dependencies)"
  dependency_id="$(jq -er '.ID' <<<"$dependency_backup")"
  "$fixture/dbraft" restore-archive -id "$dependency_id" -identity "$fixture/identity" \
    -output "$fixture/dependencies.dump" >/dev/null
  pg_restore --exit-on-error --single-transaction --dbname=restore_dependencies "$fixture/dependencies.dump"
  psql_dep() { psql -XAt -v ON_ERROR_STOP=1 -d restore_dependencies "$@"; }
  [[ "$(psql_dep -c "SELECT id || ':' || region_id || ':' || status FROM dependency_root.event_summary")" == '1:3:ready' ]]
  [[ "$(psql_dep -c 'SELECT count(*) FROM dependency_parent.out_of_scope')" == 0 ]]
  [[ "$(psql_dep -c "SELECT to_regnamespace('selected') IS NULL")" == t ]]
  [[ "$(psql_dep -c 'SELECT value FROM dependency_root.measurements')" == 42 ]]
  [[ "$(psql_dep -c 'WITH inserted AS (INSERT INTO dependency_root.events (account_id) VALUES (7) RETURNING id) SELECT id FROM inserted')" == 2 ]]
  if psql_dep -c 'INSERT INTO dependency_root.events (account_id) VALUES (999)' >"$fixture/dependency-fk.log" 2>&1; then
    printf 'Restore did not enforce the foreign key\n' >&2
    exit 1
  fi
  grep -F 'violates foreign key constraint' "$fixture/dependency-fk.log" >/dev/null

  "$fixture/dbraft" postgres -mode schema-only -schema dependency_root -include-dependencies \
    -output "$fixture/dependency-definitions.dump" >/dev/null
  pg_restore --exit-on-error --single-transaction --dbname=restore_dependency_definitions "$fixture/dependency-definitions.dump"
  [[ "$(psql -XAt -d restore_dependency_definitions -c 'SELECT count(*) FROM dependency_root.event_summary')" == 0 ]]
  [[ "$(psql -XAt -d restore_dependency_definitions -c "SELECT to_regclass('dependency_partitions.measurements_2026') IS NOT NULL")" == t ]]

  if "$fixture/dbraft" postgres -table selected.Records -table selected.missing \
      -output "$fixture/missing.dump" >/dev/null 2>&1; then
    printf 'Backup accepted an unmatched table selector\n' >&2
    exit 1
  fi
  [[ ! -e "$fixture/missing.dump" ]]
  if "$fixture/dbraft" postgres -table dependency_root.events -table dependency_root.missing \
      -include-dependencies -output "$fixture/missing-dependency.dump" >/dev/null 2>&1; then
    printf 'Dependency discovery accepted an unmatched table selector\n' >&2
    exit 1
  fi
  [[ ! -e "$fixture/missing-dependency.dump" ]]
  before="$(find "$fixture/remote" -type f | wc -l)"
  if "$fixture/dbraft" backup -source postgres -schema selected -table selected.Records >/dev/null 2>&1; then
    printf 'Backup accepted mixed schema and table selectors\n' >&2
    exit 1
  fi
  [[ "$(find "$fixture/remote" -type f | wc -l)" == "$before" ]]
)

cp "$fixture/remote/$fresh.age" "$fixture/fresh-original.age"
printf 'tampered' >>"$fixture/remote/$fresh.age"
if PGUSER=backup_fixture "$fixture/dbraft" restore -id "$fresh" -identity "$fixture/identity" \
    -target-db restore_direct_tampered >/dev/null 2>&1; then
  printf 'Direct restore accepted tampered ciphertext\n' >&2
  exit 1
fi
[[ "$(PGUSER=backup_fixture psql -XAt -d restore_direct_tampered -c "SELECT to_regclass('public.drill_rows') IS NULL")" == t ]]
[[ "$(curl -sS --max-time 15 -o "$fixture/verify.json" -w '%{http_code}' -X POST \
  -H "$management_auth" "$worker_url/manage/recovery?id=$fresh")" == 422 ]]
mv "$fixture/fresh-original.age" "$fixture/remote/$fresh.age"

mv "$fixture/remote" "$fixture/remote-saved"
touch "$fixture/remote"
[[ "$(post_delivery fixture-storage-failure 1)" == 202 ]]
storage_failed="$(delivery_id fixture-storage-failure)"
await_status "$storage_failed" failed
rm "$fixture/remote"
mv "$fixture/remote-saved" "$fixture/remote"
[[ ! -e "$fixture/remote/$storage_failed.age.json" ]]

pg_ctl -D "$fixture/pg" -m fast -w stop >/dev/null
[[ "$(post_delivery fixture-failure 1)" == 202 ]]
failed="$(delivery_id fixture-failure)"
await_status "$failed" failed
curl -fsS --max-time 5 -H "$management_auth" "$worker_url/manage/alerts" \
  | jq -e --arg id "$failed" '.items | any(.id == $id and .kind == "failed")' >/dev/null
printf 'Restore drill passed. TLS, credentials, replay, freshness, restore, tamper rejection, and failure alerts verified.\n'
