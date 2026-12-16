# Contributing

Thanks for your interest in contributing! This guide covers the workflow for both human contributors and AI coding agents.

## Quick Start

```bash
# 1. Fork this repo on GitHub, then clone your fork
git clone https://github.com/<your-username>/<repo-name>.git
cd <repo-name>

# 2. Install dependencies
npm install

# 3. Create a branch
git checkout -b your-branch-name

# 4. Make your changes, then verify everything passes
npm run lint:fix
npm run build
npm test
```

Development requires **Node.js 22+** (the test script passes a glob to `node --test`, supported from Node 21). `devEngines` in package.json enforces this at install time on npm 10.7+; older npm ignores the field, and the failure surfaces in `npm test` instead (the runner finds no test files). The published package itself runs on Node 20+.

## Submitting a Pull Request

1. **One PR per change.** Keep PRs focused — a bug fix, a new feature, or a refactor, not all three.
2. **Branch from `main`** (or `master` if that's the default branch).
3. **Run `npm run lint:fix`** before committing — the release gate (`release.sh`) runs the same lint and fails on formatting issues.
4. **Run `npm test`** and confirm all tests pass.
5. **Write a clear PR title and description** — explain *what* changed and *why*.
6. **All PRs require approval** from a maintainer before merging.

> **Note:** this repo intentionally runs no CI on pull requests (all workflows were removed; releases are gated locally by `release.sh`). Maintainers run `npm run lint && npm test` locally before merging any PR — including Dependabot PRs, which arrive with no automated checks.

## Development Workflow

| Command | What it does |
|---------|-------------|
| `npm install` | Install dependencies |
| `npm run build` | Compile TypeScript |
| `npm run dev` | Recompile on change (`tsc --watch`) |
| `npm test` | Run the test suite |
| `npm run lint` | Check for lint errors |
| `npm run lint:fix` | Auto-fix lint and formatting |

## Integration Tests

`src/integration.test.ts` exercises a handful of tool handlers against a **live Tailscale API** to catch shape drift that fetch mocks cannot. It is gated behind `RUN_INTEGRATION_TESTS=1` + live credentials, so `npm test` in normal development stays fully offline.

Run locally.

macOS / Linux / WSL / Git Bash (bash, zsh) — the inline `VAR=value cmd` prefix applies to that one command:

```bash
# read-only describes only
RUN_INTEGRATION_TESTS=1 TAILSCALE_API_KEY=tskey-api-... npm test

# plus the two key round-trips, which mint real credentials
RUN_INTEGRATION_TESTS=1 RUN_MUTATING_INTEGRATION_TESTS=1 TAILSCALE_API_KEY=tskey-api-... npm test
```

fish (no inline prefix; `env` does the same job):

```fish
# read-only describes only
env RUN_INTEGRATION_TESTS=1 TAILSCALE_API_KEY=tskey-api-... npm test

# plus the two key round-trips, which mint real credentials
env RUN_INTEGRATION_TESTS=1 RUN_MUTATING_INTEGRATION_TESTS=1 TAILSCALE_API_KEY=tskey-api-... npm test
```

Windows (PowerShell 5.1 and 7) — the variables are set for the session, so `Remove-Item` them when you are done:

```powershell
# read-only describes only
$env:RUN_INTEGRATION_TESTS = '1'; $env:TAILSCALE_API_KEY = 'tskey-api-...'
npm test

# plus the two key round-trips, which mint real credentials
$env:RUN_MUTATING_INTEGRATION_TESTS = '1'
npm test
```

Windows (cmd.exe):

```bat
set RUN_INTEGRATION_TESTS=1
set TAILSCALE_API_KEY=tskey-api-...
npm test
```

**The mutating cases need a second flag.** The `Integration: real Tailscale API (read-only)` describe issues GETs only (plus `/acl/preview`, which evaluates and applies nothing) and is safe to point at any tailnet, production included. The two `tailscale_create_key` round-trips mint a real OAuth client and a real federated identity in the target tailnet (`POST /tailnet/{tailnet}/keys`) and delete them again in a `finally` -- they need `RUN_MUTATING_INTEGRATION_TESTS=1` on top of the base flag, so asking for shape-drift coverage no longer mints credentials as a side effect. If the process dies between create and delete, or the delete call fails, a live credential is left behind, so **run those against a dedicated test tailnet, not production.**

To run one describe, build first and pass the pattern to `node` directly, with the flag **before** `--test` -- `npm test -- --test-name-pattern=...` puts it after the file glob, where node ignores it:

macOS / Linux / WSL / Git Bash (bash, zsh):

```bash
npm run build && RUN_INTEGRATION_TESTS=1 node --test-name-pattern="read-only" --test dist/integration.test.js
```

fish:

```fish
npm run build; and env RUN_INTEGRATION_TESTS=1 node --test-name-pattern="read-only" --test dist/integration.test.js
```

Windows (PowerShell 5.1 and 7) — `;` rather than `&&`, which 5.1 rejects at parse time, so nothing in the line runs:

```powershell
$env:RUN_INTEGRATION_TESTS = '1'
npm run build; node --test-name-pattern="read-only" --test dist/integration.test.js
```

The read-only describes need a populated tailnet: at least one device, at least one key, and at least one configuration audit entry in the last 29 days (the element-shape assertions, and the audit-log event filter, fail rather than pass silently on an empty one). `RUN_INTEGRATION_TESTS=1` set without credentials fails with the names of the unset variables instead of skipping green, and `RUN_MUTATING_INTEGRATION_TESTS=1` set without the base flag does the same rather than running nothing. There is no CI workflow that runs the suite on a schedule today; run it manually when you need API-drift coverage.

## Live shape probes

`scripts/live-probe.mjs` is contributor tooling, not part of the published
package. It answers questions the OpenAPI spec cannot: what the API actually
*does* with a request shape this server sends. A 200 does not prove a write took
effect, and a 400 does not say which part was wrong, so each probe sends the
shape the shipped tool emits and the shape the spec documents, against the same
target in the same run, with a GET before and after, and records both.

**Nothing here has been run against a live tailnet. `fixtures/live/` is empty on
purpose, and no changelog entry may claim otherwise until a fixture exists.**

### Dry run is the default

```bash
node scripts/live-probe.mjs list          # every probe, and the ones deliberately not implemented
node scripts/live-probe.mjs run --all     # prints every request that WOULD be sent, and exits
```

`run` without `--execute` makes no network call at all. Read the printed list
first -- that is what it is for. `--all` is for that review listing only:
`run --all --execute` is refused (`all-execute`), so name the probes your
target can take.

### Two targets, because one cannot host every probe

* **Target A**, an API-only tailnet created through the org tailnets API by
  `node scripts/live-probe.mjs provision`, reached with the OAuth client that
  call returns. Hosts the DNS, services, webhooks, keys, OAuth-app and C7
  probes.
* **Target B**, a throwaway *human* tailnet with a user-owned API key. The
  invite probes (`P2`, `P3`) and the auth-key arm of `P8` can only run here:
  those endpoints refuse an OAuth-minted token because an invite needs an
  inviting user, and an API-only tailnet has no human users. The harness
  refuses to run them anywhere else rather than leaving you to interpret a 403.
  Target B is never provisioned by the harness, so it is always treated as a
  real tailnet: `P2`/`P3` run only with `--allow-real-reversible=<probeId>`,
  and `preflight` against it is advisory.

Do **not** reach target A by setting `TAILSCALE_OAUTH_TAILNET`. Whether
`?tailnet=` on the token exchange is honoured is itself one of the open
questions (`P9`); if it is silently ignored, the minted token addresses the
*creating* tailnet. The harness refuses to start with that variable set.

### How it refuses

The harness reads `TS_PROBE_*` variables only, and deletes every `TAILSCALE_*`
name from its own environment at startup -- `getAuthConfig` prefers an ambient
`TAILSCALE_API_KEY` over the OAuth pair, and `getTailnet` defaults the tailnet
to `-`, so without the strip every request would carry your real key and address
your real tailnet. On top of that:

| | |
|---|---|
| Credential isolation | Refuses any probe credential — target, mint or provision — whose SHA-256 equals the ambient key's. |
| Explicit target | `-` is refused, and `TS_PROBE_FORBIDDEN_TAILNETS` (the real tailnet's id **and** name) is mandatory and non-empty. |
| Provenance | An unsafe probe runs only against a tailnet this harness provisioned, under 7 days old, named `yaw-probe-*` — re-checked on the **run** path, not only where the record is written. |
| Server-attested emptiness | `preflight` refuses a target with an unexpected user, a non-`yaw-probe-` device, or DNS the harness did not seed. The attestation goes stale after an hour: a device can join between a preflight and a run, and nothing else looks. |
| Typed confirmation | `teardown` needs `--destroy-tailnet=<id>`, and an `unsafe-needs-disposable-tailnet` probe on `run --execute` needs `--confirm-tailnet=<id>`, each matching byte for byte. |
| Egress guard | Inside the fetch wrapper, so a blocked request never leaves the process: one origin, one tailnet id, `/tailnet/-/` refused outright, a per-probe method and path allowlist, and the `Authorization` credential bound to the arm's declared target. |
| GET-only on a real tailnet | A `safe-read-only` probe pointed at a target this harness did not provision needs `--allow-real-readonly`, **and** its egress drops to GET. A non-GET step is skipped with the reason printed, whatever the plan declares. |
| Dry run | `--execute` has to be typed, with two dashes. A single-dash `-execute` is a usage error, not a flag. |
| CLI only | `--execute` is refused through `main(argv, { env })`. The strip applies to the object it is handed and `api.ts` reads `process.env`, so an injected environment would leave your real key exactly where `getAuthConfig` looks. The injected entry point is for dry runs and tests. |

`P11` (S3 log-stream external id) is **not implemented**, deliberately: the PUT
replaces any existing configuration-log stream and the old destination's token
cannot be read back, so there is no restore. `node scripts/live-probe.mjs list`
prints the reason and what to ship instead.

### Pinned build

`--execute` requires `TS_PROBE_PINNED_DIST` pointing at a `dist/` built from
the **current release** **outside this working tree**, and refuses a path inside
it. The working tree's `dist/` contains the fixes these probes exist to gate, so
a "current shape" arm taken from it would record the *fixed* request and prove
nothing.

**The baseline is the current release, resolved at run time.** The harness
asks git for the newest stable `vX.Y.Z` tag reachable from `HEAD` (`git tag
--merged HEAD --sort=-v:refname`, rc and other pre-release tags skipped -- the
same tag set `release.sh` reads for the previous release, in both
`changelog_prev_tag` and step 6's release-notes range) and refuses a
build whose `package.json` version is anything else. A CURRENT arm is meant to
show what users of the shipped package get today, so the baseline has to move
when a release ships. It used to be a version written into the harness
(`v0.20.2`), and it stayed there while later releases shipped, so every CURRENT
arm would have recorded a build nobody was running any more. Reading it from
the tags means a release moves the baseline with no edit here.

* **If the tag cannot be resolved**, the harness refuses
  (`current-release-unresolved`) rather than falling back to an older build: a
  shallow clone carries no tags (`git fetch --tags`), and git missing from
  `PATH` or a checkout it cannot read gives no answer at all.
* **To pin a different build on purpose** -- re-running an old fixture's
  baseline, say -- set `TS_PROBE_PINNED_VERSION` to that version (`0.21.2` and
  `v0.21.2` both work) and build that tag instead. Git is not consulted then.
* The dry run (`run` without `--execute`) prints the version it will demand on
  its `pinned build (vX.Y.Z)` line, and every fixture records it as
  `provenance.pinnedBuildVersion`.
* **When the baseline moves, re-check the guard's premises.** The egress guard
  and the env strip rely on four facts about the pinned build's `src/api.ts`,
  listed in the header of `scripts/lib/probe-guard.mjs`: an ambient
  `TAILSCALE_API_KEY` wins over OAuth, `getTailnet` falls back to `-`, the
  OAuth token cache is module-global, and every request goes through the
  global `fetch`. They were verified at `v0.20.2` and `v0.23.4`; nothing checks
  them automatically. Before the first `--execute` against a new release, read
  them in `git show vX.Y.Z:src/api.ts` and update that header. A release that
  moved requests off the global `fetch` would bypass the fetch-layer guard
  without any refusal firing.

Print the tag to build with `git describe --tags --abbrev=0 --match "v[0-9]*"
--exclude "*-*"` -- the nearest stable tag, which on `main`'s linear history is
the same one -- or read it off the dry run. The examples below take it from
`git describe`.

The value must be an **absolute path in the form the Node you run understands**.
The guard canonicalizes both sides before comparing, so a symlinked or
junctioned worktree cannot slip past the inside-the-repo check -- but it cannot
translate a path from another operating system's spelling. Pick your shell:

**macOS / Linux / WSL (bash, zsh):**

```bash
tag=$(git describe --tags --abbrev=0 --match "v[0-9]*" --exclude "*-*")
git worktree add "../tailscale-mcp-$tag" "$tag"
(cd "../tailscale-mcp-$tag" && npm ci && npm run build)
export TS_PROBE_PINNED_DIST="$(cd "../tailscale-mcp-$tag/dist" && pwd -P)"
```

`pwd -P` rather than `pwd`: the logical path keeps whatever symlink you walked
through, which makes a refusal message harder to read back.

**Git Bash / MSYS2 on Windows:**

```bash
tag=$(git describe --tags --abbrev=0 --match "v[0-9]*" --exclude "*-*")
git worktree add "../tailscale-mcp-$tag" "$tag"
(cd "../tailscale-mcp-$tag" && npm ci && npm run build)
export TS_PROBE_PINNED_DIST="$(cd "../tailscale-mcp-$tag/dist" && pwd -W)"
```

`pwd -W` (or `cygpath -w "$(pwd)"`), **not** plain `pwd`. Git Bash prints
`/c/Users/...`, which is an MSYS path, not a Windows one -- the `node.exe` this
repo runs resolves it to `C:\c\Users\...` and cannot open it. The harness
refuses a `/c/...` value by name rather than leaving you to read a path that
looks almost right.

**fish:**

```fish
set tag (git describe --tags --abbrev=0 --match "v[0-9]*" --exclude "*-*")
git worktree add ../tailscale-mcp-$tag $tag
pushd ../tailscale-mcp-$tag; npm ci; and npm run build; popd
set -x TS_PROBE_PINNED_DIST (path resolve ../tailscale-mcp-$tag/dist)
```

**Windows PowerShell 5.1 and PowerShell 7:**

```powershell
$tag = git describe --tags --abbrev=0 --match "v[0-9]*" --exclude "*-*"
git worktree add "../tailscale-mcp-$tag" $tag
Push-Location "../tailscale-mcp-$tag"; npm ci; npm run build; Pop-Location
$env:TS_PROBE_PINNED_DIST = (Resolve-Path "../tailscale-mcp-$tag/dist").Path
```

`;` rather than `&&` -- `&&` is a parse error in Windows PowerShell 5.1 -- and
`Push-Location`/`Pop-Location` rather than parentheses, which do not scope the
current directory in PowerShell.

**cmd.exe:**

```bat
for /f %t in ('git describe --tags --abbrev=0 --match "v[0-9]*" --exclude "*-*"') do set TAG=%t
git worktree add ..\tailscale-mcp-%TAG% %TAG%
pushd ..\tailscale-mcp-%TAG% && npm ci && npm run build && popd
set TS_PROBE_PINNED_DIST=%CD%\..\tailscale-mcp-%TAG%\dist
```

No quotes around a `set` assignment in cmd.exe -- they become part of the value.
`%t` is the interactive spelling; in a `.bat` file it is `%%t`.

### State and cleanup

The state file -- provisioning provenance, the target's OAuth client secret and
the cleanup journal -- lives **outside the repo** (`%LOCALAPPDATA%` /
`$XDG_STATE_HOME`), because `0600` is a no-op on Windows. A breadcrumb is
journalled before each create is sent and the undo as soon as its response is
in, so `node scripts/live-probe.mjs cleanup` can replay it after a crash; a
breadcrumb with no undo after it (a create in flight when the process died) is
listed for a hand sweep and closed with `cleanup --ack-manual`. A breadcrumb from
an older harness version, which also left one for a skipped step, is listed
separately and does not make `cleanup --execute` exit 1. Run `cleanup`
and then `scrub-check` before committing any fixture; `scrub-check` compares the
fixtures against the literal credentials in your shell, which the committed test
cannot do.

The location follows the **shell you run from**, not the checkout: a WSL Ubuntu
shell lands on `$XDG_STATE_HOME`, while PowerShell, cmd.exe and Git Bash all run
a native Windows `node.exe` and land on `%LOCALAPPDATA%`. Run `provision`,
`run`, `cleanup` and `teardown` from the same shell family, or pass the same
`--state-dir=<path>` to every one of them. A `cleanup` against the wrong state
file finds an empty journal and reports nothing to undo while the disposable
tailnet and its OAuth client stay alive.

On a filesystem that does not carry Unix permissions -- a `/mnt/c` path under
WSL, a network share, a FAT stick -- `0600` cannot be applied and the harness
prints a warning naming the mode it actually got. The file holds an OAuth client
secret; keep `TS_PROBE_STATE_DIR` on a native filesystem.

## Code Style

- TypeScript, strict mode
- Formatting and linting are enforced by the project's linter — run `lint:fix` and let the tooling handle it
- No unnecessary abstractions — keep code simple and direct
- Add tests for new functionality

## For AI Coding Agents

If you're an AI agent (Claude Code, Copilot, Cursor, etc.) submitting a PR:

1. **Fork the repo** and work on a branch — changes reach the default branch through a pull request. The only direct pushes to `main` are a maintainer's: `release.sh` pushes the version-bump commit and tag there.
2. **Always run `npm run lint:fix && npm run build && npm test`** before committing. Do not skip this. (Windows PowerShell 5.1 has no `&&` — run the three as separate lines there, stopping at the first failure, or use PowerShell 7.)
3. **Do not add unrelated changes** — no drive-by refactors, no extra comments, no unrelated formatting fixes.
4. **PR description must explain the change clearly** — what problem does it solve, how does it work, how was it tested.
5. **One logical change per PR.** If you're fixing a bug and adding a feature, that's two PRs.

## Reporting Issues

Open an issue on GitHub. Include:
- What you expected to happen
- What actually happened
- Steps to reproduce
- Environment details (OS, Node version, etc.)

## Dependency Notes

The `overrides` block in `package.json` raises the floor of six *transitive* dependencies to patched versions: `hono`, `@hono/node-server`, `fast-uri`, `ip-address`, `qs` and `cross-spawn`. None is a direct dependency of this project; all arrive through `@modelcontextprotocol/sdk` and its dependency tree. Each override exists to clear a Dependabot alert or `npm audit` advisory without forking the SDK, and the `### Security` entries in [CHANGELOG.md](CHANGELOG.md) name the advisory behind each floor and when it moved. An override can go once the package that pulls it in requires the patched version on its own: check with `npm ls <name>` and `npm audit` after removing it, rather than from the ranges quoted here, which go stale.

## Releasing

Maintainers release with `./release.sh <version>` from an up-to-date `main`. It lints, tests, bumps, tags and pushes, then publishes npm, the GitHub release and (step 7) the Official MCP Registry entry. If a run fails partway, re-run it with the same version: every step is idempotent, and a resume whose tag is already on origin at HEAD pushes nothing, so `origin/main` having moved on since is fine (it only has to contain the release commit -- do not pull before resuming).

**MCP Registry credential.** Set `MCP_REGISTRY_TOKEN` to a GitHub **classic personal access token** (`ghp_`) with the `read:org` scope, owned by a YawLabs org Owner. Pre-flight checks it before step 1 (and step 7 checks it again), so a missing or wrong-kind token stops the run before anything ships. Publishing `io.github.YawLabs/*` needs `mcp-publisher login github --token <classic PAT with the read:org scope>`; nothing else works (the registry tightened GitHub token validation on 2026-12-06, GHSA-gffq-g4jm-4rph):

- `gh auth token` is a `gho_` OAuth token after a browser `gh auth login`, which the registry refuses with 401 "This type of token is not accepted" -- so there is no `gh` fallback.
- The interactive `mcp-publisher login github` (device flow) cannot read organization roles; its session can publish only `io.github.<user>/*`, and the org namespace gets a 403.
- A fine-grained `github_pat_` token is refused by pre-flight too: it cannot be relied on to read org roles.

**mcp-publisher** is pinned (`MCP_PUBLISHER_VERSION` in `release.sh`, with the SHA-256 of each platform's tarball from upstream's `registry_<v>_checksums.txt`). It is cached at `~/.local/bin/mcp-publisher-v<version>-<os>_<arch>` with a `.sha256` sidecar recording the verified tarball hash and the binary's own hash; a cached binary without a matching sidecar is replaced by a fresh, verified download. On Windows the arch comes from `PROCESSOR_ARCHITEW6432` / `PROCESSOR_ARCHITECTURE` / `PROCESSOR_IDENTIFIER`, since x64 Git Bash on an ARM64 machine reports `x86_64`. `MCP_PUBLISHER=<path>` uses your own binary instead (no download or hash check; a version mismatch only warns).

## Standalone binaries (Scoop / Homebrew)

`release.sh` publishes npm, the GitHub release and the MCP Registry entry only. The standalone binaries and the Scoop/Homebrew manifests are a separate, manual maintainer step, run after the release exists:

1. Per target, build and stage: `npm run build:binary:oam` (set `TAILSCALE_MCP_BINARY_TARGET=<platform>-<arch>` for a cross-build), then `node scripts/stage-release-asset.mjs` with the same target. That writes `dist-release/<cmd>-<platform>-<arch>[.exe]` and its `.sha256` sidecar. The manifests need `win32-x64`, `win32-arm64`, `darwin-arm64`, `darwin-x64` and `linux-x64`; any other target is refused unless it is the build host's own. A native build is run with `--version` and refused unless it reports `package.json`'s version (a cross-build cannot be run, so rebuild those deliberately). `dist-release/.staged-version` records the version staged there: the first stage for a new version clears everything left from an earlier one, and later targets for the same version accumulate.
2. Attach every asset and sidecar to the release: `gh release upload v<version> dist-release/*` (the glob skips the `.staged-version` dotfile). Check `ls dist-release` first: it should hold exactly the five targets above, each with its sidecar.
3. `node scripts/update-manifests.mjs --version <version> [--push]` reads the sidecars back from the release and rewrites `bucket/tailscale-mcp.json` in the scoop-yaw checkout and `Formula/tailscale-mcp.rb` in the homebrew-yaw checkout. They default to `~/yaw/scoop-yaw` and `~/yaw/homebrew-yaw`; override with `--scoop-dir` / `--homebrew-dir` or `YAW_SCOOP_DIR` / `YAW_HOMEBREW_DIR`. Without `--push` it writes the files and prints the git commands; with it, it pulls, commits and pushes both over the `~/.ssh/gh_woods` key.

## License

By contributing, you agree that your contributions will be licensed under the same license as this project.
