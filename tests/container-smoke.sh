#!/usr/bin/env bash
set -euo pipefail

# Container smoke test (#124, #14, UX-01, UX-11, UX-12):
# - Validates compose.yml via `docker compose config`
# - Builds single-container Dockerfile
# - Verifies invalid configuration fails closed on /api/health (503)
# - Verifies healthy startup (200), non-root user, persistence across restart, and clean SIGTERM shutdown

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE_TAG="${DBRAFT_CONTAINER_IMAGE:-dbraft-smoke:local}"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/dbraft-container-smoke-XXXXXX")"
CONTAINER_BAD="dbraft-smoke-bad-$$"
CONTAINER_OK="dbraft-smoke-ok-$$"
VOL_NAME="dbraft-smoke-vol-$$"

cleanup() {
  docker rm -f "$CONTAINER_BAD" "$CONTAINER_OK" >/dev/null 2>&1 || true
  docker volume rm -f "$VOL_NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

cd "$ROOT_DIR"

# 1. Validate compose.yml syntax with a dummy env value.
DBRAFT_DASHBOARD_PASSWORD="compose-validation-password-at-least-32-chars" docker compose config --quiet

# 2. Build single-container image (unless prebuilt via DBRAFT_SKIP_BUILD=1).
if [ "${DBRAFT_SKIP_BUILD:-0}" != "1" ]; then
  docker build -t "$IMAGE_TAG" .
fi

# Verify non-root user inside the container.
RUN_USER="$(docker run --rm --entrypoint id "$IMAGE_TAG" -un)"
test "$RUN_USER" = "node"

# Verify embedded dbraft binary and native tools exist.
docker run --rm --entrypoint sh "$IMAGE_TAG" -c '
  dbraft --version >/dev/null
  command -v age >/dev/null
  command -v rclone >/dev/null
  command -v psql >/dev/null
  command -v pg_restore >/dev/null
  test "$(pg_dump --version | sed "s/[^0-9]*\([0-9]*\).*/\1/")" -ge 17
  command -v sqlite3 >/dev/null
  command -v mysqldump >/dev/null
'

# 3. UX-12: Invalid configuration (missing/short password) must fail closed on /api/health (503).
docker run -d --name "$CONTAINER_BAD" -p 127.0.0.1::3000 \
  -e DBRAFT_DASHBOARD_ORIGIN="http://127.0.0.1:3000" \
  -e DBRAFT_DASHBOARD_PASSWORD="short" \
  "$IMAGE_TAG" >/dev/null

BAD_PORT="$(docker port "$CONTAINER_BAD" 3000/tcp | head -n 1 | awk -F: '{print $NF}')"
BAD_CODE=""
for _ in $(seq 1 60); do
  BAD_CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${BAD_PORT}/api/health" || true)"
  if [ "$BAD_CODE" != "000" ] && [ -n "$BAD_CODE" ]; then break; fi
  sleep 0.5
done
test "$BAD_CODE" = "503"
docker rm -f "$CONTAINER_BAD" >/dev/null

# 4. UX-01 + UX-11: Valid startup with persistent volume, state survives restart, graceful SIGTERM stop.
docker volume create "$VOL_NAME" >/dev/null
docker run --rm -v "${VOL_NAME}:/var/lib/dbraft" --user 0:0 --entrypoint sh "$IMAGE_TAG" -c '
  umask 077
  mkdir -p /var/lib/dbraft/state
  head -c 32 /dev/urandom > /var/lib/dbraft/managed.key
  chmod 600 /var/lib/dbraft/managed.key
  printf "persist-marker\n" > /var/lib/dbraft/state/smoke-marker.txt
  chown -R node:node /var/lib/dbraft
'

PASSWORD="container-smoke-password-at-least-32-chars!!"
docker run -d --name "$CONTAINER_OK" -p 127.0.0.1::3000 \
  -v "${VOL_NAME}:/var/lib/dbraft" \
  -e DBRAFT_DASHBOARD_ORIGIN="http://127.0.0.1:3000" \
  -e DBRAFT_DASHBOARD_PASSWORD="$PASSWORD" \
  -e DBRAFT_MANAGED_KEY_FILE="/var/lib/dbraft/managed.key" \
  "$IMAGE_TAG" >/dev/null

wait_healthy() {
  local port
  port="$(docker port "$CONTAINER_OK" 3000/tcp | head -n 1 | awk -F: '{print $NF}')"
  for _ in $(seq 1 60); do
    local code
    code="$(curl -s -o "$WORK_DIR/health.json" -w '%{http_code}' "http://127.0.0.1:${port}/api/health" || true)"
    if [ "$code" = "200" ]; then
      grep -Fq '"status":"ok"' "$WORK_DIR/health.json"
      # Authenticated API must reject unauthenticated requests (401).
      local api_code
      api_code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/api/connections")"
      test "$api_code" = "401"
      return 0
    fi
    sleep 0.5
  done
  docker logs "$CONTAINER_OK" >&2 || true
  return 1
}

wait_healthy

# Graceful SIGTERM shutdown via docker stop (must exit 0 cleanly).
docker stop -t 10 "$CONTAINER_OK" >/dev/null
EXIT_CODE="$(docker inspect "$CONTAINER_OK" --format '{{.State.ExitCode}}')"
test "$EXIT_CODE" = "0"

# Restart container and verify persisted state + healthy status survive restart.
docker start "$CONTAINER_OK" >/dev/null
wait_healthy
MARKER="$(docker exec "$CONTAINER_OK" cat /var/lib/dbraft/state/smoke-marker.txt)"
test "$MARKER" = "persist-marker"

echo "PASS: container-smoke passed (compose config, non-root, fail-closed 503, healthy 200, SIGTERM exit 0, restart persistence)"
