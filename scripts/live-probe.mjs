#!/usr/bin/env node
/**
 * live-probe.mjs -- the live shape probe harness.
 *
 * WHAT THIS IS FOR. Roughly a dozen findings about this server cannot be
 * settled from the OpenAPI spec, the Go client and the docs, because the
 * question is what a closed-source server DOES with a request, not what the
 * documents say it should. A 200 does not prove a write took effect; a 400 does
 * not prove which part was wrong. So each probe sends the shape the SHIPPED
 * tool emits and the shape the SPEC documents, against the same target in the
 * same run, with a GET before and after, and records both.
 *
 * WHO RUNS IT. The owner, in his own shell. Not an agent. Dry run is the
 * default: `run --all` prints every request that would be sent and exits
 * without touching the network, so the list can be read before --execute is
 * typed.
 *
 * WHY IT LIVES IN scripts/ AND NOT src/.
 *   - `npm test` runs `node --test "dist/**\/*.test.js"` and the integration
 *     suite opts in on RUN_INTEGRATION_TESTS=1 plus the ambient
 *     TAILSCALE_API_KEY (integration.test.ts's opt-in gate). A probe written as a
 *     src/*.test.ts would run DNS-wiping writes against the owner's real key
 *     the next time anyone ran that suite.
 *   - release-metadata.test.ts scans every non-test .ts under src/ for
 *     TAILSCALE_* names and fails unless each is in the launcher allow-list. A
 *     TS_PROBE_* prefix outside src/ stays clear of that guard.
 *   - package.json's `files` allow-list publishes bin/tailscale-mcp.mjs,
 *     dist/index.js, LICENSE and README.md, so neither this harness nor its
 *     fixtures can ship. scripts/ IS a lint target, so it still goes through
 *     the pre-commit checklist.
 *
 * TWO DELIBERATE DEPARTURES FROM HOUSE RULES, BOTH DECLARED HERE.
 *
 *  1. Raw fetch. The "@yawlabs scripts route through MCP, not raw fetch" rule
 *     is satisfied by every CURRENT arm, which runs the real compiled handler:
 *     inputSchema.parse then handler, exactly as src/index.ts's registerTool call
 *     wires it, so the recorded request is byte-for-byte what ships. The SPEC arms
 *     call apiRequest from the same build. That is the rule's explicit
 *     raw-fetch escape hatch, and it is unavoidable: no tool can emit the spec
 *     shape until the fix lands -- emitting it is the whole point of the probe.
 *
 *  2. P9 and P15 mint tokens through a harness-local raw POST to
 *     /api/v2/oauth/token, NEVER getOAuthAccessToken. That function caches the
 *     token in a module-global in api.ts, so a token minted for one arm would
 *     ride onto the next; it discards the raw response body, which is the
 *     fixture those probes exist to capture; and it cannot emit the spec's
 *     form-body shape at all. The reconstruction is byte-for-byte what
 *     api.ts's token mint builds. It is the one place a CURRENT arm is not the
 *     shipped code path, and each plan says so on the step.
 *
 * CREDENTIALS. This process reads TS_PROBE_* variables only. On startup it
 * DELETES every TAILSCALE_* name from its own environment, because
 * getAuthConfig in api.ts prefers an ambient TAILSCALE_API_KEY over the
 * OAuth pair and getTailnet defaults the tailnet to "-". The
 * owner's shell exports the real key; without the strip, every request here
 * would carry it and address his production tailnet.
 *
 * NOTHING IN THIS FILE HAS EVER BEEN RUN AGAINST api.tailscale.com. No fixture
 * under fixtures/live/ was produced by an observation; the directory ships
 * empty on purpose.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  API_HOST,
  API_PREFIX,
  applyProbeCredentials,
  assertAttestationFresh,
  assertCredentialIsolation,
  assertEnvClean,
  assertExecuteAllowed,
  assertExplicitTarget,
  assertForbiddenListNonEmpty,
  assertPreflightReads,
  assertProvenance,
  assertSafetyClassWiring,
  assertServerAttestedEmptiness,
  assertStatePathSafe,
  assertTargetRouting,
  assertTypedConfirmation,
  createEgressGuard,
  defaultStateDir,
  normalizeForbidden,
  PROBE_NAME_PREFIX,
  ProbeRefusal,
  pathKey,
  REPO_ROOT,
  resolvePinnedDist,
  shortFingerprint,
  stripAmbientCredentials,
} from "./lib/probe-guard.mjs";
import { findPlan, NOT_IMPLEMENTED, notImplementedReason, PLANS } from "./lib/probe-plans/index.mjs";
import {
  createRecorder,
  describePlannedStep,
  fixtureFiles,
  parseBody,
  REQUIRED_PROVENANCE_KEYS,
  scanFixtures,
} from "./lib/probe-recorder.mjs";

const FIXTURE_ROOT = resolve(REPO_ROOT, "fixtures", "live");
const API_BASE = `https://${API_HOST}${API_PREFIX}`;
/**
 * Per-request bound for the harness-local fetch path, matching api.ts's own
 * REQUEST_TIMEOUT_MS. Without it a stalled mint or discriminator GET parks the
 * whole run on undici's fallback timeouts with no output and nothing to cancel
 * -- every OTHER request the harness makes goes through api.ts, which carries
 * `signal: AbortSignal.timeout(...)` already. Raise it for a slow tailnet.
 */
const RAW_REQUEST_TIMEOUT_MS = 30_000;
const COMMANDS = ["list", "provision", "preflight", "run", "cleanup", "teardown", "scrub-check"];
const TARGET_KINDS = ["api-only", "human"];

const USAGE = `node scripts/live-probe.mjs <command> [options]

Commands:
  list                      Print every probe plan, and the probes that are deliberately not implemented.
  provision                 Create disposable target A and write the state file. Needs --execute.
  preflight                 Prove the target is empty and reachable before any write. Needs --execute.
  run <probeId...> | --all  Run probes. WITHOUT --execute this only prints what would be sent. --all is
                            for that review only: no one target fits every plan, so --all --execute is
                            refused. Name the probes this target can take.
  cleanup                   Replay the cleanup journal after a crash. Needs --execute.
  teardown                  Delete target A. Needs --execute and --destroy-tailnet=<id>.
  scrub-check               Grep the fixtures and journal for the literal probe credentials. Never sends anything.

Options:
  --execute                       Actually send requests. Everything is dry-run without it.
  --all                           Every implemented probe.
  --allow-real-readonly           Permit a safe-read-only probe against an unattested target (forces GET-only egress).
  --allow-real-reversible=<id>    Permit ONE named safe-reversible-write probe against an unattested target.
  --confirm-tailnet=<id>          Typed confirmation (G4) for an unsafe-needs-disposable-tailnet probe on --execute.
                                  Must equal TS_PROBE_TAILNET_ID byte for byte.
  --destroy-tailnet=<id>          Typed confirmation for teardown. Must equal TS_PROBE_TAILNET_ID byte for byte.
  --state-dir=<path>              Override the state directory (default: outside the repo, see defaultStateDir).
  --ack-manual                    cleanup only: mark the journal's manual-sweep entries as swept by hand. Sends nothing.
  --with-optional                 run only: also send the steps a plan marks optional. Without it they are skipped,
                                  and the skip is printed.
  --help                          Print this text.

Environment (TS_PROBE_* only -- every TAILSCALE_* name is deleted at startup):
  TS_PROBE_TAILNET_ID             The explicit target tailnet id. "-" is refused.
  TS_PROBE_TARGET_KIND            api-only | human (anything else is refused). A human target (B) is never
                                  provisioned by this harness, so it is always treated as a REAL tailnet: its
                                  probes run only through --allow-real-reversible, and preflight there is advisory.
  TS_PROBE_FORBIDDEN_TAILNETS     MANDATORY, comma-separated: the real tailnet's id AND its name/domain.
  TS_PROBE_API_KEY                User-owned API key for target B (the invite and auth-key arms).
  TS_PROBE_OAUTH_CLIENT_ID/_SECRET        The TARGET's own OAuth client (returned by provision for target A).
  TS_PROBE_PROVISION_CLIENT_ID/_SECRET    A real-tailnet OAuth client with ONLY the \`tailnets\` scope.
  TS_PROBE_CREATING_CLIENT_ID/_SECRET     P9 only: a short-lived \`all\`-scope client in the CREATING tailnet.
  TS_PROBE_DOWNSCOPE_CLIENT_ID/_SECRET    P15 only: the client its scope mints authenticate with.
  TS_PROBE_EXPECT_LOGIN           Target B's single human login name. Read by preflight only.
  TS_PROBE_SINK_A / TS_PROBE_SINK_B       Owner-controlled HTTPS sinks for the P7 webhook probe.
  TS_PROBE_DEVICE_ID              The throwaway node on target B, for P3.
  TS_PROBE_PINNED_DIST            dist/ of a build of the current release, made OUTSIDE this working tree.
                                  Required to --execute.
  TS_PROBE_PINNED_VERSION         The version that build must report. Defaults to the current release: the
                                  newest stable vX.Y.Z tag reachable from HEAD, read from git at run time.
  TS_PROBE_ORG                    Organization for the tailnets API. Defaults to "-".
  TS_PROBE_OPENAPI                Path to the OpenAPI spec, hashed into every fixture's provenance. A relative
                                  value is resolved against the repo root, and a missing file is refused.
  TS_PROBE_FIXTURE_ROOT           Directory scrub-check sweeps. Defaults to fixtures/live.
  TS_PROBE_STATE_DIR              Where the state file lives. Default is outside the repo.
`;

/* ------------------------------------------------------------------ args -- */

/** Every option the CLI takes: a "switch" carries no value, a "value" needs `=<something>`. */
const KNOWN_OPTIONS = {
  execute: "switch",
  all: "switch",
  help: "switch",
  "allow-real-readonly": "switch",
  "ack-manual": "switch",
  "with-optional": "switch",
  "allow-real-reversible": "value",
  "confirm-tailnet": "value",
  "destroy-tailnet": "value",
  "state-dir": "value",
};

export function parseArgs(argv) {
  const out = { command: null, probeIds: [], flags: {}, allowRealReversible: [], badOptions: [] };
  for (const raw of argv) {
    if (!raw.startsWith("-")) {
      if (out.command === null) out.command = raw;
      else out.probeIds.push(raw);
      continue;
    }
    // TWO dashes, always. A single-dash form used to be accepted, which made
    // `-execute` -- one missing keystroke in an otherwise harmless position --
    // the flag that authorises sending. An unknown option is collected and
    // `main` exits with usage rather than running the command without it.
    if (!raw.startsWith("--")) {
      out.badOptions.push(raw);
      continue;
    }
    // Split at the FIRST "=" only, so a value that itself holds one (a
    // --state-dir path) survives intact.
    const eq = raw.indexOf("=");
    const name = eq === -1 ? raw.slice(2) : raw.slice(2, eq);
    const value = eq === -1 ? undefined : raw.slice(eq + 1);
    // The same rule for a mistyped DOUBLE-dash option: `--exceute` used to be
    // stored as a flag nothing read and `--execute=true` as the string "true"
    // (not `true`), so both ran the command dry with no word said. A switch
    // that takes no value, a valued option given none, and an unknown name are
    // all usage errors.
    const kind = KNOWN_OPTIONS[name];
    if (kind === undefined || (kind === "switch") !== (value === undefined) || value === "") {
      out.badOptions.push(raw);
      continue;
    }
    if (name === "allow-real-reversible") {
      out.allowRealReversible.push(value);
      continue;
    }
    out.flags[name] = value === undefined ? true : value;
  }
  return out;
}

/* ------------------------------------------------------------- probe env -- */

function readProbeEnv(env) {
  const pick = (name) => {
    const raw = env[name];
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
  };
  return {
    tailnetId: pick("TS_PROBE_TAILNET_ID"),
    targetKind: pick("TS_PROBE_TARGET_KIND"),
    forbidden: (pick("TS_PROBE_FORBIDDEN_TAILNETS") ?? "").split(",").map((s) => s.trim()),
    apiKey: pick("TS_PROBE_API_KEY"),
    oauthClientId: pick("TS_PROBE_OAUTH_CLIENT_ID"),
    oauthClientSecret: pick("TS_PROBE_OAUTH_CLIENT_SECRET"),
    provisionClientId: pick("TS_PROBE_PROVISION_CLIENT_ID"),
    provisionClientSecret: pick("TS_PROBE_PROVISION_CLIENT_SECRET"),
    creatingClientId: pick("TS_PROBE_CREATING_CLIENT_ID"),
    creatingClientSecret: pick("TS_PROBE_CREATING_CLIENT_SECRET"),
    downscopeClientId: pick("TS_PROBE_DOWNSCOPE_CLIENT_ID"),
    downscopeClientSecret: pick("TS_PROBE_DOWNSCOPE_CLIENT_SECRET"),
    expectLogin: pick("TS_PROBE_EXPECT_LOGIN"),
    sinkA: pick("TS_PROBE_SINK_A"),
    sinkB: pick("TS_PROBE_SINK_B"),
    deviceId: pick("TS_PROBE_DEVICE_ID"),
    organization: pick("TS_PROBE_ORG") ?? "-",
    openapi: resolveOpenapiPath(pick("TS_PROBE_OPENAPI")),
    fixtureRoot: pick("TS_PROBE_FIXTURE_ROOT"),
  };
}

/**
 * The spec path, anchored at the REPO ROOT and required to exist.
 *
 * `sha256File` returns null for a path that is not there, so a typo used to
 * degrade to `openapiSha256: null` in every fixture's provenance -- which reads
 * as "captured with no spec in hand" rather than "the spec was named and
 * missed". Anchoring at the repo root also makes a relative value mean what a
 * contributor typing `openapi.yaml` expects, whatever the cwd.
 */
function resolveOpenapiPath(value) {
  if (value === undefined) return undefined;
  const path = resolve(REPO_ROOT, value);
  if (!existsSync(path)) {
    throw new ProbeRefusal(
      "openapi-missing",
      `TS_PROBE_OPENAPI names ${path}, which does not exist. Its SHA-256 goes into every fixture's provenance, ` +
        "and recording a null hash would claim the fixture was captured with no spec at all. A relative value " +
        "is resolved against the repo root.",
    );
  }
  return path;
}

/** The credential a plan's arms authenticate with, chosen by target kind. */
function targetCredential(probeEnv) {
  if (probeEnv.targetKind === "human") {
    if (!probeEnv.apiKey) return null;
    return { kind: "api-key", secret: probeEnv.apiKey, label: "TS_PROBE_API_KEY" };
  }
  if (!probeEnv.oauthClientId || !probeEnv.oauthClientSecret) return null;
  return {
    kind: "oauth",
    clientId: probeEnv.oauthClientId,
    secret: probeEnv.oauthClientSecret,
    label: "TS_PROBE_OAUTH_CLIENT_*",
  };
}

/* ------------------------------------------------------------ state file -- */

function stateFilePath(env, flags) {
  const dir = flags["state-dir"] ? resolve(String(flags["state-dir"])) : defaultStateDir(env);
  return join(dir, "probe-state.json");
}

/**
 * Read the state file. A file that EXISTS but does not parse is an event, not a
 * default.
 *
 * Swallowing the parse failure into an empty state lost two things silently:
 * the cleanup journal (so the disposable tailnet and its OAuth client stay
 * alive), and the target's client secret -- which `scrub-check` then drops from
 * the list of values it greps the fixtures for, before printing "clean". A BOM
 * from a hand edit in a Windows editor is one way to get there; a truncated
 * write is another.
 *
 * Exported so the refusal can be driven without a live run.
 */
export function readState(path) {
  if (!existsSync(path)) return { targets: {}, journal: [] };
  // U+FEFF by code point, never as a literal in the source: the formatter
  // rewrites an escape in a regex back into the raw character, and an invisible
  // BOM sitting in a source file is the bug this line exists to absorb.
  const rawText = readFileSync(path, "utf8");
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  try {
    const parsed = JSON.parse(text);
    return { targets: parsed.targets ?? {}, journal: parsed.journal ?? [] };
  } catch (err) {
    throw new ProbeRefusal(
      "unreadable-state",
      `${path} exists but is not parseable JSON (${err instanceof Error ? err.message : String(err)}). It holds ` +
        "the provisioning record and the cleanup journal, and scrub-check cannot look for a secret it cannot " +
        "read. Fix it or delete it deliberately.",
    );
  }
}

/**
 * Write the state file, 0600 where the filesystem carries Unix permissions.
 *
 * `mode` on writeFileSync is the open(2) CREATION mode: it is honoured on POSIX
 * only when the file does not already exist, so a state file that pre-exists
 * with looser bits kept them through every write. chmod after the write fixes
 * that -- and the stat afterwards covers the filesystems where neither has any
 * effect: /mnt/c under WSL (9p/DrvFs without `metadata` leaves it 777, and
 * process.platform there is "linux", not "win32"), network shares, FAT sticks.
 *
 * Exported so the POSIX permission contract can be tested offline.
 */
export function writeState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      chmodSync(path, 0o600);
    } catch {
      // Nothing to do here -- the stat below is what reports it.
    }
    try {
      const mode = statSync(path).mode & 0o777;
      if (mode !== 0o600) {
        console.error(
          `WARNING: ${path} is mode ${mode.toString(8)}, not 0600 -- this filesystem does not carry Unix ` +
            "permissions. It holds an OAuth client secret. Point TS_PROBE_STATE_DIR at a native filesystem.",
        );
      }
    } catch {
      // An unreadable stat right after a successful write is not worth a second
      // diagnostic; the write itself would have thrown.
    }
  }
  return path;
}

/**
 * The cleanup journal, written to disk at every append.
 *
 * Two kinds of entry, because a create cannot be undone by an id that does not
 * exist yet:
 *
 *  - a BREADCRUMB, written before the create is sent. It cannot name the object
 *    -- nothing has been created -- but it says a create is in flight and which
 *    list to sweep, so a process killed mid-request leaves a trail rather than
 *    silence. It is REMOVED once the step has settled (its undo is on disk, or
 *    the create was definitively refused, or nothing was sent), so a breadcrumb
 *    still in the journal means the process died with a create in flight --
 *    and `cleanup` lists it as something to sweep by hand.
 *  - an UNDO, written the moment the response comes back, naming the exact
 *    request that removes it. `node scripts/live-probe.mjs cleanup` replays
 *    these after a crash, and a 404 counts as done, so replaying an
 *    already-cleaned run is harmless.
 */
function journalBreadcrumb(statePath, state, entry) {
  // `v: 2` marks a breadcrumb written by a harness that clears it on settle;
  // journalWork never lets an undo from some later run close one of these.
  const crumb = { ...entry, kind: "breadcrumb", v: 2, at: new Date().toISOString() };
  state.journal.push(crumb);
  writeState(statePath, state);
  return crumb;
}

function clearBreadcrumb(statePath, state, crumb) {
  const index = state.journal.indexOf(crumb);
  if (index === -1) return;
  state.journal.splice(index, 1);
  writeState(statePath, state);
}

/**
 * What `cleanup` has to do with a journal, as three lists, so the filters can
 * be tested without a live run.
 *
 *  - replayable: undos whose request is fully resolved -- an id-addressed one
 *    whose id came back, or a path-addressed one (P6's DELETE of a named
 *    service, P9's POST that empties the search paths) that never needed one.
 *  - manual: undos that cannot be replayed, because the create returned no id
 *    for a path that needs one.
 *  - orphanBreadcrumbs: creates that were in flight when the process died --
 *    any breadcrumb still in the journal. A tagged (`v: 2`) breadcrumb is
 *    cleared when its step settles, so one that is still here is in flight
 *    whatever came after it: an undo journalled for the same probe and step by
 *    a LATER run (run does not refuse a journal with open entries) says nothing
 *    about this run's create. Only an untagged breadcrumb, written before
 *    breadcrumbs were cleared, counts as settled by a same-step undo after it.
 *
 * Exported for the offline suite.
 */
export function journalWork(journal) {
  const open = (entry) => entry.done !== true;
  const replayable = journal.filter((entry) => entry.kind === "undo" && open(entry) && entry.needsManualSweep !== true);
  const manual = journal.filter((entry) => entry.kind === "undo" && open(entry) && entry.needsManualSweep === true);
  const orphanBreadcrumbs = journal.filter(
    (crumb) =>
      crumb.kind === "breadcrumb" &&
      open(crumb) &&
      (crumb.v === 2 ||
        !journal.some(
          (entry) =>
            entry.kind === "undo" &&
            entry.probeId === crumb.probeId &&
            entry.step === crumb.step &&
            String(entry.at) >= String(crumb.at),
        )),
  );
  return { replayable, manual, orphanBreadcrumbs };
}

function journalUndo(statePath, state, entry) {
  state.journal.push({ ...entry, kind: "undo", at: new Date().toISOString(), done: false });
  writeState(statePath, state);
}

/* ------------------------------------------------------------- printing -- */

function planHeader(plan) {
  return [
    `${plan.probeId}   [${plan.safetyClass}]${plan.requiresTargetKind ? `  target: ${plan.requiresTargetKind}` : ""}`,
    `  settles:     ${plan.settles.join(", ")}`,
    `  question:    ${plan.question}`,
    `  credential:  ${plan.credentialNeeds}`,
    `  blast:       ${plan.blastRadius}`,
    `  cleanup:     ${plan.cleanup}`,
    `  methods:     ${plan.methods.join(", ")}${plan.allowBareTailnetGet ? "  (+ bare /tailnet/-/ GET)" : ""}`,
    `  recording:   ${plan.countsOnly === true ? "counts only, on every target" : "counts only, unless the target is one this harness provisioned and attested"}`,
  ];
}

function outcomeLines(plan) {
  const lines = ["  outcomes:"];
  for (const row of plan.outcomes ?? []) lines.push(`    - ${row.when}`, `      -> ${row.ship}`);
  return lines;
}

function notImplementedLines() {
  const lines = ["", "NOT IMPLEMENTED (by design, not by omission):"];
  for (const entry of NOT_IMPLEMENTED) {
    lines.push(`  ${entry.probeId}`, `    why:     ${entry.why}`, `    instead: ${entry.instead}`);
  }
  return lines;
}

/* ------------------------------------------------------------- dry runs -- */

function dryRunPlan(plan, ctx, log) {
  for (const line of planHeader(plan)) log(line);
  for (const line of outcomeLines(plan)) log(line);
  log("  requests, in order:");
  const steps = plan.steps(ctx);
  for (const step of steps) {
    const tags = [];
    if (step.optional) tags.push("optional: sent only with --with-optional");
    if (step.requires?.attestedTarget) tags.push("attested target only");
    if (step.requires?.targetKind) tags.push(`target ${step.requires.targetKind} only`);
    if (step.requires?.flag) tags.push(`needs --${step.requires.flag}`);
    if (step.credentialTarget) tags.push(`credential ${step.credentialTarget}`);
    if (step.abortUnlessStatus !== undefined) {
      tags.push(`anything but ${allowedPrecheckStatuses(step).join("/")} ends the plan`);
    }
    log(`    [${String(step.n).padStart(2, " ")}]${tags.length > 0 ? ` (${tags.join("; ")})` : ""}`);
    for (const line of describePlannedStep(step, { tailnetId: ctx.tailnetId ?? "{T}", indent: "      " })) log(line);
    if (step.expect) log(`        expect:  ${step.expect}`);
  }
  log("");
  return steps.length;
}

/* ---------------------------------------------------------- module load -- */

/**
 * Load a module from the PINNED build. Everything the harness imports from the
 * package -- api.js for apiRequest and the OAuth cache reset, tools/*.js for
 * the CURRENT arms -- comes from the same pinned directory, so one cache reset
 * covers one module instance.
 */
async function loadPinned(pinned, relPath) {
  return import(pathToFileURL(resolve(pinned.dir, relPath)).href);
}

/**
 * The pinned api.js, refused when it lacks the cache reset every command calls
 * before its first request. Tags v0.20.2 (api.ts:51) and v0.23.4 (api.ts:87)
 * both export it; a build named by an overridden TS_PROBE_PINNED_VERSION, or a
 * later release, might not, and "is not a function" after the credentials are
 * applied is a worse place to find out.
 */
async function loadPinnedApi(pinned) {
  const api = await loadPinned(pinned, "api.js");
  for (const name of ["__resetOAuthTokenCacheForTests", "apiRequest"]) {
    if (typeof api[name] !== "function") {
      throw new ProbeRefusal(
        "pinned-build-shape",
        `The pinned build at ${pinned.dir} (v${pinned.version}) does not export ${name} from api.js, which the ` +
          "harness needs before it sends anything. Point TS_PROBE_PINNED_DIST at a build that does.",
      );
    }
  }
  return api;
}

function findTool(tools, name) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`Tool not found in the pinned build: ${name}`);
  return tool;
}

/* ------------------------------------------------------------- run core -- */

/** A `{name}` placeholder nothing has filled in. */
const PLACEHOLDER_RE = /\{[A-Za-z][A-Za-z0-9_]*\}/;

function resolvePath(path, tailnetId, state, { allowUnresolved = false } = {}) {
  let out = String(path).replace(/\{T\}/g, tailnetId);
  for (const [key, value] of Object.entries(state ?? {})) {
    if (value === undefined || value === null) continue;
    out = out.replace(new RegExp(`\\{${key}\\}`, "g"), String(value));
  }
  // An unresolved placeholder means the id this step depends on never arrived
  // -- the create 4xx'd, or a plan named a key nothing fills. Sending a literal
  // "{W}" would address an object that does not exist, so refuse instead. The
  // egress guard would also refuse it as an unregistered id; this says WHY.
  const leftover = PLACEHOLDER_RE.exec(out);
  if (leftover && !allowUnresolved) {
    throw new ProbeRefusal(
      "unresolved-placeholder",
      `Refusing ${out}: ${leftover[0]} was never filled in. The step it depends on did not return an id, so ` +
        "there is nothing to address.",
    );
  }
  return out;
}

/**
 * A harness-local request that carries an explicit bearer. Used only where
 * apiRequest cannot help: the token mints, and the discriminator GETs that must
 * run under one specific minted token rather than under whatever api.ts would
 * build from the environment.
 *
 * Exported so the offline tests can assert what it hands the fixture without
 * driving a live run: it reads `fetch` off the global at call time, which is
 * the same property the recorder wraps and the tests stub.
 */
export async function rawRequest(method, path, { bearer, body, form, headers = {} } = {}) {
  const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(RAW_REQUEST_TIMEOUT_MS) };
  if (bearer) init.headers.Authorization = `Bearer ${bearer}`;
  if (form) {
    init.headers["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = new URLSearchParams(form);
  } else if (body !== undefined && body !== null) {
    init.headers["Content-Type"] = init.headers["Content-Type"] ?? "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  let res;
  let text;
  try {
    res = await fetch(`${API_BASE}${path}`, init);
    text = await res.text();
  } catch (err) {
    // A timeout arrives as a TimeoutError DOMException, and an outer abort as
    // an AbortError. Either way the useful fact is WHICH request gave up and
    // after how long -- the raw "This operation was aborted" says neither.
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      throw new Error(
        `${method} ${path} did not answer within ${RAW_REQUEST_TIMEOUT_MS / 1000}s and was aborted ` +
          "(RAW_REQUEST_TIMEOUT_MS in scripts/live-probe.mjs). Nothing was recorded for this step.",
      );
    }
    throw err;
  }
  const { parsed, raw } = parseBody(text, res.headers.get("content-type") ?? "");
  // What comes back here becomes the fixture's `envelope`, so it obeys the rule
  // recordResponse already applies to a wire body: a RAW body is kept only when
  // nothing parsed. The parsed copy has been through key-name redaction and the
  // raw text has not, and the bodies this function reads are token mints -- so
  // `parsed.access_token` read `<redacted>` while `raw` beside it held the
  // literal token. That it did not leak a real one rested on Tailscale's tokens
  // carrying a `tskey-` prefix that scrubString happens to catch, which is
  // nothing this harness controls.
  return { status: res.status, ok: res.ok, parsed, raw: parsed === null ? raw : null };
}

/**
 * The key an object's OWN id lives under. Most objects use `id`; the webhook
 * object uses `endpointId` (the OpenAPI spec's Webhook schema, and the
 * `/webhooks/{endpointId}` path parameter).
 */
const OWN_ID_KEYS = new Set(["id", "endpointId"]);
/** Every id-shaped key: own ids plus references to devices. */
const ID_KEYS = new Set([...OWN_ID_KEYS, "deviceId", "nodeId"]);

export function collectIds(value, into) {
  if (value === null || value === undefined) return into;
  if (Array.isArray(value)) {
    for (const entry of value) collectIds(entry, into);
    return into;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (ID_KEYS.has(key) && typeof entry === "string") into.push(entry);
      else collectIds(entry, into);
    }
  }
  return into;
}

/**
 * The ids of the objects a create response IS -- the top-level object's own
 * id, or each top-level array element's -- and never an id nested inside one
 * (an owner record, a referenced device). Only these get an undo journalled:
 * a nested foreign id would queue a DELETE against an object the run did not
 * create.
 */
export function createdIds(value) {
  const ownId = (obj) => {
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return [];
    for (const key of OWN_ID_KEYS) if (typeof obj[key] === "string") return [obj[key]];
    return [];
  };
  return Array.isArray(value) ? value.flatMap(ownId) : ownId(value);
}

/**
 * The keys a device object carries its OWN identity under. `nodeId` is here
 * as well as `id` because the API accepts either form in a /device/{id} path
 * and collectIds registers both with the egress guard: matched on `id` alone,
 * a TS_PROBE_DEVICE_ID given as a nodeId never resolved to its device, and the
 * guard then admitted the writes with the hostname never looked at.
 */
const DEVICE_OWN_ID_KEYS = new Set([...OWN_ID_KEYS, "nodeId"]);

/**
 * The device object whose OWN id is deviceId, or null. Matches only an own-id
 * key (`id` or `nodeId`), never a deviceId REFERENCE: a device-invite
 * response carries `deviceId` pointing at the shared device, and resolving
 * that reference would refuse the probe over an object that is not the device
 * and carries no hostname. Responses that merely reference the device stay
 * silent here; the devices-list response, where the device IS an object with
 * a hostname, is what the check runs on.
 */
function findDeviceObject(value, deviceId) {
  if (value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const hit = findDeviceObject(entry, deviceId);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of DEVICE_OWN_ID_KEYS) {
    if (value[key] === deviceId) return value;
  }
  for (const entry of Object.values(value)) {
    const hit = findDeviceObject(entry, deviceId);
    if (hit) return hit;
  }
  return null;
}

/**
 * The seeded device id (TS_PROBE_DEVICE_ID) names a REAL object on whatever
 * tailnet the probe runs against, and the devices-list registration admits
 * every id a list returns -- so once a response contains the seeded id, confirm
 * the object it names is one of this harness's throwaway nodes.
 *
 * Without this, --allow-real-reversible=P3 on an unattested target (which
 * skips the preflight emptiness check) would let a real device pass the id
 * guard and take the share-invite writes meant for the probe node. Plans
 * without a non-GET {deviceId} step never reach here, so the read-only probes
 * gain no refusal.
 *
 * Returns true only when the response held the device AND its hostname is a
 * probe node's -- the positive resolution executeStep requires before the
 * first non-GET {deviceId} step. "Not in this response" is false, not a pass.
 *
 * Exported so the refusal can be tested without driving a live run.
 */
export function assertSeededDeviceIsProbeNode(
  responseBody,
  seededDeviceId,
  { probeNamePrefix = PROBE_NAME_PREFIX } = {},
) {
  if (!seededDeviceId) return false;
  const device = findDeviceObject(responseBody, seededDeviceId);
  if (!device) return false; // not in this response, so nothing is known about the device yet
  const hostname = typeof device.hostname === "string" ? device.hostname : null;
  if (hostname?.startsWith(probeNamePrefix)) return true;
  throw new ProbeRefusal(
    "seeded-device-not-a-probe-node",
    `TS_PROBE_DEVICE_ID resolves to device ${JSON.stringify(seededDeviceId)} whose hostname is ` +
      `${JSON.stringify(hostname)}, which does not start with ${JSON.stringify(probeNamePrefix)}. Refusing: a real ` +
      "device on this target would take the writes meant for the throwaway probe node.",
  );
}

/**
 * Whether a plan's non-GET steps address {deviceId} -- the only condition
 * under which the seeded-device check in executeStep can fire, so plans
 * without such steps get no refusal from it. Must be called with the run ctx:
 * plans like P1/P17 read ctx.now inside steps(ctx), so a no-arg call would
 * throw on them. Exported so the offline plan gate can pin which plans arm
 * the check without driving a live run.
 */
export function planSeedsDeviceWrites(plan, ctx) {
  return plan.steps(ctx).some((step) => step.method !== "GET" && String(step.path).includes("{deviceId}"));
}

function skipReason(step, ctx) {
  if (step.requires?.attestedTarget && !ctx.targetIsAttested) {
    return "the target is not attested as disposable, and this step runs only on one that is";
  }
  // `optional` used to be a dry-run label and nothing else, so an "optional"
  // step was sent on every run. It is opt-in now: a reviewer approving a run
  // without --with-optional approves the plan minus these lines.
  if (step.optional === true && ctx.flags?.["with-optional"] !== true) {
    return "it is optional and --with-optional was not passed";
  }
  // G6's GET-only drop. The egress guard refuses the request anyway, but a
  // refusal stops the whole run; a step the harness knows it must not send is
  // better skipped with the reason printed.
  if (ctx.readOnlyDrop && step.method !== "GET" && !String(step.path).startsWith("/oauth/token")) {
    return `${ctx.probeSafetyClass} on an unattested target is GET-only egress (--allow-real-readonly), and this step is a ${step.method}`;
  }
  if (step.requires?.targetKind && step.requires.targetKind !== ctx.targetKind) {
    return `it needs a ${step.requires.targetKind} target and this one is ${ctx.targetKind}`;
  }
  if (step.requires?.flag && ctx.flags[step.requires.flag] !== true) {
    return `--${step.requires.flag} was not passed`;
  }
  return null;
}

/**
 * The form fields that are CREDENTIALS. A plan spells these as a display
 * placeholder naming the variable it wants (`<TS_PROBE_CREATING_CLIENT_ID>`)
 * so the dry run says where the value comes from; the runner substitutes the
 * real value, and refuses when there is none rather than posting the
 * placeholder to the token endpoint as if it were a client id.
 */
export const FORM_CREDENTIAL_KEYS = new Set(["client_id", "client_secret"]);

/**
 * The `ctx.ids` keys the runner seeds from the environment before a plan's
 * first step, so a plan may write `{sinkA}` in a tool input and have it
 * resolved rather than sending the literal. If the variable is unset, every
 * step naming it is skipped with the reason logged, and nothing is sent. The names are the TS_PROBE_* ones readProbeEnv already uses.
 *
 * Exported because the offline plan gate checks that every `{placeholder}` a
 * step writes is one something actually fills; hard-coding that list in the
 * test would let the two drift.
 */
export const SEEDED_ID_KEYS = ["deviceId", "sinkA", "sinkB"];

/**
 * Build the urlencoded body of a token mint.
 *
 * A plan spells a credential field as the display placeholder naming the
 * variable it wants, so the DRY RUN says out loud where the value will come
 * from. That only works if the real run substitutes it -- and, when there is
 * nothing to substitute, refuses. Posting `<TS_PROBE_DOWNSCOPE_CLIENT_ID>` to
 * the token endpoint as if it were a client id would record an authentication
 * failure as if it were an answer about scopes.
 *
 * Exported so the refusal can be tested without driving a live run.
 */
export function resolveMintForm(plan, step, ctx) {
  const form = {};
  for (const [key, value] of Object.entries(step.form ?? {})) {
    const supplied = ctx.formValues?.[key];
    if (supplied !== undefined) {
      form[key] = supplied;
      continue;
    }
    if (FORM_CREDENTIAL_KEYS.has(key)) {
      throw new ProbeRefusal(
        "missing-mint-credential",
        `${plan.probeId} step ${step.n} mints a token with ${key} from ${ctx.mintCredentialLabel}, which is ` +
          `unset. Refusing to POST ${String(value)} to the token endpoint as if it were a credential. Set ` +
          `${ctx.mintCredentialLabel}, or run a probe that does not mint.`,
      );
    }
    form[key] = resolvePath(String(value), ctx.tailnetId, ctx.ids);
  }
  return form;
}

/**
 * Did the shipped handler emit the request the plan said it would?
 *
 * The declared preview is a REVIEW artefact, not the truth, so a difference is
 * a NOTE rather than a refusal. Path and query are compared SEPARATELY: a
 * substring test over the whole thing reported every step that carries a query
 * string as a mismatch, because the handler builds its params in its own order.
 */
export function comparePlannedRequest(declaredPath, recordedPath) {
  const [declared, declaredQuery = ""] = String(declaredPath).split("?");
  const [recorded, recordedQuery = ""] = String(recordedPath).split("?");
  if (declared !== recorded) return `emitted ${recorded}, not the planned ${declared}`;

  const want = new URLSearchParams(declaredQuery);
  const got = new URLSearchParams(recordedQuery);
  const show = (params, key) => (params.has(key) ? params.getAll(key).sort().join(",") : "<absent>");
  const differing = [...new Set([...want.keys(), ...got.keys()])]
    .sort()
    .filter((key) => show(want, key) !== show(got, key));
  if (differing.length === 0) return null;
  return `emitted query ${differing.map((key) => `${key}=${show(got, key)} (planned ${show(want, key)})`).join("; ")}`;
}

/**
 * The cleanup sweep: replay every undo THIS probe journalled in THIS run.
 *
 * A plan's final cleanup step cannot name the objects it deletes -- several
 * creates register several ids, and the last one to land would be the only one
 * a single `{id}` could address. The journal already holds one fully resolved
 * undo per created object, written the moment the id came back, so the sweep
 * replays those: one request each, marked done as it goes, so a later
 * `cleanup --execute` has nothing left to do.
 */
async function runSweep(plan, step, ctx, log) {
  // Every replayable undo, not only an id-addressed one: P6's DELETE of a
  // named service and P9's POST that empties the search paths are fully
  // resolved paths with no id, and filtering on `undo.id` dropped them.
  //
  // And only THIS run's: filtered on probeId alone, a sweep also replayed the
  // open undos an EARLIER run of the same probe left behind -- objects the
  // operator may have chosen to keep for inspection, and requests this run's
  // review never listed. Those stay for `cleanup --execute`, which is the
  // command that replays a journal across runs. An undo with no runId (written
  // before runs were stamped) is never this run's.
  const mine = journalWork(ctx.state.journal).replayable.filter((entry) => entry.probeId === plan.probeId);
  const pending = mine.filter((entry) => entry.runId != null && entry.runId === ctx.runId);
  // Skipped, not forgotten: say how many an earlier run left open, so a sweep
  // that sends nothing does not read as a clean journal.
  const earlier = mine.length - pending.length;
  if (earlier > 0) {
    log(
      `    [${step.n}] SWEEP -- ${earlier} open undo(s) for ${plan.probeId} from an earlier run are left alone; ` +
        "replay them with `cleanup --execute`",
    );
  }
  if (pending.length === 0) {
    log(`    [${step.n}] SWEEP -- nothing was created by this probe in this run, so there is nothing to undo`);
    return { swept: 0 };
  }
  let index = 0;
  for (const entry of pending) {
    index += 1;
    const label = `${step.n}.${index}`;
    ctx.recorder.setContext({ probeId: plan.probeId, step: label, arm: step.arm, derive: null });
    ctx.guard.setContext({ probeId: plan.probeId, step: label, credentialTarget: ctx.credentialTarget });
    let envelope;
    try {
      envelope = await ctx.api.apiRequest(entry.undo.method, entry.undo.path, entry.undo.body ?? undefined);
    } catch (err) {
      if (err instanceof ProbeRefusal) throw err;
      envelope = { ok: false, status: 0, error: String(err instanceof Error ? err.message : err) };
    }
    // A 404 counts as done: the object is gone, which is the point.
    entry.done = envelope?.ok === true || envelope?.status === 404;
    writeState(ctx.statePath, ctx.state);
    const fixture = ctx.recorder.buildFixture({
      probeId: plan.probeId,
      step: label,
      arm: step.arm,
      envelope,
      note: step.note ?? step.expect ?? null,
    });
    const written = ctx.recorder.writeFixture(join(FIXTURE_ROOT, plan.probeId), fixture);
    log(
      `    [${label}] ${step.arm} ${entry.undo.method} ${entry.undo.path} -> ${fixture.response?.status ?? "no response"}` +
        `${entry.done ? "" : "  STILL PENDING"}`,
    );
    log(`         fixture: ${written}`);
  }
  return { swept: pending.length };
}

/**
 * Unbind the placeholder a `registers: "id"` step would have filled. Called
 * whenever such a step ends without an id -- skipped, or answered with none --
 * so a later step naming that placeholder is skipped as unresolved rather
 * than addressing whatever an earlier step left there.
 */
function clearRegisteredId(step, ctx) {
  // Set to undefined rather than deleted: resolvePath treats the two alike.
  if (step.registers === "id" && ctx.ids) ctx.ids[step.idKey ?? "id"] = undefined;
}

/**
 * The statuses a precheck may answer without ending the plan. `abortUnlessStatus`
 * is one status (P6: only a 404) or a list (P10: any answer that proves the PUT
 * did not create anything -- a 404, 405 or 400 -- may go on).
 */
function allowedPrecheckStatuses(step) {
  return Array.isArray(step.abortUnlessStatus) ? step.abortUnlessStatus : [step.abortUnlessStatus];
}

/** A step that undoes the plan's own work: its cleanup arm, or a journal sweep. */
function isCleanupStep(step) {
  return step.arm === "cleanup" || step.sweep === "journal";
}

/**
 * Run a plan's steps in order, and keep its cleanup steps running after a
 * refusal.
 *
 * A refusal part-way through (an egress block, a minted-token step with no
 * mint step before it, an unresolved seeded device) still ends the PROBE: no further probe step is
 * sent, and the refusal is re-thrown once the loop is done, so the run exits
 * exactly as it did before. What changed is that the plan's cleanup steps are
 * no longer dropped with it -- they are the requests that remove what the
 * earlier steps created, each still goes through executeStep and the egress
 * guard, and one of them failing does not stop the next.
 *
 * Exported so the offline suite can drive it with a fake ctx.
 */
export async function runPlanSteps(plan, steps, ctx, log) {
  let failure = null;
  for (const step of steps) {
    // A failed PRECHECK skips the cleanup steps too: nothing has been created
    // yet, and P6's cleanup would DELETE the existing service it just found.
    if (failure && (failure.skipCleanup === true || !isCleanupStep(step))) continue;
    const blockedBefore = ctx.guard.blockedRequests.length;
    try {
      await executeStep(plan, step, ctx, log);
      // apiRequest turns a thrown fetch into an envelope and RETRIES it on
      // GET/PUT/DELETE, so a guard refusal raised inside the fetch wrapper
      // would otherwise be swallowed into a failed-request result and tried
      // three more times. The request never left the process either way; this
      // turns it back into the hard stop it is supposed to be.
      const blocked = ctx.guard.blockedRequests;
      if (blocked.length > blockedBefore) {
        const first = blocked[blockedBefore];
        throw new ProbeRefusal(
          "egress-blocked",
          `${plan.probeId} step ${step.n} tried to send ${first.method} ${first.url} and the egress guard ` +
            `refused it (${first.why}). Nothing was sent. Stopping the run rather than continuing past a ` +
            "request the plan did not account for.",
        );
      }
    } catch (err) {
      const what = err instanceof ProbeRefusal ? err.code : String(err instanceof Error ? err.message : err);
      if (failure) {
        log(`    [${step.n}] cleanup step FAILED as well (${what}) -- the remaining cleanup steps still run`);
        continue;
      }
      failure = err;
      log(
        err?.skipCleanup === true
          ? `    [${step.n}] STOPPED (${what}) -- nothing further is sent, cleanup steps included`
          : `    [${step.n}] STOPPED (${what}) -- no further probe step is sent; this plan's cleanup steps still run`,
      );
    }
  }
  if (failure) throw failure;
}

/**
 * Exported so the offline suite can drive the seeded-device wiring with a
 * fake ctx: the helper (assertSeededDeviceIsProbeNode) and the plan pin
 * (planSeedsDeviceWrites) are tested, but the four lines in here that connect
 * them are what the safety property actually rides on.
 */
export async function executeStep(plan, step, ctx, log) {
  const skip = skipReason(step, ctx);
  if (skip) {
    clearRegisteredId(step, ctx);
    // A skipped mint is a mint that did not succeed: the token an EARLIER mint
    // left must not answer for the arms that follow this one.
    if (step.form) {
      ctx.mintedBearer = null;
      ctx.mintAttempted = true;
    }
    log(`    [${step.n}] SKIPPED -- ${skip}`);
    if (step.arm === "cleanup" && step.sweep !== "journal") journalSkippedCleanup(plan, step, ctx, skip, log);
    return { skipped: skip };
  }

  // Before resolvePath: a sweep step's declared path is documentation, and its
  // `{id}` is deliberately not one ctx.ids can fill.
  if (step.sweep === "journal") return runSweep(plan, step, ctx, log);

  // An unfilled placeholder skips THIS step, it does not end the run. The id a
  // step depends on failing to arrive is an outcome plans expect (P8's
  // optional federated key, P10's "400 expected" create), and ending the run
  // there also dropped the plan's own cleanup sweep and every independent arm
  // after it. Nothing is sent and no fixture is written: there is no exchange
  // to record. Both the path and a tool's input are checked before anything
  // is dispatched.
  const path = resolvePath(step.path, ctx.tailnetId, ctx.ids, { allowUnresolved: true });
  const toolInputText = step.tool
    ? resolvePath(JSON.stringify(step.tool.input ?? {}), ctx.tailnetId, ctx.ids, { allowUnresolved: true })
    : null;
  const unfilled = PLACEHOLDER_RE.exec(path) ?? (toolInputText === null ? null : PLACEHOLDER_RE.exec(toolInputText));
  if (unfilled) {
    const reason =
      `${unfilled[0]} was never filled in: the step it depends on returned no id, or the TS_PROBE_* variable that ` +
      "seeds it is unset, so there is nothing to address. Nothing was sent and no fixture was written";
    clearRegisteredId(step, ctx);
    log(`    [${step.n}] SKIPPED -- ${reason}`);
    return { skipped: reason };
  }

  // Fail closed on the seeded device: a write to /device/{deviceId}/... goes
  // out only after a response in THIS run showed that id (or nodeId) belongs
  // to a probe-named node. "The device was not in any response" used to pass,
  // which left the egress guard's listed-id registration as the only check.
  if (
    ctx.seededDeviceWrites &&
    step.method !== "GET" &&
    String(step.path).includes("{deviceId}") &&
    ctx.seededDeviceResolved !== true
  ) {
    throw new ProbeRefusal(
      "seeded-device-unresolved",
      `${plan.probeId} step ${step.n} is a ${step.method} to the device TS_PROBE_DEVICE_ID names, but no response ` +
        `in this run has shown that device with a hostname starting with ${JSON.stringify(PROBE_NAME_PREFIX)}. ` +
        "Refusing: nothing has shown it is the throwaway probe node rather than a real device.",
    );
  }

  // A step may take its body from an earlier step's response -- P4b writes the
  // DNS document back unchanged, and P4c/P5 restore the baseline they captured.
  // The source is the UNREDACTED value held in memory for this run only; the
  // redacted copy on disk would round-trip a "{tailnet}" placeholder into a
  // live write.
  let body = step.body;
  if (step.bodyFromStep !== undefined) {
    body = ctx.responses[step.bodyFromStep];
    if (body === undefined || body === null) {
      throw new ProbeRefusal(
        "missing-source-step",
        `${plan.probeId} step ${step.n} writes back the response of step ${step.bodyFromStep}, but that step ` +
          "returned nothing. Refusing to send an empty document to a replace-all endpoint.",
      );
    }
  }

  ctx.recorder.setContext({ probeId: plan.probeId, step: step.n, arm: step.arm, derive: step.derive ?? null });
  ctx.guard.setContext({
    probeId: plan.probeId,
    step: step.n,
    credentialTarget: step.credentialTarget ?? ctx.credentialTarget,
  });

  // Written here, after every skip, rather than before the step is looked at:
  // a skipped step sends nothing and must not leave a trail that reads as a
  // create in flight.
  const blockedBefore = ctx.guard.blockedRequests?.length ?? 0;
  const crumb = step.undo
    ? journalBreadcrumb(ctx.statePath, ctx.state, {
        probeId: plan.probeId,
        runId: ctx.runId ?? null,
        step: step.n,
        aboutToSend: `${step.method} ${path}`,
        sweep: plan.cleanup,
      })
    : null;

  let envelope = null;
  try {
    if (step.form) {
      // Cleared BEFORE the mint and set only when it succeeds. Left in place, a
      // failed mint handed the previous step's token to the arms that follow,
      // and they recorded that token's answer under this mint's label (P15's
      // scoped mint failing left the full-scope token; P9's targeted mint
      // failing left the untargeted one). With it cleared they are skipped
      // below instead. `mintAttempted` is what tells that skip apart from a
      // plan that never minted at all.
      ctx.mintedBearer = null;
      ctx.mintAttempted = true;
      const form = resolveMintForm(plan, step, ctx);
      envelope = await rawRequest("POST", path, { form });
      if (envelope.ok === true && typeof envelope.parsed?.access_token === "string") {
        ctx.mintedBearer = envelope.parsed.access_token;
      }
    } else if (step.credentialTarget === "creating" || step.credentialTarget === "minted") {
      // The arms that must run under the token an earlier step minted rather
      // than under whatever api.ts would build from the environment. Without
      // this branch the step would go out with the ordinary target credential
      // and the fixture would record that credential's answer to a question
      // about the minted one.
      if (!ctx.mintedBearer && ctx.mintAttempted === true) {
        // The most recent mint in this plan failed (or was skipped). A rejected
        // mint is an outcome P9 and P15 list, so this skips THIS step the way
        // an unfilled placeholder does, and the independent arms after it still
        // run. Nothing was sent, so there is no exchange to record.
        const reason =
          "it runs under the token the most recent mint step returned, and that mint did not succeed. " +
          "Nothing was sent and no fixture was written";
        clearRegisteredId(step, ctx);
        if (crumb) clearBreadcrumb(ctx.statePath, ctx.state, crumb);
        log(`    [${step.n}] SKIPPED -- ${reason}`);
        return { skipped: reason };
      }
      if (!ctx.mintedBearer) {
        if (crumb) clearBreadcrumb(ctx.statePath, ctx.state, crumb);
        // No mint step has run in this plan at all: the plan is malformed, not
        // unlucky, so this still ends the probe.
        throw new ProbeRefusal(
          "no-minted-token",
          `${plan.probeId} step ${step.n} runs under the token an earlier step minted, but no step in this plan ` +
            "mints one before it. Sending it under the target credential would answer a different question, so it is " +
            "refused instead.",
        );
      }
      envelope = await rawRequest(step.method, path, {
        bearer: ctx.mintedBearer,
        body,
        headers: step.headers,
      });
    } else if (step.tool) {
      const mod = await loadPinned(ctx.pinned, step.tool.module);
      const tools = Object.values(mod).find((value) => Array.isArray(value) && value.some((t) => t?.name));
      const tool = findTool(tools, step.tool.name);
      envelope = await tool.handler(tool.inputSchema.parse(JSON.parse(toolInputText)));
    } else {
      const options = {};
      if (step.headers?.accept) options.accept = step.headers.accept;
      if (step.headers?.["content-type"]) options.contentType = step.headers["content-type"];
      // A string body is raw text (the ACL probes send HuJSON), which apiRequest
      // only passes through unmodified via rawBody. Sending it as `body` would
      // JSON.stringify the text and quote the whole policy.
      if (typeof body === "string") options.rawBody = body;
      envelope = await ctx.api.apiRequest(
        step.method,
        path,
        typeof body === "string" ? undefined : (body ?? undefined),
        Object.keys(options).length > 0 ? options : undefined,
      );
    }
  } catch (err) {
    if (err instanceof ProbeRefusal) throw err;
    envelope = { ok: false, status: 0, error: String(err instanceof Error ? err.message : err) };
  }
  // A write that got past the egress guard may have changed the target, which
  // is what makes a later SKIPPED cleanup step worth shouting about.
  if (!step.form && step.method !== "GET" && (ctx.guard.blockedRequests?.length ?? 0) === blockedBefore) {
    ctx.planWrote = true;
  }

  // Register every id this response handed back, so a later non-tailnet-scoped
  // path is allowed to name it -- and nothing else.
  const responseBody = envelope?.data ?? envelope?.parsed ?? null;
  const ids = collectIds(responseBody, []);
  for (const id of ids) ctx.guard.registerId(id);
  // Only the created objects' own ids name something this run made.
  const created = createdIds(responseBody);

  // The undo goes to disk as soon as the response is in, before the next
  // request -- and before the two refusals below (seeded device, ambiguous
  // register), either of which would otherwise end the probe with the objects
  // it just created unrecorded.
  if (step.undo) journalStepUndo(plan, step, ctx, { envelope, created, blockedBefore, crumb, log });
  if (ctx.seededDeviceWrites && assertSeededDeviceIsProbeNode(responseBody, ctx.ids.deviceId)) {
    ctx.seededDeviceResolved = true;
  }
  // Refuse an ambiguous register BEFORE the binding below picks one: more than
  // one created id would silently bind an arbitrary one -- a later step then
  // names the wrong object and the probe measures something other than its
  // plan. One candidate or none only.
  if (step.registers === "id" && created.length > 1) {
    throw new ProbeRefusal(
      "ambiguous-register",
      `Probe ${plan.probeId} step ${step.n} declares registers: "id" but the response returned ${created.length} candidate ids; ` +
        "the plan must disambiguate before any of them can be bound.",
    );
  }
  if (step.registers === "id" && created.length === 1) {
    // `idKey` is the placeholder later steps write: P7's {W}, P8's {K}/{A}/{F}.
    ctx.ids[step.idKey ?? "id"] = created[0];
  } else {
    // Only a created object's OWN id is ever bound. The fallback to any
    // collected id used to bind a NESTED one -- an owner record, a referenced
    // device -- when the response carried no own id, and the steps after it
    // then wrote to an object this run did not create.
    if (step.registers === "id" && ids.length > 0) {
      log(
        `    [${step.n}] NOTE: the response carried only nested ids (${ids.length}), none of them the created ` +
          "object's own, so nothing is bound and the steps that depend on it are skipped.",
      );
    }
    // No id came back, so the key must not keep an EARLIER step's id: P10
    // reuses {id} for each app it creates, and a failed second create left
    // the first app's id bound, so the steps after it read and wrote app A
    // and recorded the result as app B's.
    clearRegisteredId(step, ctx);
  }
  // Kept in memory only, never written, so `bodyFromStep` can write back the
  // real document rather than its redacted shadow.
  ctx.responses[step.n] = envelope?.data ?? envelope?.parsed ?? null;

  // A plan's own cleanup step that sends exactly a journalled undo's request
  // has done that undo: mark it, so `cleanup --execute` does not replay a
  // path-addressed undo (P6's DELETE, P9's restore) the plan already ran.
  if (step.arm === "cleanup" && (envelope?.ok === true || envelope?.status === 404)) {
    markUndosDone(plan, step, path, body, ctx);
  }

  const fixture = ctx.recorder.buildFixture({
    probeId: plan.probeId,
    step: step.n,
    arm: step.arm,
    tool: step.tool ? { name: step.tool.name, input: step.tool.input } : null,
    envelope,
    note: step.note ?? step.expect ?? null,
  });
  const written = ctx.recorder.writeFixture(join(FIXTURE_ROOT, plan.probeId), fixture);
  log(`    [${step.n}] ${step.arm} ${step.method} ${path} -> ${fixture.response?.status ?? "no response"}`);
  log(`         fixture: ${written}`);

  // When the shipped handler emits something else, say so loudly rather than
  // quietly recording the real request under a plan line that promised a
  // different one. The recorder scrubs the tailnet id out of the path it
  // stored, so the declared path is put through the same substitution first.
  //
  // The recorded path carries the /api/v2 prefix and the declared one does
  // not, so the prefix comes off first -- compared raw, every tool step in
  // every plan reported a mismatch. The declared path goes through the
  // recorder's own scrub when it has one, so a control-plane id it replaced
  // with a placeholder in the fixture is replaced the same way here.
  if (step.tool && fixture.request) {
    const scrub =
      typeof ctx.recorder.scrub === "function"
        ? (text) => ctx.recorder.scrub(text)
        : (text) => (ctx.tailnetId ? text.split(ctx.tailnetId).join("{tailnet}") : text);
    const recordedPath = String(fixture.request.path);
    const recorded = recordedPath.startsWith(`${API_PREFIX}/`) ? recordedPath.slice(API_PREFIX.length) : recordedPath;
    const difference = comparePlannedRequest(scrub(path), recorded);
    if (difference) log(`         NOTE: the handler ${difference}.`);
  }

  // A PRECHECK that a plan's safety rests on (P6: "it must never touch an
  // existing service") is enforced here, after its own fixture is written so
  // the answer that stopped the plan is on disk. Marked skipCleanup, because
  // nothing has been created yet and a cleanup step could only touch the
  // pre-existing object the precheck found. A precheck that may itself have
  // created something (P10's PUT to an absent id, answered 2xx) declares an
  // `undo`, which journalStepUndo above has already put on disk for
  // `cleanup --execute`.
  if (step.abortUnlessStatus !== undefined && !allowedPrecheckStatuses(step).includes(envelope?.status)) {
    const refusal = new ProbeRefusal(
      "precheck-abort",
      `${plan.probeId} step ${step.n} is a precheck that must answer ${allowedPrecheckStatuses(step).join(" or ")}, ` +
        `and it answered ${envelope?.status ?? "nothing"}. Stopping the whole plan, cleanup steps included: ` +
        "every later step would touch an object this run did not make" +
        (step.undo ? "; anything the precheck itself made is journalled for `cleanup --execute`." : "."),
    );
    refusal.skipCleanup = true;
    throw refusal;
  }
  return { fixture };
}

/**
 * Journal the undo for a step that declares one, then clear its breadcrumb.
 *
 * - Nothing went out (the egress guard refused it, or the handler failed before
 *   calling fetch): no undo, there is nothing to remove.
 * - A definitive 4xx with no created id on an `{id}` undo (P10 step 7's "400
 *   expected", P2's wrong-shape create): no undo. Journalling one made
 *   `cleanup` exit 1 and ask the operator to hand-sweep an object that never
 *   existed. A path-addressed undo is journalled even after a 4xx, see below.
 * - Otherwise one undo per CREATED id when the undo path names `{id}` -- never
 *   one per nested id, see createdIds -- or a single undo when it does not. It
 *   is replayable when its path resolved completely, whether or not an id came
 *   back: P6's DELETE of a named service and P9's POST that empties the search
 *   paths need none. Only an `{id}` path with no id is a manual sweep.
 */
function journalStepUndo(plan, step, ctx, { envelope, created, blockedBefore, crumb, log }) {
  const blocked = (ctx.guard.blockedRequests?.length ?? 0) > blockedBefore;
  const attempts =
    typeof ctx.recorder.attemptsFor === "function" ? ctx.recorder.attemptsFor(plan.probeId, step.n) : null;
  const nothingSent = blocked || (attempts !== null && attempts.length === 0);
  const status = Number(envelope?.status);
  const takesId = String(step.undo.path).includes("{id}");
  // The 4xx skip is for `{id}` undos only. A path-addressed undo names an
  // object that a LATER step can create without declaring an undo of its own
  // -- P6's step 2 declares the DELETE, but steps 4 and 6 PUT the same service,
  // and "step 2 400, step 4 200" is one of its expected outcomes. Journalled
  // anyway, the undo is harmless: a 404 on replay counts as done, and the
  // plan's own cleanup step closes it through markUndosDone.
  const refused = takesId && envelope?.ok !== true && status >= 400 && status < 500 && created.length === 0;
  if (nothingSent) {
    log(`    [${step.n}] nothing was sent, so no undo is journalled`);
  } else if (refused) {
    log(`    [${step.n}] the create was refused (HTTP ${status}), so there is nothing to undo`);
  } else {
    for (const id of takesId && created.length > 0 ? created : [null]) {
      // `id: null` overrides any id an earlier step left in ctx.ids, so an
      // `{id}` path with no id of its own stays unresolved instead of naming
      // somebody else's object.
      const undoPath = resolvePath(step.undo.path, ctx.tailnetId, takesId ? { ...ctx.ids, id } : ctx.ids, {
        allowUnresolved: true,
      });
      journalUndo(ctx.statePath, ctx.state, {
        probeId: plan.probeId,
        // Which invocation wrote it, so a plan's journal sweep replays only its
        // own run's undos -- see runSweep.
        runId: ctx.runId ?? null,
        step: step.n,
        undo: { id, method: step.undo.method, path: undoPath, body: step.undo.body ?? null },
        // Unresolved, so this cannot be replayed automatically. Say so in the
        // journal rather than leaving a line that looks actionable.
        needsManualSweep: PLACEHOLDER_RE.test(undoPath),
      });
    }
  }
  if (crumb) clearBreadcrumb(ctx.statePath, ctx.state, crumb);
}

/**
 * A plan's own cleanup step was SKIPPED -- P5's step 11 restores the split-DNS
 * baseline with a replace-all PUT and is attested-target only, so on a real
 * tailnet it never runs. Whatever the earlier writes left behind is then on the
 * target with no undo journalled for it: step 2 seeds a domain that only the
 * arms under test (the behaviour in question) remove.
 *
 * Silence there read as a clean run. So, when this run has sent a write for
 * the plan, say so loudly and journal a manual-sweep entry naming the plan's
 * own cleanup text, which `cleanup` lists (and exits 1 on) until the operator
 * has checked by hand and run `cleanup --ack-manual`.
 */
function journalSkippedCleanup(plan, step, ctx, why, log) {
  if (ctx.planWrote !== true || !ctx.state?.journal) return;
  const path = resolvePath(step.path, ctx.tailnetId, ctx.ids, { allowUnresolved: true });
  log(
    `    [${step.n}] RESIDUE -- this cleanup step was skipped (${why}) after the plan had written to the target. ` +
      `What it would have removed may still be there. Check by hand: ${plan.cleanup}`,
  );
  journalUndo(ctx.statePath, ctx.state, {
    probeId: plan.probeId,
    runId: ctx.runId ?? null,
    step: step.n,
    undo: { id: null, method: step.method, path, body: null },
    needsManualSweep: true,
    residue: `cleanup step skipped (${why}); ${plan.cleanup}`,
  });
}

/** Mark done every open undo of this probe whose request this cleanup step just sent. */
function markUndosDone(plan, step, path, body, ctx) {
  if (!ctx.state?.journal) return;
  const sameBody = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  let changed = false;
  for (const entry of journalWork(ctx.state.journal).replayable) {
    if (entry.probeId !== plan.probeId) continue;
    if (entry.undo.method !== step.method || entry.undo.path !== path || !sameBody(entry.undo.body, body)) continue;
    entry.done = true;
    changed = true;
  }
  if (changed) writeState(ctx.statePath, ctx.state);
}

/**
 * Everything that must hold before a plan sends its first request, in one
 * place a test can call directly.
 *
 * It exists because these checks used to be spread across runLive, where the
 * only way to exercise them was to drive a live --execute run. Two of them were
 * quietly missing as a result: G2's age and naming rules were validated where
 * the provisioning record is WRITTEN but never again where it is USED, and
 * G6's documented GET-only drop for a safe-read-only probe on an unattested
 * target was never applied to the egress guard at all.
 *
 * Returns the guard's effective method list -- `plan.methods` except under that
 * drop -- and the recorder's counts-only mode, which is a property of the
 * TARGET rather than of the plan.
 */
export function assertRunPreconditions(plan, ctx) {
  assertTargetRouting(plan, ctx.targetKind);
  const needs = assertSafetyClassWiring(plan, {
    targetIsAttested: ctx.targetIsAttested,
    allowRealReversible: ctx.allowRealReversible ?? [],
    allowRealReadonly: ctx.allowRealReadonly === true,
  });

  // G2 and G3, on the path that USES the record rather than the one that writes
  // it. `targetIsAttested` is a two-field truthiness test -- createdByHarness &&
  // attestedAt -- and it cannot tell a record provisioned an hour ago from one
  // provisioned last month, nor a `yaw-probe-` tailnet from a production one
  // someone hand-edited in.
  //
  // It is re-checked whenever a class RESTS on it, which is not the same as
  // `needs.provenance`. An attested target is the fast path for every class:
  // it needs no --allow-real-reversible and no --allow-real-readonly, and it
  // also turns counts-only recording off. Gated on `needs.provenance` alone --
  // true for the unsafe class and nothing else -- a two-field record naming no
  // tailnet at all, with a 27-year-old attestation, unlocked P5/P6/P7/P8/P10
  // against a production tailnet with their full GET/POST/PUT/PATCH/DELETE
  // lists, while P4b with the same record was refused.
  const restsOnRecord = ctx.targetIsAttested === true || needs.provenance;
  if (restsOnRecord) {
    assertProvenance(ctx.targetRecord, ctx.tailnetId, ctx.nowMs ?? Date.now());
    // G3 on the run path. The only half of "the server says it is empty" that
    // can be re-checked without three more GETs is that the attestation is
    // RECENT; assertServerAttestedEmptiness itself runs in preflight, which is
    // what wrote the attestedAt this reads.
    assertAttestationFresh(ctx.targetRecord, ctx.tailnetId, ctx.nowMs ?? Date.now());
  }

  // G4 on the run path. requiredInterlocks has always said an unsafe probe
  // needs typed confirmation and the refusal text promised it, but only
  // teardown ever asked for one -- so `run P4c... --execute` sent replace-all
  // DNS writes on provenance and a fresh attestation alone. Same rule as
  // teardown's --destroy-tailnet: the target id, typed out, byte for byte.
  if (needs.typedConfirmation === true) {
    assertTypedConfirmation(ctx.confirmTailnet, ctx.tailnetId, "--confirm-tailnet");
  }

  // G6: "safe-read-only on an unattested target requires --allow-real-readonly
  // and forces GET-only egress." The flag half was implemented; the egress half
  // was not -- the guard's method set came straight from plan.methods, so
  // --allow-real-readonly let P14 POST and P9 POST against a real tailnet.
  const readOnlyDrop = plan.safetyClass === "safe-read-only" && ctx.targetIsAttested !== true;
  const methods = readOnlyDrop ? plan.methods.filter((method) => method === "GET") : [...plan.methods];

  // Counts-only is a property of the TARGET, not of the plan: a tailnet this
  // harness did not provision holds the operator's data whichever probe reads
  // it. As a per-plan opt-in it was declared by seven plans and not by the
  // seven safe-reversible-write plans -- P2, P3, P5, P6, P7, P8, P10 -- that
  // --allow-real-reversible exists to permit on a real tailnet, so P5's baseline GET wrote the operator's entire split-DNS
  // map into a committed fixture while fixtures/live/README.md promised the
  // opposite. A plan can still ESCALATE: `countsOnly: true` (P1, P9, P15, P17)
  // stays counts-only even on a disposable tailnet, because a log, an audit
  // entry or a token response is not something the probe seeded.
  const countsOnly = plan.countsOnly === true || ctx.targetIsAttested !== true;

  // G3's honest state for the caller to print: this class asks for a
  // server-attested-empty target and this target is not one. The run is only
  // here because the operator named the probe in --allow-real-reversible, which
  // assertSafetyClassWiring has already required; there is no attestation to
  // check for a tailnet the harness did not provision.
  const emptinessOverridden = needs.emptiness === true && !restsOnRecord;
  return { needs, readOnlyDrop, methods, countsOnly, recordChecked: restsOnRecord, emptinessOverridden };
}

/**
 * Every selected plan's preconditions, checked BEFORE the first request of the
 * run rather than inside the send loop.
 *
 * Checked per plan inside the loop, a run refused part-way through: on an
 * API-only target P1 sent its requests and then P2 threw wrong-target-kind; on
 * a human target P1-P3 sent and P4a/P4b threw unattested-target. And `--all`
 * cannot pass at all with --execute -- PLANS mixes human-only (P2, P3),
 * API-only (P9) and disposable-only plans, and no single target is all three --
 * so it is refused up front with a sentence instead of with the first plan
 * that does not fit.
 *
 * Exported so the offline suite can drive it.
 */
export function planRunPreconditions(plans, args, ctx) {
  if (args.flags?.all === true) {
    throw new ProbeRefusal(
      "all-execute",
      "--all --execute can never complete: the plans need different targets (P2/P3 a human target, P9 an " +
        "API-only one, the unsafe probes a disposable one this harness provisioned). `run --all` without " +
        "--execute is the review listing; name the probes this target can take to send them.",
    );
  }
  return plans.map((plan) => ({
    plan,
    ...assertRunPreconditions(plan, {
      targetKind: ctx.targetKind,
      targetIsAttested: ctx.targetIsAttested,
      targetRecord: ctx.targetRecord,
      tailnetId: ctx.tailnetId,
      allowRealReversible: args.allowRealReversible,
      allowRealReadonly: args.flags?.["allow-real-readonly"] === true,
      confirmTailnet: typeof args.flags?.["confirm-tailnet"] === "string" ? args.flags["confirm-tailnet"] : undefined,
    }),
  }));
}

/* ---------------------------------------------------------- target setup -- */

/**
 * The setup every command that sends to the TARGET shares -- run, preflight,
 * cleanup and teardown -- in one place. It used to be written out four times
 * and had drifted: only `run` handed the recorder the forbidden list (so the
 * other three could write a forbidden tailnet name into a fixture unscrubbed),
 * only `run` isolated every probe secret rather than the one in use, and the
 * missing-credential refusal said three different things.
 *
 * loadTargetBuild runs once per command: the credential, G0's isolation check,
 * and the pinned build. armTarget runs once per credential set -- once per plan
 * in `run` -- and returns a fresh egress guard and recorder over a cleared
 * OAuth cache and a freshly applied, checked environment.
 */
async function loadTargetBuild(ctx) {
  const credential = targetCredential(ctx.probeEnv);
  if (!credential) {
    throw new ProbeRefusal(
      "no-credential",
      ctx.probeEnv.targetKind === "human"
        ? "TS_PROBE_API_KEY is unset. A human target needs the user-owned key -- invites require an inviting user."
        : "TS_PROBE_OAUTH_CLIENT_ID / TS_PROBE_OAUTH_CLIENT_SECRET are unset. An API-only target is reached with its OWN client.",
    );
  }
  // Every probe secret this environment carries, not just the one this command
  // authenticates with: a mint credential is a credential, and "is this the
  // ambient production key pasted into a probe slot?" is the same question
  // whichever slot it was pasted into.
  assertCredentialIsolation(
    {
      [credential.label]: credential.secret,
      TS_PROBE_API_KEY: ctx.probeEnv.apiKey,
      TS_PROBE_OAUTH_CLIENT_SECRET: ctx.probeEnv.oauthClientSecret,
      TS_PROBE_CREATING_CLIENT_SECRET: ctx.probeEnv.creatingClientSecret,
      TS_PROBE_DOWNSCOPE_CLIENT_SECRET: ctx.probeEnv.downscopeClientSecret,
    },
    ctx.ambient,
  );
  const pinned = resolvePinnedDist(ctx.env, { requirePin: true, repoRoot: REPO_ROOT });
  const api = await loadPinnedApi(pinned);
  return { credential, pinned, api };
}

/**
 * The literal values the recorder replaces with a placeholder before anything
 * reaches disk, beyond the tailnet id and the forbidden names: the P7 webhook
 * sinks. They are owner-controlled HTTPS endpoints, and a fixture that carried
 * one verbatim would publish where the owner receives webhook traffic.
 */
function scrubLiterals(probeEnv) {
  return [
    [probeEnv.sinkA, "{sinkA}"],
    [probeEnv.sinkB, "{sinkB}"],
  ].filter(([value]) => typeof value === "string" && value !== "");
}

function armTarget(ctx, { credential, pinned, api }, { guard: guardOptions, countsOnly = true }) {
  api.__resetOAuthTokenCacheForTests();
  const authorization = applyProbeCredentials(credential, ctx.tailnetId, ctx.env);
  assertEnvClean(ctx.env);
  const guard = createEgressGuard({ target: ctx.tailnetId, ...guardOptions });
  if (authorization) guard.bindCredential(ctx.tailnetId, authorization);
  const recorder = createRecorder({
    guard,
    tailnetId: ctx.tailnetId,
    // The SAME list main refuses targets against, ambient names included --
    // it used to be TS_PROBE_FORBIDDEN_TAILNETS alone, so the shell's own
    // TAILSCALE_TAILNET was refused as a target but not scrubbed from a body.
    forbidden: ctx.forbidden ?? [],
    literals: scrubLiterals(ctx.probeEnv),
    targetKind: ctx.targetKind,
    credentialKind: credential.kind,
    pinnedBuildVersion: pinned.version,
    openapiPath: ctx.probeEnv.openapi ?? null,
    countsOnly,
    repoRoot: REPO_ROOT,
  });
  return { guard, recorder };
}

/* ------------------------------------------------------------- commands -- */

async function commandRun(args, ctx, log) {
  const wanted = args.flags.all ? PLANS.map((p) => p.probeId) : args.probeIds;
  if (wanted.length === 0) {
    log("Name at least one probe id, or pass --all. `list` prints them.");
    return 2;
  }

  const plans = [];
  for (const id of wanted) {
    const plan = findPlan(id);
    if (plan) {
      plans.push(plan);
      continue;
    }
    const missing = notImplementedReason(id);
    if (missing) {
      log(`${id} is NOT IMPLEMENTED.`);
      log(`  why:     ${missing.why}`);
      log(`  instead: ${missing.instead}`);
      return 2;
    }
    log(`Unknown probe ${JSON.stringify(id)}. \`list\` prints every id.`);
    return 2;
  }

  if (args.flags.execute !== true) {
    log("DRY RUN. Nothing below is sent; this process makes no network call at all.");
    log("Re-run with --execute once the request list is what you want sent.");
    log("");
    let total = 0;
    for (const plan of plans) total += dryRunPlan(plan, ctx, log);
    if (args.flags.all) for (const line of notImplementedLines()) log(line);
    log("");
    log(`${plans.length} probe(s), ${total} planned request(s). DRY RUN -- nothing was sent.`);
    return 0;
  }

  assertExecuteAllowed({ execute: args.flags.execute, command: "run" });
  // Before runLive reads a credential or loads the pinned build, and before
  // any plan sends: one misfit plan refuses the whole run.
  const checked = planRunPreconditions(plans, args, ctx);
  return runLive(checked, args, ctx, log);
}

async function runLive(checked, args, ctx, log) {
  const build = await loadTargetBuild(ctx);
  const { api, pinned } = build;
  log(`Pinned build: ${pinned.dir} (v${pinned.version})`);

  for (const { plan, readOnlyDrop, methods, countsOnly, emptinessOverridden, recordChecked } of checked) {
    // planRunPreconditions checked every plan before the first send, but G3's
    // freshness window is a clock: in a long multi-plan run a later plan can
    // start after the attestation has expired. Re-check it at each plan start.
    if (recordChecked) assertAttestationFresh(ctx.targetRecord, ctx.tailnetId, Date.now());
    if (readOnlyDrop) {
      log(
        `  NOTE: ${plan.probeId} is safe-read-only on an unattested target, so egress drops to GET only ` +
          `(declared ${plan.methods.join("/")}). Any non-GET step is skipped, not sent.`,
      );
      if (methods.length === 0) {
        log(
          `        ${plan.probeId} declares no GET at all, so every one of its steps is skipped here. It needs a ` +
            "target this harness provisioned.",
        );
      }
    }
    if (emptinessOverridden) {
      log(
        `  NOTE: ${plan.probeId} is ${plan.safetyClass}, which G3 says runs against a server-attested-empty ` +
          `target. This target is not one, so --allow-real-reversible=${plan.probeId} is standing in for the ` +
          "attestation. Its writes are undone by its own cleanup steps and by `cleanup --execute`, nothing else.",
      );
    }

    // One credential set per plan, with the module-global OAuth cache cleared
    // between them (critic amendment 3). Without this a token minted for target
    // A can be replayed on target B's arm and the "-" guard never sees it.
    // `countsOnly` is decided in assertRunPreconditions, with the rest of the
    // per-target rules, so a test can read it without driving a live run.
    const { guard, recorder } = armTarget(ctx, build, {
      guard: {
        // `mode` is the label in the guard's refusal text; `methods` is the rule.
        // Under the GET-only drop the list can be EMPTY (P14's only method is
        // POST), and an empty list permits nothing, which is the intent.
        mode: readOnlyDrop || (methods.length === 1 && methods[0] === "GET") ? "readonly" : "full",
        methods,
        allowedRequests: plan.allowedRequests ?? null,
        allowBareTailnetGet: plan.allowBareTailnetGet === true,
        allowOrganizations: false,
      },
      countsOnly,
    });

    // Which OAuth client this plan's mints authenticate with. P9 uses the
    // short-lived `all`-scope client in the CREATING tailnet; P15 uses its own,
    // because asking an `all`-scope production client for dns:write is a much
    // larger question than the one P15 is about.
    const mint =
      plan.mintCredential === "downscope"
        ? {
            label: "TS_PROBE_DOWNSCOPE_CLIENT_ID / _SECRET",
            clientId: ctx.probeEnv.downscopeClientId,
            clientSecret: ctx.probeEnv.downscopeClientSecret,
          }
        : {
            label: "TS_PROBE_CREATING_CLIENT_ID / _SECRET",
            clientId: ctx.probeEnv.creatingClientId,
            clientSecret: ctx.probeEnv.creatingClientSecret,
          };

    // P3 is the only plan whose non-GET steps address {deviceId}; the
    // seeded-device check in executeStep is a no-op for plans without one.
    // Computed before planCtx (it cannot reference the object it is building).
    const seededDeviceWrites = planSeedsDeviceWrites(plan, ctx);
    const planCtx = {
      ...ctx,
      planWrote: false,
      api,
      pinned,
      guard,
      recorder,
      credentialTarget: ctx.tailnetId,
      mintedBearer: null,
      mintAttempted: false,
      mintCredentialLabel: mint.label,
      readOnlyDrop,
      probeSafetyClass: plan.safetyClass,
      seededDeviceWrites,
      seededDeviceResolved: false,
      ids: Object.fromEntries(SEEDED_ID_KEYS.map((key) => [key, ctx.probeEnv[key]])),
      responses: {},
      formValues: {
        client_id: mint.clientId,
        client_secret: mint.clientSecret,
        grant_type: "client_credentials",
      },
      flags: args.flags,
    };

    log("");
    for (const line of planHeader(plan)) log(line);
    log(`  recording:   countsOnly=${countsOnly}`);

    recorder.install();
    const onInterrupt = () => {
      recorder.uninstall();
      writeState(ctx.statePath, ctx.state);
      log("");
      log("Interrupted. The cleanup journal is on disk -- run `node scripts/live-probe.mjs cleanup --execute` next.");
      process.exit(130);
    };
    process.once("SIGINT", onInterrupt);
    const steps = plan.steps(planCtx);
    try {
      await runPlanSteps(plan, steps, planCtx, log);
    } finally {
      process.removeListener("SIGINT", onInterrupt);
      recorder.uninstall();
      writeState(ctx.statePath, ctx.state);
      const blockedHere = guard.blockedRequests;
      if (blockedHere.length > 0) {
        log(`  ${blockedHere.length} request(s) were BLOCKED by the egress guard:`);
        for (const entry of blockedHere) log(`    ${entry.method} ${entry.url} -- ${entry.why}`);
      }
    }
  }
  log("");
  log("Run the `cleanup` and `scrub-check` commands before committing any fixture.");
  return 0;
}

async function commandProvision(args, ctx, log) {
  if (args.flags.execute !== true) {
    log("DRY RUN. `provision` would send:");
    log(`    POST api.tailscale.com/api/v2/organizations/${ctx.probeEnv.organization}/tailnets`);
    log(`    body:    {"displayName":"${PROBE_NAME_PREFIX}<yyyymmdd>-<4 hex>"}`);
    log("    auth:    TS_PROBE_PROVISION_CLIENT_* -- an OAuth client with ONLY the `tailnets` scope.");
    log("             An API key will not work here (see the header of src/tools/tailnets.ts).");
    log("    then:    write the returned tailnet id, displayName and its OWN OAuth client to the state file,");
    log(`             at ${ctx.statePath} (outside the repo; 0600 where the OS honours it).`);
    log("");
    log("DRY RUN -- nothing was sent.");
    return 0;
  }
  assertExecuteAllowed({ execute: args.flags.execute, command: "provision" });

  if (!ctx.probeEnv.provisionClientId || !ctx.probeEnv.provisionClientSecret) {
    throw new ProbeRefusal(
      "no-credential",
      "TS_PROBE_PROVISION_CLIENT_ID / TS_PROBE_PROVISION_CLIENT_SECRET are unset. Creating an API-only tailnet " +
        "needs an OAuth client with the `tailnets` scope; an API key cannot do it.",
    );
  }
  assertCredentialIsolation({ TS_PROBE_PROVISION_CLIENT_SECRET: ctx.probeEnv.provisionClientSecret }, ctx.ambient);

  const pinned = resolvePinnedDist(ctx.env, { requirePin: true, repoRoot: REPO_ROOT });
  const api = await loadPinnedApi(pinned);
  api.__resetOAuthTokenCacheForTests();

  // The creating tailnet is addressed through the org endpoint, so there is no
  // tailnet id to set -- but TAILSCALE_TAILNET must never be left at "-" for
  // anything that follows, so the provisioning credential is applied against a
  // placeholder that the egress guard will never let reach a tailnet path.
  for (const name of ["TAILSCALE_API_KEY", "TAILSCALE_TAILNET", "TAILSCALE_OAUTH_TAILNET"]) delete ctx.env[name];
  ctx.env.TAILSCALE_OAUTH_CLIENT_ID = ctx.probeEnv.provisionClientId;
  ctx.env.TAILSCALE_OAUTH_CLIENT_SECRET = ctx.probeEnv.provisionClientSecret;
  ctx.env.TAILSCALE_TAILNET = `${PROBE_NAME_PREFIX}unset`;
  assertEnvClean(ctx.env);

  const displayName = `${PROBE_NAME_PREFIX}${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Math.random()
    .toString(16)
    .slice(2, 6)}`;
  const guard = createEgressGuard({
    target: `${PROBE_NAME_PREFIX}unset`,
    methods: ["POST"],
    allowOrganizations: true,
  });
  const recorder = createRecorder({
    guard,
    tailnetId: `${PROBE_NAME_PREFIX}unset`,
    // No target exists yet, so this is not armTarget -- but the forbidden names
    // are scrubbed here as everywhere else.
    forbidden: ctx.forbidden ?? [],
    targetKind: "api-only",
    credentialKind: "oauth",
    pinnedBuildVersion: pinned.version,
    countsOnly: true,
    repoRoot: REPO_ROOT,
  });
  recorder.setContext({ probeId: "provision", step: 1, arm: "seed" });
  recorder.install();

  let created;
  try {
    const mod = await loadPinned(pinned, "tools/tailnets.js");
    const tool = findTool(mod.tailnetsTools, "tailscale_create_org_tailnet");
    created = await tool.handler(tool.inputSchema.parse({ displayName, organization: ctx.probeEnv.organization }));
  } finally {
    recorder.uninstall();
  }

  const data = created?.data ?? {};
  const tailnetId = data.tailnet?.id ?? data.id;
  if (!created?.ok || !tailnetId) {
    log(`provision failed: HTTP ${created?.status ?? "?"} ${created?.error ?? "no tailnet id in the response"}`);
    return 1;
  }

  const oauthClientId = data.oauthClient?.id ?? data.oauthClient?.clientId ?? null;
  const oauthClientSecret = data.oauthClient?.secret ?? data.oauthClient?.clientSecret ?? null;
  ctx.state.targets[tailnetId] = {
    tailnetId,
    displayName,
    createdAt: new Date().toISOString(),
    createdByHarness: true,
    targetKind: "api-only",
    oauthClientId,
    oauthClientSecret,
  };
  // Written even when the client is missing: the tailnet EXISTS now, and the
  // record is what names it for teardown.
  writeState(ctx.statePath, ctx.state);

  log(`Created ${tailnetId} (${displayName}).`);
  log(`State written to ${ctx.statePath}.`);
  if (!oauthClientId || !oauthClientSecret) {
    // The target's own client is the only way this harness reaches it, and the
    // secret is returned once. Telling the operator to copy a null out of the
    // state file would send them looking for something that was never there.
    log(
      `FAILED: the create-tailnet response carried no OAuth client ${!oauthClientId ? "id" : "secret"}, so ` +
        `${tailnetId} cannot be reached by this harness -- not even by \`teardown\`. Delete it in the admin ` +
        "console, then check the response shape the pinned build's tailscale_create_org_tailnet returns.",
    );
    return 1;
  }
  // Name/value pairs, not a POSIX assignment: `export NAME=value` is not a
  // command in PowerShell, cmd.exe or fish, and this is the one moment the
  // operator has to act on what is printed.
  log("Set these in your shell for the probe run -- the secret is returned ONCE and is now only in that file");
  log("(bash/zsh: `export NAME=value`; fish: `set -x NAME value`; PowerShell: `$env:NAME = 'value'`;");
  log("cmd: `set NAME=value`):");
  log("  TS_PROBE_TAILNET_ID                                       <the id above>");
  log("  TS_PROBE_TARGET_KIND                                      api-only");
  log("  TS_PROBE_OAUTH_CLIENT_ID / TS_PROBE_OAUTH_CLIENT_SECRET   <the client in the state file>");
  log("Do NOT set TAILSCALE_OAUTH_TAILNET. The harness refuses to run with it set: reaching a target through");
  log("`?tailnet=` on the token exchange is the unverified mechanism finding C7 is about.");
  return 0;
}

async function commandPreflight(args, ctx, log) {
  if (args.flags.execute !== true) {
    log("DRY RUN. `preflight` would send, against the declared target only:");
    for (const path of ["/tailnet/{T}/users", "/tailnet/{T}/devices", "/tailnet/{T}/dns/configuration"]) {
      log(`    GET  api.tailscale.com/api/v2${path.replace("{T}", ctx.tailnetId ?? "{T}")}`);
    }
    log("    then: refuse unless every user matches TS_PROBE_EXPECT_LOGIN (or there are none on an API-only");
    log(`          target), every device hostname starts with ${JSON.stringify(PROBE_NAME_PREFIX)}, and the DNS`);
    log("          configuration holds nothing this harness did not seed.");
    log("");
    log("DRY RUN -- nothing was sent.");
    return 0;
  }
  assertExecuteAllowed({ execute: args.flags.execute, command: "preflight" });

  const build = await loadTargetBuild(ctx);
  const { api } = build;
  const { recorder } = armTarget(ctx, build, { guard: { mode: "readonly", methods: ["GET"] } });
  recorder.setContext({ probeId: "preflight", step: 1, arm: "observe" });
  recorder.install();

  let users;
  let devices;
  let dns;
  try {
    users = await api.apiRequest("GET", `/tailnet/${ctx.tailnetId}/users`);
    devices = await api.apiRequest("GET", `/tailnet/${ctx.tailnetId}/devices`);
    dns = await api.apiRequest("GET", `/tailnet/${ctx.tailnetId}/dns/configuration`);
  } finally {
    recorder.uninstall();
  }

  // Fail closed BEFORE anything is read out of the envelopes: a failed GET
  // carries no `data`, and "no data" used to read as "no users, no devices,
  // no DNS" -- three 403s attested a target as empty.
  const reads = assertPreflightReads({ users, devices, dns });
  const attestation = assertServerAttestedEmptiness({
    ...reads,
    expectLogin: ctx.probeEnv.expectLogin,
    targetKind: ctx.targetKind,
  });

  const record = ctx.state.targets[ctx.tailnetId];
  if (record) {
    assertProvenance(record, ctx.tailnetId);
    record.attestedAt = new Date().toISOString();
    record.attestation = attestation;
    writeState(ctx.statePath, ctx.state);
    log(`${ctx.tailnetId} is attested: provisioned by this harness and server-attested empty.`);
  } else {
    log(`${ctx.tailnetId} passed the emptiness checks but has NO provisioning record, so nothing is attested.`);
    log("This result is advisory and is not stored: a tailnet this harness did not provision -- every human");
    log("target B among them -- is treated as a REAL tailnet whatever preflight says. Unsafe probes refuse it;");
    log("reversible ones (P2, P3 included) need --allow-real-reversible=<probeId> each.");
  }
  log(`  users: ${attestation.userCount}   devices: ${attestation.deviceCount}   dns: ${dns?.status}`);
  return 0;
}

async function commandCleanup(args, ctx, log) {
  // A create that returned no id was journalled needsManualSweep: nothing can
  // replay it, so only the operator can close it out, after sweeping by hand.
  // `--ack-manual` records that. It writes the local state file and sends
  // nothing, so it needs no --execute.
  //
  // A breadcrumb with no undo after it -- a create in flight when the process
  // died -- is the same kind of thing: nothing names the object, so the
  // operator sweeps the list it names and acknowledges it the same way.
  if (args.flags["ack-manual"] === true) {
    const { manual, orphanBreadcrumbs } = journalWork(ctx.state.journal);
    const acked = [...manual, ...orphanBreadcrumbs];
    const at = new Date().toISOString();
    for (const entry of acked) {
      entry.done = true;
      entry.manualSweepAckedAt = at;
      log(`  acknowledged: ${entry.probeId} step ${entry.step}: ${describeJournalEntry(entry)}`);
    }
    writeState(ctx.statePath, ctx.state);
    log(`${acked.length} manual-sweep entr(y|ies) acknowledged as swept by hand.`);
    return 0;
  }
  const { replayable: pending } = journalWork(ctx.state.journal);
  if (args.flags.execute !== true) {
    log(`DRY RUN. The journal holds ${pending.length} entr(y|ies) still to undo:`);
    for (const entry of pending) log(`    ${entry.undo.method} ${entry.undo.path}   (from ${entry.probeId})`);
    reportManualWork(ctx.state.journal, log);
    log("");
    log("DRY RUN -- nothing was sent.");
    return 0;
  }
  assertExecuteAllowed({ execute: args.flags.execute, command: "cleanup" });

  // The same G0 check run/preflight/provision make: cleanup sends DELETEs and
  // POSTs, and a pasted production key in the probe slot would send them there.
  const build = await loadTargetBuild(ctx);
  const { api } = build;
  const { guard, recorder } = armTarget(ctx, build, { guard: { methods: ["GET", "DELETE", "PUT", "POST"] } });
  for (const entry of pending) guard.registerId(entry.undo.id);
  recorder.install();
  try {
    for (const entry of pending) {
      recorder.setContext({ probeId: entry.probeId, step: entry.step, arm: "cleanup" });
      const blockedBefore = guard.blockedRequests.length;
      const res = await api.apiRequest(
        entry.undo.method,
        resolvePath(entry.undo.path, ctx.tailnetId, {}),
        entry.undo.body ?? undefined,
      );
      entry.done = res.ok || res.status === 404;
      // A guard refusal inside fetch comes back from apiRequest as a status-0
      // envelope, which printed as a bare "-> 0 STILL PENDING". The usual cause
      // is a journal written for a different TS_PROBE_TAILNET_ID: undo paths
      // are stored with the target already substituted. Say so.
      const refusal = guard.blockedRequests[blockedBefore];
      log(
        `  ${entry.undo.method} ${entry.undo.path} -> ${res.status}${entry.done ? "" : "  STILL PENDING"}` +
          `${refusal ? `  (REFUSED by the egress guard, nothing was sent: ${refusal.why})` : ""}`,
      );
    }
  } finally {
    recorder.uninstall();
    writeState(ctx.statePath, ctx.state);
  }
  const { replayable: stillPending } = journalWork(ctx.state.journal);
  const manualCount = reportManualWork(ctx.state.journal, log);
  return stillPending.length > 0 || manualCount > 0 ? 1 : 0;
}

function describeJournalEntry(entry) {
  if (entry.kind === "breadcrumb") {
    // Only a tagged crumb is known to mean a create was in flight; see reportManualWork.
    const what = entry.v === 2 ? "create in flight" : "older-harness breadcrumb";
    return `${what} (${entry.aboutToSend}); sweep: ${entry.sweep}`;
  }
  return `${entry.undo.method} ${entry.undo.path}${entry.residue ? `; residue: ${entry.residue}` : ""}`;
}

/**
 * Print what only the operator can close out: undos with no id to replay, and
 * creates that were in flight when the process died. Returns how many -- the
 * count that makes `cleanup --execute` exit 1.
 *
 * An untagged orphan breadcrumb (no `v: 2`) was written by an older harness
 * that never removed a breadcrumb, not even for a step it skipped (a
 * skipReason, an unfilled placeholder) and so never sent. Such a crumb is not
 * evidence of an interrupted create, so it is listed under its own heading and
 * left out of the returned count. `--ack-manual` still clears it.
 *
 * Exported for the offline suite.
 */
export function reportManualWork(journal, log) {
  const { manual, orphanBreadcrumbs } = journalWork(journal);
  const inFlight = orphanBreadcrumbs.filter((crumb) => crumb.v === 2);
  const legacy = orphanBreadcrumbs.filter((crumb) => crumb.v !== 2);
  if (manual.length > 0) {
    log(
      `${manual.length} undo(s) cannot be replayed (a create that returned no id, or a plan cleanup step that was ` +
        "skipped). Sweep these by hand:",
    );
    for (const entry of manual) log(`    ${entry.probeId} step ${entry.step}: ${describeJournalEntry(entry)}`);
  }
  if (inFlight.length > 0) {
    log(
      `${inFlight.length} create(s) were in flight when the process stopped, and no undo was ever ` +
        "journalled for them. The object may exist. Sweep these by hand:",
    );
    for (const entry of inFlight) {
      log(`    ${entry.probeId} step ${entry.step}: ${describeJournalEntry(entry)}`);
    }
  }
  if (legacy.length > 0) {
    log(
      `${legacy.length} breadcrumb(s) from an older harness version have no undo after them. That harness ` +
        "left a breadcrumb even for a step it skipped, so these may be skipped steps rather than interrupted " +
        "creates. Check the list each one names by hand if unsure:",
    );
    for (const entry of legacy) {
      log(`    ${entry.probeId} step ${entry.step}: ${describeJournalEntry(entry)}`);
    }
  }
  if (manual.length + orphanBreadcrumbs.length > 0) {
    log("Then run `cleanup --ack-manual` to record that they are gone.");
  }
  return manual.length + inFlight.length;
}

async function commandTeardown(args, ctx, log) {
  const confirm = args.flags["destroy-tailnet"];
  if (args.flags.execute !== true) {
    log("DRY RUN. `teardown` would send:");
    log(`    DELETE api.tailscale.com/api/v2/tailnet/${ctx.tailnetId ?? "{T}"}`);
    log(
      `    GET    api.tailscale.com/api/v2/organizations/${ctx.probeEnv.organization}/tailnets  (and fail if it is still listed)`,
    );
    log("    interlocks: a provisioning record younger than 7 days whose displayName starts with");
    log(`                ${JSON.stringify(PROBE_NAME_PREFIX)}, plus --destroy-tailnet=<id> matching byte for byte.`);
    log("");
    log("DRY RUN -- nothing was sent.");
    return 0;
  }
  assertExecuteAllowed({ execute: args.flags.execute, command: "teardown" });
  assertProvenance(ctx.state.targets[ctx.tailnetId], ctx.tailnetId);
  assertTypedConfirmation(typeof confirm === "string" ? confirm : undefined, ctx.tailnetId);

  const build = await loadTargetBuild(ctx);
  const { pinned } = build;
  const { recorder } = armTarget(ctx, build, { guard: { methods: ["GET", "DELETE"], allowOrganizations: true } });
  recorder.setContext({ probeId: "teardown", step: 1, arm: "cleanup" });
  recorder.install();
  let deleted;
  let listed;
  try {
    const mod = await loadPinned(pinned, "tools/tailnets.js");
    const del = findTool(mod.tailnetsTools, "tailscale_delete_tailnet");
    deleted = await del.handler(del.inputSchema.parse({ tailnet: ctx.tailnetId, confirmTailnet: ctx.tailnetId }));
    const list = findTool(mod.tailnetsTools, "tailscale_list_org_tailnets");
    listed = await list.handler(list.inputSchema.parse({ organization: ctx.probeEnv.organization }));
  } finally {
    recorder.uninstall();
  }

  log(`DELETE -> ${deleted?.status}`);
  // The list is what "it is gone" rests on, so it is read rather than only
  // logged: an id still in it is a teardown that did not finish.
  const stillListed = listed?.ok === true && JSON.stringify(listed.data ?? null).includes(ctx.tailnetId);
  log(
    `org list -> ${listed?.status}${stillListed ? `  STILL LISTS ${ctx.tailnetId}` : listed?.ok ? "  (no longer listed)" : "  (could not confirm)"}`,
  );
  if (deleted?.ok) {
    ctx.state.targets[ctx.tailnetId].deletedAt = new Date().toISOString();
    writeState(ctx.statePath, ctx.state);
  }
  log("Now revoke the `tailnets` client, and the P9 `all`-scope client if one was issued.");
  return deleted?.ok && !stillListed ? 0 : 1;
}

/* --------------------------------------------------------- scrub-check -- */

/**
 * Grep the fixtures and the journal for the literal probe credentials.
 *
 * `TS_PROBE_FIXTURE_ROOT` points it at a different directory. That exists so
 * the offline test can prove this command actually FINDS a leak without
 * planting one in the committed tree, and so a fixture set can be swept before
 * it is moved into fixtures/live.
 */
function commandScrubCheck(ctx, log) {
  const fixtureRoot = ctx.probeEnv.fixtureRoot ? resolve(ctx.probeEnv.fixtureRoot) : FIXTURE_ROOT;
  const secrets = [
    ["TS_PROBE_API_KEY", ctx.probeEnv.apiKey],
    ["TS_PROBE_OAUTH_CLIENT_SECRET", ctx.probeEnv.oauthClientSecret],
    ["TS_PROBE_PROVISION_CLIENT_SECRET", ctx.probeEnv.provisionClientSecret],
    ["TS_PROBE_CREATING_CLIENT_SECRET", ctx.probeEnv.creatingClientSecret],
    ["TS_PROBE_DOWNSCOPE_CLIENT_SECRET", ctx.probeEnv.downscopeClientSecret],
    // Not credentials, but owner-controlled endpoints the recorder replaces
    // with {sinkA}/{sinkB}; one surviving verbatim is the same kind of leak.
    ["TS_PROBE_SINK_A", ctx.probeEnv.sinkA],
    ["TS_PROBE_SINK_B", ctx.probeEnv.sinkB],
    ...Object.values(ctx.state.targets ?? {}).flatMap((t) =>
      t.oauthClientSecret ? [[`state:${t.tailnetId}`, t.oauthClientSecret]] : [],
    ),
  ].filter(([, value]) => typeof value === "string" && value.length > 0);

  const files = fixtureFiles(fixtureRoot);
  log(
    `scrub-check: ${files.length} fixture file(s) under ${fixtureRoot}, ${secrets.length} live secret(s) to look for.`,
  );
  log(
    `Secrets and sinks are compared by value and reported by fingerprint only: ${secrets.map(([n]) => n).join(", ") || "none"}`,
  );

  let findings = 0;
  // The credential comparison is what only this command can do: it has the
  // operator's own shell to compare against.
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const [name, value] of secrets) {
      if (text.includes(value)) {
        findings++;
        log(`  LEAK  ${file}  contains ${name} (${shortFingerprint(value)})`);
      }
    }
  }
  // Everything else is the SAME scanner src/live-fixtures.test.ts runs, rather
  // than a second, narrower copy of the rules that can drift away from it.
  // `why` never carries the matched text; the evidence is fingerprinted.
  for (const finding of scanFixtures(fixtureRoot, REQUIRED_PROVENANCE_KEYS)) {
    findings++;
    const evidence = finding.evidence ? ` (${shortFingerprint(finding.evidence)})` : "";
    log(`  LEAK  ${finding.file}  ${finding.why}${evidence}`);
  }
  if (ctx.state.journal.length > 0) {
    const journalText = JSON.stringify(ctx.state.journal);
    for (const [name, value] of secrets) {
      if (journalText.includes(value)) {
        findings++;
        log(`  LEAK  the cleanup journal contains ${name} (${shortFingerprint(value)})`);
      }
    }
  }
  // state.targets carries the same OAuth client secret (commandProvision
  // writes it, and it is the reason assertStatePathSafe exists at all -- see
  // its comment above main), but the grep above only ever looked at the
  // journal. Grep the targets record too: a secret that sits anywhere ELSE in
  // the provisioning record must not read as "clean" on the way to a commit.
  // Each record's own `oauthClientSecret` field is left out of the text being
  // searched -- that field is where the secret is designed to live, and
  // including it made every provisioned target report a leak of itself.
  if (Object.keys(ctx.state.targets ?? {}).length > 0) {
    const targetsText = JSON.stringify(ctx.state.targets, (key, value) =>
      key === "oauthClientSecret" ? undefined : value,
    );
    for (const [name, value] of secrets) {
      if (targetsText.includes(value)) {
        findings++;
        log(`  LEAK  the target record contains ${name} (${shortFingerprint(value)})`);
      }
    }
  }
  log(findings === 0 ? "scrub-check: clean." : `scrub-check: ${findings} finding(s). Do NOT commit.`);
  return findings === 0 ? 0 : 1;
}

/**
 * The version the pinned build must report, as a dry-run label: "v" plus
 * TS_PROBE_PINNED_VERSION or the current release. Asked of resolvePinnedDist
 * itself (handed only the version variable, so the only refusal left is an
 * unresolvable current release) to keep the default in one place. That
 * refusal becomes the label rather than an exit: a dry run reports, and
 * pinnedStatus beside it prints the reason.
 */
function pinnedExpectedVersion(env, seams = {}) {
  try {
    const { expectedVersion } = resolvePinnedDist(
      { TS_PROBE_PINNED_VERSION: env.TS_PROBE_PINNED_VERSION },
      { requirePin: false, repoRoot: REPO_ROOT, ...seams },
    );
    return `v${expectedVersion}`;
  } catch {
    return "current release unknown";
  }
}

/** A one-line, refusal-free read of the pinned-build interlock, for the dry run. */
function pinnedStatus(env, seams = {}) {
  try {
    const pinned = resolvePinnedDist(env, { requirePin: true, repoRoot: REPO_ROOT, ...seams });
    return `${pinned.dir} (v${pinned.version})`;
  } catch (err) {
    // The first SENTENCE, i.e. up to a period followed by whitespace or the
    // end. Splitting at any "." cut a path such as `...-v0.23.4/dist` short.
    return `NOT READY -- ${err instanceof Error ? err.message.split(/\.(?:\s|$)/)[0] : String(err)}`;
  }
}

/* ----------------------------------------------------------------- main -- */

/**
 * `git` is a test seam, alongside `env` and `log`. The repo's own .gitignore
 * ignores `probe-state.json` at any depth (see .gitignore) and stateFilePath
 * always names that file, so from the CLI the state-file refusal below cannot
 * currently fire -- which is precisely why a test that wants to prove `main`
 * still MAKES the check has to hand it a checker that says "not ignored".
 *
 * `releaseTags` is the same kind of seam for resolvePinnedDist's tag lookup,
 * so a test can show the dry run survives a checkout with no release tag (a
 * shallow clone) without needing one on disk. It feeds only the dry-run
 * report lines.
 *
 * Both are honoured ONLY through the injected-env entry point, the one that
 * already refuses --execute, so a seam that exists to make an interlock
 * testable can never loosen one on a run that sends.
 */
export async function main(argv, { env = process.env, log = console.log, git, releaseTags } = {}) {
  // FIRST, before anything imports a compiled module: the owner's shell exports
  // the real TAILSCALE_API_KEY, and api.ts would prefer it over anything set
  // here. After this line the harness no longer holds it.
  const { removed, ambient } = stripAmbientCredentials(env);

  const args = parseArgs(argv);
  if (args.badOptions.length > 0) {
    // Before anything else: a mistyped option must not be silently dropped
    // while the rest of the command line runs. `-execute` used to parse as
    // `--execute`; now neither form of typo does anything but exit.
    log(`Unrecognised option(s): ${args.badOptions.join(", ")}. Every option takes TWO leading dashes.`);
    log(USAGE);
    return 2;
  }
  if (args.command === null || args.flags.help === true || !COMMANDS.includes(args.command)) {
    log(USAGE);
    return args.command === null || args.flags.help === true ? 0 : 2;
  }

  log(
    `live-probe: stripped ${removed.length} TAILSCALE_* variable(s) from this process: ${removed.join(", ") || "none"}`,
  );
  if (ambient.apiKeyFingerprint) {
    log(`  the ambient API key is remembered only as a fingerprint (${ambient.apiKeyFingerprint.slice(0, 12)}...),`);
    log("  so a probe credential that IS that key can be refused without the value ever being used.");
  }

  const probeEnv = readProbeEnv(env);
  const statePath = stateFilePath(env, args.flags);
  // Once, here, rather than in the two commands that happened to call it: five
  // commands write this file and every one of them writes `state.targets`,
  // which carries a disposable tailnet's OAuth client secret.
  assertStatePathSafe(statePath, { repoRoot: REPO_ROOT, ...(git && env !== process.env ? { git } : {}) });
  // `list` prints plans and reads nothing from the state file, so an unreadable
  // one is reported there rather than failing the listing. Every other command
  // still refuses it: they write the journal or read the secrets it holds.
  let state;
  let stateError = null;
  try {
    state = readState(statePath);
  } catch (err) {
    if (args.command !== "list" || !(err instanceof ProbeRefusal)) throw err;
    stateError = err;
  }

  if (args.command === "list") {
    if (stateError) {
      log(`NOTE: [${stateError.code}] ${stateError.message}`);
      log("      `list` does not need the state file; every other command refuses until it is fixed.");
      log("");
    }
    for (const plan of PLANS) {
      for (const line of planHeader(plan)) log(line);
      log("");
    }
    for (const line of notImplementedLines()) log(line);
    return 0;
  }

  if (args.command === "scrub-check") {
    return commandScrubCheck({ probeEnv, state }, log);
  }

  // G1 for every command that can actually send: an explicit target and a
  // non-empty forbidden list, before a single byte can leave. `provision` has
  // no target yet -- it is the command that creates one -- so it gets the
  // forbidden-list half only. A dry run is exempt because it sends nothing --
  // it REPORTS the interlock state instead, so the owner can read the request
  // list before wiring any credential up.
  const forbidden = normalizeForbidden([...probeEnv.forbidden, ambient.tailnet, ambient.oauthTailnet]);
  const willExecute = args.flags.execute === true;
  let tailnetId = probeEnv.tailnetId;
  if (willExecute && args.command === "provision") {
    assertForbiddenListNonEmpty(forbidden);
  } else if (willExecute) {
    tailnetId = assertExplicitTarget(probeEnv.tailnetId, forbidden);
  } else {
    log("");
    log("Interlocks, as this environment currently stands:");
    log(`  target (TS_PROBE_TAILNET_ID):       ${probeEnv.tailnetId ?? "UNSET -- --execute would refuse"}`);
    log(
      `  forbidden list (mandatory):         ${forbidden.length > 0 ? `${forbidden.length} entr(y|ies)` : "EMPTY -- --execute would refuse"}`,
    );
    log(`  target kind:                        ${probeEnv.targetKind ?? "unset (assumed api-only)"}`);
    // The label follows TS_PROBE_PINNED_VERSION, the same override
    // resolvePinnedDist honours, rather than naming the default. The label can
    // outgrow the 38-column pad ("current release unknown" does), so keep a
    // space between it and the status either way.
    const pinnedSeams = releaseTags && env !== process.env ? { releaseTags } : {};
    const pinnedLabel = `  pinned build (${pinnedExpectedVersion(env, pinnedSeams)}):`;
    log(`${pinnedLabel.padEnd(37)} ${pinnedStatus(env, pinnedSeams)}`);
    log(`  state file:                         ${statePath}`);
  }
  // G0, the half that only matters for a caller inside this process. `main`
  // strips the env object it is HANDED, but api.ts reads process.env directly
  // (getAuthConfig and getTailnet). Handed a synthetic
  // env -- which is how the offline tests drive this -- the ambient
  // TAILSCALE_API_KEY would still be sitting in process.env when the pinned
  // build assembles its Authorization header, and the ambient fingerprints
  // assertCredentialIsolation compares against would have been computed from
  // the synthetic object, so that check would pass on a credential it never
  // saw. Nothing above this line sends anything, and nothing below it runs.
  if (willExecute && env !== process.env) {
    throw new ProbeRefusal(
      "synthetic-env",
      "--execute was asked for through main(argv, { env }) with an injected environment. The strip that makes " +
        "this harness safe applies to the object it is given, and api.ts reads process.env -- so an ambient " +
        "TAILSCALE_API_KEY would authenticate every request while the probe credential went somewhere api.ts " +
        "never looks. Run the CLI (`node scripts/live-probe.mjs ...`) to send anything; the injected-env entry " +
        "point is for dry runs and tests.",
    );
  }

  // Validated, not defaulted past: any value but exactly "human" used to select
  // the OAuth credential path silently, so `Human` or `b` ran target B's probes
  // as if B were an API-only tailnet.
  if (probeEnv.targetKind !== undefined && !TARGET_KINDS.includes(probeEnv.targetKind)) {
    throw new ProbeRefusal(
      "bad-target-kind",
      `TS_PROBE_TARGET_KIND is ${JSON.stringify(probeEnv.targetKind)}. It must be one of ${TARGET_KINDS.join(" | ")}, ` +
        "or unset (api-only).",
    );
  }
  const targetKind = probeEnv.targetKind ?? "api-only";
  const record = tailnetId ? state.targets[tailnetId] : undefined;
  const targetIsAttested = Boolean(record?.createdByHarness && record?.attestedAt);

  const ctx = {
    env,
    ambient,
    probeEnv,
    statePath,
    state,
    tailnetId,
    targetKind,
    targetIsAttested,
    targetRecord: record,
    forbidden,
    now: new Date(),
    flags: args.flags,
    // Stamped on every journal entry this invocation writes, so a plan's
    // journal sweep replays its own run's undos and never an earlier run's.
    runId: `${new Date().toISOString()}-${randomBytes(4).toString("hex")}`,
  };

  switch (args.command) {
    case "provision":
      return commandProvision(args, ctx, log);
    case "preflight":
      return commandPreflight(args, ctx, log);
    case "run":
      return commandRun(args, ctx, log);
    case "cleanup":
      return commandCleanup(args, ctx, log);
    case "teardown":
      return commandTeardown(args, ctx, log);
    default:
      log(USAGE);
      return 2;
  }
}

/**
 * Was this file run as a program, rather than imported?
 *
 * The guard has to stay -- src/live-fixtures.test.ts imports this module and
 * calls main() -- but it compared a realpath'd `import.meta.url` (the ESM
 * loader resolves symlinks) against a merely `resolve()`d argv[1]. Reached
 * through a symlink, a Windows directory junction, a subst drive or a macOS
 * /tmp symlink the two spellings differ, `invokedDirectly` was false, and since
 * the `if` below is this file's only top-level statement the process printed
 * NOTHING and exited 0. For a dry-run-first tool whose entire product is the
 * printed request list, that is indistinguishable from success.
 *
 * So: compare canonical filesystem paths, not URLs. `pathKey` realpaths what
 * exists, case-folds on Windows, and falls back to the literal path.
 */
const invokedDirectly =
  process.argv[1] !== undefined && pathKey(process.argv[1]) === pathKey(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      if (err instanceof ProbeRefusal) {
        console.error(`REFUSED [${err.code}] ${err.message}`);
        process.exitCode = 3;
        return;
      }
      console.error(err instanceof Error ? err.stack : String(err));
      process.exitCode = 1;
    });
}
