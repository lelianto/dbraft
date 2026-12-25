# Shared helpers for live provider tests. Source this file from a bash script
# that already sets -Eeuo pipefail. Credentials come from environment variables
# and files; never print them.

live_repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
live_dir=""
live_backup_id=""
live_backup_path=""
live_backup_manifest=""
live_backup_seconds=""
live_restore_seconds=""
live_restored_archive=""
live_worker_restored_archive=""
live_worker_pid=""
live_worker_ephemeral=""
live_worker_backup_path=""
live_worker_backup_manifest=""
live_gzip_archive=""
live_gzip_path=""
live_gzip_manifest=""

live_die() {
  printf 'LIVE TEST FAILED: %s\n' "$*" >&2
  exit 1
}

live_info() {
  printf '%s\n' "$*" >&2
}

live_require_tools() {
  local tool
  for tool in "$@"; do
    command -v "$tool" >/dev/null 2>&1 || live_die "missing required tool: $tool"
  done
}

live_require_env() {
  local name value
  for name in "$@"; do
    eval "value=\${$name:-}"
    [[ -n "$value" ]] || live_die "environment variable $name is required"
  done
}

live_require_file() {
  local path="$1" label="$2"
  [[ -f "$path" ]] || live_die "$label must be an existing regular file: $path"
}

live_setup() {
  umask 077
  live_dir="$(mktemp -d "${TMPDIR:-/tmp}/dbraft-live-XXXXXXXX")" || live_die "cannot create a temporary directory"
  trap 'live_cleanup' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  live_require_tools age age-keygen rclone jq openssl
  if [[ -z "${DBRAFT_TEST_BIN:-}" ]]; then
    live_require_tools go
    DBRAFT_TEST_BIN="$live_dir/dbraft"
    (cd "$live_repo_dir" && go build -o "$DBRAFT_TEST_BIN" ./cmd/dbraft) || live_die "go build failed"
  fi
  [[ -x "$DBRAFT_TEST_BIN" ]] || live_die "DBRAFT_TEST_BIN is not executable"
  export DBRAFT_TEST_BIN

  unset DBRAFT_MANIFEST_KEYRING_FILE BACKUP_MANIFEST_KEYRING_FILE
  export DBRAFT_MANIFEST_KEY_FILE="${DBRAFT_MANIFEST_KEY_FILE:-$live_dir/manifest.key}"
  if [[ ! -s "$DBRAFT_MANIFEST_KEY_FILE" ]]; then
    openssl rand -out "$DBRAFT_MANIFEST_KEY_FILE" 32 || live_die "cannot create manifest key"
  fi
  chmod 0600 "$DBRAFT_MANIFEST_KEY_FILE" || live_die "cannot restrict manifest key permissions"

  export DBRAFT_AGE_IDENTITY="${DBRAFT_AGE_IDENTITY:-$live_dir/age-identity.txt}"
  if [[ ! -s "$DBRAFT_AGE_IDENTITY" ]]; then
    age-keygen -o "$DBRAFT_AGE_IDENTITY" 2>"$live_dir/age-keygen.log" || live_die "age-keygen failed"
  fi
  chmod 0600 "$DBRAFT_AGE_IDENTITY" || live_die "cannot restrict age identity permissions"
  if [[ -z "${DBRAFT_AGE_RECIPIENT:-}" ]]; then
    DBRAFT_AGE_RECIPIENT="$(age-keygen -y "$DBRAFT_AGE_IDENTITY")" || live_die "cannot derive age recipient"
    export DBRAFT_AGE_RECIPIENT
  fi

  if [[ -z "${DBRAFT_REMOTE:-}" ]]; then
    export RCLONE_CONFIG="$live_dir/rclone.conf"
    : >"$RCLONE_CONFIG"
    export RCLONE_CONFIG_LIVE_TYPE=local
    export DBRAFT_REMOTE="live:$live_dir/remote"
    mkdir -p "$live_dir/remote"
    live_info "Storage: temporary local rclone backend (set DBRAFT_REMOTE and RCLONE_CONFIG to test cloud storage)"
  else
    live_info "Storage: caller-provided DBRAFT_REMOTE"
    [[ -n "${RCLONE_CONFIG:-}" || -n "${RCLONE_CONFIG_S3_TYPE:-}${RCLONE_CONFIG_GDRIVE_TYPE:-}${RCLONE_CONFIG_SPACES_TYPE:-}" ]] \
      || live_info "Storage: relying on rclone environment or default configuration"
  fi
}

live_cleanup() {
  set +e
  if [[ -n "${live_worker_pid:-}" ]]; then
    kill "$live_worker_pid" >/dev/null 2>&1 || true
    wait "$live_worker_pid" 2>/dev/null || true
  fi
  if [[ -n "${live_worker_ephemeral:-}" && -d "$live_worker_ephemeral" ]]; then
    rm -rf "$live_worker_ephemeral"
  fi
  if declare -F live_extra_cleanup >/dev/null 2>&1; then
    live_extra_cleanup
  fi
  if [[ -n "${live_backup_path:-}" ]]; then
    rclone deletefile -- "$live_backup_path" >/dev/null 2>&1
  fi
  if [[ -n "${live_backup_manifest:-}" ]]; then
    rclone deletefile -- "$live_backup_manifest" >/dev/null 2>&1
  fi
  if [[ -n "${live_worker_backup_path:-}" ]]; then
    rclone deletefile -- "$live_worker_backup_path" >/dev/null 2>&1
  fi
  if [[ -n "${live_worker_backup_manifest:-}" ]]; then
    rclone deletefile -- "$live_worker_backup_manifest" >/dev/null 2>&1
  fi
  if [[ -n "${live_gzip_path:-}" ]]; then
    rclone deletefile -- "$live_gzip_path" >/dev/null 2>&1
  fi
  if [[ -n "${live_gzip_manifest:-}" ]]; then
    rclone deletefile -- "$live_gzip_manifest" >/dev/null 2>&1
  fi
  if [[ -n "${live_dir:-}" && -d "$live_dir" ]]; then
    rm -rf "$live_dir"
  fi
}

# Backs up with an outer gzip stream and restores it by ID and by manifest. Both
# recovered files must match and be ready for the engine's own restore tool.
# Sets live_gzip_archive.
live_gzip_roundtrip() {
  local source="$1" archive_name="$2" backup_json manifest_file
  backup_json="$("$DBRAFT_TEST_BIN" backup -source "$source" -compression-level 9)" || live_die "gzip backup failed"
  live_gzip_path="$(jq -er .Path <<<"$backup_json")" || live_die "gzip backup returned no path"
  live_gzip_manifest="$(jq -er .Manifest <<<"$backup_json")" || live_die "gzip backup returned no manifest"
  manifest_file="$live_dir/gzip.age.json"
  rclone copyto -- "$live_gzip_manifest" "$manifest_file" || live_die "cannot read the gzip manifest"
  jq -e '.Compression == {algorithm: "gzip", level: 9, outer: true}' "$manifest_file" >/dev/null \
    || live_die "gzip manifest does not record its compression"
  live_gzip_archive="$live_dir/$archive_name"
  "$DBRAFT_TEST_BIN" restore-archive -id "$(jq -er .ID <<<"$backup_json")" -identity "$DBRAFT_AGE_IDENTITY" \
    -output "$live_gzip_archive" >/dev/null || live_die "gzip restore by ID failed"
  "$DBRAFT_TEST_BIN" restore-archive -manifest "$manifest_file" -identity "$DBRAFT_AGE_IDENTITY" \
    -output "$live_gzip_archive.manifest" >/dev/null || live_die "gzip restore by manifest failed"
  cmp -- "$live_gzip_archive" "$live_gzip_archive.manifest" || live_die "gzip restores differ"
}

# Runs an encrypted backup, restores it by ID and by manifest, verifies that
# both outputs match, and checks that tampered manifests and wrong identities
# fail closed. Sets live_backup_id, live_backup_path, live_backup_manifest,
# live_backup_seconds, live_restore_seconds, and live_restored_archive.
live_remote_roundtrip() {
  local source="$1" archive_name="$2"
  local started finished backup_json manifest_file tampered_file wrong_identity wrong_output

  started="$(date +%s)"
  backup_json="$("$DBRAFT_TEST_BIN" backup -source "$source")" || live_die "encrypted backup failed"
  finished="$(date +%s)"
  live_backup_seconds="$((finished - started))"

  live_backup_id="$(jq -er '.ID' <<<"$backup_json")" || live_die "backup output has no ID"
  live_backup_path="$(jq -er '.Path' <<<"$backup_json")" || live_die "backup output has no Path"
  live_backup_manifest="$(jq -er '.Manifest' <<<"$backup_json")" || live_die "backup output has no Manifest"
  jq -e '.Bytes > 0 and (.SHA256 | test("^[0-9a-f]{64}$"))' <<<"$backup_json" >/dev/null \
    || live_die "backup output has an invalid digest or size"
  live_info "Backup completed in ${live_backup_seconds}s: ${live_backup_id}"

  manifest_file="$live_dir/manifest.json"
  rclone cat -- "$live_backup_manifest" >"$manifest_file" || live_die "cannot download the manifest"
  jq -e --arg path "$live_backup_path" '.Path == $path and .Bytes > 0' "$manifest_file" >/dev/null \
    || live_die "manifest does not describe the uploaded archive"

  rm -f "$live_dir/wrong-$archive_name"
  started="$(date +%s)"
  "$DBRAFT_TEST_BIN" restore-archive -id "$live_backup_id" -identity "$DBRAFT_AGE_IDENTITY" \
    -output "$live_dir/by-id-$archive_name" >/dev/null || live_die "restore by backup ID failed"
  finished="$(date +%s)"
  live_restore_seconds="$((finished - started))"
  live_restored_archive="$live_dir/by-id-$archive_name"

  "$DBRAFT_TEST_BIN" restore-archive -manifest "$manifest_file" -identity "$DBRAFT_AGE_IDENTITY" \
    -output "$live_dir/by-manifest-$archive_name" >/dev/null || live_die "restore by manifest failed"
  cmp "$live_restored_archive" "$live_dir/by-manifest-$archive_name" \
    || live_die "restore by ID and by manifest produced different archives"

  tampered_file="$live_dir/tampered-manifest.json"
  jq '.Bytes += 1' "$manifest_file" >"$tampered_file"
  if "$DBRAFT_TEST_BIN" verify -manifest "$tampered_file" >/dev/null 2>&1; then
    live_die "tampered manifest was accepted"
  fi

  wrong_identity="$live_dir/wrong-identity.txt"
  age-keygen -o "$wrong_identity" 2>/dev/null || live_die "age-keygen failed for the wrong identity"
  chmod 0600 "$wrong_identity"
  wrong_output="$live_dir/wrong-$archive_name"
  if "$DBRAFT_TEST_BIN" restore-archive -id "$live_backup_id" -identity "$wrong_identity" \
      -output "$wrong_output" >/dev/null 2>&1; then
    live_die "restore with a wrong age identity succeeded"
  fi
  [[ ! -e "$wrong_output" ]] || live_die "failed restore left a decrypted output file"
}

# Runs one supervised worker backup for the configured source environment,
# restores the resulting archive by ID, and stores the path in
# live_worker_restored_archive. Requires curl and jq.
live_worker_restore() {
  local source="$1" execution="$2" archive_name="$3"
  live_require_tools curl
  local token management_token fifo address state_dir response
  token="$(openssl rand -hex 32)"
  management_token="$(openssl rand -hex 32)"
  live_worker_ephemeral="$(mktemp -d "${TMPDIR:-/tmp}/dbraft-worker-XXXXXXXX")" \
    || live_die "cannot create a supervised worker directory"
  chmod 0700 "$live_worker_ephemeral" || live_die "cannot restrict worker directory permissions"
  fifo="$live_dir/worker-$execution.stdin"
  mkfifo "$fifo" || live_die "cannot create worker input pipe"
  state_dir="$live_dir/worker-$execution-state"
  live_worker_backup_path="${DBRAFT_REMOTE%/}/$execution.age"
  live_worker_backup_manifest="$live_worker_backup_path.json"
  : >"$live_dir/worker-$execution.address"
  DBRAFT_SOURCE="$source" DBRAFT_WORKER_TOKEN="$token" DBRAFT_MANAGEMENT_TOKEN="$management_token" \
    DBRAFT_STATE_DIR="$state_dir" DBRAFT_SUPERVISED=1 DBRAFT_LISTEN_ADDR=127.0.0.1:0 \
    DBRAFT_EPHEMERAL_DIR="$live_worker_ephemeral" \
    "$DBRAFT_TEST_BIN" serve <"$fifo" >"$live_dir/worker-$execution.address" \
    2>"$live_dir/worker-$execution.log" &
  live_worker_pid=$!
  exec 9>"$fifo"
  address=""
  for _ in {1..100}; do
    if [[ -s "$live_dir/worker-$execution.address" ]]; then
      address="$(head -n 1 "$live_dir/worker-$execution.address")"
      break
    fi
    kill -0 "$live_worker_pid" 2>/dev/null || break
    sleep 0.1
  done
  if [[ "$address" != 127.0.0.1:* ]]; then
    exec 9>&-
    cat "$live_dir/worker-$execution.log" >&2
    live_die "worker did not start for $execution"
  fi
  if ! response="$(curl -fsS --max-time 120 -X POST \
      -H "Authorization: Bearer $token" -H "Idempotency-Key: $execution" \
      "http://$address/backup")"; then
    exec 9>&-
    cat "$live_dir/worker-$execution.log" >&2
    live_die "worker backup failed for $execution"
  fi
  if ! jq -e --arg id "$execution" '.ID == $id and .Status == "succeeded"' <<<"$response" >/dev/null; then
    exec 9>&-
    cat "$live_dir/worker-$execution.log" >&2
    live_die "worker backup did not succeed for $execution"
  fi
  exec 9>&-
  if ! wait "$live_worker_pid"; then
    live_worker_pid=""
    cat "$live_dir/worker-$execution.log" >&2
    live_die "worker did not stop cleanly after $execution"
  fi
  live_worker_pid=""
  if [[ -d "$live_worker_ephemeral" ]]; then
    rm -rf "$live_worker_ephemeral"
  fi
  live_worker_ephemeral=""
  live_worker_restored_archive="$live_dir/worker-$execution-$archive_name"
  "$DBRAFT_TEST_BIN" restore-archive -id "$execution" -identity "$DBRAFT_AGE_IDENTITY" \
    -output "$live_worker_restored_archive" >/dev/null \
    || live_die "cannot restore the worker backup $execution by ID"
}

live_print_summary() {
  printf 'PASS %s: backup=%ss restore=%ss id=%s\n' \
    "$1" "${live_backup_seconds:-?}" "${live_restore_seconds:-?}" "${live_backup_id:-?}"
}
