#!/usr/bin/env node
/**
 * Runtime launcher for @yawlabs/tailscale-mcp.
 *
 * Prefers the newest usable oam runtime (https://oamjs.org) and falls back to
 * Node. It never serves on an oam older than the floor below.
 *
 *
 * WHY THE FALLBACK COSTS NOTHING
 * npm has already started Node to run this launcher, so falling back is a
 * plain `import()` of the server into THIS process: no extra spawn, no extra
 * startup, byte-identical to invoking dist/index.js directly. Finding the
 * candidates is stat-only, so a machine without oam never pays for a
 * subprocess.
 *
 * WHAT THE OAM PATH COSTS
 * Reaching oam through an npm `bin` means Node boots first, every oam binary
 * found is asked for its version, and then oam boots to serve -- so the
 * launcher is slower than pointing a host at oam directly. Measured on
 * npmjs-mcp (windows-arm64, n=12 medians, spawn to first MCP initialize):
 * oam 116ms, node 172ms, launcher 243ms. It exists for `npx` convenience.
 *
 * For an MCP host config, point straight at oam and skip this file:
 *   { "command": "oam", "args": ["run", "<abs>/dist/index.js"] }
 *
 * WHICH OAM
 * OAM_BIN, when set and usable, is used as given. Otherwise every oam binary
 * discovery can see -- the installed locations, then PATH -- is asked for its
 * version, and the NEWEST one at or above the floor wins; a tie keeps search
 * order. Taking the first binary found instead let a stale copy early in the
 * search order hide a current one later: with oam 0.9.0 installed in ~/.oam/bin
 * and 0.15.2 on PATH, the launcher bound to 0.9.0 because installed locations
 * are searched first.
 *
 * An OAM_BIN that does not exist, is below the floor, or will not run is always
 * named on stderr, and discovery carries on. It used to stop everything: a typo
 * in OAM_BIN meant Node, with no hint why. The binaries discovery passes over,
 * and any oam.cmd/oam.bat shim, are named only when NO usable oam is found --
 * choosing a newer oam over an older one is not news.
 *
 * ALREADY RUNNING ON OAM
 * A host can resolve this package's `bin` and launch `oam run <this file>`
 * instead of `node <this file>` -- Yaw MCP does, and so does oam's sidecar
 * regression matrix. This launcher used to discover oam and spawn it anyway,
 * so one server cost two runtime boots: measured on Windows, oam.exe with a
 * NESTED oam.exe + conhost.exe underneath it. Now, when `process.versions.oam`
 * clears the same MINIMUM OAM VERSION a discovered binary has to, the server is
 * imported into THIS process exactly as the Node fallback is -- no discovery,
 * no `oam --version` probe, no second oam. OAM_BIN is a discovery input, so it
 * is not consulted on that path: the host has already chosen which oam runs.
 *
 * TAILSCALE_MCP_SANDBOX=1 still takes the discovery path on such a host,
 * deliberately: `--permission` is a process-level flag that only a FRESH oam
 * can apply, so serving in-process there would drop the sandbox without a
 * word -- a security downgrade dressed up as an optimisation.
 *
 * A host oam BELOW the floor never serves. It used to, whenever discovery came
 * up empty. It now hands the server off to the newest usable oam, or to Node
 * found on PATH, or exits with an error when there is neither.
 *
 * Every handoff from an oam host PIPES stdio rather than inheriting it. Before
 * 0.9.0 oam treated `stdio: 'inherit'` as `'pipe'`, so an inherited handoff
 * from such a host connects the child to pipes nobody reads: measured with a
 * real oam 0.8.2 host on aws-mcp's copy of this launcher, the MCP handshake
 * never answered. Piping the streams explicitly completes it, to both oam and
 * Node, and is equally correct from a current oam, so the rule does not depend
 * on the host's version. A Node host keeps `inherit`, which hands over the
 * same fds untouched.
 *
 * Discovery asks for a spawn; it does not guarantee one. If it finds no usable
 * oam, or the spawn itself fails, the default TAILSCALE_MCP_RUNTIME=auto falls
 * back. A Node host runs the server in-process, and so does an oam host at the
 * floor -- which only reaches discovery for the sandbox -- so under
 * TAILSCALE_MCP_SANDBOX=1 that fallback serves WITHOUT `--permission`, and
 * runInProcess() now says exactly that on stderr: the sandbox was requested but
 * is NOT active, rather than the silence that used to hide the downgrade. A host
 * below the floor hands off to Node instead, which has no `--permission` to
 * apply either, and handOffToNode() says the same -- as it does for
 * TAILSCALE_MCP_RUNTIME=node on an oam host. Pair the sandbox with
 * TAILSCALE_MCP_RUNTIME=oam to make a sandbox that cannot be applied fatal.
 *
 * THE `--permission` SANDBOX (opt-in)
 * `TAILSCALE_MCP_SANDBOX=1` runs the server under oam's permission model:
 * network limited to the one host and port the bundle actually calls
 * (api.tailscale.com:443), filesystem denied.
 *
 * Child-process is granted unconditionally because the local-CLI tools shell out
 * to the `tailscale` binary; that is also why PATH stays in the env grant, since
 * resolving the binary needs it. The CLI is spawned without an `env` option, so
 * it inherits the server's process.env -- which under a list `--allow-env` holds
 * ONLY the granted variables. oam also takes the variables libuv adds to a
 * Windows child (SYSTEMROOT, TEMP, USERPROFILE, ...) from that filtered
 * process.env rather than from the real environment, so the grant names them
 * too: without SYSTEMROOT a Windows child cannot even start Winsock. oam
 * matches a grant case-sensitively, so on Windows each name is granted in the
 * environment's own spelling as well (SystemRoot, Path, windir).
 *
 * Under the sandbox TAILSCALE_BINARY must name the native `tailscale` CLI, not
 * a Node-based wrapper script. oam passes its permission flags on to every
 * child through NODE_OPTIONS, as Node does, and Node refuses `--allow-net` and
 * `--allow-env` there (exit 9); the native CLI ignores the variable.
 *
 * Opt-in, not default, because a denied environment variable is ABSENT from
 * process.env rather than throwing -- an under-granted TAILSCALE_API_KEY reads as
 * "unauthenticated" rather than "denied". The env list is derived from the
 * shipped bundle; keep it in step.
 *
 * MINIMUM OAM VERSION
 * The latest oam release, 0.27.0 -- bump OAM_MIN when oam ships a newer one.
 * Only the current oam is used and verified; an older one is passed over for a
 * newer oam, or for Node. The floor is not cosmetic: before 0.9.0
 * `child_process.execFile` ran its arguments through a SHELL, `exec` accepted
 * `timeout` and ignored it, `spawnSync` truncated at `maxBuffer` while
 * reporting success, and `stdio: 'inherit'`/`'ignore'` both behaved as
 * `'pipe'`. This server shells out to the `tailscale` CLI on its local-CLI
 * tools, so those were reachable bugs rather than theoretical ones: an argument
 * containing shell metacharacters was re-split and executed.
 *
 * SELECTION
 *   TAILSCALE_MCP_RUNTIME=auto   newest usable oam, else Node (default)
 *   TAILSCALE_MCP_RUNTIME=oam    newest usable oam, else exit with an error
 *                                (already running on oam at the floor satisfies
 *                                it, unless TAILSCALE_MCP_SANDBOX=1 needs a
 *                                fresh one)
 *   TAILSCALE_MCP_RUNTIME=node   Node: in THIS process on Node, handed off to
 *                                Node on PATH when THIS process is oam; never
 *                                sandboxed
 *   anything else                warns on stderr, then behaves as auto
 *   TAILSCALE_MCP_SANDBOX=1      spawn oam under --permission (see above)
 *   OAM_BIN=/path/to/oam         use this oam when it is usable, before discovery
 * The TAILSCALE_MCP_RUNTIME value is case-insensitive, and an empty value counts
 * as unset.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync, writeSync } from "node:fs";
import { constants, homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The latest oam release, and the oldest one used. See MINIMUM OAM VERSION above. */
const OAM_MIN = [0, 27, 0];

/**
 * The oldest Node this package supports, matching package.json `engines.node`.
 *
 * `engines` is advisory: npm only warns, nothing here sets engine-strict, and
 * an MCP client that spawns `node` never consults it at all -- so the floor
 * this launcher already enforces for oam had no counterpart for the runtime it
 * falls back to. src/node-floor.test.ts holds this array, package.json and the
 * copy in src/index.ts to the same three numbers.
 */
const NODE_MIN = [20, 11, 0];

/**
 * Bound on each `oam --version` probe. A healthy oam answers in milliseconds;
 * the bound only exists so a wedged binary on PATH cannot hang the launch.
 *
 * 30s, not 5s: the probe runs whatever binary is named, and on Windows that
 * can be Node itself (the test suite passes the Node running it) -- spawning
 * node measured 2.4-4.2s on a loaded box and blew a 5s cap often enough that
 * the probe returned null on a perfectly healthy binary. A wrong null here is
 * worse than a slow one: it flips chooseOam() off the override and the launcher
 * takes a different branch entirely (discovery serves in-process instead of
 * spawning). 30s still bounds a genuinely wedged binary.
 */
const VERSION_PROBE_TIMEOUT_MS = 30_000;

// Two forms, deliberately. `import()` on Windows REJECTS a bare `C:\...` path
// with ERR_UNSUPPORTED_ESM_URL_SCHEME (it reads `c:` as a protocol), so the
// in-process fallback must use the file:// URL. spawn() needs a real path.
const SERVER_URL = new URL("../dist/index.js", import.meta.url);
const SERVER_ENTRY = fileURLToPath(SERVER_URL);
const isWin = process.platform === "win32";
const exe = isWin ? "oam.exe" : "oam";

/** Identity for de-duplicating paths: resolved, and case-folded on Windows. */
function pathKey(p) {
  let key = p;
  try {
    key = realpathSync(p);
  } catch {
    // Unresolvable: fall back to the literal path.
  }
  return isWin ? key.toLowerCase() : key;
}

/**
 * Every oam binary discovery can see, in search order, de-duplicated. Stat-only,
 * never a subprocess.
 *
 * Installed locations come BEFORE PATH, so when two binaries report the same
 * version the installed copy wins the tie. Someone who develops oam itself
 * usually has oam/target/release on PATH, and cargo replaces that binary
 * underneath running processes; OAM_BIN remains the way to point deliberately
 * at a dev build. Both forms are checked on Windows: the installer defaults to
 * %LOCALAPPDATA%\oam\bin there, but oam's docs name ~/.oam/bin first and
 * OAM_INSTALL_DIR can pick either. OAM_INSTALL_DIR itself, when set, is searched
 * first of all: it is where oam's installer and `oam self-update` put the
 * binary, so an oam installed to a custom directory and left off PATH is still
 * found.
 *
 * PATH is walked manually rather than by spawning `which`/`where`, which would
 * cost a subprocess on every launch just to decide whether to spawn.
 *
 * Windows: `.exe` ONLY -- deliberately narrower than PATHEXT. Node refuses to
 * run a .cmd/.bat through execFile/spawn without `shell: true` (EINVAL, and for
 * spawn it throws SYNCHRONOUSLY rather than emitting 'error'), so walking the
 * full PATHEXT list would hand back a path this launcher cannot execute. When
 * no usable oam is found, a skipped shim is still named -- see findOamShim.
 *
 * Last of all, the oam running THIS file, when there is one: a host can launch
 * `<abs path>/oam run <this file>` from a bundled copy that is neither
 * installed nor on PATH, and under TAILSCALE_MCP_SANDBOX=1 that binary is a
 * perfectly good fresh oam to respawn. process.execPath is oam's own binary
 * there (checked on oam 0.25.0, and again on 0.27.0). Gated on the basename as well as
 * `process.versions.oam`, so a Node that merely poses as oam -- as
 * launcher.test.ts does -- is never mistaken for one. Gated on the host being
 * at or above OAM_MIN too: a host below the floor can never be chosen, so
 * probing it only cost an extra `oam --version` and printed a second line
 * about the same binary ahead of handOffToNode()'s own.
 */
function discoverOamPaths() {
  const installed = [join(homedir(), ".oam", "bin", exe)];
  if (isWin) {
    installed.unshift(join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "oam", "bin", exe));
  }
  if (process.env.OAM_INSTALL_DIR) installed.unshift(join(process.env.OAM_INSTALL_DIR, exe));
  const onPath = (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, exe));
  const host =
    atLeast(parseVersion(process.versions.oam ?? ""), OAM_MIN) && basename(process.execPath).toLowerCase() === exe
      ? [process.execPath]
      : [];
  const seen = new Set();
  const found = [];
  for (const candidate of [...installed, ...onPath, ...host]) {
    if (!existsSync(candidate)) continue;
    const key = pathKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(candidate);
  }
  return found;
}

/**
 * Version text -> [major, minor, patch], or null when it holds no version.
 * A pre-release suffix (0.9.0-rc.1) truncates to its base version.
 *
 * Shared by the two places a version is read -- a discovered binary's
 * `oam --version` output ("oam 0.15.1") and the host's own
 * `process.versions.oam` ("0.15.1") -- so they cannot disagree about what a
 * version string means, or which floor it has to clear.
 *
 * Deliberately not imported from scripts/lib/floor-version.mjs: this file is
 * the only part of the package besides dist/index.js that ships (package.json
 * `files`), so it can import nothing but node: builtins. The match is also
 * unanchored on purpose, to read "oam 0.15.1"; the scripts' copy is anchored
 * because it reads tags and release metadata. Tests extract THIS declaration
 * from the source rather than re-implementing it.
 */
function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** `oam --version` -> [major, minor, patch], or null when it cannot be read. */
function oamVersion(cmd) {
  try {
    const out = execFileSync(cmd, ["--version"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: VERSION_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    return parseVersion(out);
  } catch {
    // Not executable, wrong arch, wedged, or deleted since the stat. Caller degrades.
    return null;
  }
}

/**
 * The sub-floor-Node message, or null when this process may run the server.
 *
 * Gated on `versions.oam`: on the oam branch `versions.node` is absent or means
 * something other than the runtime executing this file, and oam carries its own
 * floor (OAM_MIN) a few lines down -- so only a real Node process is measured
 * here. An unreadable version passes rather than refuses: a runtime that reports
 * no version at all is not evidence of a sub-floor Node, and refusing would be a
 * new way for the launcher to fail something that works today.
 *
 * Pure, and taking `versions` rather than reading `process` itself, so
 * node-floor.test.ts can exercise it the way launcher.test.ts exercises
 * sandboxFlags() and runtimePlan().
 */
function nodeFloorFailure(versions) {
  if (versions.oam !== undefined) return null;
  const found = parseVersion(versions.node ?? "");
  if (!found || atLeast(found, NODE_MIN)) return null;
  return (
    `tailscale-mcp: needs Node ${NODE_MIN.join(".")} or newer, found ${versions.node}.\n` +
    `Install a newer Node (https://nodejs.org/en/download), or point your MCP client's "command" at one.\n`
  );
}

/** True when `v` is at least `min`, comparing major/minor/patch in order. */
function atLeast(v, min) {
  if (!v) return false;
  for (let i = 0; i < min.length; i++) {
    if (v[i] > min[i]) return true;
    if (v[i] < min[i]) return false;
  }
  return true;
}

/**
 * The newest candidate at or above the floor, or null. `candidates` is
 * `{ path, version }[]` in search order, `version` null when unreadable.
 * Strictly-greater replaces, so a tie keeps the earlier candidate.
 *
 * Pure on purpose, like runtimePlan: the choice is testable without binaries.
 */
function pickNewest(candidates) {
  let best = null;
  for (const candidate of candidates) {
    if (!atLeast(candidate.version, OAM_MIN)) continue;
    if (!best || !atLeast(best.version, candidate.version)) best = candidate;
  }
  return best;
}

/**
 * Where the server runs, decided BEFORE any discovery:
 *   "in-process"   import it into THIS process
 *   "discover"     choose an oam and spawn it, or fall back (see fallBack)
 *   "handoff-node" hand it off to Node on PATH: THIS process is an oam and
 *                  TAILSCALE_MCP_RUNTIME=node asked for Node
 *
 * `hostOam` is `process.versions.oam`: oam's own key, absent on Node. An oam
 * host whose version cannot be read is treated as below the floor -- it never
 * proved it is a supported oam. Every mode but `node` is decided the same way:
 * `oam` is satisfied by a host that already is one, and an unrecognized value
 * has been warned about and lands with auto.
 *
 * `sandbox` is whether a spawn would carry flags only a fresh oam can apply;
 * see ALREADY RUNNING ON OAM above for why that alone forces the discovery
 * path, and why discovery can still end in-process without those flags. Under
 * `node` it is moot: Node has no `--permission` to apply. The floor is OAM_MIN
 * itself, not a parameter, so a host oam and a discovered one can never be held
 * to different minimums.
 *
 * Pure on purpose: every input is passed in, so the whole decision is testable
 * without booting a runtime.
 */
function runtimePlan({ mode, hostOam, sandbox }) {
  const onOam = hostOam !== undefined;
  if (mode === "node") return onOam ? "handoff-node" : "in-process";
  if (sandbox) return "discover";
  return atLeast(parseVersion(hostOam ?? ""), OAM_MIN) ? "in-process" : "discover";
}

/**
 * Whether a fallback may serve in THIS process: on Node, or on an oam host at
 * the floor. The only host at the floor that ever reaches a fallback is one
 * that took the discovery path for TAILSCALE_MCP_SANDBOX=1, and it serves
 * without `--permission`, as it always has. A host below the floor never
 * serves.
 *
 * Pure on purpose, like runtimePlan.
 */
function fallbackInProcess(hostOam) {
  return hostOam === undefined || atLeast(parseVersion(hostOam), OAM_MIN);
}

/**
 * True when an on/off opt-in is set: "1" or "true", any case, surrounding
 * whitespace ignored -- cmd.exe's `set FOO=1 && ...` stores "1 ". The same rule
 * as envFlagOn in src/env-flag.ts; this file is plain .mjs and cannot import it.
 */
function envFlagOn(value) {
  return /^(1|true)$/i.test((value ?? "").trim());
}

/**
 * The `--permission` grant list, or [] when the sandbox is not requested.
 *
 * These are oam's PROCESS-level flags: they belong before the `run` subcommand,
 * not after it. `oam run --permission file.js` is rejected outright, which is a
 * good failure but only because it is loud -- ordering here is load-bearing.
 *
 * Net grants, as of oam 0.18.0: an entry without a port admits that
 * host on every port, and a `host:port` entry admits that port alone -- for
 * fetch and https.request exactly as for sockets. Up to 0.17.1 a port-scoped
 * entry admitted no HTTP request at all, which is why this used to be a bare
 * host.
 * A denied environment variable is ABSENT from process.env rather than throwing,
 * so the env list below is derived from what the bundle actually reads; trimming
 * it produces silent misbehaviour, not a clear denial.
 */
function sandboxFlags() {
  if (!envFlagOn(process.env.TAILSCALE_MCP_SANDBOX)) return [];

  // ONE host, deliberately. Every outbound request the bundle makes targets
  // api.tailscale.com: BASE_URL, the OAuth token exchange, and the absolute-URL
  // allow-list that refuses to send credentials anywhere else. login.tailscale.com
  // was granted here as well until an audit found no code path that contacts it
  // -- console.tailscale.com appears in error TEXT, never as a request target.
  // An unused grant is the one kind of over-permission nothing ever surfaces:
  // removing it cannot break a call that was never made, and keeping it widens
  // the sandbox for no behaviour. launcher.test.ts pins this list exactly so a
  // future host lands as a reviewed diff rather than a quiet widening. Scoped
  // to :443 for the same reason: every request is https://, so no other port is
  // ever dialled, and an http:// URL or a redirect to another port is refused.
  const hosts = ["api.tailscale.com:443"];

  const netFlag = `--allow-net=${hosts.join(",")}`;

  // Keep alphabetised and in sync with every env var the bundle reads -- a
  // missing entry is ABSENT from process.env rather than an error, so the
  // symptom is silent misbehaviour. TAILSCALE_LOCAL_CLI was missing here, which
  // meant the local-CLI tool group silently failed to register under the
  // sandbox even though --allow-child-process is granted below precisely so
  // those tools can shell out.
  //
  // The non-TAILSCALE_ names besides PATH are for the CLI child, not the server:
  // see THE `--permission` SANDBOX above. HOMEDRIVE, HOMEPATH, SYSTEMDRIVE,
  // SYSTEMROOT, TEMP, USERPROFILE and WINDIR are libuv's Windows set (measured on
  // oam 0.18.0: a child under `--allow-env=PATH,...` got neither SYSTEMROOT nor
  // TEMP), TMP its POSIX-style twin, APPDATA and LOCALAPPDATA where Windows
  // programs keep per-user state, and HOME the POSIX home directory. Granting a
  // name that is not set is harmless: it stays absent. WSL_DISTRO_NAME is the
  // server's own: local-cli-runner.ts reads it to recognise WSL when the CLI is
  // missing, and its fallback, /proc/version, is a file read the sandbox denies.
  const env = [
    "APPDATA",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "PATH",
    "SYSTEMDRIVE",
    "SYSTEMROOT",
    "TAILSCALE_API_KEY",
    "TAILSCALE_BINARY",
    "TAILSCALE_DEBUG",
    "TAILSCALE_EXTRA_POSTURE_PROVIDERS",
    "TAILSCALE_EXTRA_WEBHOOK_EVENTS",
    "TAILSCALE_LOCAL_CLI",
    "TAILSCALE_MAX_CONCURRENT",
    "TAILSCALE_OAUTH_CLIENT_ID",
    "TAILSCALE_OAUTH_CLIENT_SECRET",
    "TAILSCALE_OAUTH_SCOPES",
    "TAILSCALE_OAUTH_TAILNET",
    "TAILSCALE_PROFILE",
    "TAILSCALE_READONLY",
    "TAILSCALE_REQUEST_BUDGET_MS",
    "TAILSCALE_REQUIRE_APPROVAL",
    "TAILSCALE_RETRY_BASE_DELAY_MS",
    "TAILSCALE_TAILNET",
    "TAILSCALE_TOOLS",
    "TAILSCALE_WRITE_GROUPS",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "WINDIR",
    "WSL_DISTRO_NAME",
  ];

  // On Windows each name is ALSO granted in the case this process holds it.
  // oam compares an env grant with the variable's name exactly, case and all,
  // but Windows keeps its own spellings -- `Path`, `SystemRoot`, `SystemDrive`,
  // `windir` -- in the environment a client launched from Explorer passes on,
  // and `SYSTEMROOT` does not admit `SystemRoot` (measured on oam 0.18.0: with
  // those spellings and the upper-case grant, neither the server nor the CLI
  // child got Path or SystemRoot). A shell that upper-cases them, as Git Bash
  // does, hides this. Only a case variant of a name already listed is added.
  const granted = [...env];
  if (process.platform === "win32") {
    for (const name of Object.keys(process.env)) {
      const upper = name.toUpperCase();
      if (name !== upper && env.includes(upper) && !granted.includes(name)) granted.push(name);
    }
  }

  const flags = ["--permission", netFlag, `--allow-env=${granted.join(",")}`];
  flags.push("--allow-child-process");
  return flags;
}

/**
 * Write a diagnostic to stderr synchronously, so a following process.exit
 * cannot truncate it.
 *
 * Not a bare writeSync: that call can short-write (it returns a byte count) and
 * on macOS it can throw EAGAIN, because Node makes a piped stderr non-blocking
 * there rather than blocking the write. Loop over the remaining bytes, and if
 * stderr turns out to be unusable give up quietly -- failing to print a
 * diagnostic is not worth crashing a stdio server over.
 *
 * An EAGAIN waits 5ms before the next attempt (Atomics.wait, the one synchronous
 * sleep; it works on the main thread of both Node and oam), so the reader gets
 * about a second in all to drain the pipe. A bare retry loop gave up in well
 * under a millisecond, long before any reader could.
 */
function errSync(message) {
  const buf = Buffer.from(message);
  let off = 0;
  let pause = null;
  for (let attempts = 0; off < buf.length && attempts < 200; attempts++) {
    try {
      off += writeSync(2, buf, off, buf.length - off);
    } catch (err) {
      if (err?.code !== "EAGAIN") return;
      // Pipe is full and the reader has not drained yet: wait, then retry.
      pause ??= new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(pause, 0, 0, 5);
    }
  }
}

/**
 * An oam-named .cmd/.bat on PATH: a real install in a shape this launcher
 * cannot spawn. Named in the no-usable-oam note rather than ignored, because
 * "no usable oam was found" alone reads as "install oam" -- the one thing that
 * will not help. Only consulted when no usable oam was found: with one chosen,
 * the shim is irrelevant and goes unmentioned. Windows only; there is no such
 * shim concept on POSIX.
 */
function findOamShim() {
  if (!isWin) return null;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of [".cmd", ".bat"]) {
      const candidate = join(dir, `oam${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** A Node binary on PATH, or null. Stat-only; used only when THIS process is oam. */
function findNodeOnPath() {
  const name = isWin ? "node.exe" : "node";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Why a candidate was passed over, for stderr. "Too old" and "could not be run"
 * stay distinct: a binary that is not executable, is the wrong arch, or printed
 * no parseable version is not outdated, and `oam self-update` will not fix it.
 */
function unusableReason(path, version, label = path) {
  const min = OAM_MIN.join(".");
  return version
    ? `${label} is oam ${version.join(".")}, older than ${min}`
    : `${label} could not be run, or did not report a version this launcher understands`;
}

/**
 * Choose the oam to spawn: a usable OAM_BIN, else the newest usable discovered
 * binary. Returns the choice (or null) plus what stderr needs:
 *   overrideNote     why OAM_BIN was passed over, or null
 *   skipped          why each discovered binary was passed over, when none was
 *                    chosen
 *   passedOver       the `version` of every existing binary rejected (OAM_BIN
 *                    included), so a hard failure can name the right remedy
 *   overrideMissing  OAM_BIN was set to a path that does not exist
 *   hostNote         why THIS process, an oam below the floor, was passed
 *                    over, or null; only the TAILSCALE_MCP_RUNTIME=oam error
 *                    prints it (auto's handoff line already names the host)
 */
function chooseOam() {
  const override = process.env.OAM_BIN;
  let overrideNote = null;
  let overrideMissing = false;
  const passedOver = [];
  if (override) {
    if (!existsSync(override)) {
      overrideNote = `OAM_BIN=${override} does not exist`;
      overrideMissing = true;
    } else {
      const version = oamVersion(override);
      if (atLeast(version, OAM_MIN)) {
        return { chosen: { path: override, version }, overrideNote, skipped: [], passedOver, overrideMissing };
      }
      overrideNote = unusableReason(override, version, `OAM_BIN=${override}`);
      passedOver.push(version);
    }
  }
  const overrideKey = override ? pathKey(override) : null;
  const candidates = discoverOamPaths()
    .filter((path) => pathKey(path) !== overrideKey)
    .map((path) => ({ path, version: oamVersion(path) }));
  const chosen = pickNewest(candidates);
  const skipped = chosen ? [] : candidates.map((c) => unusableReason(c.path, c.version));
  if (!chosen) passedOver.push(...candidates.map((c) => c.version));
  // discoverOamPaths() leaves out a host oam below the floor, so it is never
  // probed. It still counts as an outdated oam that was seen: without this a
  // TAILSCALE_MCP_RUNTIME=oam failure on such a host says "Install oam" rather
  // than "Run `oam self-update`". Same basename gate as discovery; the version
  // is the host's own, so no `oam --version` is spawned.
  let hostNote = null;
  const hostVersion = parseVersion(process.versions.oam ?? "");
  if (!chosen && hostVersion && !atLeast(hostVersion, OAM_MIN) && basename(process.execPath).toLowerCase() === exe) {
    hostNote = unusableReason(process.execPath, hostVersion, `this process (${process.execPath})`);
    passedOver.push(hostVersion);
  }
  return { chosen, overrideNote, skipped, passedOver, overrideMissing, hostNote };
}

/**
 * What would fix "no usable oam", one line per cause that was actually seen.
 *
 * An oam that reported an old version needs `oam self-update`; one that would
 * not run at all needs checking, and self-update will not help it; a missing
 * OAM_BIN needs pointing somewhere real. Only when nothing at all was found is
 * installing oam the remedy -- and not even then on a platform oam publishes no
 * build for (there is no linux-arm64 asset), where it would send the user after
 * a download that does not exist.
 *
 * Pure, with the platform passed in, so launcher.test.ts can exercise every
 * branch on any host.
 */
function remedyFor({ passedOver, overrideMissing, shim, platform, arch }) {
  const lines = [];
  if (passedOver.some((v) => v !== null)) {
    lines.push(`Run \`oam self-update\` to get oam ${OAM_MIN.join(".")} or newer.\n`);
  }
  if (passedOver.some((v) => v === null)) {
    lines.push("Check that it is an executable oam binary for this platform.\n");
  }
  if (overrideMissing) lines.push("Point OAM_BIN at an existing oam binary, or unset it.\n");
  if (lines.length === 0 && !shim) {
    lines.push(
      platform === "linux" && arch !== "x64"
        ? `oam publishes no build for linux-${arch}, so there is nothing to install here; set OAM_BIN=/path/to/oam if you built one yourself.\n`
        : "Install oam from https://oamjs.org, or set OAM_BIN=/path/to/oam.\n",
    );
  }
  lines.push("Or use TAILSCALE_MCP_RUNTIME=node to run on Node.\n");
  return lines.join("");
}

/**
 * The environment a Node handoff gets: `env` itself, or -- when THIS process is
 * oam and its NODE_OPTIONS carries permission-model flags -- a copy without
 * them.
 *
 * oam passes `--permission` and every `--allow-*` flag on to its children
 * through NODE_OPTIONS, as Node does, and a grandchild of a sandboxed oam
 * inherits them in the variable itself. oam reads them back from there, but
 * Node refuses `--allow-net` and `--allow-env` in NODE_OPTIONS and exits 9
 * before running a line (measured on Node 22.22.2: "--allow-net= is not allowed
 * in NODE_OPTIONS"), so a handoff to Node would die without a word from the
 * server. Every other token is kept, in order.
 *
 * What this cannot reach: flags oam was given on its own command line
 * (`oam --permission --allow-net=... run`) are appended to the child's
 * NODE_OPTIONS by oam at the spawn, from process.execArgv, whatever `env`
 * says. Node has no `--allow-net` to honour, so a sandboxed oam host has no way
 * to hand the server to Node intact; it only gets there under
 * TAILSCALE_MCP_RUNTIME=node or below the floor.
 *
 * Pure, taking `hostOam` rather than reading process.versions, so
 * launcher.test.ts can exercise it like runtimePlan().
 */
function nodeHandoffEnv(env, hostOam) {
  if (hostOam === undefined || !env.NODE_OPTIONS) return env;
  const tokens = env.NODE_OPTIONS.split(/\s+/).filter(Boolean);
  const kept = tokens.filter((token) => !/^--(?:permission|allow-[a-z-]+)(?:=|$)/.test(token));
  if (kept.length === tokens.length) return env;
  const copy = { ...env };
  if (kept.length > 0) copy.NODE_OPTIONS = kept.join(" ");
  else delete copy.NODE_OPTIONS;
  return copy;
}

/**
 * Say on stderr that the sandbox was requested and is NOT active. A no-op when
 * it was not requested.
 *
 * Only a FRESH oam spawn carries --permission (see THE `--permission` SANDBOX
 * above), so the two ways of serving without one each call this: runInProcess()
 * and handOffToNode(). A launch ends in exactly one of them, or in the oam spawn
 * that does apply the flags, so the line is printed at most once. `how` is what
 * the server is doing instead.
 */
function noteSandboxNotActive(how) {
  if (sandbox.length === 0) return;
  errSync(
    `tailscale-mcp: TAILSCALE_MCP_SANDBOX=1 requested, but the server is ${how} -- the sandbox is NOT active. Pair it with TAILSCALE_MCP_RUNTIME=oam to make this failure fatal.\n`,
  );
}

/** Run the server in THIS process. The zero-overhead fallback. */
async function runInProcess() {
  // Every route into this function is a path that CANNOT carry --permission, so
  // the note is here rather than at each call site: fallBack's in-process
  // branch (no usable oam, or one that would not start) and plan ===
  // "in-process" are all covered by this one call. The Node handoff is not an
  // in-process serve and never gets here; handOffToNode() makes its own call.
  noteSandboxNotActive("serving in-process where --permission cannot be applied");
  // A server may gate its bootstrap on being the process ENTRY POINT --
  // `import.meta.url === pathToFileURL(process.argv[1]).href` -- so that its own
  // test file can import the module for unit tests without connecting a stdio
  // transport. aws-mcp does exactly this. Importing the server here would leave
  // argv[1] pointing at THIS launcher, the guard would read false, and the
  // server would load but never serve: the MCP handshake just hangs.
  //
  // Point argv[1] at the server first, so the in-process path is
  // indistinguishable from having executed the file directly. The spawn path
  // needs no equivalent -- there argv[1] is already the server.
  process.argv[1] = SERVER_ENTRY;
  await import(SERVER_URL.href);
}

// ONE reporter for every failed in-process fallback. runInProcess() is a bare
// import() that rejects when dist/index.js is missing, and at ESM top level an
// unhandled rejection is an uncaught exception -- replacing this launcher's
// diagnostic with a raw stack trace.
// The fallback may be an in-process import on an at-floor oam host as well as
// one on Node, so the message names neither.
const fallbackFailed = (e) => {
  process.stderr.write(`tailscale-mcp: fallback failed (${e?.message ?? e})\n`);
  process.exitCode = 1;
};

/**
 * Spawn the server in a child runtime and mirror its lifetime.
 *
 * `onLaunchFailed(err)` runs when the child could not be started at all; it is
 * never called once the child is running, which would double-start the server
 * on the same stdio. `env` is the child's whole environment; a Node handoff
 * passes nodeHandoffEnv()'s.
 */
async function launchChild(cmd, args, onLaunchFailed, env = process.env) {
  // Every handoff from an oam host pipes; see ALREADY RUNNING ON OAM. That is a
  // host below the floor, one at the floor spawning a fresh oam for the
  // sandbox, or any oam under TAILSCALE_MCP_RUNTIME=node.
  const piped = process.versions.oam !== undefined;
  let child = null;
  try {
    child = spawn(cmd, args, {
      // inherit keeps the SAME fds, so MCP's newline-delimited JSON framing on
      // stdin/stdout is untouched and the host's stdin-close still reaches the
      // server's shutdown path. Piping preserves both as well: bytes are copied
      // unchanged, and stdin's end propagates to the child.
      stdio: piped ? ["pipe", "pipe", "pipe"] : "inherit",
      env,
      windowsHide: true,
    });
  } catch (err) {
    // spawn() THROWS for some failures instead of emitting 'error', and the
    // 'error' listener is registered AFTER this call, so it can never observe
    // one -- an uncaught throw here kills the launcher with a raw stack trace
    // instead of falling back.
    await onLaunchFailed(err).catch(fallbackFailed);
    return;
  }

  // If the runtime cannot be executed at all (deleted between the version probe
  // and the spawn, wrong arch, permission), fall back rather than failing the
  // whole server. `spawned` prevents falling back AFTER the child started.
  //
  // Everything that assumes a live child waits for 'spawn'. A failed spawn
  // still emits 'close' (after 'error', with the negative errno as its code), so
  // an unguarded close handler would process.exit() out from under the fallback
  // onLaunchFailed has just started. Stdin piped into a child that never ran is
  // the other half: an in-process fallback still answers the host's first
  // request, but the pipe's write to the dead child fails, stdin stops flowing,
  // and the next request is never read. Until 'spawn', process.stdin has no
  // reader and simply stays paused.
  let spawned = false;
  child.on("spawn", () => {
    spawned = true;
    if (piped) {
      process.stdin.pipe(child.stdin);
      child.stdout.pipe(process.stdout);
      child.stderr.pipe(process.stderr);
    }
    forwardSignals();
  });
  child.on("error", (err) => {
    if (spawned) return;
    // Handle the rejection instead of discarding it: a failing in-process
    // fallback would otherwise escape as an unhandled rejection, replacing
    // this launcher's diagnostic with a raw stack trace.
    onLaunchFailed(err).catch(fallbackFailed);
  });
  // A child that exits before reading everything closes its stdin; the
  // resulting EPIPE is not worth crashing over. Null when stdio is inherited.
  child.stdin?.on("error", () => {});

  // Forward termination so the server's own shutdown path runs in the child
  // rather than the child being orphaned.
  //
  // Registering ANY handler for these suppresses Node's default
  // terminate-on-signal, so the parent's exit has to be arranged explicitly.
  // `child.killed` only records that kill() was CALLED, never that the child
  // is gone, so gating on it swallows every signal after the first and wedges
  // the launcher with no escape hatch.
  //
  // Escalation is driven by a TIMER, not by counting signals. Counting is
  // ambiguous: a supervisor routinely sends SIGINT then SIGTERM milliseconds
  // apart, and a terminal Ctrl-C reaches the whole process group, so reading
  // "a second signal" as impatience hard-kills a child that is already
  // shutting down cleanly. A timer makes the count irrelevant -- ONE press is
  // enough, and a wedged child dies on schedule. setTimeout is monotonic, so
  // a wall-clock step cannot mis-gate the window either.
  //
  // POSIX vs Windows, and why we do NOT forward on Windows.
  // On POSIX child.kill(sig) delivers a real, catchable signal, so forwarding
  // is what lets the child run its shutdown. On Windows there are no POSIX
  // signals: child.kill IGNORES the name and calls TerminateProcess -- an
  // immediate hard kill (verified: a child with a SIGTERM handler never runs
  // it and dies with code=null, signal=SIGTERM). Forwarding there ABORTS the
  // graceful shutdown the console's own Ctrl-C just started, skipping the
  // child's process.on("exit") cleanup. The console has already notified the
  // child, so on Windows the timer below is the only kill we issue.
  const ESCALATE_AFTER_MS = 2000;
  let escalation = null;
  // Called from the 'spawn' handler above: a child that never ran has nothing
  // to forward to, and handlers registered for it would still replace Node's
  // default terminate-on-signal for whatever fallback serves instead.
  function forwardSignals() {
    for (const sig of ["SIGINT", "SIGTERM"]) {
      process.on(sig, () => {
        // No try/catch: kill() on an already-exited child returns false, it does
        // not throw. It throws only for a signal the platform does not know,
        // which SIGINT/SIGTERM/SIGKILL never are.
        if (!isWin) child.kill(sig);
        if (escalation) return; // already counting down; further signals are noise
        escalation = setTimeout(() => {
          // Still here after its grace window. Stop waiting on it.
          child.kill("SIGKILL");
          process.exit(128 + (constants.signals[sig] ?? 15));
        }, ESCALATE_AFTER_MS);
      });
    }
  }

  // Piped: wait for 'close', so the child's last stdout bytes are copied out
  // before this process exits. Inherited: 'exit' is enough, the fds were never
  // ours to drain. Either way, only for a child that actually ran -- see the
  // 'spawn' handler above.
  child.on(piped ? "close" : "exit", (code, signal) => {
    if (!spawned) return;
    if (escalation) clearTimeout(escalation);
    // Mirror the child's fate: a signal death becomes 128+n so callers see a
    // conventional shell exit status rather than a bare 0.
    if (signal) {
      process.exit(128 + (constants.signals[signal] ?? 15));
    }
    process.exit(code ?? 0);
  });
}

/**
 * Hand the server to Node on PATH. Only reachable when THIS process is oam --
 * one below the floor, or any oam under TAILSCALE_MCP_RUNTIME=node -- so there
 * is no in-process option left. An empty `reason` prints no note: the host is a
 * supported oam and TAILSCALE_MCP_RUNTIME=node asked for Node, which is not news.
 * A requested sandbox is news either way: Node gets no --permission, so that is
 * said whatever `reason` is, once Node has been found -- with no Node nothing
 * is served, sandboxed or not.
 * `mode` is passed in rather than read from the module scope, where it is
 * declared after this function.
 */
async function handOffToNode(reason, mode) {
  const node = findNodeOnPath();
  if (!node) {
    const remedy =
      mode === "node"
        ? "Put Node on PATH, or launch this command with node.\n"
        : `Run \`oam self-update\` to get oam ${OAM_MIN.join(".")} or newer, or launch this command with node.\n`;
    errSync(
      `tailscale-mcp: ${reason || `TAILSCALE_MCP_RUNTIME=node on oam ${process.versions.oam}`}, and no Node was found on PATH to run the server.\n${remedy}`,
    );
    process.exit(1);
  }
  if (reason) errSync(`tailscale-mcp: ${reason}; running on ${node} instead.\n`);
  noteSandboxNotActive("being handed off to Node, which has no --permission to apply");
  await launchChild(
    node,
    [SERVER_ENTRY, ...process.argv.slice(2)],
    async (err) => {
      errSync(`tailscale-mcp: failed to launch Node at ${node} (${err?.message ?? err})\n`);
      process.exit(1);
    },
    nodeHandoffEnv(process.env, process.versions.oam),
  );
}

/** What a fallback serves on, for stderr. */
function fallbackTarget(hostOam) {
  return hostOam !== undefined && fallbackInProcess(hostOam) ? `this oam ${hostOam} process` : "Node";
}

/** No usable oam, or it would not start, under a mode that allows a fallback. */
async function fallBack(hostOam, why, mode) {
  if (fallbackInProcess(hostOam)) {
    await runInProcess();
    return;
  }
  await handOffToNode(`this process is oam ${hostOam}, older than ${OAM_MIN.join(".")}, and ${why}`, mode);
}

// Before anything else: a Node below the floor cannot be relied on to reach
// the runtime selection, let alone the server. Refusing here with the version
// it found beats whatever a post-20.11 API happens to throw three imports
// deep, and it costs one comparison on every launch.
const nodeFloorMessage = nodeFloorFailure(process.versions);
if (nodeFloorMessage) {
  errSync(nodeFloorMessage);
  process.exit(1);
}

// Every value below is compared against `mode` after lowercasing, so an
// unrecognized one matched nothing and fell through to the auto branch --
// `TAILSCALE_MCP_RUNTIME=nod` silently PREFERRED oam on a box that has it,
// which is the opposite of what was asked for. Same handling as index.ts gives
// an unknown subcommand: auto is still the right landing place, it just stops
// being silent. An empty value is treated as unset, since `FOO=$UNSET` in a
// wrapper script is how it usually gets there, and surrounding whitespace is
// dropped first: cmd.exe's `set TAILSCALE_MCP_RUNTIME=node && ...` stores "node ".
const RUNTIMES = ["auto", "node", "oam"];
const requested = process.env.TAILSCALE_MCP_RUNTIME;
const mode = (requested?.trim() || "auto").toLowerCase();
if (requested?.trim() && !RUNTIMES.includes(mode)) {
  // Echo what was SET, not the lowercased form, so the typo is recognisable in
  // the host's log next to the config line that produced it.
  errSync(
    `tailscale-mcp: unrecognized TAILSCALE_MCP_RUNTIME "${requested}" -- known values: ${RUNTIMES.join(", ")}. Using auto.\n`,
  );
}

const hostOam = process.versions.oam;

// The sandbox is read off the grant list rather than TAILSCALE_MCP_SANDBOX, so
// "would the spawn carry --permission" cannot drift from what the spawn below
// actually passes.
const sandbox = sandboxFlags();
// A security opt-in that did not take must not be silent: "yes" or "on" reads as
// a request for the sandbox, and serving unsandboxed without a word would hide it.
// An explicit off (0, false, off, no) is the answer it asked for and stays
// quiet -- the same rule as securityOptInWarning in src/env-flag.ts.
const sandboxRaw = (process.env.TAILSCALE_MCP_SANDBOX ?? "").trim();
if (sandbox.length === 0 && sandboxRaw !== "" && !/^(0|false|off|no)$/i.test(sandboxRaw)) {
  errSync(
    `tailscale-mcp: TAILSCALE_MCP_SANDBOX="${process.env.TAILSCALE_MCP_SANDBOX}" is not 1 or true -- the sandbox is NOT enabled.\n`,
  );
}
const plan = runtimePlan({ mode, hostOam, sandbox: sandbox.length > 0 });

if (plan === "in-process") {
  // Same reason as fallbackFailed: a bare rejection here (dist/index.js missing)
  // would surface as a raw ERR_MODULE_NOT_FOUND stack instead of one line.
  await runInProcess().catch((e) => {
    process.stderr.write(`tailscale-mcp: could not load the server (${e?.message ?? e})\n`);
    process.exitCode = 1;
  });
} else if (plan === "handoff-node") {
  const belowFloor = !atLeast(parseVersion(hostOam), OAM_MIN);
  await handOffToNode(belowFloor ? `this process is oam ${hostOam}, older than ${OAM_MIN.join(".")}` : "", mode);
} else {
  const { chosen, overrideNote, skipped, passedOver, overrideMissing, hostNote } = chooseOam();

  if (chosen) {
    if (overrideNote) {
      errSync(`tailscale-mcp: ${overrideNote}; using ${chosen.path} (oam ${chosen.version.join(".")}).\n`);
    }
    // The sandbox flags go BEFORE `run` (see sandboxFlags), and `--` separates
    // oam's own flags from the script's argv, so `tailscale-mcp --version` and
    // any host-supplied flags survive the hop unchanged.
    await launchChild(chosen.path, [...sandbox, "run", SERVER_ENTRY, "--", ...process.argv.slice(2)], async (err) => {
      if (mode === "oam") {
        errSync(`tailscale-mcp: failed to launch oam at ${chosen.path} (${err?.message ?? err})\n`);
        process.exit(1);
      }
      errSync(
        `tailscale-mcp: failed to launch oam at ${chosen.path} (${err?.message ?? err}); using ${fallbackTarget(hostOam)} instead.\n`,
      );
      await fallBack(hostOam, "the newer oam would not start", mode);
    });
  } else {
    const shim = findOamShim();
    const notes = [
      ...(overrideNote ? [overrideNote] : []),
      ...skipped,
      ...(shim
        ? [
            `found ${shim}, but Node cannot execute a .cmd/.bat directly -- install the native oam binary, or point OAM_BIN at one`,
          ]
        : []),
    ];
    if (mode === "oam") {
      errSync(
        `tailscale-mcp: TAILSCALE_MCP_RUNTIME=oam but no usable oam (${OAM_MIN.join(".")} or newer) was found.\n` +
          [...notes, ...(hostNote ? [hostNote] : [])].map((note) => `  ${note}\n`).join("") +
          remedyFor({ passedOver, overrideMissing, shim, platform: process.platform, arch: process.arch }),
      );
      process.exit(1);
    }
    // auto: falling back is correct, but silence is how someone never learns
    // their OAM_BIN is wrong or their oam is too old to use.
    if (notes.length > 0) {
      errSync(`tailscale-mcp: ${notes.join("; ")}; using ${fallbackTarget(hostOam)} instead.\n`);
    }
    await fallBack(hostOam, "no newer oam was found", mode).catch(fallbackFailed);
  }
}
