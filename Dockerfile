# Keep the Node major in step with the k-on-bot-test image in docker-compose.yaml.
# PNPM_VERSION must match "packageManager" in package.json.
ARG PNPM_VERSION=11.28.9
ARG BUILD_COMMIT=unknown

# --- Stage 1: compile server (tsc) and Mini App frontend (vite) ---
FROM node:26-alpine AS builder
ARG PNPM_VERSION=11.28.9
ARG BUILD_COMMIT=unknown

WORKDIR /app/k-on-bot

# python3/make/g++ are needed only during install when node-sqlite3 falls back
# to node-gyp source builds (prebuild downloads from github.com can 504 here).
RUN apk add --no-cache python3 make g++ \
    && npm install -g "pnpm@${PNPM_VERSION}"

# Copy manifests first so source-only changes reuse the installed dependency layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY webapp/package.json ./webapp/package.json

RUN --mount=type=cache,id=k-on-bot-pnpm,target=/root/.local/share/pnpm/store \
    pnpm_config_store_dir=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter '!k-on-bot-checks' --config.dedupe-peer-dependents=false

COPY tsconfig.json ./
COPY src ./src
COPY webapp ./webapp
COPY prompts ./prompts
COPY skills ./skills

# Never incremental: a stale build cache would outlive a cleaned dist/.
RUN pnpm exec tsc --noCheck --incremental false \
    && printf '%s\n' "${BUILD_COMMIT}" > dist/BUILD_COMMIT \
    && pnpm --filter ./webapp build

# --- Stage 2: clean production-only node_modules (preserves sqlite3 native addon) ---
FROM node:26-alpine AS prod-deps
ARG PNPM_VERSION=11.28.9

WORKDIR /app/k-on-bot

RUN apk add --no-cache python3 make g++ \
    && npm install -g "pnpm@${PNPM_VERSION}"

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY webapp/package.json ./webapp/package.json

# Filter to the root package only so webapp/build devDependencies stay out of
# the runtime image while /app/k-on-bot/node_modules/sqlite3 remains intact for
# scripts/lib/production.mts.
RUN --mount=type=cache,id=k-on-bot-pnpm,target=/root/.local/share/pnpm/store \
    pnpm_config_store_dir=/root/.local/share/pnpm/store \
    pnpm install --prod --frozen-lockfile --filter . --config.dedupe-peer-dependents=false

# --- Stage 3: minimal immutable runtime image (no build tools, git, or pm2) ---
FROM node:26-alpine AS runtime
ARG BUILD_COMMIT=unknown

WORKDIR /app/k-on-bot

COPY package.json ./
COPY --from=prod-deps /app/k-on-bot/node_modules ./node_modules
COPY --from=builder /app/k-on-bot/dist ./dist
COPY --from=builder /app/k-on-bot/webapp/dist ./webapp/dist
COPY --from=builder /app/k-on-bot/prompts ./prompts
COPY --from=builder /app/k-on-bot/skills ./skills

LABEL org.opencontainers.image.revision="${BUILD_COMMIT}"

# Alpine BusyBox includes wget and ps (used by production.mts and stop-signal.mts).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -qO- -T 5 http://127.0.0.1:8080/api/health >/dev/null || exit 1

CMD ["node", "dist/index.js"]
