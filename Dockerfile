# Multi-stage single-container image with the DBRaft CLI, Next.js dashboard, and native database tools.
# Supports linux/amd64 and linux/arm64, runs as non-root user `node`, and exposes /api/health.

FROM golang:1-bookworm AS cli
WORKDIR /source
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY pkg ./pkg
ARG TARGETOS=linux
ARG TARGETARCH=amd64
ARG DBRAFT_VERSION=dev
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -buildvcs=false \
    -ldflags "-X github.com/lelianto/dbraft/internal/cli.version=${DBRAFT_VERSION}" \
    -o /dbraft ./cmd/dbraft

FROM node:24-bookworm-slim AS dashboard
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
# The public changelog page is rendered from ../CHANGELOG.md at build time.
COPY CHANGELOG.md /CHANGELOG.md
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim AS runtime
# pg_dump refuses servers newer than itself. Debian's own client is PostgreSQL 15,
# so install the current client from the PostgreSQL project's repository. Avoid the
# postgresql-common package: it adds a generated private key to the image.
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    DBRAFT_LOCAL_BINARY=/usr/local/bin/dbraft \
    DBRAFT_MANAGEMENT_STATE_DIR=/var/lib/dbraft/state

RUN apt-get update && apt-get upgrade -y --no-install-recommends && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" >/etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends \
      age \
      rclone \
      postgresql-client-18 \
      sqlite3 \
      default-mysql-client \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules /opt/yarn* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/corepack \
    && install -d -o node -g node -m 0700 /var/lib/dbraft /var/lib/dbraft/state /var/lib/dbraft/backups

COPY --from=cli /dbraft /usr/local/bin/dbraft
WORKDIR /app
COPY --from=dashboard --chown=node:node /app/.next ./.next
COPY --from=dashboard --chown=node:node /app/node_modules ./node_modules
COPY --from=dashboard --chown=node:node /app/package.json ./package.json
COPY --from=dashboard --chown=node:node /app/public ./public

USER node
VOLUME ["/var/lib/dbraft"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health >/dev/null || exit 1

# Run node directly as PID 1 so SIGTERM triggers graceful worker shutdown.
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
