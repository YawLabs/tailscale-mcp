/**
 * Startup-output tests for index.ts.
 *
 * index.ts's module body starts the MCP server on import, so it cannot be
 * imported into a test -- the registry was extracted to server-wiring.ts
 * (buildToolGroups) for exactly that reason, but the banner assembly, the
 * warning branches and the profile-tip gate still live in the module body and
 * are only observable by running the thing. So these spawn the built server,
 * read its stderr banner, and close its stdin so it exits on its own (see
 * captureStartup); only the MCP-session helpers below kill the child.
 *
 * The banner is the operator's first and often only signal when debugging "why
 * do I see a different tool count than I expected", which makes it worth the
 * cost of a process spawn.
 *
 * Two things here are NOT about the banner, and both exist because dist/index.js
 * is the only artifact package.json actually ships. It is the esbuild bundle, a
 * second copy of this codebase that no other test in the repo executes. So this
 * file also (a) joins the spawned bundle's tool count back to buildToolGroups --
 * the tsc copy every other test imports -- and (b) conducts one real MCP session
 * over stdio, since index.ts's resource URI and mimeType bindings are otherwise
 * read by nobody but a live client.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import { PROFILES } from "./filter.js";
// Imported so the banner counts below can be checked against the registry
// rather than only against themselves -- see registryToolCount. Coupling worth
// knowing (same caveat release-metadata.test.ts documents): buildToolGroups
// transitively imports every tool module and zod through them, so a
// module-load error anywhere under src/tools/ now fails THIS suite too, and
// the failure reads as a startup-banner problem. If this file fails
// unexpectedly, check that src/tools/*.ts loads first.
import { buildToolGroups, FORCED_APPROVAL_TOOLS, LARGE_RESULT_TOOLS, MAX_RESULT_SIZE_CHARS } from "./server-wiring.js";
import { captureStartup, serverEntry } from "./startup-harness.js";

// captureStartup (spawn, env whitelist, timeout, and the ASCII guard on every
// startup path) is shared with fullpass-core.test.ts via startup-harness.ts so
// the two suites cannot drift apart again; serverEntry is the bundle it spawns.

/**
 * Pull the tool count out of a `ready (N tools + catalog...)` banner. N is the
 * filtered registry only; the catalog is named, not counted.
 */
function toolCount(stderr: string): number {
  const m = stderr.match(/ready \((\d+) tools/);
  assert.ok(m, `no ready banner found in: ${JSON.stringify(stderr)}`);
  return Number(m[1]);
}

/**
 * Tool count according to the tsc-compiled registry -- the OTHER copy of this
 * codebase sitting in dist/.
 *
 * `npm run build` is `tsc && node build.mjs`: tsc emits a module-per-file tree
 * that every other test in this repo imports, then esbuild overwrites
 * dist/index.js with a single ~1.2 MB bundle. package.json `files` ships only
 * that bundle, so dist/ holds two independent copies of the tool registry and
 * the one users receive is the one with no behavioral coverage -- the spawn
 * tests here run the bundle, while release-metadata.test.ts counts the tsc
 * copy.
 *
 * Nothing used to join the two. Every banner assertion in this file is
 * internally consistent (the bundle reporting its own count back to itself), so
 * an esbuild regression -- a stray `external`, a tree-shake that drops a tool
 * module, a `define` change -- left the whole suite green while shipping a
 * server with the wrong tools. Comparing a spawned banner against this number
 * is the assertion that fails on that.
 *
 * Pass the same env the child was spawned with: the registry is env-dependent
 * (TAILSCALE_LOCAL_CLI adds a group). `groupNames` narrows to a profile's
 * preset the way filterTools does.
 */
function registryToolCount(env: NodeJS.ProcessEnv, groupNames?: readonly string[]): number {
  const groups = buildToolGroups(env);
  return (groupNames ?? Object.keys(groups)).reduce((n, g) => n + (groups[g]?.length ?? 0), 0);
}

/** Every tool name the tsc registry produces for `env`, sorted for comparison. */
function registryToolNames(env: NodeJS.ProcessEnv): string[] {
  return Object.values(buildToolGroups(env))
    .flat()
    .map((t) => t.name)
    .sort();
}

/** A JSON-RPC response frame, narrowed to the parts these tests read. */
interface JsonRpcResponse {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

/** An advertised prompt from prompts/list. */
interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
}

/** One message from a prompts/get response (the parts these tests read). */
interface McpPromptMessage {
  role?: string;
  content?: { type?: string; text?: string };
}

/** What one MCP session hands back to the assertions below. */
interface McpSession {
  serverInfo: { name?: string; version?: string };
  /** Server-level orientation from the initialize result, untouched. */
  instructions?: string;
  tools: Array<{ name: string; title?: string; _meta?: Record<string, unknown> }>;
  resources: Array<{ name: string; uri: string; mimeType?: string }>;
  prompts: McpPrompt[];
  /** prompts/get messages, keyed by prompt name (fetched for every advertised prompt). */
  promptMessages: Record<string, McpPromptMessage[]>;
}

/**
 * Spawn the server and actually conduct an MCP session with it: initialize,
 * notifications/initialized, tools/list, resources/list.
 *
 * captureStartup above closes stdin immediately because it only wants the
 * banner, which left index.ts's entire registration block unasserted -- the
 * registerTool name/config arguments and all four registerResource URI + mimeType
 * bindings are client-facing contract strings that no test in this repo ever
 * read. Typo `tailscale://tailnet/acl` or flip the ACL resource's
 * "application/hujson" to "application/json" and every other test still passes
 * while real clients get an unparseable body.
 *
 * The framing is hand-rolled rather than driven through the SDK client on
 * purpose: the stdio transport is newline-delimited JSON with no Content-Length
 * headers, which is three lines to write, and asserting against the raw frames
 * keeps this test measuring the wire contract instead of the SDK's own
 * behavior. A chunk can split a message mid-line, hence the buffer.
 */
async function conductMcpSession(extraEnv: Record<string, string>): Promise<McpSession> {
  const child = spawn(process.execPath, [serverEntry], {
    env: { PATH: process.env.PATH ?? "", ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const pending = new Map<number, { resolve: (msg: JsonRpcResponse) => void; reject: (err: Error) => void }>();
  const failAll = (err: Error) => {
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
  };
  // A session-wide deadline, mirroring captureStartup's. Without it a server
  // that accepts the connection but never answers would hang the in-flight
  // await, so the `finally` below would never run and the child would leak
  // past the end of the run instead of failing with a readable message.
  const deadline = setTimeout(
    () => failAll(new Error(`no MCP response within 15s; stderr so far: ${JSON.stringify(stderr)}`)),
    15_000,
  );

  let buffered = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
      const line = buffered.slice(0, nl).trim();
      buffered = buffered.slice(nl + 1);
      if (!line) continue;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        // stdout is reserved for the protocol under stdio MCP; anything else
        // there is itself the bug (a stray console.log corrupts every client).
        failAll(new Error(`non-JSON frame on the MCP stdout channel: ${JSON.stringify(line)}`));
        return;
      }
      const waiter = typeof msg.id === "number" ? pending.get(msg.id) : undefined;
      if (waiter && typeof msg.id === "number") {
        pending.delete(msg.id);
        waiter.resolve(msg);
      }
    }
  });
  child.on("error", (err) => failAll(err));
  child.on("close", () => failAll(new Error(`server exited mid-session; stderr: ${JSON.stringify(stderr)}`)));

  const notify = (method: string) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  let nextId = 0;
  const request = async (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const id = ++nextId;
    const msg = await new Promise<JsonRpcResponse>((resolveOne, rejectOne) => {
      pending.set(id, { resolve: resolveOne, reject: rejectOne });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    assert.ok(!msg.error, `${method} returned a JSON-RPC error: ${JSON.stringify(msg.error)}`);
    return msg.result ?? {};
  };

  try {
    const init = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "index.test.ts", version: "0.0.0" },
    });
    // Every shipped client sends this after initialize; omitting it would leave
    // the server in a state no real session ever reaches.
    notify("notifications/initialized");
    const tools = await request("tools/list");
    // A filter that removes every resource-backed group leaves the server with
    // no resources, and the SDK then does not advertise the resources
    // capability at all -- resources/list answers Method not found. Treat that
    // as the empty list it is, rather than failing the session.
    let resources: Record<string, unknown> = {};
    try {
      resources = await request("resources/list");
    } catch (err) {
      if (!/Method not found/.test(err instanceof Error ? err.message : String(err))) throw err;
    }
    // Prompts follow the same capability logic as resources: with no prompt
    // registered the SDK omits the prompts capability and prompts/list answers
    // Method not found, which is the empty list rather than a failure.
    let prompts: Record<string, unknown> = {};
    try {
      prompts = await request("prompts/list");
    } catch (err) {
      if (!/Method not found/.test(err instanceof Error ? err.message : String(err))) throw err;
    }
    const advertised = (prompts.prompts as McpPrompt[] | undefined) ?? [];
    // prompts/get for every advertised prompt, so a test can assert on the
    // message text the client actually receives rather than only on the name.
    const promptMessages: Record<string, McpPromptMessage[]> = {};
    for (const prompt of advertised) {
      const got = await request("prompts/get", { name: prompt.name });
      promptMessages[prompt.name] = (got.messages as McpPromptMessage[] | undefined) ?? [];
    }
    // Cast then default, rather than defaulting an `unknown` and casting the
    // union: these fields come off a JSON-RPC result bag typed as
    // Record<string, unknown>, and the assertions are what actually check them.
    return {
      serverInfo: (init.serverInfo as McpSession["serverInfo"] | undefined) ?? {},
      instructions: typeof init.instructions === "string" ? init.instructions : undefined,
      tools: (tools.tools as McpSession["tools"] | undefined) ?? [],
      resources: (resources.resources as McpSession["resources"] | undefined) ?? [],
      prompts: advertised,
      promptMessages,
    };
  } finally {
    // Unlike captureStartup this child may be mid-request when we get here (a
    // failed assertion or the deadline), and on stdin EOF it would finish that
    // request before exiting. Kill it outright, in a finally, so a failed
    // assertion above can never leave a live server behind.
    clearTimeout(deadline);
    child.stdin.end();
    child.kill();
  }
}

/**
 * Conduct a session and call one tool, returning its decoded payload.
 *
 * Separate from conductMcpSession because that one is shaped around list results.
 * Both hand-roll the framing for the same reason: the stdio transport is
 * newline-delimited JSON with no Content-Length headers, and asserting against raw
 * frames keeps these tests independent of the SDK client's own behaviour.
 *
 * The payload is double-decoded on purpose -- wrapToolHandler serialises the tool's
 * `data` into a text content block, so what an agent actually reads is the JSON
 * inside that string, not the JSON-RPC result bag around it.
 */
async function callMcpTool(
  extraEnv: Record<string, string>,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const NL = "\n";
  const child = spawn(process.execPath, [serverEntry], {
    env: { PATH: process.env.PATH ?? "", ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    return await new Promise<Record<string, unknown>>((resolvePromise, reject) => {
      let buffered = "";
      const deadline = setTimeout(() => reject(new Error(`no tools/call response within 15s for ${toolName}`)), 15_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffered += chunk;
        for (let nl = buffered.indexOf(NL); nl >= 0; nl = buffered.indexOf(NL)) {
          const line = buffered.slice(0, nl).trim();
          buffered = buffered.slice(nl + 1);
          if (!line) continue;
          let msg: JsonRpcResponse;
          try {
            msg = JSON.parse(line) as JsonRpcResponse;
          } catch {
            // Same guard as conductMcpSession: a stray non-JSON line would
            // otherwise throw inside this event callback and kill the runner
            // instead of failing the assertion.
            clearTimeout(deadline);
            reject(new Error(`non-JSON frame on the MCP stdout channel: ${JSON.stringify(line)}`));
            return;
          }
          if (msg.id === 1) {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + NL);
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: toolName, arguments: args },
              }) + NL,
            );
          }
          if (msg.id === 2) {
            clearTimeout(deadline);
            // The deadline is cleared, so a throw here would escape from the
            // stream's event emitter and leave this promise pending forever --
            // route every failure through reject instead.
            try {
              const result = msg.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
              assert.ok(!result?.isError, `${toolName} returned an error: ${result?.content?.[0]?.text}`);
              const text = result?.content?.[0]?.text;
              assert.equal(typeof text, "string", `${toolName} returned no text content`);
              resolvePromise(JSON.parse(text as string) as Record<string, unknown>);
            } catch (err) {
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          }
        }
      });
      // A child that dies before answering (or never spawns) must fail the
      // call now, not after the 15s deadline. Rejecting an already-settled
      // promise is a no-op, so the close that follows a success is harmless.
      child.on("error", (err) => {
        clearTimeout(deadline);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(deadline);
        reject(new Error(`server exited (code ${code}) before answering tools/call for ${toolName}`));
      });
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        }) + NL,
      );
    });
  } finally {
    child.stdin.end();
    child.kill();
  }
}

const API_KEY = { TAILSCALE_API_KEY: "tskey-api-startup-test" };

describe("server startup banner", () => {
  it("reports the default tool count and offers the profile tip when creds are set", async () => {
    const stderr = await captureStartup({ ...API_KEY });
    // "+ catalog" is the always-on tailscale_tool_groups tool, which sits outside
    // the registry the count is taken from -- the MCP protocol surface test below
    // pins that tools/list is that registry plus exactly the catalog.
    assert.match(stderr, /ready \(\d+ tools \+ catalog\)/, "no filters configured -> bare count, no suffix");
    // The separator is spelled out rather than covered by `.*`: it was an
    // em-dash, which a Windows console mangles, and a wildcard there matches the
    // mojibake just as happily as the fix.
    assert.match(stderr, /tip -- set TAILSCALE_PROFILE=core \(\d+ tools\)/);
    // The tip's numbers are derived from the registry, not hard-coded; assert
    // they are internally consistent with the profiles being smaller.
    const total = toolCount(stderr);
    const coreMatch = stderr.match(/TAILSCALE_PROFILE=core \((\d+) tools\)/);
    const minimalMatch = stderr.match(/=minimal \((\d+)\)/);
    // Guarded before Number(): a missed regex would give NaN and fail later as
    // "NaN < core", hiding which of the two tip figures was absent.
    assert.ok(coreMatch, `no core tool count in the tip line: ${JSON.stringify(stderr)}`);
    assert.ok(minimalMatch, `no minimal tool count in the tip line: ${JSON.stringify(stderr)}`);
    const core = Number(coreMatch[1]);
    const minimal = Number(minimalMatch[1]);
    assert.ok(minimal < core && core < total, `expected minimal < core < total, got ${minimal} < ${core} < ${total}`);
    // Everything above is the bundle reporting its own numbers back to itself.
    // This is the join to the OTHER copy in dist/ -- free here, since the spawn
    // is already paid for -- and the one assertion an esbuild regression would
    // fail. See registryToolCount for why there are two copies to join.
    assert.equal(
      total,
      registryToolCount({}),
      "the shipped bundle registered a different number of tools than the tsc registry defines",
    );
  });

  it("suppresses the profile tip when no credentials are configured", async () => {
    // On a fresh install the first useful message is the auth error from the
    // first tool call. Leading with "you have too many tools" would bury it.
    const stderr = await captureStartup({});
    assert.match(stderr, /ready \(\d+ tools \+ catalog\)/, "the server must still start and report its count");
    assert.ok(!/: tip -- /.test(stderr), `tip must be suppressed without creds, got: ${JSON.stringify(stderr)}`);
  });

  it("applies a profile preset and drops the tip once a filter is configured", async () => {
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_PROFILE: "minimal" });
    assert.match(stderr, /ready \(\d+ tools \+ catalog, profile=minimal\)/);
    assert.ok(!/: tip -- /.test(stderr), "the tip is redundant once the operator has already subset the tools");
    // The same bundle-vs-registry join as the default count above, reached by a
    // different path: the count now comes from filterTools intersecting
    // PROFILES.minimal with the groups. Worth making on both spawns, because
    // this one catches what the default cannot -- a REALLOCATION across the
    // profile boundary. A tool the bundle registers under `webhooks` that the
    // tsc registry puts under `audit` leaves the total at exactly the expected
    // number while moving the minimal count.
    assert.equal(toolCount(stderr), registryToolCount({}, PROFILES.minimal));
    const full = toolCount(await captureStartup({ ...API_KEY }));
    assert.ok(toolCount(stderr) < full, "minimal must load fewer tools than the default");
  });

  it("adds the local-cli group and its banner marker when opted in", async () => {
    const withCli = await captureStartup({ ...API_KEY, TAILSCALE_LOCAL_CLI: "1" });
    const withoutCli = await captureStartup({ ...API_KEY });
    assert.match(withCli, /local-cli=on/);
    assert.ok(
      toolCount(withCli) > toolCount(withoutCli),
      `local-cli is additive: ${toolCount(withCli)} must exceed ${toolCount(withoutCli)}`,
    );
    // "additive" on its own is satisfied by any two numbers in the right order.
    // Pin the local-cli side against the registry too -- free here, since this
    // test already pays for the spawn, and it is the one group the bundle-join
    // assertions above cannot reach, both of them spawning without the opt-in.
    assert.equal(toolCount(withCli), registryToolCount({ TAILSCALE_LOCAL_CLI: "1" }));
  });

  it("warns about an unknown TAILSCALE_TOOLS group and names the valid ones", async () => {
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_TOOLS: "devises,acl" });
    assert.match(stderr, /TAILSCALE_TOOLS includes unknown group\(s\): devises/);
    assert.match(stderr, /Valid groups:/);
    // A partial typo still filters on the valid name rather than failing open.
    assert.match(stderr, /groups=devises,acl/);
  });

  it("withholds writes and warns when EVERY TAILSCALE_TOOLS group is unknown", async () => {
    // Distinct branch from the partial typo above: with no valid name left,
    // filterTools ignores TAILSCALE_TOOLS as a load filter rather than starting a
    // zero-tool server, and index.ts appends a fallback note saying so. The knob
    // was set to restrict the server and did not resolve, so writes are withheld
    // fail-closed -- the banner reports that and the read surface still loads.
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_TOOLS: "devises,acls" });
    assert.match(stderr, /TAILSCALE_TOOLS includes unknown group\(s\): devises, acls/);
    assert.match(
      stderr,
      /Every requested group was unknown, so TAILSCALE_TOOLS was ignored and the default read tools were loaded instead\./,
    );
    // Named explicitly as the offending var, with writes withheld.
    assert.match(stderr, /TAILSCALE_TOOLS did not resolve to a known value, so all write tools are withheld/);
    // The banner reports the withheld writes as write=none.
    assert.match(stderr, /write=none/);
    // Reads load, writes do not: the surface equals the read-only surface (a
    // second spawn with TAILSCALE_READONLY=1), and is strictly smaller than the
    // full default (registryToolCount, no spawn needed for that bound).
    assert.equal(
      toolCount(stderr),
      toolCount(await captureStartup({ ...API_KEY, TAILSCALE_READONLY: "1" })),
      "an unresolved load filter serves exactly the read-only surface",
    );
    assert.ok(
      toolCount(stderr) < registryToolCount({}),
      "writes are withheld, so fewer tools load than the default surface",
    );
    // ...and the banner must not advertise a filter it did not apply.
    // filterTools withholds explicitTools when it ignored them, so
    // formatBannerFilterSuffix has nothing to render.
    assert.ok(!/groups=/.test(stderr), `an ignored filter must not be reported as applied: ${JSON.stringify(stderr)}`);
  });

  it("warns about an unknown profile, loads reads, and withholds writes", async () => {
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_PROFILE: "strict-mode" });
    assert.match(stderr, /TAILSCALE_PROFILE="strict-mode" is not a known profile/);
    assert.match(stderr, /Falling back to no profile filter/);
    // One overlapping line per cause, not two: the profile warning no longer appends
    // its own "writes are withheld" sentence; the dedicated loadFilterUnresolved line
    // says it exactly once.
    assert.doesNotMatch(stderr, /All write tools are withheld until it is corrected/);
    const withheldLines = stderr.match(/did not resolve to a known value, so all write tools are withheld/g) ?? [];
    assert.equal(
      withheldLines.length,
      1,
      `expected the withheld-writes warning exactly once: ${JSON.stringify(stderr)}`,
    );
    assert.match(stderr, /TAILSCALE_PROFILE did not resolve to a known value, so all write tools are withheld/);

    // The warning echoes what was SET, not filterTools' trimmed/lowercased lookup
    // key, so the typo is recognisable next to the config line that produced it.
    const raw = await captureStartup({ ...API_KEY, TAILSCALE_PROFILE: " Strict-Mode " });
    assert.match(raw, /TAILSCALE_PROFILE=" Strict-Mode " is not a known profile/);
    // Both sides read PROFILES. The warning used to carry a hand-written
    // "minimal, core, full", so adding a preset would have left the one message
    // that enumerates the valid profiles calling the new one invalid -- and an
    // assertion spelling those same three names out here would not have noticed.
    const listed = stderr.match(/Valid profiles: (.*?)\. Falling back/)?.[1];
    assert.ok(listed, `the warning must enumerate the valid profiles: ${JSON.stringify(stderr)}`);
    assert.deepEqual(listed.split(", "), Object.keys(PROFILES), "the advertised profile list drifted from PROFILES");
    // Crucially, the profile warning must NOT be misattributed to TAILSCALE_TOOLS,
    // which the operator never set.
    assert.ok(!/TAILSCALE_TOOLS includes unknown/.test(stderr), "wrong env var blamed for a profile problem");
    // The unresolved knob keeps serving reads (the read-only surface) but withholds
    // every write, so the surface is strictly smaller than the full default.
    assert.match(stderr, /write=none/);
    assert.equal(
      toolCount(stderr),
      toolCount(await captureStartup({ ...API_KEY, TAILSCALE_READONLY: "1" })),
      "an unresolved profile serves exactly the read-only surface",
    );
    assert.ok(toolCount(stderr) < toolCount(await captureStartup({ ...API_KEY })), "writes are withheld");
  });

  it("reports readonly mode in the banner", async () => {
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_READONLY: "1" });
    assert.match(stderr, /readonly/);
    assert.ok(
      toolCount(stderr) < toolCount(await captureStartup({ ...API_KEY })),
      "readonly must drop the write tools",
    );
  });

  it("enables readonly for a trimmed, any-case value, and warns when a value did not take", async () => {
    // "1 " is what cmd.exe's `set TAILSCALE_READONLY=1 && ...` stores; it used to
    // serve every write tool in silence.
    const [trimmed, typo, full] = await Promise.all([
      captureStartup({ ...API_KEY, TAILSCALE_READONLY: "TRUE " }),
      captureStartup({ ...API_KEY, TAILSCALE_READONLY: "yes" }),
      captureStartup({ ...API_KEY }),
    ]);
    assert.ok(toolCount(trimmed) < toolCount(full), 'TAILSCALE_READONLY="TRUE " must drop the write tools');
    assert.ok(!/is not 1 or true/.test(trimmed), trimmed);
    assert.equal(toolCount(typo), toolCount(full), "an unrecognized value leaves writes on");
    assert.match(typo, /TAILSCALE_READONLY="yes" is not 1 or true, so it is NOT enabled. Write tools are served./);
  });

  it("reports the approval gate in the banner, and warns when a value did not take", async () => {
    // The gate changes no tool count, so stderr is the only place an operator can
    // see whether it took. "yes" used to start with no approval flag on any tool
    // and not a word about it. Only a spawn sees either half: both the warning
    // and the requireApproval hand-off to the banner live in index.ts's body.
    const [on, trimmed, typo, off] = await Promise.all([
      captureStartup({ ...API_KEY, TAILSCALE_REQUIRE_APPROVAL: "1" }),
      captureStartup({ ...API_KEY, TAILSCALE_REQUIRE_APPROVAL: "TRUE " }),
      captureStartup({ ...API_KEY, TAILSCALE_REQUIRE_APPROVAL: "yes" }),
      captureStartup({ ...API_KEY }),
    ]);
    for (const stderr of [on, trimmed]) {
      assert.match(stderr, /ready \(\d+ tools \+ catalog, approval=on\)/);
      assert.ok(!/is not 1 or true/.test(stderr), stderr);
    }
    assert.match(
      typo,
      /TAILSCALE_REQUIRE_APPROVAL="yes" is not 1 or true, so it is NOT enabled. No tool is marked as requiring approval./,
    );
    assert.ok(!/approval=on/.test(typo), "a value that did not take must not be reported as on");
    assert.ok(!/approval=on/.test(off), off);
    assert.ok(!/TAILSCALE_REQUIRE_APPROVAL/.test(off), "an unset gate gets no line");
    // Not a filter: the tool surface is identical in all four.
    for (const stderr of [on, trimmed, typo]) assert.equal(toolCount(stderr), toolCount(off));
    // So the profile tip, which is about that surface, survives the banner segment.
    for (const stderr of [on, trimmed, typo, off]) assert.match(stderr, /tip -- set TAILSCALE_PROFILE=core/);
  });
});

describe("tailnet mismatch warning at startup", () => {
  // formatTailnetMismatchWarning is unit-tested in server-wiring.test.ts; these
  // pin that index.ts actually CALLS it. Without them the wiring could be
  // deleted and every other test would stay green.
  const OAUTH = {
    TAILSCALE_OAUTH_CLIENT_ID: "cid",
    TAILSCALE_OAUTH_CLIENT_SECRET: "csecret",
  };

  it("warns when TAILSCALE_OAUTH_TAILNET and TAILSCALE_TAILNET disagree", async () => {
    const stderr = await captureStartup({
      ...OAUTH,
      TAILSCALE_OAUTH_TAILNET: "api-only-1",
      TAILSCALE_TAILNET: "example.com",
    });
    assert.match(stderr, /api-only-1/);
    assert.match(stderr, /example\.com/);
    assert.match(stderr, /403/, "the warning must name the symptom, since 403s otherwise read as bad credentials");
    assert.match(stderr, /ready \(\d+ tools/, "the server must still start -- this is a warning, not a fatal");
  });

  it("stays silent when TAILSCALE_TAILNET is unset, so requests follow the token", async () => {
    const stderr = await captureStartup({ ...OAUTH, TAILSCALE_OAUTH_TAILNET: "api-only-1" });
    assert.ok(
      !/403/.test(stderr),
      `no mismatch warning expected when only the OAuth tailnet is set, got: ${JSON.stringify(stderr)}`,
    );
    assert.match(stderr, /ready \(\d+ tools/);
  });

  it("stays silent when both name the same tailnet", async () => {
    const stderr = await captureStartup({
      ...OAUTH,
      TAILSCALE_OAUTH_TAILNET: "api-only-1",
      TAILSCALE_TAILNET: "api-only-1",
    });
    assert.ok(!/403/.test(stderr), `identical values are not a mismatch, got: ${JSON.stringify(stderr)}`);
  });
});

describe("auth configuration at startup", () => {
  // index.ts used to print only the ready banner and wait for the first tool
  // call to fail. These pin the startup diagnosis: the generic line with no
  // creds, the specific reason in parentheses when a value is set but unusable,
  // and silence when the credential resolves. The wording depends on the
  // credential resolution rules in api.ts (trimmed, API key wins), so a change
  // there that disagrees with raw env truthiness shows up here.

  it("says auth is not configured when no credential is set", async () => {
    const stderr = await captureStartup({});
    assert.match(stderr, /auth not configured -- set TAILSCALE_API_KEY \(tskey-api-\.\.\.\)/);
    assert.match(stderr, /or TAILSCALE_OAUTH_CLIENT_ID and TAILSCALE_OAUTH_CLIENT_SECRET/);
    // The parenthetical is the specific reason; with nothing set at all it
    // names the no-credentials case (and, on Windows, the cmd-vs-bash hint).
    assert.match(stderr, /\(No Tailscale credentials configured\./);
    // Still a banner, not a fatal: the server keeps serving so the catalog can
    // explain the failure.
    assert.match(stderr, /ready \(\d+ tools \+ catalog\)/);
  });

  it("names the specific problem in parentheses for a whitespace-only key", async () => {
    // The placeholder shape operators hit first. "auth not configured" alone
    // would suggest they never set anything; the detail says the value is there
    // and empty.
    const stderr = await captureStartup({ TAILSCALE_API_KEY: "   " });
    assert.match(stderr, /auth not configured/);
    assert.match(
      stderr,
      /\(TAILSCALE_API_KEY is set but empty\. Provide a valid API key\.\)/,
      `expected the empty-key detail, got: ${JSON.stringify(stderr)}`,
    );
  });

  it("names the auth-key problem when an auth key is pasted into TAILSCALE_API_KEY", async () => {
    // An auth key enrolls devices and cannot call the admin API. At startup the
    // operator gets the diagnosis before the first 401, naming the shape they
    // pasted and the shape to use instead.
    const stderr = await captureStartup({ TAILSCALE_API_KEY: "tskey-auth-abc" });
    assert.match(stderr, /auth not configured/);
    assert.match(stderr, /holds an auth key \(tskey-auth-\.\.\.\)/);
    assert.match(stderr, /Create an API access token \(tskey-api-\.\.\.\)/);
  });

  it("says nothing about auth when the credential resolves", async () => {
    const stderr = await captureStartup({ ...API_KEY });
    assert.ok(
      !/auth not configured/.test(stderr),
      `a resolved credential must not be reported as unconfigured: ${JSON.stringify(stderr)}`,
    );
    assert.ok(!/TAILSCALE_API_KEY is set but empty/.test(stderr), stderr);
  });
});

describe("local-cli group warning at startup", () => {
  // TAILSCALE_LOCAL_CLI=1 registers the group, but TAILSCALE_PROFILE (or a
  // TAILSCALE_TOOLS list that leaves it out) intersects it back out while the
  // banner still says local-cli=on. Without this line the operator believes the
  // CLI tools are served while none are.

  it("warns when a profile removes the opted-in local-cli group", async () => {
    const stderr = await captureStartup({
      ...API_KEY,
      TAILSCALE_LOCAL_CLI: "1",
      TAILSCALE_PROFILE: "core",
    });
    assert.match(stderr, /local-cli=on/, "the banner still claims the group is on");
    assert.match(
      stderr,
      /TAILSCALE_LOCAL_CLI is enabled but the load filter \(TAILSCALE_PROFILE\/TAILSCALE_TOOLS\) removed the local-cli group, so no local CLI tools are served\./,
    );
    assert.match(stderr, /Add local-cli to TAILSCALE_TOOLS or use TAILSCALE_PROFILE=full to keep them\./);
  });

  it("stays silent when TAILSCALE_TOOLS includes local-cli alongside other groups", async () => {
    const stderr = await captureStartup({
      ...API_KEY,
      TAILSCALE_LOCAL_CLI: "1",
      TAILSCALE_TOOLS: "local-cli,devices",
    });
    assert.match(stderr, /local-cli=on/);
    assert.match(stderr, /groups=local-cli,devices/);
    assert.ok(
      !/removed the local-cli group/.test(stderr),
      `the group IS served, so no warning: ${JSON.stringify(stderr)}`,
    );
  });

  it("stays silent when the opt-in is off, even though a profile excludes it", async () => {
    // Without the opt-in the group was never registered, so there is nothing
    // for the profile to have removed; a warning here would tell the operator
    // to fix a filter for a group they never asked for.
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_PROFILE: "core" });
    assert.match(stderr, /profile=core/);
    assert.ok(!/local-cli/.test(stderr), `no local-cli mention without the opt-in: ${JSON.stringify(stderr)}`);
  });
});

describe("MCP protocol surface", () => {
  // No other test in this repo speaks MCP, which left index.ts's registration
  // block -- the four resource URI + mimeType bindings and the tool
  // registration itself -- as the only part of the server with no coverage at
  // all. server-wiring.test.ts exercises the four resource FUNCTIONS directly
  // and builds the URLs itself, so the URI strings in index.ts were never read
  // by anything but a real client.

  it("advertises the four resources and the whole registry over a live session", { timeout: 30_000 }, async () => {
    const session = await conductMcpSession({ ...API_KEY });

    assert.equal(session.serverInfo.name, "@yawlabs/tailscale-mcp");

    // Keyed by name rather than compared as an ordered list: registration order
    // is not the contract, and swapping two handlers in index.ts would not move
    // these strings anyway. What this does catch is a typo'd URI, a dropped
    // resource, and the mimeType flip that matters most -- the ACL resource
    // serves HuJSON (comments preserved), so "application/json" would tell
    // clients to parse it with a parser that rejects it.
    assert.deepEqual(
      Object.fromEntries(session.resources.map((r) => [r.name, { uri: r.uri, mimeType: r.mimeType }])),
      {
        "tailnet-status": { uri: "tailscale://tailnet/status", mimeType: "application/json" },
        "tailnet-devices": { uri: "tailscale://tailnet/devices", mimeType: "application/json" },
        "tailnet-acl": { uri: "tailscale://tailnet/acl", mimeType: "application/hujson" },
        "tailnet-dns": { uri: "tailscale://tailnet/dns", mimeType: "application/json" },
      },
      "the resource bindings a client sees drifted from what index.ts registers",
    );

    // Names, not just a count: this is the same bundle-vs-tsc join the describe
    // above makes on the banner, tightened one notch and taken at the layer a
    // client actually reads. A count alone cannot see a rename or a swap; this
    // can, and it also pins that the name argument stayed in first position of
    // index.ts's server.registerTool(name, config, handler) call, which nothing
    // else in the repo reads.
    // The catalog tool is registered OUTSIDE buildToolGroups on purpose -- it is not a
    // Tailscale API tool, and every count in the README and release-metadata.test.ts
    // derives from that registry, so admitting it there would make the README's
    // "N admin-API tools" false. It must therefore appear in tools/list and NOT in
    // the registry, which is exactly what this asserts.
    assert.deepEqual(
      session.tools.map((t) => t.name).sort(),
      [...registryToolNames({}), "tailscale_tool_groups"].sort(),
      "tools/list disagrees with the tool registry plus the always-on catalog",
    );
  });

  it("sends server instructions in initialize that point at the two orientation tools", async () => {
    // The instructions string is the only server-level orientation an agent
    // gets before reading tool descriptions; nothing else in the repo reads it,
    // so a deleted or truncated value would pass every other test.
    const session = await conductMcpSession({ ...API_KEY });
    assert.equal(typeof session.instructions, "string");
    const instructions = session.instructions ?? "";
    assert.ok(instructions.length > 0, "initialize.instructions must be a non-empty string");
    assert.match(instructions, /tailscale_status/, "must point at the status tool first");
    assert.match(instructions, /tailscale_tool_groups/, "must name the catalog for withheld tools");
    assert.equal(
      instructions,
      "Manage a Tailscale tailnet through the v2 admin API. Start with tailscale_status to confirm credentials and see the resolved tailnet. " +
        "'deviceId' parameters take the device's nodeId (e.g. nPM2KNuedB21DEVEL) from tailscale_list_devices; the numeric id also works. " +
        "If a Tailscale tool you expected is absent, call tailscale_tool_groups to check whether it is withheld by this server's configuration rather than assuming it does not exist. " +
        "For ACL changes prefer tailscale_apply_acl, which validates and checks who loses access before writing. Read-only tools never mutate the tailnet.",
      "the initialize instructions drifted from what index.ts sets",
    );
  });

  it("advertises the tailnet_health_check prompt and serves its message with the tools to call", async () => {
    // Prompts are user-invoked, so they cost nothing in tools/list -- but the
    // registration is the only place a client learns the prompt exists, and
    // its message text is what a client actually sends. Neither was read by
    // any test before this one.
    const session = await conductMcpSession({ ...API_KEY });
    const prompt = session.prompts.find((p) => p.name === "tailnet_health_check");
    assert.ok(prompt, `prompts/list must advertise tailnet_health_check, got: ${JSON.stringify(session.prompts)}`);
    assert.equal(prompt.title, "Tailnet health check");
    assert.match(prompt.description ?? "", /Read-only\.?$/);

    const messages = session.promptMessages.tailnet_health_check ?? [];
    assert.ok(messages.length >= 1, "prompts/get must return at least one message");
    assert.equal(messages[0].role, "user");
    assert.equal(messages[0].content?.type, "text");
    const text = messages[0].content?.text ?? "";
    assert.match(text, /tailscale_status/, `the prompt body must name tailscale_status: ${text}`);
    assert.match(text, /tailscale_find_devices/, `the prompt body must name tailscale_find_devices: ${text}`);
    // The order the prompt prescribes matters: status first, then discovery.
    assert.ok(
      text.indexOf("tailscale_status") < text.indexOf("tailscale_find_devices"),
      `expected status before find_devices in: ${text}`,
    );
  });

  it("drops a resource whose read tool the load filter removed", { timeout: 30_000 }, async () => {
    // TAILSCALE_TOOLS=devices loads only devices: the status, ACL and DNS
    // resources would still expose those areas via resources/read unless the
    // resource registration follows the same filter as the tools.
    const session = await conductMcpSession({ ...API_KEY, TAILSCALE_TOOLS: "devices" });
    assert.deepEqual(
      session.resources.map((r) => r.uri),
      ["tailscale://tailnet/devices"],
      "resources must follow the TAILSCALE_TOOLS load filter",
    );
    const readonly = await conductMcpSession({ ...API_KEY, TAILSCALE_READONLY: "1" });
    assert.equal(readonly.resources.length, 4, "readonly keeps every resource (all four are read-only)");
  });

  it("follows TAILSCALE_PROFILE for resources and advertises none when the filter leaves none", {
    timeout: 30_000,
  }, async () => {
    // minimal = status, devices, audit: three of the four resource anchors are
    // in it (status, devices), acl and dns are not.
    const minimal = await conductMcpSession({ ...API_KEY, TAILSCALE_PROFILE: "minimal" });
    assert.deepEqual(
      minimal.resources.map((r) => r.uri).sort(),
      ["tailscale://tailnet/devices", "tailscale://tailnet/status"],
      "resources must follow the TAILSCALE_PROFILE load filter",
    );
    // audit carries no resource anchor: the SDK then does not advertise the
    // resources capability, and the session helper's Method-not-found catch
    // leaves the list empty.
    const none = await conductMcpSession({ ...API_KEY, TAILSCALE_TOOLS: "audit" });
    assert.deepEqual(none.resources, [], "a filter with no resource-backed group registers no resources");
  });
});

describe("tool _meta over a live session", () => {
  // These assert against the SPAWNED BUNDLE, not the tsc copy the unit tests
  // import. That distinction is the whole point: buildToolMeta can be perfect
  // while index.ts forgets to pass `_meta` to registerTool, or while a future
  // edit reverts to the legacy server.tool() -- which silently drops `_meta`
  // and `title` on the floor rather than failing. Only a real tools/list can
  // see that, and nothing else in the repo reads it.
  const APPROVAL_KEY = "anthropic/requiresUserInteraction";
  const SIZE_KEY = "anthropic/maxResultSizeChars";

  it("carries the approval flag on exactly the forced set when the gate is on", { timeout: 30_000 }, async () => {
    const session = await conductMcpSession({ ...API_KEY, TAILSCALE_REQUIRE_APPROVAL: "1" });
    const flagged = session.tools
      .filter((t) => t._meta?.[APPROVAL_KEY] === true)
      .map((t) => t.name)
      .sort();
    assert.deepEqual(
      flagged,
      [...FORCED_APPROVAL_TOOLS].sort(),
      "the tools a client is told it must never auto-approve drifted from FORCED_APPROVAL_TOOLS",
    );
  });

  it("omits the approval flag from every tool when the gate is off", { timeout: 30_000 }, async () => {
    // The default. A regression that flipped this on would deny these calls
    // outright for every unattended agent, which is worse than the gap it fixes.
    const session = await conductMcpSession({ ...API_KEY });
    const flagged = session.tools.filter((t) => t._meta?.[APPROVAL_KEY] !== undefined).map((t) => t.name);
    assert.deepEqual(flagged, [], "forced approval must be strictly opt-in");
  });

  // 60s, not the 30s the sibling single-session cases use: this one runs THREE
  // sessions in a loop and each arms its own 15s stall deadline, so their
  // deadlines alone sum to 45s and a 45s budget would leave zero headroom for
  // three spawns, three JSON-RPC round trips and the assertions between them.
  // When a session does stall, the outer node:test timeout would then win the
  // race and print "test timed out after ...ms" in place of the inner "no MCP
  // response within 15s; stderr so far: ...", which is the message with the
  // diagnosis in it. The extra 15s is headroom for the deadline to fire first,
  // not budget for a slower run.
  it("declares the size cap on exactly the large-result set, gate independent", { timeout: 60_000 }, async () => {
    // Expected is LARGE_RESULT_TOOLS filtered to the names the session actually
    // registered, not the whole list: `tailscale_local_status` is on it and only
    // registers under TAILSCALE_LOCAL_CLI=1, so comparing against the full list
    // would fail the first two sessions for a reason that has nothing to do
    // with _meta. The third session turns the opt-in on so the filter cannot
    // pass vacuously -- an opt-in entry that never reached _meta would be
    // filtered off both sides -- and the two assertions after the loop are what
    // hold it to that. `tools/list` never spawns the binary, so that session
    // needs no tailscale install.
    const envs: Array<[string, Record<string, string>]> = [
      ["default", { ...API_KEY }],
      ["approval gate on", { ...API_KEY, TAILSCALE_REQUIRE_APPROVAL: "1" }],
      ["local-cli opt-in", { ...API_KEY, TAILSCALE_LOCAL_CLI: "1" }],
    ];
    const cappedByLabel = new Map<string, string[]>();
    for (const [label, env] of envs) {
      const session = await conductMcpSession(env);
      const registered = new Set(session.tools.map((t) => t.name));
      const capped = session.tools.filter((t) => t._meta?.[SIZE_KEY] !== undefined);
      const names = capped.map((t) => t.name).sort();
      cappedByLabel.set(label, names);
      assert.deepEqual(
        names,
        LARGE_RESULT_TOOLS.filter((name) => registered.has(name)).sort(),
        `size caps drifted (${label})`,
      );
      for (const tool of capped) {
        const value = tool._meta?.[SIZE_KEY];
        assert.equal(typeof value, "number", `${tool.name} must declare a numeric cap`);
        assert.ok(
          Number.isInteger(value) && (value as number) > 0 && (value as number) <= 500_000,
          `${tool.name} cap ${String(value)} is outside the accepted range; above the ceiling it is ignored`,
        );
        assert.equal(value, MAX_RESULT_SIZE_CHARS);
      }
    }
    assert.ok(
      cappedByLabel.get("local-cli opt-in")?.includes("tailscale_local_status"),
      "the opt-in session must carry the cap on tailscale_local_status",
    );
    assert.ok(
      !cappedByLabel.get("default")?.includes("tailscale_local_status"),
      "the default session does not register the local-cli group, so it cannot cap one of its tools",
    );
  });

  it("populates the top-level title, which the legacy registration could not", { timeout: 30_000 }, async () => {
    // The observable win of the registerTool migration. server.tool() hardcodes
    // title to undefined when it builds the registry entry, so before the
    // migration every tool advertised `title: undefined` no matter what its
    // annotations said. A revert would blank this out.
    const session = await conductMcpSession({ ...API_KEY });
    const untitled = session.tools.filter((t) => typeof t.title !== "string" || t.title.length === 0);
    assert.deepEqual(
      untitled.map((t) => t.name),
      [],
      "every tool sets annotations.title; all of them should surface",
    );

    const listDevices = session.tools.find((t) => t.name === "tailscale_list_devices");
    assert.equal(listDevices?.title, "List devices", "title must come from the tool's own annotations");
  });
});

describe("TAILSCALE_WRITE_GROUPS wiring", () => {
  // These spawn the BUNDLE. filter.ts can resolve the grant perfectly while index.ts
  // forgets to pass writeGroups into formatBannerFilterSuffix -- the two banner fields
  // are optional precisely so fourteen existing call sites did not need mechanical
  // edits, and this is what pays for that choice.

  it("reports the grant in the banner and withholds writes outside it", async () => {
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "devices,keys" });
    assert.match(stderr, /write=devices,keys/);
    assert.ok(
      toolCount(stderr) < toolCount(await captureStartup({ ...API_KEY })),
      "a grant must withhold the writes outside it",
    );
  });

  it("grants nothing on a typo and names it, rather than falling back like TAILSCALE_TOOLS", async () => {
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "devises" });
    assert.match(stderr, /TAILSCALE_WRITE_GROUPS includes unknown group\(s\): devises/);
    assert.match(stderr, /write=none/);
    // The load filter's all-unknown fallback must NOT have leaked into the write gate.
    assert.equal(
      toolCount(stderr),
      toolCount(await captureStartup({ ...API_KEY, TAILSCALE_READONLY: "1" })),
      "an all-unknown grant must serve exactly the read-only surface",
    );
  });

  it("points a sentinel guess at the spelling that does what it meant", async () => {
    const all = await captureStartup({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "all" });
    assert.match(all, /"all" is not a group name -- leave TAILSCALE_WRITE_GROUPS unset/);
    const none = await captureStartup({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "none" });
    assert.match(none, /TAILSCALE_READONLY=1 is the shipped spelling/);
  });

  it("warns when a grant names a group the load filter never loaded", async () => {
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_TOOLS: "acl", TAILSCALE_WRITE_GROUPS: "dns" });
    assert.match(stderr, /does not load: dns\. Those grants had no effect/);
    // Distinct from the typo warning: the name is spelled correctly.
    assert.ok(!/includes unknown group/.test(stderr), "a loaded-filter mismatch is not a typo");
  });

  it("names readonly as the cause when it overrides a grant", async () => {
    const stderr = await captureStartup({
      ...API_KEY,
      TAILSCALE_READONLY: "1",
      TAILSCALE_WRITE_GROUPS: "devices",
    });
    assert.match(stderr, /readonly \(TAILSCALE_WRITE_GROUPS ignored\)/);
  });

  it("warns that writing keys, users or acl is admin-equivalent", async () => {
    // The single most important line this feature prints: the knob filters the tool
    // list, not the credential, and these three areas are tailnet-admin-equivalent.
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "keys" });
    assert.match(stderr, /can write to keys, which is tailnet-admin-equivalent/);
    // Under an API key there is no OAuth client to scope -- the advice must say
    // the key itself is unscopable rather than name a client they do not have.
    assert.match(stderr, /API key in use carries its owner's full permissions and cannot be scoped/);
    assert.ok(!/Scope the Tailscale OAuth client itself/.test(stderr), stderr);
    const oauth = await captureStartup({
      TAILSCALE_OAUTH_CLIENT_ID: "cid",
      TAILSCALE_OAUTH_CLIENT_SECRET: "csecret",
      TAILSCALE_WRITE_GROUPS: "keys",
    });
    assert.match(oauth, /can write to keys, which is tailnet-admin-equivalent/);
    assert.match(oauth, /Scope the Tailscale OAuth client itself/);
    assert.ok(!/API key in use/.test(oauth), oauth);
    // Silent when the grant excludes all three, so it does not become noise.
    const quiet = await captureStartup({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "devices" });
    assert.ok(!/admin-equivalent/.test(quiet), "must not fire on a non-admin grant");
  });

  it("warns on the UNGATED default too, where all three are writable", async () => {
    // The warning is derived from what actually registered, not from the grant. An
    // earlier revision read `writeGroups` and so inverted the signal relative to the
    // risk: it fired on a NARROWED grant and stayed silent on the default, where keys
    // AND users AND acl are all writable. The operator in the more permissive state
    // heard less.
    const stderr = await captureStartup({ ...API_KEY });
    assert.match(stderr, /can write to keys, users, acl, which is tailnet-admin-equivalent/);
    // All three examples, joined into one sentence.
    assert.match(
      stderr,
      /asks for, tailscale_update_user_role accepts "owner", and tailscale_update_acl rewrites policy for every principal\./,
    );
  });

  it("stays quiet about admin equivalence with no credentials, and under readonly", async () => {
    // No creds: a fresh install has a more useful first message to read (the auth
    // error on the first tool call), same gate as the profile tip.
    const noCreds = await captureStartup({ TAILSCALE_WRITE_GROUPS: "keys" });
    assert.ok(!/admin-equivalent/.test(noCreds), "a fresh install must not get a security lecture first");
    // Readonly: nothing is writable, so there is nothing to warn about.
    const ro = await captureStartup({ ...API_KEY, TAILSCALE_READONLY: "1" });
    assert.ok(!/admin-equivalent/.test(ro), "readonly writes nothing");
  });

  it("distinguishes a group that exists but is not enabled from a typo", async () => {
    // local-cli is a real group that only registers under TAILSCALE_LOCAL_CLI=1.
    // Reporting it as "unknown" alongside a list of valid groups that excludes it
    // sends the operator hunting a misspelling that does not exist -- the same
    // misattribution the unknownGroups / unknownProfileGroups split exists to prevent.
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "local-cli" });
    assert.match(stderr, /exist but are not enabled in this process: local-cli/);
    assert.match(stderr, /Set TAILSCALE_LOCAL_CLI=1/);
    assert.ok(!/includes unknown group/.test(stderr), "a real group name is not a typo");
  });

  it("reports a real typo and a not-enabled group as separate causes in one run", async () => {
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "local-cli,devises" });
    assert.match(stderr, /not enabled in this process: local-cli/);
    assert.match(stderr, /includes unknown group\(s\): devises/);
    // The typo warning must name ONLY the typo -- listing local-cli there would
    // contradict the line printed immediately above it.
    assert.ok(!/unknown group\(s\): local-cli/.test(stderr), "the two causes must not overlap");
  });

  it("names exactly one cause when readonly voids a grant that also named an unloaded group", async () => {
    // Readonly voided the grant before the load filter could matter, so also saying
    // "you named an unloaded group" hands the operator two fixes for a config where
    // neither name is the operative problem.
    const stderr = await captureStartup({
      ...API_KEY,
      TAILSCALE_READONLY: "1",
      TAILSCALE_TOOLS: "acl",
      TAILSCALE_WRITE_GROUPS: "dns",
    });
    assert.match(stderr, /readonly \(TAILSCALE_WRITE_GROUPS ignored\)/);
    assert.ok(!/had no effect/.test(stderr), "readonly is the single operative cause");
  });

  it("changes nothing when unset", async () => {
    const stderr = await captureStartup({ ...API_KEY });
    assert.ok(!/write=/.test(stderr), "no gate configured means no write= segment");
  });

  it("stays quiet about admin equivalence when the load filter excluded those groups", async () => {
    // The warning derives from what REGISTERED, so the load filter is a third distinct
    // way it can fall silent -- the other two (readonly, a non-admin grant) are covered
    // and this one was not. TAILSCALE_TOOLS=devices never loads keys/users/acl, so
    // there is nothing admin-equivalent to warn about even with no write gate at all.
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_TOOLS: "devices" });
    assert.ok(!/admin-equivalent/.test(stderr), "an unloaded group cannot be written to");
    assert.ok(!/write=/.test(stderr), "no write gate was configured");
  });

  it("reports a sentinel and a real typo together, hinting once", async () => {
    // What a confused operator actually types. The hint is selected by a .some() over
    // the filtered list, so a mixed input exercises a path neither pure case does.
    const stderr = await captureStartup({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "all,devises" });
    assert.match(stderr, /unknown group\(s\): all, devises/);
    assert.match(stderr, /"all" is not a group name/);
    assert.ok(!/TAILSCALE_READONLY=1 is the shipped spelling/.test(stderr), "one hint, not both");
  });

  it("treats a granted local-cli as a silent no-op once the opt-in is on", async () => {
    // Mirror of the not-enabled warning: same name, and the only difference is whether
    // the opt-in registered the group.
    const stderr = await captureStartup({
      ...API_KEY,
      TAILSCALE_LOCAL_CLI: "1",
      TAILSCALE_WRITE_GROUPS: "local-cli",
    });
    assert.match(stderr, /write=local-cli/);
    assert.ok(!/not enabled in this process/.test(stderr), "it IS enabled here");
    assert.ok(!/includes unknown group/.test(stderr), "and it is not a typo");
  });
});

describe("shutdown on stdin EOF", () => {
  // The server installs no stdin-close or signal handler, on purpose: it exits on
  // stdin EOF only once the event loop drains, so a call already in flight finishes
  // and its reply is written first. captureStartup relies on the idle half of that
  // (no request, so EOF means a prompt exit); this pins the busy half, which an
  // "exit as soon as stdin closes" handler would break by dropping the reply.
  //
  // No network: `--import` preloads a stub over globalThis.fetch before the bundle
  // runs. api.ts has no configurable base URL to point at a local server, and the
  // stub holds the event loop open the same way a real socket would -- a ref'd
  // timer until the response resolves.
  it("finishes an in-flight call, writes its reply, then exits on its own", { timeout: 45_000 }, async () => {
    const DELAY_MS = 750;
    const stub =
      `globalThis.fetch = async () => { await new Promise((r) => setTimeout(r, ${DELAY_MS})); ` +
      `return new Response(JSON.stringify({ devices: [{ id: "stub-device" }] }), ` +
      `{ status: 200, headers: { "content-type": "application/json" } }); };`;
    const child = spawn(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, serverEntry],
      {
        env: { PATH: process.env.PATH ?? "", ...API_KEY },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const outcome = await new Promise<{
      reply: JsonRpcResponse | undefined;
      replyAfterEofMs: number | undefined;
      exitAfterReplyMs: number;
      code: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
    }>((resolvePromise, reject) => {
      let stderr = "";
      let buffered = "";
      let reply: JsonRpcResponse | undefined;
      let replyAt: number | undefined;
      // Generous: the bounded-exit claim is about seconds, not this deadline. It
      // only exists so a server that never exits fails with its stderr instead of
      // hanging the runner, and it is well under the node:test timeout above so
      // this message wins that race.
      const deadline = setTimeout(() => {
        child.kill();
        reject(
          new Error(
            `server did not exit within 30s of stdin EOF (reply ${reply ? "received" : "missing"}); stderr: ${JSON.stringify(stderr)}`,
          ),
        );
      }, 30_000);
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffered += chunk;
        for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
          const line = buffered.slice(0, nl).trim();
          buffered = buffered.slice(nl + 1);
          if (!line) continue;
          let msg: JsonRpcResponse;
          try {
            msg = JSON.parse(line) as JsonRpcResponse;
          } catch {
            clearTimeout(deadline);
            child.kill();
            reject(new Error(`non-JSON frame on the MCP stdout channel: ${JSON.stringify(line)}`));
            return;
          }
          if (msg.id === 2) {
            reply = msg;
            replyAt = Date.now();
          }
        }
      });
      child.on("error", (err) => {
        clearTimeout(deadline);
        reject(err);
      });
      // `close`, not `exit`: it fires after stdout has drained, so a reply the
      // server wrote just before exiting is already in `reply` here.
      child.on("close", (code, signal) => {
        clearTimeout(deadline);
        const closedAt = Date.now();
        resolvePromise({
          reply,
          replyAfterEofMs: replyAt === undefined ? undefined : replyAt - eofAt,
          exitAfterReplyMs: closedAt - (replyAt ?? closedAt),
          code,
          signal,
          stderr,
        });
      });

      // All three frames in one write, then EOF straight away: the child reads the
      // request and the end of stdin back to back, long before the stub's delay
      // elapses, so the call is in flight when EOF arrives. The SDK handles the
      // frames in order, so tools/call does not need to wait for the initialize reply.
      const frames = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tailscale_list_devices", arguments: {} } },
      ];
      child.stdin.write(frames.map((f) => `${JSON.stringify(f)}\n`).join(""));
      const eofAt = Date.now();
      child.stdin.end();
    });

    assert.ok(
      outcome.reply,
      `the in-flight call's reply was dropped at stdin EOF; stderr: ${JSON.stringify(outcome.stderr)}`,
    );
    const result = outcome.reply.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
    assert.ok(!result?.isError, `tools/call returned an error: ${result?.content?.[0]?.text}`);
    // The stub's payload, so the reply came from the stubbed fetch and no real
    // request left the machine.
    assert.match(String(result?.content?.[0]?.text), /stub-device/);
    // Loose on purpose (half the stub delay): it only shows the call was still
    // pending after EOF was sent, not a timing contract.
    assert.ok(
      (outcome.replyAfterEofMs ?? 0) >= DELAY_MS / 2,
      `expected the reply at least ${DELAY_MS / 2}ms after EOF, got ${outcome.replyAfterEofMs}ms`,
    );
    // Exited by itself (a clean drain, not the deadline's kill) and promptly once
    // the last request was answered.
    assert.equal(outcome.signal, null, `expected a clean exit, got signal=${outcome.signal}`);
    assert.equal(outcome.code, 0, `expected exit 0, got ${outcome.code}; stderr: ${JSON.stringify(outcome.stderr)}`);
    assert.ok(
      outcome.exitAfterReplyMs < 10_000,
      `the server took ${outcome.exitAfterReplyMs}ms to exit after its last reply`,
    );
  });
});

describe("the always-on catalog tool", () => {
  // The exemption is the whole feature. A catalog that any filter can withhold is
  // useless precisely when it is needed -- the more restricted the server, the more
  // an agent needs to be told why.
  it("survives every filter combination, including ones that withhold everything else", async () => {
    const hostile: Array<[string, Record<string, string>]> = [
      ["readonly", { TAILSCALE_READONLY: "1" }],
      ["minimal profile", { TAILSCALE_PROFILE: "minimal" }],
      ["single group", { TAILSCALE_TOOLS: "audit" }],
      ["all-unknown tools", { TAILSCALE_TOOLS: "nonsense" }],
      ["no writes granted", { TAILSCALE_WRITE_GROUPS: "devises" }],
      [
        "everything at once",
        {
          TAILSCALE_PROFILE: "minimal",
          TAILSCALE_TOOLS: "audit",
          TAILSCALE_READONLY: "1",
          TAILSCALE_WRITE_GROUPS: "devises",
        },
      ],
    ];
    for (const [label, env] of hostile) {
      const session = await conductMcpSession({ ...API_KEY, ...env });
      const names = session.tools.map((t) => t.name);
      assert.ok(names.includes("tailscale_tool_groups"), `the catalog must survive: ${label}`);
    }
  });

  it("is callable and explains a withheld tool over a real session", async () => {
    // End to end through the protocol, against the spawned BUNDLE: the unit tests
    // exercise the pure functions, and this is what proves the wiring in index.ts
    // passes the right state rather than a plausible-looking empty one.
    const res = await callMcpTool({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "dns" }, "tailscale_tool_groups", {
      toolName: "tailscale_delete_device",
    });
    assert.equal(res.available, false);
    assert.equal(res.group, "devices");
    assert.match(String(res.toEnable), /add "devices" to TAILSCALE_WRITE_GROUPS/);
  });

  it("distinguishes a nonexistent tool from a withheld one, end to end", async () => {
    const res = await callMcpTool({ ...API_KEY, TAILSCALE_WRITE_GROUPS: "dns" }, "tailscale_tool_groups", {
      toolName: "tailscale_reboot_device",
    });
    assert.equal(res.available, false);
    assert.equal(res.group, undefined, "no group -- it exists nowhere");
    assert.match(String(res.reason), /no tool by that name exists/);
    assert.equal(res.toEnable, undefined, "no env change can produce it");
  });

  it("reports the real registry's groups with per-group remedies", async () => {
    const res = await callMcpTool({ ...API_KEY, TAILSCALE_PROFILE: "minimal" }, "tailscale_tool_groups", {});
    const groups = res.groups as Array<{ group: string; status: string; toEnable?: string }>;
    const acl = groups.find((g) => g.group === "acl");
    assert.equal(acl?.status, "unavailable");
    assert.match(String(acl?.toEnable), /TAILSCALE_PROFILE=full/);
    // local-cli is off for a different reason and must lead with it rather than
    // blaming ONLY the profile the operator did set. The minimal profile also
    // filters the group out, so the complete remedy is the opt-in followed by
    // the load-filter step; both halves are pinned, since dropping either one
    // leaves an operator who follows it with the group still missing.
    const localCli = groups.find((g) => g.group === "local-cli");
    assert.match(String(localCli?.toEnable), /^set TAILSCALE_LOCAL_CLI=1, and set TAILSCALE_PROFILE=full/);
  });
});
