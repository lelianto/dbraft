#!/usr/bin/env bash
set -Eeuo pipefail
trap 'printf "MinIO restore test failed at line %s\n" "$LINENO" >&2' ERR

# Live MinIO S3-compatible storage validation (#53).
# Runs against a TLS-enabled MinIO server with a prefix-scoped least-privilege user,
# verifying encrypted backup, direct object inspection (ciphertext only), offline recovery kit,
# empty-target PostgreSQL restore, row/schema/RLS equality, and fail-closed negative paths.

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/dbraft-minio-live-XXXXXX")"

PG_BIN=""
for v in 18 17 16 15 14; do
  if [ -x "/usr/lib/postgresql/$v/bin/initdb" ]; then
    PG_BIN="/usr/lib/postgresql/$v/bin"
    break
  fi
done
if [ -z "$PG_BIN" ]; then
  echo "PostgreSQL server binaries (initdb/pg_ctl) are required" >&2
  exit 1
fi

MINIO_CONTAINER="dbraft-minio-live-$$"
PG_DATA="$WORK_DIR/pgdata"
DRILL_DATA="$WORK_DIR/drilldata"
worker_pid=""

cleanup() {
  if [[ -n "$worker_pid" ]]; then
    kill "$worker_pid" 2>/dev/null || true
    wait "$worker_pid" 2>/dev/null || true
  fi
  for data in "$PG_DATA" "$DRILL_DATA"; do
    if [ -d "$data" ]; then
      su -s /bin/sh postgres -c "$PG_BIN/pg_ctl -D '$data' -m immediate stop" >/dev/null 2>&1 || true
    fi
  done
  docker rm -f "$MINIO_CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

chmod 755 "$WORK_DIR"
mkdir -p "$WORK_DIR/tls/CAs" "$WORK_DIR/pgcerts" "$PG_DATA" "$DRILL_DATA"
chmod 755 "$WORK_DIR/tls" "$WORK_DIR/tls/CAs" "$WORK_DIR/pgcerts"

# 1. Generate TLS CA and server cert for MinIO (127.0.0.1) + PostgreSQL (127.0.0.1).
printf 'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n' > "$WORK_DIR/ext.cnf"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=dbraft-minio-ca \
  -keyout "$WORK_DIR/ca.key" -out "$WORK_DIR/ca.crt" >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -nodes -subj /CN=127.0.0.1 \
  -keyout "$WORK_DIR/tls/private.key" -out "$WORK_DIR/server.csr" >/dev/null 2>&1
openssl x509 -req -days 1 -in "$WORK_DIR/server.csr" -CA "$WORK_DIR/ca.crt" \
  -CAkey "$WORK_DIR/ca.key" -CAcreateserial -extfile "$WORK_DIR/ext.cnf" \
  -out "$WORK_DIR/tls/public.crt" >/dev/null 2>&1
cp "$WORK_DIR/ca.crt" "$WORK_DIR/tls/CAs/ca.crt"
cp "$WORK_DIR/tls/public.crt" "$WORK_DIR/pgcerts/server.crt"
cp "$WORK_DIR/tls/private.key" "$WORK_DIR/pgcerts/server.key"
chmod 644 "$WORK_DIR/ca.crt" "$WORK_DIR/tls/public.crt" "$WORK_DIR/tls/CAs/ca.crt" "$WORK_DIR/pgcerts/server.crt"
chmod 644 "$WORK_DIR/tls/private.key"
chmod 600 "$WORK_DIR/pgcerts/server.key"

# 2. Start disposable TLS-enabled MinIO container on loopback.
MINIO_ROOT_USER="minioadmin"
MINIO_ROOT_PASSWORD="$(openssl rand -hex 20)"
MINIO_PORT="${DBRAFT_MINIO_PORT:-19000}"

docker run -d --rm --name "$MINIO_CONTAINER" \
  -p "127.0.0.1:${MINIO_PORT}:9000" \
  -e "MINIO_ROOT_USER=${MINIO_ROOT_USER}" \
  -e "MINIO_ROOT_PASSWORD=${MINIO_ROOT_PASSWORD}" \
  -v "${WORK_DIR}/tls:/root/.minio/certs:ro" \
  "${DBRAFT_MINIO_IMAGE:-coollabsio/minio:RELEASE.2025-10-15T17-29-55Z}" \
  server /data --address :9000 >/dev/null

for _ in $(seq 1 60); do
  if curl -fsS --cacert "$WORK_DIR/ca.crt" "https://127.0.0.1:${MINIO_PORT}/minio/health/live" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done
curl -fsS --cacert "$WORK_DIR/ca.crt" "https://127.0.0.1:${MINIO_PORT}/minio/health/live" >/dev/null

# 3. Create bucket and a least-privilege prefix-scoped MinIO user using mc container.
APP_ACCESS_KEY="dbraftminioapp"
APP_SECRET_KEY="$(openssl rand -hex 20)"
cat > "$WORK_DIR/policy.json" <<'EOF'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetBucketLocation"],
      "Resource": ["arn:aws:s3:::dbraft-minio-test"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": ["arn:aws:s3:::dbraft-minio-test"],
      "Condition": {"StringLike": {"s3:prefix": ["backups/*", "backups"]}}
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": ["arn:aws:s3:::dbraft-minio-test/backups/*"]
    }
  ]
}
EOF

mkdir -p "$WORK_DIR/mc-cfg/certs/CAs"
cp "$WORK_DIR/ca.crt" "$WORK_DIR/mc-cfg/certs/CAs/ca.crt"
chmod -R 777 "$WORK_DIR/mc-cfg"

docker run --rm --network host \
  -v "${WORK_DIR}/mc-cfg:/tmp/mc-cfg" \
  -v "${WORK_DIR}/policy.json:/tmp/policy.json:ro" \
  --entrypoint /bin/sh \
  "${DBRAFT_MINIO_MC_IMAGE:-bitnamilegacy/minio-client:2025.7.21-debian-12-r3}" -c "
    set -eu
    mc --config-dir /tmp/mc-cfg alias set localminio 'https://127.0.0.1:${MINIO_PORT}' '${MINIO_ROOT_USER}' '${MINIO_ROOT_PASSWORD}' >/dev/null
    mc --config-dir /tmp/mc-cfg mb --ignore-existing localminio/dbraft-minio-test >/dev/null
    mc --config-dir /tmp/mc-cfg admin policy create localminio dbraft-prefix-only /tmp/policy.json >/dev/null
    mc --config-dir /tmp/mc-cfg admin user add localminio '${APP_ACCESS_KEY}' '${APP_SECRET_KEY}' >/dev/null
    mc --config-dir /tmp/mc-cfg admin policy attach localminio dbraft-prefix-only --user '${APP_ACCESS_KEY}' >/dev/null
  "

# 4. Start disposable TLS PostgreSQL instances: one with source + empty target
# databases, and a separate one for scheduled restore drills.
PG_PORT="${DBRAFT_MINIO_PG_PORT:-15439}"
DRILL_PORT="${DBRAFT_MINIO_DRILL_PG_PORT:-15440}"
PG_PASS="$(openssl rand -hex 16)"
printf '%s\n' "$PG_PASS" > "$WORK_DIR/pgpw"
chmod 644 "$WORK_DIR/pgpw"
mkdir -p "$WORK_DIR/pgrun"
chown -R postgres:postgres "$PG_DATA" "$DRILL_DATA" "$WORK_DIR/pgcerts" "$WORK_DIR/pgrun"
start_postgres() {
  local data="$1" port="$2"
  su -s /bin/sh postgres -c "$PG_BIN/initdb -D '$data' -U postgres --auth=scram-sha-256 --pwfile='$WORK_DIR/pgpw'" >/dev/null
  cat > "$data/postgresql.auto.conf" <<EOF
listen_addresses = '127.0.0.1'
port = ${port}
ssl = on
ssl_cert_file = '${WORK_DIR}/pgcerts/server.crt'
ssl_key_file = '${WORK_DIR}/pgcerts/server.key'
unix_socket_directories = '${WORK_DIR}/pgrun'
EOF
  chown postgres:postgres "$data/postgresql.auto.conf"
  su -s /bin/sh postgres -c "$PG_BIN/pg_ctl -D '$data' -l '$WORK_DIR/pgrun/pg-$port.log' start" >/dev/null
}
start_postgres "$PG_DATA" "$PG_PORT"
start_postgres "$DRILL_DATA" "$DRILL_PORT"

export PGHOST=127.0.0.1 PGPORT="$PG_PORT" PGUSER=postgres
export PGPASSFILE="$WORK_DIR/pgpass"
printf '127.0.0.1:%s:*:postgres:%s\n' "$PG_PORT" "$PG_PASS" "$DRILL_PORT" "$PG_PASS" > "$PGPASSFILE"
chmod 600 "$PGPASSFILE"
unset PGPASSWORD
export PGSSLMODE=verify-full PGSSLROOTCERT="$WORK_DIR/ca.crt"
psql -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE minio_src;" -c "CREATE DATABASE minio_dst;" >/dev/null
psql -d minio_src -v ON_ERROR_STOP=1 -f "$ROOT_DIR/tests/live/postgres-fixture.sql" >/dev/null
export PGDATABASE=minio_src
snapshot() {
  psql -XAt -d "$1" -v ON_ERROR_STOP=1 -f "$ROOT_DIR/tests/live/postgres-verify.sql"
}
snapshot minio_src >"$WORK_DIR/source-state"
verify_snapshot() {
  snapshot "$1" >"$WORK_DIR/target-state"
  diff -u "$WORK_DIR/source-state" "$WORK_DIR/target-state"
}

# 5. Build dbraft and configure verified TLS rclone MinIO remote (scoped user).
DBRAFT_BIN="${DBRAFT_TEST_BIN:-$WORK_DIR/dbraft}"
if [ ! -x "$DBRAFT_BIN" ]; then
  (cd "$ROOT_DIR" && go build -o "$DBRAFT_BIN" ./cmd/dbraft)
fi

AGE_ID="$WORK_DIR/age-identity.txt"
age-keygen -o "$AGE_ID" >/dev/null 2>&1
chmod 600 "$AGE_ID"
export DBRAFT_AGE_RECIPIENT="$(awk '/^# public key:/ {print $4}' "$AGE_ID")"
export DBRAFT_MANIFEST_KEY_FILE="$WORK_DIR/manifest.key"
openssl rand -hex 32 > "$DBRAFT_MANIFEST_KEY_FILE"
chmod 600 "$DBRAFT_MANIFEST_KEY_FILE"

export RCLONE_CONFIG="$WORK_DIR/rclone.conf"
export SSL_CERT_FILE="$WORK_DIR/ca.crt"
cat > "$RCLONE_CONFIG" <<EOF
[miniobackup]
type = s3
provider = Minio
env_auth = false
access_key_id = ${APP_ACCESS_KEY}
secret_access_key = ${APP_SECRET_KEY}
endpoint = https://127.0.0.1:${MINIO_PORT}
region = us-east-1
force_path_style = true
no_check_bucket = true
EOF
chmod 600 "$RCLONE_CONFIG"
export DBRAFT_REMOTE="miniobackup:dbraft-minio-test/backups"
rclone lsf "$DBRAFT_REMOTE" >/dev/null

# 6. Check config, run encrypted backup, inspect MinIO object directly, generate Recovery Kit, restore & verify.
"$DBRAFT_BIN" check-config -source postgres >/dev/null
BACKUP_JSON="$("$DBRAFT_BIN" backup -source postgres)"
BACKUP_ID="$(jq -er '.ID' <<<"$BACKUP_JSON")"
BACKUP_PATH="$(jq -er '.Path' <<<"$BACKUP_JSON")"
BACKUP_MANIFEST="$(jq -er '.Manifest' <<<"$BACKUP_JSON")"
test -n "$BACKUP_ID"

# Direct MinIO inspection: verify ciphertext header (no plaintext SQL/PGDMP) and manifest presence.
rclone cat -- "$BACKUP_PATH" >"$WORK_DIR/offline.age"
head -n 1 "$WORK_DIR/offline.age" | grep -Fxq "age-encryption.org/v1"
rclone cat -- "$BACKUP_MANIFEST" > "$WORK_DIR/manifest.age.json"
"$DBRAFT_BIN" verify -manifest "$WORK_DIR/manifest.age.json" >/dev/null

# Build Offline Recovery Kit from the real verified MinIO manifest.
"$DBRAFT_BIN" recovery-kit -manifest "$WORK_DIR/manifest.age.json" -output "$WORK_DIR/recovery-kit.zip" -engine postgres -verify-signature >/dev/null
test -s "$WORK_DIR/recovery-kit.zip"

# Restore into empty minio_dst database and verify rows/schema/RLS match fixture.
"$DBRAFT_BIN" restore -id "$BACKUP_ID" -identity "$AGE_ID" -target-db minio_dst >/dev/null
verify_snapshot minio_dst

# 7. Fail-closed negative checks:
#    a) Populated target database must be rejected.
if "$DBRAFT_BIN" restore -id "$BACKUP_ID" -identity "$AGE_ID" -target-db minio_dst >/dev/null 2>&1; then
  echo "FAIL: restore into populated target unexpectedly succeeded" >&2
  exit 1
fi
#    b) Tampered manifest must fail verification.
jq '.Bytes += 1' "$WORK_DIR/manifest.age.json" > "$WORK_DIR/tampered.json"
if "$DBRAFT_BIN" verify -manifest "$WORK_DIR/tampered.json" >/dev/null 2>&1; then
  echo "FAIL: tampered manifest unexpectedly verified" >&2
  exit 1
fi
#    c) Wrong MinIO secret key must fail closed.
BAD_RCLONE="$WORK_DIR/bad-rclone.conf"
sed "s/${APP_SECRET_KEY}/wrongsecretkey1234567890/" "$RCLONE_CONFIG" > "$BAD_RCLONE"
chmod 600 "$BAD_RCLONE"
if RCLONE_CONFIG="$BAD_RCLONE" "$DBRAFT_BIN" backup -source postgres >/dev/null 2>&1; then
  echo "FAIL: backup with wrong MinIO secret key unexpectedly succeeded" >&2
  exit 1
fi
#    d) Prefix outside policy (other-prefix/) must fail closed.
if DBRAFT_REMOTE="miniobackup:dbraft-minio-test/other-prefix" "$DBRAFT_BIN" backup -source postgres >/dev/null 2>&1; then
  echo "FAIL: backup outside prefix-scoped MinIO policy unexpectedly succeeded" >&2
  exit 1
fi

echo "PASS: live MinIO S3-compatible TLS backup, ciphertext inspection, recovery-kit, empty-target restore, and fail-closed checks passed"

# Exercise the scheduler against the same real MinIO endpoint using only
# synthetic data. A second worker process checks history survives restart.
export DBRAFT_SOURCE=postgres DBRAFT_STATE_DIR="$WORK_DIR/drill-state"
export DBRAFT_WORKER_TOKEN="$(openssl rand -hex 32)" DBRAFT_MANAGEMENT_TOKEN="$(openssl rand -hex 32)"
export DBRAFT_SCHEDULE_CRON="" DBRAFT_SCHEDULE_INTERVAL="" DBRAFT_SCHEDULE_TIMEZONE=""
export DBRAFT_SUPERVISED="" DBRAFT_INTEGRITY_SCAN_CRON="" DBRAFT_INTEGRITY_SCAN_INTERVAL="" DBRAFT_INTEGRITY_SCAN_TIMEZONE=""
export DBRAFT_RESTORE_DRILL_INTERVAL=5s DBRAFT_RESTORE_DRILL_CRON="" DBRAFT_RESTORE_DRILL_TIMEZONE=""
export DBRAFT_RESTORE_DRILL_IDENTITY="$AGE_ID"
export DBRAFT_RESTORE_DRILL_PGHOST="$PGHOST" DBRAFT_RESTORE_DRILL_PGPORT="$DRILL_PORT" DBRAFT_RESTORE_DRILL_PGUSER="$PGUSER"
export DBRAFT_RESTORE_DRILL_PGPASSFILE="$PGPASSFILE" DBRAFT_RESTORE_DRILL_PGSSLROOTCERT="$PGSSLROOTCERT" DBRAFT_RESTORE_DRILL_PGDATABASE=postgres
worker_port="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
export DBRAFT_LISTEN_ADDR="127.0.0.1:$worker_port"
worker_origin="http://$DBRAFT_LISTEN_ADDR"
management=(-fsS --max-time 5 -H "Authorization: Bearer $DBRAFT_MANAGEMENT_TOKEN")

start_drill_worker() {
  local binary="$1" check="$2"
  DBRAFT_RESTORE_DRILL_CHECK="$check" "$binary" serve >"$WORK_DIR/drill-worker.log" 2>&1 &
  worker_pid=$!
  for _ in {1..40}; do
    if curl "${management[@]}" "$worker_origin/manage/history" >/dev/null 2>&1; then
      return
    fi
    sleep 0.25
  done
  cat "$WORK_DIR/drill-worker.log" >&2
  return 1
}

wait_for_drill() {
  for _ in {1..60}; do
    curl "${management[@]}" "$worker_origin/manage/restore-drills" >"$WORK_DIR/drill-report.json"
    if jq -e "$1" "$WORK_DIR/drill-report.json" >/dev/null; then
      return
    fi
    sleep 0.5
  done
  cat "$WORK_DIR/drill-report.json" "$WORK_DIR/drill-worker.log" >&2
  return 1
}

stop_drill_worker() {
  kill "$worker_pid"
  wait "$worker_pid"
  worker_pid=""
}

drill_databases() {
  psql -XAt -p "$DRILL_PORT" -d postgres -c "SELECT count(*) FROM pg_database WHERE datname ~ '^dbraft_drill_'"
}

previous_bin="${DBRAFT_PREVIOUS_TEST_BIN:-}"
check="SELECT count(*) = 3 AND min(label) = 'first-fixture' FROM dbraft_live.records"
start_drill_worker "${previous_bin:-$DBRAFT_BIN}" "$check"
curl -fsS --max-time 60 -X POST -H "Authorization: Bearer $DBRAFT_WORKER_TOKEN" \
  -H 'Idempotency-Key: scheduled-drill-fixture' "$worker_origin/backup" | jq -e '.Status == "succeeded"' >/dev/null
if [[ -n "$previous_bin" ]]; then
  stop_drill_worker
  start_drill_worker "$DBRAFT_BIN" "$check"
fi
wait_for_drill '.lastSuccess.backupId == "scheduled-drill-fixture" and .lastSuccess.status == "succeeded" and .lastSuccess.durationMillis > 0'
curl "${management[@]}" --max-time 30 -X POST "$worker_origin/manage/retention?days=1&minKeep=2" |
  jq -e '.kept | any(.id == "scheduled-drill-fixture" and (.reasons | index("restore-tested") != null))' >/dev/null
stop_drill_worker
[[ "$(drill_databases)" == 0 ]]

start_drill_worker "$DBRAFT_BIN" "SELECT count(*) = 999 FROM dbraft_live.records"
wait_for_drill '.runs[0].status == "failed" and .runs[0].reason == "validation-failed" and .lastSuccess.backupId == "scheduled-drill-fixture"'
curl "${management[@]}" "$worker_origin/manage/alerts" | jq -e '.items | any(.kind == "restore-drill-failed")' >/dev/null
stop_drill_worker
[[ "$(drill_databases)" == 0 ]]
verify_snapshot minio_src

# The worker must refuse to run drills on the instance it backs up.
if DBRAFT_RESTORE_DRILL_PGPORT="$PGPORT" DBRAFT_RESTORE_DRILL_CHECK="$check" \
    timeout 10 "$DBRAFT_BIN" serve >"$WORK_DIR/drill-worker.log" 2>&1; then
  echo "worker accepted the source instance as a drill target" >&2
  exit 1
fi
grep -Fq "separate from the backup source" "$WORK_DIR/drill-worker.log"

# Stopping the worker during validation must still remove the restored data,
# although the server keeps running the query after its client is gone.
start_drill_worker "$DBRAFT_BIN" "SELECT count(*) > 0 FROM generate_series(1, 100000000000)"
validating=""
for _ in {1..60}; do
  validating="$(psql -XAt -p "$DRILL_PORT" -d postgres -c "SELECT count(*) FROM pg_stat_activity WHERE datname ~ '^dbraft_drill_' AND state = 'active' AND query LIKE '%generate_series%'")"
  [[ "$validating" == 0 ]] || break
  sleep 0.5
done
[[ "$validating" != 0 ]]
stop_drill_worker
[[ "$(drill_databases)" == 0 ]]
echo "PASS: scheduled TLS restore drill from MinIO, post-restore data validation, cleanup including cancellation, source-instance refusal, history across restarts, and failure alert"

if [[ -n "$previous_bin" ]]; then
  start_drill_worker "$previous_bin" ""
  curl "${management[@]}" "$worker_origin/manage/history" |
    jq -e 'length == 1 and .[0].ID == "scheduled-drill-fixture" and .[0].Status == "succeeded"' >/dev/null
  curl "${management[@]}" --max-time 30 -X POST "$worker_origin/manage/recovery?id=scheduled-drill-fixture" |
    jq -e '.verified == true' >/dev/null
  psql -X -d postgres -v ON_ERROR_STOP=1 -c 'CREATE DATABASE minio_rollback' >/dev/null
  "$previous_bin" restore -id scheduled-drill-fixture -identity "$AGE_ID" -target-db minio_rollback >/dev/null
  verify_snapshot minio_rollback
  echo "PASS: previous worker produced a backup, upgraded worker ran both drills, and rolled-back worker verified and restored the original backup"
  stop_drill_worker
fi

# Recover an independently retained encrypted copy with the source worker and
# object store stopped. Supply only the recovery key and target connection.
docker stop "$MINIO_CONTAINER" >/dev/null
archive_digest="$(jq -er '.SHA256' "$WORK_DIR/manifest.age.json")"
[[ "$(wc -c <"$WORK_DIR/offline.age")" -eq "$(jq -er '.Bytes' "$WORK_DIR/manifest.age.json")" ]]
printf '%s  %s\n' "$archive_digest" "$WORK_DIR/offline.age" | sha256sum --check --status
psql -X -d postgres -v ON_ERROR_STOP=1 -c 'CREATE DATABASE minio_offline' >/dev/null
(
  umask 077
  env -i PATH="$PATH" age --decrypt --identity "$AGE_ID" "$WORK_DIR/offline.age" >"$WORK_DIR/offline.dump"
  env -i PATH="$PATH" PGHOST="$PGHOST" PGPORT="$PGPORT" PGUSER="$PGUSER" PGPASSFILE="$PGPASSFILE" \
    PGSSLMODE=verify-full PGSSLROOTCERT="$PGSSLROOTCERT" pg_restore --exit-on-error --single-transaction \
    --no-owner --no-privileges --dbname=minio_offline "$WORK_DIR/offline.dump"
)
verify_snapshot minio_offline
echo "PASS: independent encrypted copy restored with native tools while MinIO and the worker were offline"
