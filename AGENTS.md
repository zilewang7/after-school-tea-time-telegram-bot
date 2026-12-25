# k-on-bot

A Telegram group AI bot: it stores every message of the chats it is in, builds
context from reply chains, and answers through several model platforms with
tools, widgets and a Mini App control panel. TypeScript, ESM, Node, SQLite.

Several agent sessions work in this checkout at the same time, and production
runs from the same directory. Most rules below exist because of that.

## Hard rules

1. **Never open the production SQLite database (`./db-data/database.sqlite`,
   or legacy `./database.sqlite`) on the host.** Not with sqlite3, not through
   a script, not a copy of it. Production mounts `./db-data/` so `-wal` and
   `-shm` persist alongside the database file, but a host process opening the
   live files still contends with the container and risks corruption or stale
   reads. To look at production data use `npx tsx scripts/prod-query.mts`
   (read-only, runs inside the container). The sole maintenance exception is
   `npx tsx scripts/ops/vacuum-sqlite.mts --execute` after `k-on-bot` is
   stopped cleanly during a maintenance window (the script verifies the
   container is stopped and the WAL is empty before opening the database).
2. **A script that imports anything from `src/` imports
   `scripts/offline/harness.mts` first** (and awaits `setupOfflineDb()` when it
   needs the database). The harness points the database at a scratch file.
   `src/db/config.ts` throws when `DB_PATH` is unset outside the container.
3. **Run files with `npx tsx <file>`**, never `pnpm tsx`.
4. **The owner's release decision replaces the per-command ask.** Once the owner
   has approved a release, pushing to `master`, building the immutable image
   (`pnpm deploy:build`), and running `docker compose up -d --no-build k-on-bot`
   (plus editing `.env` or `docker-compose.yaml` on the host) are that release's
   steps: `pnpm verify`, `pnpm deploy:check` (image revision, verified tree,
   in-flight replies, stop signal) and `pnpm deploy:check --wait` decide
   whether the moment is safe. Never change production without an approved
   release; the bot serves real people.
5. **Never print or copy secrets**: `.env`, `.env.test`, `gcp-sa.json`.
6. **Container env isolation is Fail-Closed (`K_ON_BOT_ENV_SOURCE=compose`)**:
   `src/config/load-env.ts` skips loading `.env` whenever
   `K_ON_BOT_ENV_SOURCE=compose`, and `k-on-bot-test` also mounts
   `/dev/null:/app/k-on-bot/.env:ro`, hardcodes `TEST_INSTANCE=1`, and isolates
   GCS objects under `test-media/`. Production `.env` variables do not inherit
   into `k-on-bot-test`; add a key to `.env.test` only when the test instance
   needs it.
7. **Do not create `CLAUDE.md` or `CLAUDE.local.md`** here or in a parent
   directory; this file would stop being read.
8. **Kill only processes you started, by PID.** No `pkill -f`, no `killall`.
9. **Dependencies change only in the main checkout**, never in a worktree
   (their `node_modules` are links to it).

## Commands

| What | Command | Time |
|---|---|---|
| One offline test file | `pnpm test:offline <name>` (exact file name, or a substring) | 1–20 s |
| Cases matching a text | `pnpm test:offline <name> --grep "text"` | |
| Whole offline suite | `pnpm test:offline` (3 at a time, `-j N`; `--isolated` = a process per file) | ~1 min |
| Type check | `pnpm typecheck` (`src`, `scripts`, `scripts-dom`, `webapp`; a name runs one) | ~12 s |
| Lint | `pnpm lint` | ~2 s |
| Dependency guard | `pnpm check-deps` (never writes; `--tighten` after fixing a baseline entry) | ~1 s |
| All three checks, working tree | `pnpm check` | ~15 s |
| Everything, on the committed tree | `pnpm verify`: checks, webapp build, offline suite (required before pushing `master`) | ~1.5 min |
| Write-lock regression | `pnpm test:lock` | ~5 s |
| e2e against the test bot | `pnpm test:e2e:bot` (`:full`, `:tools`); ask first, one run at a time | minutes |
| Production data | `npx tsx scripts/prod-query.mts --tables` / `--schema T` / `"SELECT …"` | |
| Prebuild release image | `pnpm deploy:build` (builds immutable `k-on-bot:latest` from clean `git archive`, tags `k-on-bot:rollback`) | ~15–60 s |
| Before a release | `pnpm deploy:check` (image revision, verified?, replies in progress, does a stop reach the bot) | ~3 s |
| After a release | `pnpm deploy:check --wait` (waits for the container to answer `/api/health` on the target commit with long polling `running`) | ~5 s |
| Gated release (resumable) | `pnpm deploy:release` (`--resume` skips already-done verify/build and re-runs the in-flight gate right before switching) | ~5 s–2 min |

Offline test output: a first line that says how the files are run (`N files,
3 at a time, in shared processes`), then one line per file. The per-assertion
log of every file is in the directory printed at the end; a failing case prints its name, message
and `file:line`. `OFFLINE_VERBOSE=1` shows assertions when running one file
directly.

A test file ends when the work its cases started has ended, so an error thrown
after the last case still fails the file. A file that is still running 3 s
after its summary is ended and fails: run it with `OFFLINE_DEBUG_HANDLES=1` to
see which timer or server was left running, where it was created and during
which case. File operations still in progress are not counted as left running
(they end on their own; tsx starts a long one after compiling a file it had
not seen before): the file gets another 3 s, up to ten times.

The whole suite runs in shared worker processes: a worker runs many files one
after the other and loads the packages in `node_modules` only once. Every file
still gets its own copy of the repository's modules (module state, env values
read at import), its own scratch database and its own log, and the worker
undoes what a file leaves behind: env values, replaced globals and functions
of `node:` modules (`fetch`, `Date.now`, console methods, `http.request`), the
pending timers and running child processes of the repository's code,
listeners on `process` (its 'exit' listeners run when the file ends). A file
that does not pass in a worker is run again in a process of its own and that
result counts; when it passes there, the end of the run names it, the files
that ran before it in that worker, and the command that runs the same files
in one worker again (`--in-order`). With no more files than run at a time
(`pnpm test:offline a b`), with `--isolated` or with `OFFLINE_DEBUG_HANDLES=1`
every file has a process of its own from the start.

## Working loop

- While editing: `pnpm check` and the test files you touched. Not the whole suite.
- Before pushing: commit, then `pnpm verify`. It tests a clean export of
  `HEAD`, so other sessions' uncommitted edits do not affect the result. The
  pre-push hook refuses a push to `master` whose tree has no passing record
  (a new clone turns it on once: `git config core.hooksPath .githooks`).
  A commit that changes `pnpm-lock.yaml` is verified in the main checkout,
  after `pnpm install` there: verify refuses to test it with other packages.
- A new test file is any `scripts/offline/<name>.mts`; the runner finds it.
  Nothing to register. Helpers go in `scripts/offline/support/`. A file that
  must not run with the suite says `// offline: manual` in its header.
- With a feature, write cases for its failure paths and for where it crosses
  existing features, not only the happy path.
- Tests never use a fixed port or a fixed path under `/tmp`: two suites run at
  the same time. Use `startStubServer()` (`support/stub-server.mts`) and a
  temporary directory of the file's own (`mkdtempSync`), removed in an 'exit'
  listener.
- A test ends what it starts before `reportResults`: close servers, clear
  intervals. A reply started with `createChatContext` goes through
  `trackReply()` and the file calls `endOpenReplies()` at the end
  (`fake-telegram.mts`). A fixture that needs a Bot API client the code must
  not use takes `createUnusedApi()`, never a bare `new Api(token)`, which
  would call Telegram. A call to the unused client fails the file.
- `src` reads most env variables at import. A test sets the env first and
  imports `src` afterwards with `await import(…)`.
- A test puts back what belongs to a package and that no worker can know
  about: a method it replaced on a package's class, a setting it changed on a
  shared object (`http.globalAgent`). The next file of the same worker would
  run with it.

## Layout

| Path | What lives there |
|---|---|
| `src/index.ts` | Entry: bot, panel server, startup repair |
| `src/db/` | Sequelize models and queries |
| `src/ingest/` | Message ingest pipeline; `src/ingest/auto-save.ts` stores incoming messages, media and edits |
| `src/reply/` | From a trigger to a delivered reply: context building, streaming, retries, `/pic` and `/vid` runners, reply tools |
| `src/ai/` | Model platforms (`platforms/`), routing, system prompt, tool declarations, usage, widgets |
| `src/telegram/` | Telegram delivery: edit coordinator (rate pacing), entities, link previews, widget API |
| `src/services/` | Everything that talks to something else: media cache, luoxu, ComfyUI, GCS, stickers, harness issues |
| `src/cmd/` | Slash commands |
| `src/panel/` | Hono API of the Mini App: auth, views, share pages, thinking pages, stats |
| `src/config/`, `src/shared/` | Config readers and small shared helpers (lowest layer) |
| `webapp/` | React + Vite Mini App (own package); `webapp/src/api/` talks to `src/panel` |
| `scripts/offline/` | Offline tests, `harness.mts`, `fake-telegram.mts`, `runner.mts` |
| `scripts/e2e/` | Tests that drive the real test bot |
| `scripts/deploy/` | Immutable image builder, release checks, stop-signal probe, rehearsal |
| `scripts/lib/` | Shared by scripts: production queries, the dependency guard's rules |
| `scripts/guard/` | Host watchdog timers |
| `tools/checks/` | Check-only tools that production does not install: oxlint |
| `tgs-converter/`, `widget-render/` | Sidecar containers |
| `docs/` | Design documents; git-ignored, present only in the main checkout |

Lower layers do not import upper ones, types included (`pnpm check-deps`
enforces it against a baseline): `shared`, `types`, `config`, `util.ts`,
`state.ts` → `db` → `services`, `telegram`, `ai`, `widget-image` → `reply`,
`cmd`, `panel` → `index.ts`. A new directory under `src/` gets a line in the
table in `scripts/lib/check-deps/layers.mts`.

## Conventions

- No `export default`. `index.ts` only re-exports. `===` only.
- No `as` casts unless there is no other way (`as const` is fine); the guard
  counts them per file and the count may not grow. After removing a cast or
  an upward import, run `pnpm check-deps --tighten` and commit the baseline
  with the fix.
- Prefer `ts-pattern` for branching on unions. Names are spelled out.
- Split a large function or component into smaller files.
- React: `useMemo` / `useCallback` where it matters; hook dependency lists
  complete (lint checks them).
- Comments: concise English, about why. Commit messages: `type(scope): what`.
- One compiler builds and type-checks: TypeScript 7 of the root package. It
  has no compiler API, so `pnpm check-deps` parses with
  `@typescript/typescript6`. Do not make the build incremental: its cache
  would outlive a deleted `dist/` and nothing would be emitted.
- A major change starts with a design document in `docs/`, named
  `YYYY-MMDD-HHMM-<title>.md`, whose first paragraph is the goal from the
  user's point of view; the owner reviews it before implementation.

## Releasing

Production (`k-on-bot` container) runs a prebuilt immutable runtime image
(`k-on-bot:latest`, `node dist/index.js` directly under Docker `init: true`, no
PM2 and no runtime fetch/compile). All dependency installs and compilation
happen **before** stopping the live container via `pnpm deploy:build`, so
switchover downtime is ~3–5 s and a failed build never touches production.
A change to the `Dockerfile` or `scripts/deploy/` is rehearsed first with
`bash scripts/deploy/rehearse.sh --from-production`.

Production mounts `./db-data/` as a directory (with
`DB_PATH=/app/k-on-bot/db-data/database.sqlite`), so SQLite's `-wal` and `-shm`
sidecars persist on the host alongside `database.sqlite` across container
recreates. Still, never end the container with `docker kill` or `docker rm -f`:
letting `docker stop` reach the bot flushes in-flight work and checkpoints the
WAL cleanly via `closeDatabase()`. `pnpm deploy:check` says whether a stop
reaches the bot.

1. `pnpm verify`, then `git push origin master` (a commit that is not pushed
   does not ship).
2. `pnpm deploy:release` (preferred) runs the remaining steps in order while
   enforcing the switchover gate: it skips `pnpm verify` and `pnpm deploy:build`
   when the target tree and `k-on-bot:latest` already pass provenance, runs
   `pnpm deploy:check` (including the in-flight reply check) **immediately
   before** `docker compose up -d --no-build k-on-bot`, aborts without touching
   the live container if any reply is in flight, and resumes directly at the
   gate via `pnpm deploy:release --resume` once replies clear. Never check
   in-flight replies before `verify`/`build` and then switch unchecked.
   The underlying manual steps are:
   - `pnpm deploy:build`: exports a clean `git archive` of `origin/master`,
     builds `k-on-bot:latest` + `k-on-bot:<short>` while the live container
     keeps running, verifies `org.opencontainers.image.revision` and
     `dist/BUILD_COMMIT`, and tags the previously running image as
     `k-on-bot:rollback`.
   - `pnpm deploy:check`: must say READY right before switching (verifies
     `origin/master` passed `pnpm verify`, local `k-on-bot:latest` matches the
     target commit, no reply is in flight, and `docker stop` reaches the bot).
     Its `resumable replies` line counts interrupted replies that still offer
     "继续": their checkpoints live in memory, so recreating drops them and
     those replies fall back to "重试". It does not block the release.
   - `docker compose up -d --no-build k-on-bot`: recreates the container from
     the prebuilt image (also picks up `.env` and compose changes).
   - `pnpm deploy:check --wait`: confirms the container is `running`,
     `/api/health` reports `version` matching the target commit, and its
     `polling` field reaches `running` (`error` or `stopped` fails; a build
     that does not report `polling` gets a note instead).
6. After a live test in a chat, read what the model filed about its tools:
   `npx tsx scripts/prod-query.mts "SELECT id, kind, toolName, title FROM harness_issues WHERE status = 'open' ORDER BY id DESC LIMIT 10"`.

**5-second offline rollback** (if a release misbehaves):

```bash
docker tag k-on-bot:rollback k-on-bot:latest \
  && docker compose up -d --no-build k-on-bot \
  && pnpm deploy:check --wait
```

The test instance (`k-on-bot-test`, compose profile `test`) runs the working
tree of the main checkout with its own bot, `.env.test` and database; only one
session can use it at a time. A change to the `Dockerfile` or `scripts/deploy/`
is rehearsed with `bash scripts/deploy/rehearse.sh`, never on production.

## Easy to forget

- A new tool is also registered in the Mini App tool groups
  (`src/shared/contracts/chat/tool-groups.ts`), or the panel cannot show or
  override it.
- A new dependency in `webapp/` ships with the updated `pnpm-lock.yaml`.
- pnpm settings live in `pnpm-workspace.yaml` (overrides, `allowBuilds`), not
  in `package.json`. A new dependency that has an install script fails the
  install until it is listed under `allowBuilds`.
- On this host `pnpm install` reaches the registry directly:
  `NO_PROXY=registry.npmjs.org pnpm install`. Through the host's HTTP proxy
  it times out.
- pnpm refuses a version published less than a day ago. The exception is
  telegram-md-entities (`minimumReleaseAgeExclude`), the owner's own package.
- In a worktree, run a webapp script with `pnpm --dir webapp run <script>`:
  pnpm refuses `--filter` runs when `node_modules` is a link.
- One-off scripts live in `tmp/` (git-ignored) and are deleted after use.
