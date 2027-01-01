# Changelog

All notable changes to `@yawlabs/tailscale-mcp` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Note:** this file starts at the entry below. Releases before it were shipped
> without changelog entries -- see the
> [tag list](https://github.com/YawLabs/tailscale-mcp/tags) and the GitHub release notes
> for those versions.
>
> This file is written for humans, and `release.sh` reads it too: when it cuts
> a release it promotes `## [Unreleased]` to the version heading (or, when
> `[Unreleased]` is empty, writes the version's section from the commit subjects
> since the previous tag) and uses that section as the GitHub release body. So
> write new entries under `[Unreleased]`; what lands there is what the release
> page shows. Through 0.20.0 the release body came from
> `git log --oneline <prev-tag>..<tag>` and this file was never read for it --
> an earlier version of this note had claimed otherwise, which is why the 0.16.0
> entry was backfilled on the theory that its absence had degraded that
> release's notes.

## [Unreleased]

### Fixed
- **Release tooling only: `release.sh` checks `server.json` against the MCP Registry's schema field limits
  before the version bump** (step 3, before `npm version` dirties the tree and long before the tag
  and publish). The registry validates these at the publish step (step 7), after the irreversible npm
  publish in step 5: a violation left the version live on npm with no registry entry until a re-run,
  which is what postgres-mcp v0.18.0 hit (a 140-code-point description, refused with HTTP 422
  "expected length <= 100"). The check covers the description (1-100 code points) and optional title
  (1-100), the name length and namespace pattern, `name` matching `package.json`'s `mcpName`,
  `registryType` npm, the npm identifier and the stdio transport. `src/release-metadata.test.ts` asserts the same fields on
  every `npm test`.

## [0.30.0] -- 2026-12-31

### Added
- `tailscale_find_devices` (devices group, 17 -> 18): one read-only call over the tailnet device list with client-side predicates the API cannot express — `query` (name/hostname/address substring), `os`, `tag`, `authorized`, `staleDays` (a device connected now is never stale; a never-seen device counts as stale), `expiringWithinDays` (skips `keyExpiryDisabled`, includes past-due expiries), `keyExpiryDisabled` — plus `select` projection and a `limit` (default 100, max 500) with `totalDevices`/`matched`/`truncated` reporting.
- `tailscale_apply_acl` (acl group, 5 -> 6): the guarded ACL path in one call — strips the get-ACL ETag footer, validates the policy, runs the same access diff as `tailscale_diff_acl_access`, and refuses the write if anyone would lose access or the comparison could not cover everyone (failed previews, cap, 60s budget, auth stop) unless `allowAccessLoss: true` or `skipAccessCheck: true`. Added to `FORCED_APPROVAL_TOOLS`.
- `tailscale_update_oauth_app` (keys group, 9 -> 10): read-merge-PUT for an OAuth App's `name`, `description`, `redirectUris`, `scopes` and `allowedNodeAttributes`; refuses when the read is unusable so a sparse PUT cannot clear the app's config. Added to `FORCED_APPROVAL_TOOLS`.
- Two opt-in local-CLI diagnostics (local-cli 12 -> 14): `tailscale_local_serve_status` (`tailscale serve status --json`) and `tailscale_local_funnel_status` (`tailscale funnel status --json`); `{}` is the valid "nothing configured" answer.
- `dryRun: true` on `tailscale_delete_device`, `tailscale_deauthorize_device`, `tailscale_set_devices_authorized`, `tailscale_batch_update_posture_attributes`, `tailscale_delete_key`, `tailscale_delete_oauth_app`, `tailscale_delete_user`, `tailscale_suspend_user`, `tailscale_delete_tailnet` and `tailscale_set_dns_configuration`: runs the same local checks (identifier validation, confirm fields, `custom:`/RFC3339 validation) and returns the plan with `dryRun: true` without sending a write.
- `merge: true` on `tailscale_set_dns_configuration`: reads `/dns/configuration` and overlays the supplied fields (preferences deep-merged, collections replaced wholesale); fails closed when the read returns no usable configuration.
- `add`/`remove` on `tailscale_set_device_routes` and `tailscale_set_device_tags`: read the current enabled routes / tags and POST the merged list; refuse when the read has no usable array so a merge cannot wipe the existing set. The replace-all `routes`/`tags` modes are unchanged.
- `query` and `select` on `tailscale_list_devices`; `keyType`, `includeInvalid` and `expiringWithinDays` client-side filters on `tailscale_list_keys`; `maxEntries`, `summary` and (flow logs) `nodeId` on the two log reads; `details: true` on `tailscale_get_acl` for the API's lint/details mode (unverified against a live tailnet; falls back to the raw policy when the API ignores it).
- `tailscale_tool_groups` now lists the served tool names (`toolNames`) and any withheld names (`withheldToolNames`) per group, so "what can I do with DNS?" is one call.
- MCP: server `instructions` in the `initialize` response, and one prompt, `tailnet_health_check` (read-only workflow over stale/expiring devices, expiring keys, and recent audit changes).
- `tailscale_status` and the `tailscale://tailnet/status` resource now report an `auth` block (mode `apiKey` / `oauth` / `none`, plus `oauthScopes` / `oauthTailnet` when set).

### Changed
- `tailscale_update_webhook` reads the webhook back after the PATCH and reports per field whether `endpointUrl` and `subscriptions` were `applied` or `ignored`; the always-on default subscriptions (`test`, `webhookUpdated`, `webhookDeleted`) are ignored when comparing; an unusable read-back reports `applied: null` with a `verification` note.
- `TAILSCALE_REQUIRE_APPROVAL=1` now forces confirmation for 21 tools (up from 19): `tailscale_apply_acl` (the same write `tailscale_update_acl` gates, with an optional bypassable guard) and `tailscale_update_oauth_app` (can widen an OAuth app's scopes).
- `destructiveHint: true` is now declared on 39 tools (up from 37): `tailscale_apply_acl`, `tailscale_update_oauth_app`. Admin-API tools 98 -> 101 (115 with `TAILSCALE_LOCAL_CLI=1`).
- Better diagnostics: a final HTTP 429 now says how many attempts were made and points at `TAILSCALE_MAX_CONCURRENT`; a 404 names the tailnet the request was addressed to and notes that Tailscale also answers 404 when the credential cannot see the resource; an auth key (`tskey-auth-...`) in `TAILSCALE_API_KEY` is refused up front with the right console link; startup prints an `auth not configured` line (with the specific problem) when credentials are missing or malformed, and warns when `TAILSCALE_LOCAL_CLI=1` is combined with a profile/tools filter that drops the `local-cli` group.

### Fixed
- Read-merge writes now fail closed on an empty or unrecognised read instead of merging against `{}`: `tailscale_set_dns_configuration` (`merge`), `tailscale_set_device_routes`/`tailscale_set_device_tags` (`add`/`remove`) and `tailscale_update_oauth_app` no longer risk a sparse or empty-list write wiping existing configuration.
- `tailscale_apply_acl` refuses to write when the access comparison could not cover everyone (failed previews or truncation), not only when a compared user is known to lose access.
- Log `summary` counts use a null-prototype map, so a nodeId or event name like `constructor`/`__proto__` cannot corrupt the counts; the audit summary composes the event name from `target.type` / `action` / `target.property` when the entry carries no `eventType`/`event`, and reads more timestamp field names as fallbacks.
- `tailscale_find_devices` / `tailscale_list_devices` skip non-object device rows instead of throwing, count an empty/whitespace `lastSeen` as never-seen, and report `unmatchedSelectFields` when `select` names fields no row carried.


## [0.29.3] -- 2026-12-23

### Changed
- The oam floor is now 0.29.0, the latest oam release: the `tailscale-mcp` command no longer runs the server on an older oam (it hands off to a newer oam or to Node; `TAILSCALE_MCP_RUNTIME=oam` exits naming the floor). Verified on the installed oam 0.29.0 (`oam --version` -> "oam 0.29.0"): full MCP handshake with 99 tools (`tailscale_tool_groups` plus the 98 admin-API tools), the same tool count from the shipped bundle (`dist/index.js`) and through the launcher (`bin/tailscale-mcp.mjs`), and `oam check` clean. 0.29.0 changes no runtime behavior this server touches: the v0.28.0..v0.29.0 diff is conformance-harness only (`xtask/` -- the #546 watchdog-probe distinction and two HTTP/2 GOAWAY cases), with every `crates/` runtime file byte-identical between the tags (measured on the local oam checkout), so no code change is needed and 0.28.0's re-measured notes hold unchanged.
- The Yaw MCP floor is now 1.2.13 (`YAW_MCP_MIN` and the README claim; the `@yawlabs/mcp-compliance` reference stays `0.21.5`, which 1.2.13 still pins exactly). 1.2.13's changes are the gateway's own oam floor moving to 0.29.0 plus re-measured 0.29.0 notes: nothing server-side changes and no code change is needed here.
- TypeScript is already `^7.1.2` (7.1.2 installed, npm latest), the floor this change was verified against: `tsc --noEmit` clean and the full suite passing (2360 tests, 0 failures, 1 skipped).

## [0.29.2] -- 2026-12-21

### Changed
- The oam floor is now 0.28.0, the latest oam release: the `tailscale-mcp` command no longer runs the server on an older oam (it hands off to a newer oam or to Node; `TAILSCALE_MCP_RUNTIME=oam` exits naming the floor). Verified on the installed oam 0.28.0: full MCP handshake with 99 tools (`tailscale_tool_groups` plus the 98 admin-API tools), the same tool count from the shipped bundle (`dist/index.js`) and through the launcher (`bin/tailscale-mcp.mjs`), and `oam check` clean. 0.28.0 is a runtime and package-manager release and none of its changes touch this server's surfaces: `process.execArgv` includes the eval flag and source token, `process._eval` carries the eval source, `fork()` strips the inherited eval pair, `Hash#update` on a detached or out-of-bounds view hashes empty, `child_process` reads `windowsVerbatimArguments` once, writing `fs.open`/`openSync` drops resolver layout memos, the code-cache sweep keeps the newest-written blob even over the cap and removes the cap-evicted `.seedrej` tombstone, the HTTP pool's idle reaper checks live origins in O(1) (HashSet instead of a Vec scan per proven origin), `oam update` skips missing optional peers, `oam install` skips and prunes extraneous lockfile entries, `OAM_TRUST_FILE` naming a missing file reports `OAM-PKG0007`, and `OAM_STRICT_SCRIPTS` no longer fails a completed `oam remove`; the hostable node-flag tables are byte-identical to 0.27.0. The proven-origin `FRESH_GATE` rework landed in 0.27.0, not 0.28.0.
- The Yaw MCP floor is now 1.2.12 (`YAW_MCP_MIN` and the README claim; the `@yawlabs/mcp-compliance` reference stays `0.21.5`, which 1.2.12 still pins exactly). 1.2.12's changes are `yaw-mcp logs --follow` rotation-gap fix and its own oam floor move to 0.28.0: nothing server-side changes and no code change is needed here.
- TypeScript is already `^7.1.2` (7.1.2 installed), the floor this change was verified against: `tsc --noEmit` clean and the full suite passing (2360 tests, 0 failures, 1 skipped).

## [0.29.1] -- 2026-12-21

### Changed
- The oam floor is now 0.27.0, the latest oam release: the `tailscale-mcp` command no longer runs the server on an older oam (it hands off to a newer oam or to Node; `TAILSCALE_MCP_RUNTIME=oam` exits naming the floor). Verified on the installed oam 0.27.0 (aarch64-pc-windows-msvc): full MCP handshake from the shipped bundle and through the launcher, the same tool count as on Node, and `oam check` leaving the working directory clean. 0.27.0's changes sit outside this server's path: per-invocation lifecycle-script trust for `oam install`, new hostable node flags (`--enable-source-maps`, `--process-timeout`, `--pending-deprecation`), `process.execArgv` in argv order, `child.unref()`/`ref()`, POSIX `detached` setsid, `windowsVerbatimArguments` on non-shell Windows spawns, a capped bytecode cache, and cheaper `Hash#update` / `new URL()` / resolver lookups; `oam run`, `oam compile`, `oam check` and the `--permission` flag tables are unchanged.
- The Yaw MCP floor is now 1.2.11 (`YAW_MCP_MIN` and the README claim; the `@yawlabs/mcp-compliance` reference stays `0.21.5`, which 1.2.11 still pins exactly). 1.2.11's changes are the gateway's own oam launch surface (its oam floor to 0.27.0, `--pending-deprecation` / `--process-timeout` hostable flags, the Windows `npx` rewrite gated on the host oam version): nothing server-side changes. Tool annotations (`readOnlyHint` / `destructiveHint`) as recorded at 1.2.10.
- TypeScript 7.1.2 (devDependency `^7.0.2` -> `^7.1.2`): `tsc --noEmit` clean and the full suite passes unchanged.

## [0.29.0] -- 2026-12-16

### Changed
- The oam floor is now 0.25.0, the latest oam release: the `tailscale-mcp` command no longer runs the server on an older oam (it hands off to a newer oam or to Node). Verified on oam 0.25.0: full MCP handshake from the shipped bundle and through the launcher, 98 admin-API tools plus `tailscale_tool_groups`, 4 resources, clean stdout. 0.25.0 is a package-manager release (`oam add`/`install`/`update`/`remove`, `.npmrc`, the registry client) plus the `oam_explain` catalogue; `oam run`, `oam compile`, `oam check` and the node-flag tables are unchanged from 0.24.0.
- The Yaw MCP floor is now 1.2.10 (`YAW_MCP_MIN` and the README claim; the `@yawlabs/mcp-compliance` reference range is `0.21.5`, which 1.2.10 pins). Since 1.1.18, yaw-mcp's new `readOnly: true` policy refuses any tool whose `readOnlyHint` is not exactly `true` (fail-closed on a missing hint), `confirmDestructive: true` prompts on tools annotated `destructiveHint: true`, tool-surface pinning warns when the served tool set changes, and `mcp_connect_exec` v2 adds `$ref`/`pick`/`forEach`/`parallel`/`dryRun`. Every write tool here carries `readOnlyHint: false` (so a `readOnly: true` policy withholds all of them) and the 37 `destructiveHint: true` tools now prompt under `confirmDestructive`; `mcp-compliance` 0.21.5 grades an empty `text: ""` content field as content and its refreshed 2026-07-28 schema changes descriptions only, so no change was needed here.
- `TAILSCALE_REQUIRE_APPROVAL=1` now forces confirmation for 19 tools (up from 11), adding `tailscale_create_key`, `tailscale_create_oauth_app`, `tailscale_create_org_tailnet`, `tailscale_create_webhook`, `tailscale_set_contacts`, `tailscale_update_key`, `tailscale_update_tailnet_settings` and `tailscale_update_user_role` — each mints a secret that cannot be retrieved again or grants standing privilege the caller cannot undo.
- `destructiveHint: true` is now declared on 9 more tools (37 total), including `tailscale_set_service_device_approval` (which takes a service offline for that device); `tailscale_update_tailnet_settings` and `tailscale_set_contacts` are classified destructive too.
- `tailscale_update_service` now reads the current service and merges the provided fields before the PUT, so it no longer clears ports, tags or comment when you pass only some; a 404 on that read (the service does not exist yet) proceeds to the create-or-update PUT instead of failing the call, and a failed read for any other status still aborts without writing.
- `tailscale_status` reports `connected: true` only when both the devices and settings requests succeed.
- A cancelled MCP tool call now stops retrying and aborts the in-flight HTTP request and any local-CLI child promptly instead of finishing the work in the background.
- A tool call that fails with an empty error body now reports `HTTP <status>` instead of "Unknown error".
- A local-CLI call that times out waiting for a concurrency slot has its own failure kind (`queue-timeout`) and no longer carries the slow-status retry hint.
- `tailscale_tool_groups` can explain itself (`toolName: "tailscale_tool_groups"` reports available) instead of claiming the catalog tool does not exist.
- The `tailscale://tailnet/dns` resource now reads the unified `/dns/configuration` endpoint in one request instead of four per-setting reads.
- The duplicated concurrency-slot queue in the API client and the local-CLI runner is now one shared semaphore, with the same limits (unlimited by default; 4 for local CLI spawns).

### Fixed
- The `tailscale_tool_groups` remedy for the opt-in local-CLI group now names a missing `tailscale` binary on this machine instead of only suggesting `TAILSCALE_LOCAL_CLI=1`.

### Security
- A typo'd `TAILSCALE_PROFILE` or an all-unknown `TAILSCALE_TOOLS` now withholds every write tool (reads still load) instead of silently serving the full admin surface until the typo is corrected; a typo'd `TAILSCALE_PROFILE` overridden by a valid `TAILSCALE_TOOLS` does not withhold writes, since the profile never filtered anything.
- The local-CLI child process no longer inherits any `TAILSCALE_*` environment variable, so admin credentials (`TAILSCALE_API_KEY`, `TAILSCALE_OAUTH_CLIENT_SECRET`) no longer reach the `tailscale` diagnostic subprocess.
- The `deploy-acl` CLI subcommand now honors `TAILSCALE_READONLY`, `TAILSCALE_WRITE_GROUPS` and the `TAILSCALE_PROFILE` / `TAILSCALE_TOOLS` load filters (refusing to deploy unless the `acl` group is granted, loaded, and the load filter resolved), matching the filtered server.
- `TAILSCALE_TAILNET` is now URL-encoded as a single path segment, so a custom tailnet name containing URL-significant characters (`/`, `..`, `?`, `#`) can no longer retarget or truncate requests.
- OAuth token endpoint error bodies are capped at 200 characters in the error message, so a large proxy or gateway error page is no longer echoed in full.

## [0.28.0] -- 2026-12-14

### Added
- `tailscale_create_service` creates a Tailscale Service (`PUT /vip-services/{name}`). The existing service tools now use the `/vip-services` path the Go client and Terraform provider use, and ports are `"tcp:<port>"` strings (tcp only) instead of `{protocol, port}` objects; `tailscale_update_service` accepts `comment` and drops the phantom `autoApproveHosts` field.
- `tailscale_set_log_stream_config` accepts `destinationType: "gcs"` (Google Cloud Storage: `gcsBucket`, `gcsCredentials`, optional `gcsKeyPrefix` / `gcsScopes`).
- Six more opt-in local-CLI tools: `tailscale_local_whois`, `tailscale_local_ip`, `tailscale_dns_status`, `tailscale_dns_query`, `tailscale_lock_status`, `tailscale_lock_log` (all read-only; local-cli goes from 6 to 12 tools).
- `TAILSCALE_OAUTH_SCOPES` sends a `scope` request on the OAuth token exchange: space- or comma-separated scopes, per Tailscale's OAuth-client docs. Unset sends no `scope` and keeps the client's full grant. What the minted token is granted has not been verified live (probe P15). Granted in the sandbox allow-list.

### Changed
- The oam floor is now 0.24.0, the latest oam release: the `tailscale-mcp` command no longer runs the server on an older oam (it hands off to a newer oam or to Node).
- `tailscale_update_key` reads the key first to learn its `keyType` and sends `keyType` on the PUT (the Go client's shape), and refuses federated-only fields (`issuer`, `subject`, `audience`, `customClaimRules`) on a non-federated key before sending anything.
- `tailscale_set_dns_configuration` now sends the API's field names — `nameservers` (`{address, useWithExitNode?}`), `splitDNS` (domain → resolver objects), `searchPaths`, `preferences` (`{magicDNS, overrideLocalDNS}`) — instead of `dns` / `splitDns` / `magicDNS`, which the API does not define. This changes the tool's input shape.
- MCP resources follow the tool load filter: a resource whose read tool was filtered out by `TAILSCALE_TOOLS` / `TAILSCALE_PROFILE` is no longer registered (readonly mode keeps all four).
- `TAILSCALE_DEBUG` request logs redact secret-looking query parameters (`token`, `key`, `secret`, `auth`, `code`, `password`, `signature`).
- `tailscale_create_oauth_app` description drops the "unverified" caveat: the request field is `redirectUris` and the response reports `redirectURIs` per Tailscale's device-provisioning docs.

### Fixed
- A local-CLI call waiting for a concurrency slot now times out instead of hanging forever behind a stuck `tailscale` child (bounded by the call's timeout plus 1s).
- `release.sh` now checks that the whole `MCP_REGISTRY_TOKEN` value is a well-formed classic PAT (`ghp_` followed by letters and digits), not just that it starts with `ghp_`. A bare `ghp_` or a token with a trailing carriage return (an `export` line saved with Windows line endings in `~/.bash_profile`) used to pass pre-flight and then fail at the MCP Registry login, after npm and the GitHub release had shipped. It is now refused in pre-flight with a message that names the likely cause, and an unset token's message notes that `~/.bash_profile` is read by login shells only.
- `release.sh` passes the token to `mcp-publisher login github` in the `MCP_GITHUB_TOKEN` environment variable instead of on the command line, so the PAT no longer appears in the process list during the login.

### Security
- `cross-spawn` 7.1.2 (was 7.0.6; override floor `^7.1.1`), clearing Dependabot alerts #61-#63: command injection on Windows when spawning batch files (GHSA-ghv9-86vm-4v8m, critical), argument injection on Windows via backslashes before a double quote (GHSA-m6qr-m48x-3xhh, high), and command injection on Windows when the command is not a plain program name or path (GHSA-w3gc-668g-rf8f, high). `cross-spawn` reaches this package only through `@modelcontextprotocol/sdk` (dev dependency; not bundled into `dist/index.js`). `npm audit` reports 0 vulnerabilities.

## [0.27.0] -- 2026-12-09

### Changed
- `tailscale_rotate_webhook_secret` and `tailscale_set_log_stream_config` are now in the `TAILSCALE_REQUIRE_APPROVAL` forced-approval set (9 -> 11 tools): rotating invalidates the old webhook secret and setting a log stream overwrites the previous destination's credentials, and neither can be undone.
- `release.sh` requires `MCP_REGISTRY_TOKEN` to be a classic personal access token (`ghp_...`) with `read:org` and checks it in pre-flight, before anything is published. The MCP Registry no longer accepts the gh CLI's OAuth token, and a device-flow login cannot publish under an organization namespace. `mcp-publisher` is pinned to 1.8.23, cached per OS/arch with a verified hash sidecar, and ARM64 Windows gets the arm64 build.

### Fixed
- `tailscale_update_tailnet_settings` now rejects `regionalRoutingOn` with an error pointing to `routeSelection: "regional-routing"`, before any request is sent. 0.26.0 removed the key from the input schema, which made the MCP SDK strip it silently, so a caller still passing it got a success without the change it asked for.
- `tailscale_set_devices_authorized` no longer reports 400 "input invalid" when every device fails without an HTTP response (network error, timeout, request budget exhausted): 400 is now used only when every id was rejected locally, otherwise the first real HTTP status, else 0. Per-device failures rejected locally carry `local: true`; a status-0 failure without it means no response was received and the change may or may not have applied.
- `create_key` / `update_key` descriptions state that empty or whitespace-only `description` input is treated as omitted; only input whose visible characters are all removed is an error.

## [0.26.0] -- 2026-12-08

### Changed
- `tailscale_set_log_stream_config`, `tailscale_rotate_webhook_secret` and `tailscale_update_service` are now annotated `destructiveHint: true`: each overwrites state that cannot be recovered (the old stream destination, the old signing secret, omitted ports or tags). 27 tools now carry the hint, up from 24.
- `tailscale_update_tailnet_settings` no longer accepts `regionalRoutingOn`. Tailscale's API documents it as read-only, superseded by `routeSelection` (use `routeSelection: "regional-routing"`); a value passed for it is now dropped by the input schema instead of being sent.
- `tailscale_diff_acl_access` checks an explicit `principals` list in full; the default cap of 25 now applies only to the auto-discovered list, or when `maxPrincipals` is passed. The 60-second time budget still applies.
- `tailscale_set_dns_configuration` and `tailscale_create_oauth_app` descriptions say their request field names are not yet verified against the live API and ask the caller to read the result back.
- Posture-attribute `expiry` (single and batch) is validated as RFC 3339 before any request is sent.
- When every device in a bulk authorize fails, the result carries the first non-zero HTTP status (or 400 when every id was rejected locally) instead of 0.
- `create_key` / `update_key` descriptions spell out how the description is sanitized rather than rejected.
- The oam floor is now 0.23.1, the latest oam release: the `tailscale-mcp` command no longer runs the server on an older oam (it hands off to a newer oam or to Node). Verified on oam 0.23.1: full MCP handshake through the launcher with and without `TAILSCALE_MCP_SANDBOX=1`, straight from the TypeScript source, the real-oam sandbox integration suite, and `oam check`.
- `package.json` no longer declares `main`: importing the package started a stdio server on the importer's stdin/stdout. The `tailscale-mcp` command is the entry point.

### Fixed
- `TAILSCALE_BINARY` is trimmed, so cmd.exe's `set TAILSCALE_BINARY=... &&` (which stores a trailing space) no longer fails with ENOENT; a whitespace-only value counts as unset.
- The admin-equivalent startup note no longer tells API-key users to scope an OAuth client they are not using.
- The unknown-`TAILSCALE_PROFILE` warning echoes the value as it was set.
- Retry-budget errors no longer name the same status twice (DELETE after a retried 504, and a retried 429).
- The Windows API-key 401 hint now points at a stale user/system-level key, and the OAuth 401 cause no longer blames scopes (a scope problem is a 403).

### Internal
- Live probes: the P8 federated key trusts a subject under YawLabs instead of an unregistered GitHub user; P10's update steps run; the journal sweep replays only the current run's undos; sink URLs are scrubbed from fixtures; a skipped cleanup after a write is journalled as residue; optional steps run only with `--with-optional`.
- Release: `mcp-publisher` is pinned and SHA-256 verified; the npx smoke test shows its last error; pre-flight requires HEAD to contain `origin/main`; staging a standalone binary validates the target and the binary's version.
- Tests no longer pick up ambient `TAILSCALE_*` variables, the remaining real-clock tests run on mocked timers, and the startup harness asserts the server actually came up.

## [0.25.1] -- 2026-11-29

### Changed
- Tool descriptions no longer name other tools by their registered names (19 cross-references across the ACL, DNS, key, OAuth-app, user, org-tailnet, webhook, service and log-streaming tools and the `tailscale_tool_groups` example, plus two in the opt-in local-CLI tools; a test now pins this) and no longer use "you must" phrasing (`tailscale_delete_tailnet`, `tailscale_get_acl`, `tailscale_update_acl`). The guidance is unchanged -- each now describes the related tool by what it does -- and the destructive-tool warnings are kept as plain statements of consequence. `@yawlabs/mcp-compliance` 0.21.4 flagged both as optional `security-tool-cross-reference` / `security-tool-description-poisoning` failures; the grade goes from A (98) to A (100).

## [0.25.0] -- 2026-11-29

### Added
- `tailscale_update_tailnet_settings` accepts `routeSelection` (`active-passive-failover`, `regional-routing`, `regional-routing-failover`, `magicroute`) and `adminConsoleSessionTimeoutMinutes` (0-43200, 0 disables it), two settings in Tailscale's published API spec that the tool did not expose. The spec now marks `regionalRoutingOn` read-only and says a PATCH should use `routeSelection` and must not send both. `regionalRoutingOn` is still accepted, but sending both is now refused before any request goes out.
- `tailscale_set_log_stream_config` accepts `destinationType: "crowdstrike"` (CrowdStrike Next-gen SIEM through its HEC connector), which the spec's destination enum lists. It needs `url` + `token`, like the other SIEM destinations. The schema used to refuse it.

### Changed
- **The oam floor moves from 0.21.1 to 0.22.0, so the `tailscale-mcp` launcher no longer runs the server on oam 0.21.1.** 0.22.0 is verified on the installed binary (`oam 0.22.0`) through the launcher with `TAILSCALE_MCP_RUNTIME=oam` and `OAM_BIN` pointing at it. A full MCP handshake (initialize, tools/list, resources/list, a `tailscale_tool_groups` call and a call with invalid arguments) lists all 98 tools and all 4 resources, and the session is byte-identical to the same session on Node. The same session gives identical output from `oam run bin/tailscale-mcp.mjs` (in-process), from `oam run src/index.ts` (no build step), and with `TAILSCALE_MCP_SANDBOX=1`. The sandbox integration suite passes on 0.22.0 (4/4), with an unlisted port refused and the launcher respawning its own oam, whose `process.execPath` is still the oam binary. `oam check src/index.ts` is clean. An oam below 0.22.0 is handled like any below-floor oam: Node under `auto`, an error under `TAILSCALE_MCP_RUNTIME=oam`. Run `oam self-update`.
- The Yaw MCP floor moves to 1.1.18 (`YAW_MCP_MIN`, and the README's "Tested with Yaw MCP 1.1.18 or newer"). The `@yawlabs/mcp-compliance` range stays at `^0.20.4`, the range 1.1.18 still pins. This changes docs and release tooling only.
- Dev dependencies: `@types/node` 26.6.11 (range `^26.6.11`), `esbuild` 0.28.2 (range `^0.28.2`). `npm audit` reports 0 vulnerabilities.

## [0.24.0] -- 2026-11-23

### Changed
- **The oam floor moves from 0.20.2 to 0.21.1, so the `tailscale-mcp` launcher no longer runs the server on oam 0.20.2-0.21.0.** 0.21.1 is verified on the installed binary (`oam 0.21.1`) through the launcher with `TAILSCALE_MCP_RUNTIME=oam` (and with `OAM_BIN` pointing at it): a full MCP handshake listing all 98 tools and all 4 resources, the whole session byte-identical to the same session on Node, with no non-JSON line on stdout. The same session answers from `oam run bin/tailscale-mcp.mjs` (in-process), from `oam run src/index.ts` (no build step), and with `TAILSCALE_MCP_SANDBOX=1`, where the server process runs under `oam --permission --allow-net=api.tailscale.com:443 ...` and the sandbox integration test passes (an unlisted port is refused with `ERR_ACCESS_DENIED`). `oam check src/index.ts` is clean. An oam below 0.21.1 is handled as any below-floor oam: Node under `auto`, an error under `TAILSCALE_MCP_RUNTIME=oam`. Run `oam self-update`.
- The release pre-flight checks the Yaw MCP floor: `scripts/check-yaw-mcp-floor.mjs` (`npm run check:yaw-mcp-floor`) fails on drift between `YAW_MCP_MIN` 1.1.13 and the README's "Yaw MCP 1.1.13 or newer" (and on a `@yawlabs/mcp-compliance` devDependency off `^0.20.4`, the range Yaw MCP 1.1.13 pins, should one be added), and warns without failing when a newer @yawlabs/mcp is published. Release tooling and docs only.
- The startup banner names the always-on catalog tool: `ready (97 tools + catalog)`, and `ready (N tools + catalog, <filters>)` when a filter applies. N is unchanged -- the tools the filters left in place -- but the banner used to say only `ready (N tools)` while `tools/list` returned N + 1, the extra one being `tailscale_tool_groups`. Anything matching the old banner text exactly needs the `+ catalog`.
- Shutdown is documented and pinned by a test: the server process installs no stdin-close or signal handler (the `tailscale-mcp` launcher only forwards SIGINT/SIGTERM to it when it hands off to a child runtime), so when a client closes stdin it exits once in-flight requests have finished and their replies are written, rather than dropping them. No behavior change.
- `TAILSCALE_REQUIRE_APPROVAL` set to a value that is neither on nor off (e.g. `yes`) now prints the same kind of stderr warning `TAILSCALE_READONLY` does instead of leaving forced approval off in silence, and the banner shows `approval=on` when the gate is active. An explicit off (`0`, `false`, `off`, `no`) no longer prints a warning for `TAILSCALE_READONLY` or `TAILSCALE_MCP_SANDBOX`.
- `tailscale_diff_acl_access` keeps the comparisons it already finished when the API refuses authentication partway through (a 401 is retried once per user), returning a partial result with `stoppedOnAuthFailure` instead of discarding everything. Its errors now ask for `loginName` values from `tailscale_list_users`, not emails -- on a GitHub or SSO tailnet those differ.
- `tailscale_delete_tailnet` refuses `-` with a remedy that fits the auth in use: `TAILSCALE_OAUTH_TAILNET` is suggested only under OAuth, since an API key makes the server ignore it.

### Fixed
- An id of `.` or `..` (or an empty one) is refused before any request is sent. Path segments were URL-encoded, but `..` survives encoding and the URL parser collapses it, so `tailscale_delete_key` with keyId `..` sent its DELETE to the tailnet resource itself. The refusal names the bad id; `tailscale_authorize_devices` records it as a per-device failure and still sends the valid ids.
- Local CLI tools no longer hang after a spawn that throws immediately. On Windows a `TAILSCALE_BINARY` naming a `.cmd`/`.bat` wrapper made `execFile` throw, which leaked one of the four CLI concurrency slots per call; now the call returns an error naming the cause.
- OAuth token-exchange failures (network error, timeout, a stalled or non-JSON response body) read `OAuth token exchange failed: ...` with the transport detail, instead of a bare `fetch failed`.
- When the request budget runs out between retries, the error names the most recent attempt's result (e.g. the retried 503) rather than an earlier transport failure, and a call waiting for a concurrency slot (`TAILSCALE_MAX_CONCURRENT`) now gives up at its budget instead of waiting indefinitely.
- With `TAILSCALE_MCP_SANDBOX=1`, the launcher prints "the sandbox is NOT active" on every path that runs the server without it, including a handoff from an oam below the floor to Node and `TAILSCALE_MCP_RUNTIME=node` on an oam host. A below-floor host oam is no longer probed or reported twice.
- The README now gives the real lookup order for the `tailscale` binary (default install paths, then `PATH`), and the EACCES diagnosis says "found in PATH" only when `PATH` was actually used.
- Release tooling: a local `release.sh` run checks the branch in pre-flight, before the version bump, commit and tag (it used to tag a feature branch and then fail); a resumed release checks the tree is clean apart from the files the release itself writes; commit subjects with backslashes are no longer mangled in a generated changelog entry. The binary build refuses an oam carrier below the launcher's floor unless `TAILSCALE_MCP_ALLOW_OAM_BELOW_FLOOR=1`.
- Live-probe harness (maintainer tooling): preflight no longer attests a target as empty when its reads failed; the seeded-device check matches a `nodeId`; a failed token mint skips the steps that depend on it instead of running them under the previous token; `scrub-check` no longer flags a target record's own secret; an unfilled placeholder skips one step instead of aborting the run and its cleanup; the pinned CURRENT baseline tracks the newest release tag instead of v0.20.2.

## [0.23.4] -- 2026-11-15

### Changed
- `@modelcontextprotocol/sdk` 1.32.2 (was 1.32.1; range raised to `^1.32.2`), the SDK line Yaw MCP 1.1.13 pins. The SDK is bundled into the published `dist/`, so this is the copy the server runs. Upstream's 1.32.2 is two fixes: `Transport`'s optional properties are typed `| undefined` explicitly, and a tool, resource or prompt can be registered after `connect()` when its capability was already declared. Neither changes what this server sends: it registers everything before it connects, and the tool and resource lists are unchanged (98 tools, 4 resources). `npm audit` reports 0 vulnerabilities.

## [0.23.3] -- 2026-11-15

### Changed
- **The oam floor moves from 0.19.5 to 0.20.2, so the `tailscale-mcp` launcher no longer runs the server on oam 0.19.5-0.20.1.** 0.20.2 is verified on the installed binary (`oam 0.20.2`) through the launcher with `OAM_BIN` pointing at it and `TAILSCALE_MCP_RUNTIME=oam`: a full MCP handshake listing all 98 tools and all 4 resources, `tailscale_tool_groups` answering, a call with invalid arguments returning the same error, and the whole session byte-identical to the same session on Node, with no non-JSON line on stdout. The same session answers from `oam run bin/tailscale-mcp.mjs` (in-process), from `oam run src/index.ts` (no build step), and with `TAILSCALE_MCP_SANDBOX=1`. An oam below 0.20.2 is handled as any below-floor oam: Node under `auto`, an error under `TAILSCALE_MCP_RUNTIME=oam`. Run `oam self-update`.

### Security
- `hono` 4.13.18 (was 4.13.13; override floor raised to `^4.13.16`), clearing Dependabot alerts #56-#60: `csrf()` skipping `text/ping` requests, `mount()` paths bypassing prefix-scoped middleware, RegExpRouter skipping wildcard middleware, `validator('form')` skipping multipart validation, and `css` helper HTML injection. `hono` reaches this package only through `@modelcontextprotocol/sdk`. `npm audit` reports 0 vulnerabilities.

## [0.23.2] -- 2026-11-11

### Changed
- **The oam floor moves from 0.19.1 to 0.19.5, so the `tailscale-mcp` launcher no longer runs the server on oam 0.19.1-0.19.4.** 0.19.5 is verified on the installed binary (`oam 0.19.5`) through the launcher with `OAM_BIN` pointing at it and `TAILSCALE_MCP_RUNTIME=oam`: a full MCP handshake listing all 98 tools and all 4 resources, `tailscale_tool_groups` answering, a call with invalid arguments returning the same error, and the whole session byte-identical to the same session on Node, with no non-JSON line on stdout. The same session answers from `oam run bin/tailscale-mcp.mjs` (in-process), from `oam run src/index.ts` (no build step), and with `TAILSCALE_MCP_SANDBOX=1`. An oam below 0.19.5 is handled as any below-floor oam: Node under `auto`, an error under `TAILSCALE_MCP_RUNTIME=oam`. Run `oam self-update`.

### Security
- Dependency patches clearing every open Dependabot alert and `npm audit` finding: `@hono/node-server` 2.1.7 (was 1.19.17; `serveStatic` double-decode middleware bypass -- the MCP SDK accepts `^1.19.9 || ^2.0.5`), `fast-uri` 3.1.9 (four URI-normalization advisories), `zod` 4.6.7 (memory exhaustion on oversized constrained collections), `qs` 6.17.1, `ip-address` 10.7.6 and `body-parser` 2.4.0 (DoS advisories). `npm audit` reports 0 vulnerabilities.

## [0.23.1] -- 2026-10-30

### Changed
- **The oam floor moves from 0.18.0 to 0.19.1, so the `tailscale-mcp` launcher no longer runs the server on oam 0.18.x or 0.19.0.** 0.19.1 is verified on the installed binary (`oam 0.19.1`) through the launcher with `OAM_BIN` pointing at it and `TAILSCALE_MCP_RUNTIME=oam`: a full MCP handshake listing all 98 tools and all 4 resources, `tailscale_tool_groups` answering, a call with invalid arguments returning the same error, and the whole session byte-identical to the same session on Node, with no non-JSON line on stdout. The same session answers from `oam run bin/tailscale-mcp.mjs` (in-process), from `oam run src/index.ts` (no build step), and with `TAILSCALE_MCP_SANDBOX=1`. An oam below 0.19.1 is handled as any below-floor oam: Node under `auto`, an error under `TAILSCALE_MCP_RUNTIME=oam`. Run `oam self-update`.
- **`TAILSCALE_READONLY`, `TAILSCALE_LOCAL_CLI`, `TAILSCALE_REQUIRE_APPROVAL`, `TAILSCALE_DEBUG` and `TAILSCALE_MCP_SANDBOX` accept `1` or `true` in any case, with surrounding whitespace ignored.** cmd.exe's `set TAILSCALE_READONLY=1 && ...` stores `"1 "`, which the old exact compare read as off -- the security opt-in failed open without a word. `TAILSCALE_READONLY` and `TAILSCALE_MCP_SANDBOX` now print one stderr warning when set to any other non-empty value (`yes`, `on`), since the guard is then off. `TAILSCALE_MCP_RUNTIME` is trimmed too, so `"node "` selects Node instead of being warned about and treated as `auto`.

### Fixed
- The local-CLI tools pass `windowsHide: true` when they run the `tailscale` binary, as the launcher already did for its own spawns, so a server under a GUI client on Windows no longer flashes a console window per call.
- `scripts/check-oam-floor.mjs` runs from a junctioned or symlinked checkout. It compared `process.argv[1]` with its own module URL, which Node realpaths and argv[1] is not, so through a link it never ran its checks and exited 0 in silence. Both sides are now realpath'd. Release tooling only.

## [0.23.0] -- 2026-10-09

### Fixed
- Id params on the posture, invite and user tools now reject whitespace-only values at the schema (`.trim().min(1)`, the guard the irreversible deletes already had). A whitespace-only id used to reach the API URL-encoded as `%20` and come back as a 404 that read like the resource was already gone -- on the irreversible deletes that is the wrong shape for "not found": it hides a caller mistake.
- `tailscale_status` no longer drops the settings error when both the devices and settings fetches fail. The fast-fail envelope now names the settings failure alongside the devices one whenever the two differ.
- The README's valid `TAILSCALE_TOOLS` group list now includes `org-tailnets`.

### Changed
- Local-CLI failure envelopes carry a machine-readable `kind` (`"output-limit"` / `"timeout"`), and the `tailscale_local_status` retry advice branches on it instead of matching the message text -- rewording an error can no longer silently drop the hint.

## [0.22.0] -- 2026-10-08

### Changed
- **The oam floor moves from 0.15.2 to 0.18.0, so the `tailscale-mcp` launcher no longer runs the server on an older oam.** This server is verified on one oam release at a time, and the floor keeps the launcher off anything older than that release. 0.18.0 is verified on the published aarch64-pc-windows-msvc binary, checksum matched against the release SHA256SUMS, through the launcher with `OAM_BIN` pointing at it and `TAILSCALE_MCP_RUNTIME=oam`: a full MCP handshake listing all 98 tools (97 admin-API tools plus `tailscale_tool_groups`, the same 98 names as on Node) and all 4 resources, `tailscale_tool_groups` answering byte-for-byte as it does on Node, an API call with a deliberately invalid key returning the same HTTP 401 error text as on Node, no non-JSON line on stdout, and the server process confirmed as that binary (`oam-aarch64-pc-windows-msvc.exe run .../dist/index.js` as the launcher's child; it reports `oam 0.18.0`). The same session answers identically straight from the TypeScript source (`oam run src/index.ts`, no build step). The opt-in sandbox the README documents was re-measured on it: with `TAILSCALE_MCP_SANDBOX=1 TAILSCALE_MCP_RUNTIME=oam` the launcher spawns `oam --permission --allow-net=api.tailscale.com --allow-env=... --allow-child-process run`, the same 98 tools answer as on Node, the invalid-key call still reaches api.tailscale.com for its 401, and a one-line `readFileSync` under the same flags is refused with `ERR_ACCESS_DENIED`. **If the launcher finds only an oam from 0.15.2 to 0.17.x, it now falls back to Node under the default `TAILSCALE_MCP_RUNTIME=auto`, and exits with an error under `TAILSCALE_MCP_RUNTIME=oam`** -- it says so on stderr, naming the version it found and the floor (measured with oam 0.17.0: `is oam 0.17.0, older than 0.18.0; using Node instead.`). On Node every tool answers the same; what is lost is `TAILSCALE_MCP_SANDBOX=1`, which needs a fresh oam at the floor, so under `auto` the server then runs without `--permission`, and under `TAILSCALE_MCP_RUNTIME=oam` it does not start. A client that runs `oam run /path/to/tailscale-mcp/dist/index.js` directly bypasses the launcher and keeps the oam it names. Run `oam self-update`, or set `TAILSCALE_MCP_RUNTIME=node` to make the choice explicit.
- **`TAILSCALE_MCP_SANDBOX=1` grants the network as `api.tailscale.com:443` instead of the bare host.** oam 0.18.0, the floor, is the first release whose `fetch` honours a port-scoped `--allow-net` entry, and every request this server makes is HTTPS, so nothing it does changes; an `http://` URL or a redirect to another port on that host is now refused as well.
- **`TAILSCALE_MCP_RUNTIME=oam` names the remedy for what it found** when no usable oam turns up: `oam self-update` for an oam older than the floor, a check of the binary for one that would not run or report a version, a fix for an `OAM_BIN` that does not exist, and installing oam only when none was found at all. It used to say "Install or update from https://oamjs.org" in every case, and on linux-arm64, which oam publishes no build for, it now says so instead of sending you to a download that does not exist.
- The launcher searches `OAM_INSTALL_DIR` first when that is set. It is where oam's installer and `oam self-update` put the binary, so an oam installed to a custom directory and left off `PATH` used to go unfound.
- An API request that runs into fetch's own connect, response-header or body timeout is now reported as `<METHOD> request timed out while connecting` / `waiting for the response headers` / `reading the response body`, read from the error's `cause.code` (`UND_ERR_CONNECT_TIMEOUT` and the rest), instead of as a generic `request failed: fetch failed (...)`.
- `npm run build:binary:oam` verifies a cross-build carrier against the oam release's signed `RELEASE-MANIFEST` -- `ssh-keygen -Y verify` against oam's release keys, vendored in `scripts/oam-release-keys/` -- and takes the checksum from the manifest instead of from the unsigned `SHA256SUMS` beside the binary. It fails closed: no `ssh-keygen` able to verify, a missing manifest, a bad signature or a tag outside the key's range aborts the build. An `OAM_VERSION` older than v0.18.0, released before oam signed its releases, has no manifest: its `SHA256SUMS` is used only when it hashes to the digest pinned for that tag in the vendored `presigning-sums`, as oam's installers do, and a pre-signing tag not pinned there is refused. A checksum file that lists an asset twice is refused too. Build tooling only.
- `release.sh` checks the oam floor before releasing: `scripts/check-oam-floor.mjs` (also `npm run check:oam-floor`) fails when the README, the launcher or its tests quote a floor other than `OAM_MIN`, and when a newer oam has been published (`TAILSCALE_MCP_ALLOW_STALE_OAM=1` releases on the old floor deliberately; no network is not a failure). The drift half runs in the test suite too. Ported from aws-mcp. Release tooling only.

### Fixed
- **Under `TAILSCALE_MCP_SANDBOX=1` the `tailscale` CLI child now gets the environment a Windows program needs to start.** The CLI is spawned without an `env` option, so it inherits the server's environment, which under the sandbox's `--allow-env` list holds only the granted variables -- and oam 0.18.0 takes even the variables libuv adds to every Windows child (`SYSTEMROOT`, `TEMP`, `USERPROFILE`, ...) from that filtered environment. Measured on oam 0.18.0 on Windows: the child saw `COMSPEC`, `NODE_OPTIONS`, `PATH`, `PATHEXT`, `PROCESSOR_ARCHITECTURE`, `PROMPT` and `TAILSCALE_API_KEY`, and no `SYSTEMROOT`, without which a program cannot start Winsock. The grant now adds `APPDATA`, `HOME`, `HOMEDRIVE`, `HOMEPATH`, `LOCALAPPDATA`, `SYSTEMDRIVE`, `SYSTEMROOT`, `TEMP`, `TMP`, `USERPROFILE` and `WINDIR` for the child. On Windows each of these is also granted in the spelling the environment actually uses: oam matches a grant exactly, case included, and an MCP client started from Explorer passes on `Path`, `SystemRoot`, `SystemDrive` and `windir` -- measured on oam 0.18.0, a grant spelt `PATH,SYSTEMROOT,...` alone let neither through, to the server or the child (a Git Bash shell upper-cases them, which hides this). The grant also adds `WSL_DISTRO_NAME`, which the server reads to recognise WSL when the CLI is missing (its fallback, reading `/proc/version`, is denied by the sandbox). `tailscale_local_status` answered under the sandbox both before and after on the Windows box this was measured on (Tailscale 1.102.4, which reaches tailscaled over a named pipe), so what this fixes is the environment, not a failure observed in that one tool. A new test, `src/oam-sandbox.integration.test.ts`, runs the launcher's real grant on a real oam 0.18.0 or newer when one is found (it skips otherwise) and asserts what a child receives; it fails against the old grant.
- A Node handoff from an oam host strips `--permission` and `--allow-*` from the `NODE_OPTIONS` it passes on. oam hands its permission flags to children through that variable, and Node refuses `--allow-net` and `--allow-env` there with exit 9, so a server handed to Node by an oam that carried them in its own `NODE_OPTIONS` died before running. Flags oam was given on its own command line are appended at the spawn by oam itself and cannot be removed this way; the README now says that under the sandbox `TAILSCALE_BINARY` must be the native CLI, not a Node-based wrapper, for the same reason.

### Security
- **The bundled MCP SDK moves from 1.30.0 to 1.32.1** (GHSA-6qxp-vccf-f47h, high: the SDK's OAuth client could send credentials to an authorization server chosen by the MCP server). `build.mjs` bundles the SDK into `dist/index.js`, so this ships in the package, and the dependency floor is now `^1.32.1`. Its `fast-uri`, also bundled through ajv, moves from 3.1.7 to 3.1.8 (GHSA-hrr3-gc8f-f4qj). Development-scope only, since the bundle never imports express: `proxy-addr` 2.0.8 (GHSA-jqcg-44mw-7w3h) and `ip-address` 10.7.3 (GHSA-j6r3-76f7-8jcv, GHSA-h3mg-xc3c-68pw). The `overrides` floors for `fast-uri` and `ip-address` move to the patched versions, `^3.1.8` and `^10.7.3`. `npm audit` reports 0 vulnerabilities.
