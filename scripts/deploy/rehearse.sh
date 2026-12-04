#!/bin/bash
#
# Rehearses the prebuilt immutable runtime image and release lifecycle in
# throwaway containers and isolated image tags, without touching production
# (`k-on-bot`, `k-on-bot:latest`, `./db-data/`, or `.env`).
#
#   bash scripts/deploy/rehearse.sh                    run all 7 release scenarios
#   bash scripts/deploy/rehearse.sh --from-production  also validate compose config (read-only)
#   bash scripts/deploy/rehearse.sh --tests            also run the offline suite in the builder stage
#   bash scripts/deploy/rehearse.sh --clean            accepted for compatibility (EXIT trap always cleans up)
#
# Scenarios:
#   1. Clean archive multi-stage build (incl. sqlite3 native addon & runtime assets)
#   2. Image purity (no secrets, .git, compilers, pm2, or devDependencies)
#   3. /app/k-on-bot/node_modules/sqlite3 probe & dist/BUILD_COMMIT check
#   4. Boot & /api/health returns exact version without .git (plus panel HTML & init process tree)
#   5. docker stop exits cleanly within 15s & checkpoints SQLite WAL
#   6. Resource guardrails active (1280m, --max-old-space-size=896, 1.5 cpus, 128 pids, no OOM)
#   7. Offline rollback via rollback tag restores previous version in seconds

set -u

REPOSITORY_ROOT=$(cd "$(dirname "$0")/../.." && pwd)
RUN_ID="$$"
IMAGE="k-on-bot-rehearsal:${RUN_ID}-v1"
IMAGE_V2="k-on-bot-rehearsal:${RUN_ID}-v2"
ACTIVE_TAG="k-on-bot-rehearsal:${RUN_ID}-active"
ROLLBACK_TAG="k-on-bot-rehearsal:${RUN_ID}-rollback"
BUILDER_IMAGE="k-on-bot-rehearsal:${RUN_ID}-builder"
CONTAINER="k-on-bot-rehearsal-${RUN_ID}"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/k-on-bot-rehearsal-XXXXXX")
HEALTH_TIMEOUT_SECONDS=${HEALTH_TIMEOUT_SECONDS:-30}

RUN_TESTS=0
FROM_PRODUCTION=0
for argument in "$@"; do
    case "$argument" in
        --tests) RUN_TESTS=1 ;;
        --clean) ;;
        --from-production) FROM_PRODUCTION=1 ;;
        *) echo "usage: bash scripts/deploy/rehearse.sh [--tests] [--clean] [--from-production]"; exit 2 ;;
    esac
done

failures=0
pass() { echo "  ok    $*"; }
fail() { echo "  FAIL  $*"; failures=$((failures + 1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }
step() { echo; echo "== $* =="; }

cleanup() {
    docker rm -f "$CONTAINER" > /dev/null 2>&1 || true
    docker rmi -f "$IMAGE" "$IMAGE_V2" "$ACTIVE_TAG" "$ROLLBACK_TAG" "$BUILDER_IMAGE" > /dev/null 2>&1 || true
    rm -rf "$WORK"
}
trap cleanup EXIT

merge_no_proxy() {
    local existing="${1:-}" required="registry.npmjs.org"
    if [ -z "$existing" ]; then
        printf '%s' "$required"
        return
    fi
    case ",$(printf '%s' "$existing" | tr '[:upper:]' '[:lower:]')," in
        *",${required},"*) printf '%s' "$existing" ;;
        *) printf '%s,%s' "$existing" "$required" ;;
    esac
}

build_docker_image() {
    local tag=$1 commit=$2 target_stage=${3:-}
    local -a args=(build --build-arg "BUILD_COMMIT=${commit}")
    local var value merged_upper merged_lower
    for var in HTTP_PROXY HTTPS_PROXY http_proxy https_proxy; do
        value="${!var:-}"
        if [ -n "$value" ]; then
            args+=(--build-arg "${var}=${value}")
        fi
    done
    merged_upper=$(merge_no_proxy "${NO_PROXY:-${no_proxy:-}}")
    merged_lower=$(merge_no_proxy "${no_proxy:-${NO_PROXY:-}}")
    args+=(--build-arg "NO_PROXY=${merged_upper}" --build-arg "no_proxy=${merged_lower}")
    if [ -n "$target_stage" ]; then
        args+=(--target "$target_stage")
    fi
    args+=(-t "$tag" "$WORK/context")
    DOCKER_BUILDKIT=1 docker "${args[@]}"
}

start_rehearsal_container() {
    local image_ref=$1
    docker rm -f "$CONTAINER" > /dev/null 2>&1 || true
    docker run -d \
        --name "$CONTAINER" \
        --network none \
        --init \
        --stop-timeout 20 \
        --memory 1280m \
        --cpus 1.5 \
        --pids-limit 128 \
        -v "$WORK/db-data:/app/k-on-bot/db-data" \
        -e NODE_OPTIONS=--max-old-space-size=896 \
        -e DB_PATH=/app/k-on-bot/db-data/database.sqlite \
        -e WEBAPP_PORT=8080 \
        -e TG_LOCAL_API_ROOT=http://127.0.0.1:19999 \
        -e BOT_TOKEN=123456:rehearsal-dummy-token \
        -e GEMINI_API_KEY=x \
        -e OPENAI_API_KEY=x \
        -e DEEPSEEK_API_KEY=x \
        -e GROK_API_KEY=x \
        "$image_ref" > /dev/null
}

wait_for_health() {
    local deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SECONDS ))
    LAST_HEALTH=""
    while [ "$(date +%s)" -lt "$deadline" ]; do
        if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" != "true" ]; then
            echo "  container exited early:"
            docker logs --tail 30 "$CONTAINER" 2>&1 | sed 's/^/    /'
            return 1
        fi
        if LAST_HEALTH=$(docker exec "$CONTAINER" wget -qO- -T 5 http://127.0.0.1:8080/api/health 2>/dev/null) \
            && [ -n "$LAST_HEALTH" ]; then
            return 0
        fi
        sleep 1
    done
    echo "  timed out waiting for /api/health:"
    docker logs --tail 30 "$CONTAINER" 2>&1 | sed 's/^/    /'
    return 1
}

GOOD_COMMIT=$(git -C "$REPOSITORY_ROOT" rev-parse --short=7 HEAD)
if [ "$GOOD_COMMIT" = "deadbe0" ]; then
    SECOND_COMMIT="deadbe1"
else
    SECOND_COMMIT="deadbe0"
fi

step "1. clean archive multi-stage build (commit $GOOD_COMMIT)"
if [ -n "$(git -C "$REPOSITORY_ROOT" status --porcelain --untracked-files=no)" ]; then
    echo "  note: uncommitted changes are not part of the clean git archive"
fi
mkdir -p "$WORK/context" "$WORK/db-data"
git -C "$REPOSITORY_ROOT" archive --format=tar HEAD | tar -x -C "$WORK/context" || { echo "git archive failed"; exit 1; }

if [ "$FROM_PRODUCTION" -eq 1 ]; then
    mkdir -p "$WORK/compose-check"
    cp "$REPOSITORY_ROOT/docker-compose.yaml" "$WORK/compose-check/docker-compose.yaml"
    : > "$WORK/compose-check/.env"
    : > "$WORK/compose-check/.env.test"
    check "docker-compose.yaml parses cleanly" \
        'docker compose -f "$WORK/compose-check/docker-compose.yaml" config -q'
    echo "  note: prebuilt immutable images bundle production node_modules (no production volumes mounted)"
fi

if ! build_docker_image "$IMAGE" "$GOOD_COMMIT" > "$WORK/build-v1.log" 2>&1; then
    echo "  image build failed; tail of build log:"
    tail -60 "$WORK/build-v1.log" | sed 's/^/    /'
    exit 1
fi
IMAGE_SIZE_MB=$(docker image inspect -f '{{.Size}}' "$IMAGE" | awk '{printf "%.1f", $1 / (1024 * 1024)}')
NODE_VER=$(docker run --rm "$IMAGE" node -v)
pass "built $IMAGE (${IMAGE_SIZE_MB} MB, node ${NODE_VER})"

IMAGE_REV=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$IMAGE")
check "OCI revision label matches $GOOD_COMMIT" '[ "$IMAGE_REV" = "$GOOD_COMMIT" ]'
check "required runtime files exist (dist, webapp/dist, prompts, skills, sqlite3)" \
    'docker run --rm "$IMAGE" sh -c "
        test -f /app/k-on-bot/package.json &&
        test -f /app/k-on-bot/dist/index.js &&
        test -f /app/k-on-bot/webapp/dist/index.html &&
        test -f /app/k-on-bot/prompts/h3-video-prompt.md &&
        test -f /app/k-on-bot/skills/history-sql/SKILL.md &&
        test -f /app/k-on-bot/skills/widget-a2ui/SKILL.md &&
        test -f /app/k-on-bot/skills/widget-html/SKILL.md &&
        test -e /app/k-on-bot/node_modules/sqlite3
    "'

step "2. image purity (no secrets, VCS, compilers, pm2, or devDependencies)"
check "no secrets, VCS, or non-runtime directories in /app/k-on-bot" \
    'docker run --rm "$IMAGE" sh -c "
        ! test -e /app/k-on-bot/.git &&
        ! test -e /app/k-on-bot/.githooks &&
        ! test -e /app/k-on-bot/.env &&
        ! test -e /app/k-on-bot/.env.example &&
        ! test -e /app/k-on-bot/.env.test &&
        ! test -e /app/k-on-bot/gcp-sa.json &&
        ! test -e /app/k-on-bot/system-prompt.md &&
        ! test -e /app/k-on-bot/docs &&
        ! test -e /app/k-on-bot/db-data &&
        ! test -e /app/k-on-bot/tmp &&
        ! test -e /app/k-on-bot/scripts &&
        ! test -e /app/k-on-bot/src &&
        ! test -e /app/k-on-bot/tools
    "'
check "no build tools, git, bash, pnpm, or pm2 in runtime image" \
    'docker run --rm "$IMAGE" sh -c "
        ! command -v git >/dev/null 2>&1 &&
        ! command -v bash >/dev/null 2>&1 &&
        ! command -v python3 >/dev/null 2>&1 &&
        ! command -v make >/dev/null 2>&1 &&
        ! command -v g++ >/dev/null 2>&1 &&
        ! command -v pnpm >/dev/null 2>&1 &&
        ! command -v pm2 >/dev/null 2>&1 &&
        ! command -v pm2-runtime >/dev/null 2>&1 &&
        ! command -v tsc >/dev/null 2>&1 &&
        ! command -v vite >/dev/null 2>&1
    "'
check "no devDependencies or webapp/tools node_modules in runtime image" \
    'docker run --rm "$IMAGE" sh -c "
        ! test -e /app/k-on-bot/node_modules/typescript &&
        ! test -e /app/k-on-bot/node_modules/tsx &&
        ! test -e /app/k-on-bot/node_modules/@typescript/typescript6 &&
        ! test -e /app/k-on-bot/node_modules/vite &&
        ! test -e /app/k-on-bot/node_modules/react &&
        ! test -e /app/k-on-bot/webapp/node_modules &&
        ! test -e /app/k-on-bot/tools/checks/node_modules
    "'
check "BusyBox wget and ps are available for HEALTHCHECK and release checks" \
    'docker run --rm "$IMAGE" sh -c "command -v wget >/dev/null 2>&1 && command -v ps >/dev/null 2>&1"'

step "3. sqlite3 probe and dist/BUILD_COMMIT"
RECORDED_COMMIT=$(docker run --rm --entrypoint cat "$IMAGE" /app/k-on-bot/dist/BUILD_COMMIT | tr -d '\r\n')
check "dist/BUILD_COMMIT equals $GOOD_COMMIT" '[ "$RECORDED_COMMIT" = "$GOOD_COMMIT" ]'

PROD_QUERY_SQLITE_VERSION=$(docker run --rm "$IMAGE" node -e "
const sqlite3 = require('/app/k-on-bot/node_modules/sqlite3');
const db = new sqlite3.Database('/tmp/probe.sqlite', (err) => {
    if (err) { console.error(err.message); process.exit(1); }
    db.exec('PRAGMA query_only = ON', (pragmaErr) => {
        if (pragmaErr) { console.error(pragmaErr.message); process.exit(1); }
        db.all('SELECT sqlite_version() AS version', (queryErr, rows) => {
            if (queryErr) { console.error(queryErr.message); process.exit(1); }
            console.log(rows[0].version);
            db.close(() => process.exit(0));
        });
    });
});" 2>&1 | tail -1)
check "require('/app/k-on-bot/node_modules/sqlite3') answers query (SQLite $PROD_QUERY_SQLITE_VERSION)" \
    'echo "$PROD_QUERY_SQLITE_VERSION" | grep -Eq "^[0-9]+\.[0-9]+"'

SEQ_SQLITE_VERSION=$(docker run --rm -e DB_PATH=/tmp/seq-probe.sqlite "$IMAGE" node --input-type=module -e "
const { sequelize } = await import('/app/k-on-bot/dist/db/config.js');
const [rows] = await sequelize.query('SELECT sqlite_version() AS version');
console.log(rows[0].version);
await sequelize.close();" 2>&1 | tail -1)
check "Sequelize dist/db/config.js answers query (SQLite $SEQ_SQLITE_VERSION)" \
    'echo "$SEQ_SQLITE_VERSION" | grep -Eq "^[0-9]+\.[0-9]+"'
check "container marks /.dockerenv and enforces DB_PATH on TEST_INSTANCE=1" \
    'docker run --rm "$IMAGE" sh -c "
        test -f /.dockerenv &&
        node --input-type=module -e \"await import('\''/app/k-on-bot/dist/db/config.js'\'')\" >/dev/null 2>&1 &&
        ! TEST_INSTANCE=1 node --input-type=module -e \"await import('\''/app/k-on-bot/dist/db/config.js'\'')\" >/dev/null 2>&1
    "'
BOOT_NO_TOKEN=$(docker run --rm -e DB_PATH=/tmp/boot.sqlite -e GEMINI_API_KEY=x -e OPENAI_API_KEY=x \
    -e DEEPSEEK_API_KEY=x -e GROK_API_KEY=x "$IMAGE" node dist/index.js 2>&1 | tail -30)
check "dist/index.js loads all ESM modules and stops at missing BOT_TOKEN" \
    'echo "$BOOT_NO_TOKEN" | grep -q "BOT_TOKEN must be provided"'

step "4. boot & /api/health returns exact version without .git"
start_rehearsal_container "$IMAGE" || { fail "could not start rehearsal container"; exit 1; }
if wait_for_health; then
    pass "/api/health answered: $LAST_HEALTH"
else
    fail "/api/health did not answer within ${HEALTH_TIMEOUT_SECONDS}s"
fi
check "/api/health reports ok=true, version=$GOOD_COMMIT, settingsLoaded=true" \
    'echo "$LAST_HEALTH" | node -e "
        const data = JSON.parse(require(\"fs\").readFileSync(0, \"utf8\"));
        process.exit(data.ok === true && data.version === \"$GOOD_COMMIT\" && data.settingsLoaded === true ? 0 : 1);
    "'
check "panel serves built webapp/dist/index.html on :8080/" \
    'docker exec "$CONTAINER" wget -qO- -T 5 http://127.0.0.1:8080/ | grep -qi "<!doctype html>"'
PROC_TREE=$(docker exec "$CONTAINER" ps -o pid,ppid,args)
check "PID 1 is docker-init with direct child node dist/index.js (no pm2)" \
    'echo "$PROC_TREE" | grep -Eq "^[[:space:]]*1[[:space:]]+0[[:space:]]+.*docker-init" \
        && echo "$PROC_TREE" | grep -Eq "^[[:space:]]*[0-9]+[[:space:]]+1[[:space:]]+(\{[^}]+\}[[:space:]]+)?node dist/index\.js" \
        && ! echo "$PROC_TREE" | grep -q "pm2-runtime"'
check "stop-signal.mts accepts live container process tree" \
    'printf "%s\n" "$PROC_TREE" | (cd "$REPOSITORY_ROOT" && npx tsx -e "
        import { readFileSync } from \"node:fs\";
        import { parseProcessList, stopSignalProblem } from \"./scripts/deploy/stop-signal.mts\";
        const problem = stopSignalProblem(parseProcessList(readFileSync(0, \"utf8\")));
        if (problem !== undefined) { console.error(problem); process.exit(1); }
    ")'

step "5. resource guardrails active (1280m, --max-old-space-size=896, 1.5 cpus, 128 pids)"
MEM_BYTES=$(docker inspect -f '{{.HostConfig.Memory}}' "$CONTAINER")
NANO_CPUS=$(docker inspect -f '{{.HostConfig.NanoCpus}}' "$CONTAINER")
PIDS_LIMIT=$(docker inspect -f '{{.HostConfig.PidsLimit}}' "$CONTAINER")
INIT_FLAG=$(docker inspect -f '{{.HostConfig.Init}}' "$CONTAINER")
OOM_KILLED=$(docker inspect -f '{{.State.OOMKilled}}' "$CONTAINER")
NODE_OPTS_LIVE=$(docker exec "$CONTAINER" node -e 'console.log(process.env.NODE_OPTIONS || "")')
check "mem_limit is 1280m (1342177280 bytes)" '[ "$MEM_BYTES" = "1342177280" ]'
check "cpus limit is 1.5 (1500000000 nanocpus)" '[ "$NANO_CPUS" = "1500000000" ]'
check "pids_limit is 128 and init is true" '[ "$PIDS_LIMIT" = "128" ] && [ "$INIT_FLAG" = "true" ]'
check "NODE_OPTIONS includes --max-old-space-size=896 and OOMKilled is false" \
    'echo "$NODE_OPTS_LIVE" | grep -q -- "--max-old-space-size=896" && [ "$OOM_KILLED" = "false" ]'

step "6. docker stop exits cleanly within 15s & WAL checkpointed"
stop_started=$(date +%s)
docker stop -t 20 "$CONTAINER" > /dev/null
stop_seconds=$(( $(date +%s) - stop_started ))
STOP_EXIT_CODE=$(docker inspect -f '{{.State.ExitCode}}' "$CONTAINER")
STOP_LOGS=$(docker logs "$CONTAINER" 2>&1)
check "SIGTERM reached the bot and closed the database" \
    'echo "$STOP_LOGS" | grep -q "\[process\] SIGTERM received, shutting down" \
        && echo "$STOP_LOGS" | grep -q "\[process\] database closed"'
check "container exited cleanly (exit code $STOP_EXIT_CODE) in ${stop_seconds}s (<15s)" \
    '[ "$STOP_EXIT_CODE" = "0" ] && [ "$stop_seconds" -lt 15 ]'
check "SQLite database persisted and WAL checkpointed cleanly" \
    '[ -s "$WORK/db-data/database.sqlite" ] \
        && { [ ! -e "$WORK/db-data/database.sqlite-wal" ] || [ ! -s "$WORK/db-data/database.sqlite-wal" ]; }'
docker rm -f "$CONTAINER" > /dev/null 2>&1 || true

step "7. offline rollback with rollback tag ($SECOND_COMMIT -> $GOOD_COMMIT)"
if ! build_docker_image "$IMAGE_V2" "$SECOND_COMMIT" > "$WORK/build-v2.log" 2>&1; then
    echo "  second image build failed; tail of build log:"
    tail -40 "$WORK/build-v2.log" | sed 's/^/    /'
    fail "second image build for rollback rehearsal"
else
    docker tag "$IMAGE" "$ROLLBACK_TAG"
    docker tag "$IMAGE_V2" "$ACTIVE_TAG"
    start_rehearsal_container "$ACTIVE_TAG"
    if wait_for_health; then
        check "upgraded container reports version=$SECOND_COMMIT" \
            'echo "$LAST_HEALTH" | node -e "
                const data = JSON.parse(require(\"fs\").readFileSync(0, \"utf8\"));
                process.exit(data.ok === true && data.version === \"$SECOND_COMMIT\" ? 0 : 1);
            "'
    else
        fail "upgraded container did not answer /api/health"
    fi

    rollback_started=$(date +%s)
    docker tag "$ROLLBACK_TAG" "$ACTIVE_TAG"
    docker stop -t 20 "$CONTAINER" > /dev/null
    docker rm -f "$CONTAINER" > /dev/null 2>&1 || true
    start_rehearsal_container "$ACTIVE_TAG"
    if wait_for_health; then
        rollback_seconds=$(( $(date +%s) - rollback_started ))
        check "offline rollback restored version=$GOOD_COMMIT in ${rollback_seconds}s (<15s)" \
            'echo "$LAST_HEALTH" | node -e "
                const data = JSON.parse(require(\"fs\").readFileSync(0, \"utf8\"));
                process.exit(data.ok === true && data.version === \"$GOOD_COMMIT\" ? 0 : 1);
            " && [ "$rollback_seconds" -lt 15 ]'
    else
        fail "rolled-back container did not answer /api/health"
    fi
    docker stop -t 20 "$CONTAINER" > /dev/null 2>&1 || true
    docker rm -f "$CONTAINER" > /dev/null 2>&1 || true
fi

if [ "$RUN_TESTS" -eq 1 ]; then
    step "8. offline suite in the builder image"
    if build_docker_image "$BUILDER_IMAGE" "$GOOD_COMMIT" builder > "$WORK/build-builder.log" 2>&1; then
        TEST_OUTPUT=$(docker run --rm --network none \
            -v "$WORK/context/scripts:/app/k-on-bot/scripts:ro" \
            "$BUILDER_IMAGE" pnpm run --silent test:offline -j 2 2>&1)
        echo "$TEST_OUTPUT" | grep -v '^PASS  ' | sed 's/^/    /'
        check "every offline case passes on $(docker run --rm "$BUILDER_IMAGE" node -v)" \
            'echo "$TEST_OUTPUT" | grep -q "^OK: "'
    else
        tail -40 "$WORK/build-builder.log" | sed 's/^/    /'
        fail "builder stage build failed for --tests"
    fi
fi

echo
if [ "$failures" -eq 0 ]; then echo "rehearsal passed"; else echo "rehearsal FAILED: $failures checks"; fi
exit "$failures"
