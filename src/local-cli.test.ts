import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

// Module-loaded import (vs the dynamic import pattern used in handlers.test.ts
// for the fetch-based tools): the local-cli runner is self-contained and
// doesn't read env at module-load time, so a single import is fine.
import {
  __localCliInternals,
  __setExecFileForTests,
  localCliBinaryAvailable,
  runTailscaleCli,
} from "./local-cli-runner.js";
import { runWithRequestSignal } from "./request-context.js";
import { localCliTools } from "./tools/local-cli.js";

// Minimal execFile signature shape: (file, args, options, callback).
// We only ever use this 4-arg overload from the runner.
type ExecFileOptionsShape = {
  timeout?: number;
  maxBuffer?: number;
  windowsHide?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
};

type ExecFileSpy = (
  file: string,
  args: readonly string[],
  options: ExecFileOptionsShape,
  callback: (
    // `code` includes null on purpose: a timeout kill really does arrive with
    // code null (probed against Node 22), and NodeJS.ErrnoException's
    // `string | undefined` understates that. Keeping the spy narrower than
    // reality would force fixtures to misrepresent the errors they simulate.
    err: (Error & { code?: string | number | null; killed?: boolean }) | null,
    stdout: string,
    stderr: string,
  ) => void,
) => void;

interface CapturedCall {
  file: string;
  args: readonly string[];
  options: ExecFileOptionsShape;
}

function findToolByName<T extends { name: string }>(tools: ReadonlyArray<T>, name: string): T {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`Tool not found: ${name}`);
  return tool;
}

describe("Local CLI runner (runTailscaleCli)", () => {
  const originalEnv = { ...process.env };
  let captured: CapturedCall | null = null;
  let clearedBinary: string | undefined;

  beforeEach(() => {
    captured = null;
    // TAILSCALE_BINARY is a first-class supported config of this very package,
    // so an operator (or a sibling describe below, which sets it to
    // process.execPath) can legitimately have it exported. The default-binary
    // assertion in this block pins that runTailscaleCli spawns whatever
    // resolveBinary picks with no override set; without this delete an ambient
    // override wins and the test fails for a reason that has nothing to do with
    // the code under test. Snapshot it so the afterEach can put it back -- see
    // there for why the restore loop alone cannot.
    clearedBinary = process.env.TAILSCALE_BINARY;
    delete process.env.TAILSCALE_BINARY;
  });

  afterEach(() => {
    __setExecFileForTests(null);
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    // The loop walks the CURRENT keys of process.env, so a key the beforeEach
    // DELETED is not among them and never gets restored -- an ambient
    // TAILSCALE_BINARY would stay gone for every later test in this process,
    // including any that relies on the operator's own binary. Reinstate it by
    // hand, and only when it was actually set, so an unset var stays unset
    // rather than becoming the string "undefined".
    if (clearedBinary !== undefined) process.env.TAILSCALE_BINARY = clearedBinary;
  });

  function installFakeExec(spy: ExecFileSpy): void {
    // execFile has several overload shapes. Cast through unknown so the test
    // doesn't depend on the exact compile-time signature.
    __setExecFileForTests(spy as unknown as Parameters<typeof __setExecFileForTests>[0]);
  }

  it("returns rawBody on success when parseJson is not set", async () => {
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, "1.74.1\n", ""));
    });
    const res = await runTailscaleCli(["version"]);
    assert.equal(res.ok, true);
    assert.equal(res.rawBody, "1.74.1\n");
    assert.equal(res.exitCode, 0);
    // Against the host's own resolution, not the literal "tailscale": this uses
    // the real existsSync, so on a macOS/Linux host with Tailscale installed the
    // spawn target is the install path. The bare-name fallback itself is pinned
    // by the resolveBinary(platform, nothingExists) cases below.
    assert.equal(captured?.file, __localCliInternals.resolveBinary());
    assert.deepEqual(captured?.args, ["version"]);
  });

  it("passes windowsHide so a CLI call does not flash a console window on Windows", async () => {
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, "1.74.1\n", ""));
    });
    await runTailscaleCli(["version"]);
    assert.equal(captured?.options.windowsHide, true);
  });

  it("parses stdout as JSON when parseJson is true", async () => {
    installFakeExec((_file, _args, _options, cb) => {
      setImmediate(() => cb(null, JSON.stringify({ BackendState: "Running", MagicDNSSuffix: "tail-foo.ts.net" }), ""));
    });
    const res = await runTailscaleCli<{ BackendState: string }>(["status", "--json"], { parseJson: true });
    assert.equal(res.ok, true);
    assert.equal(res.data?.BackendState, "Running");
  });

  it("returns a friendly error + rawBody when JSON parse fails", async () => {
    installFakeExec((_file, _args, _options, cb) => {
      setImmediate(() => cb(null, "not json at all", ""));
    });
    const res = await runTailscaleCli(["status", "--json"], { parseJson: true });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /Failed to parse JSON/);
    assert.equal(res.rawBody, "not json at all");
  });

  it("surfaces stderr (trimmed) on non-zero exit code", async () => {
    installFakeExec((_file, _args, _options, cb) => {
      const err = Object.assign(new Error("Command failed"), { code: 1 });
      setImmediate(() => cb(err, "", "  failed to connect\n  "));
    });
    const res = await runTailscaleCli(["ping", "100.64.0.1"]);
    assert.equal(res.ok, false);
    assert.equal(res.error, "failed to connect");
    assert.equal(res.exitCode, 1);
    // The advice branches in tools/local-cli.ts key on `kind`; setting it on a
    // plain non-zero exit would append "retry with peers:false" to errors that
    // have nothing to do with output size or speed.
    assert.equal(res.kind, undefined);
  });

  it("falls back to err.message when code is non-numeric and stderr is empty", async () => {
    installFakeExec((_file, _args, _options, cb) => {
      // No numeric `code` (string code, like a generic spawn failure) AND no
      // stderr: error must fall back to err.message, with no exitCode surfaced.
      // (EACCES has its own diagnosis now, so this uses a code with none.)
      const err = Object.assign(new Error("spawn EIO"), { code: "EIO" });
      setImmediate(() => cb(err, "", ""));
    });
    const res = await runTailscaleCli(["ping", "100.64.0.1"]);
    assert.equal(res.ok, false);
    assert.equal(res.error, "spawn EIO");
    assert.equal(res.exitCode, undefined);
    // kind marks the two output-shape failures only (see the non-zero-exit
    // case above); a generic spawn failure must not carry it.
    assert.equal(res.kind, undefined);
  });

  it("returns an install-hint error on ENOENT (binary missing)", async () => {
    installFakeExec((_file, _args, _options, cb) => {
      const err = Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" });
      setImmediate(() => cb(err, "", ""));
    });
    const res = await runTailscaleCli(["status"]);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /Could not find the 'tailscale' binary/);
    assert.match(res.error ?? "", /tailscale\.com\/download/);
    assert.match(res.error ?? "", /TAILSCALE_BINARY/);
    // No exit code on ENOENT — the process never ran.
    assert.equal(res.exitCode, undefined);
    // And no kind: the install hint IS the advice for this failure.
    assert.equal(res.kind, undefined);
  });

  it("reports a maxBuffer overflow with an actionable output-size message", async () => {
    // Fixture mirrors what Node 22 actually emits for an overflow, probed
    // directly: a RangeError with code ERR_CHILD_PROCESS_STDIO_MAXBUFFER and
    // `killed`/`signal` BOTH undefined. An earlier version of this test set
    // `killed: true` on the assumption that the overflow kills the child -- it
    // does not, so that fixture asserted against a shape Node never produces.
    //
    // Pre-fix, the overflow fell through to the generic non-zero arm and
    // surfaced Node's bare "stdout maxBuffer length exceeded", naming neither
    // the command nor the limit nor the remedy.
    installFakeExec((_file, _args, _options, cb) => {
      const err = Object.assign(new RangeError("stdout maxBuffer length exceeded"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      });
      setImmediate(() => cb(err, "", ""));
    });
    const res = await runTailscaleCli(["status", "--json"], { parseJson: true });
    assert.equal(res.ok, false);
    assert.equal(res.kind, "output-limit");
    assert.match(res.error ?? "", /exceeded the 10 MB output limit/);
    assert.match(res.error ?? "", /no output was captured/);
    // Names the command so the operator knows which call blew the limit.
    assert.match(res.error ?? "", /tailscale status --json/);
    assert.ok(!/timed out/.test(res.error ?? ""), `must not be reported as a timeout, got: ${res.error}`);
    assert.ok(
      !/maxBuffer length exceeded/.test(res.error ?? ""),
      `should replace Node's bare message, got: ${res.error}`,
    );
  });

  it("still reports a genuine timeout as a timeout", async () => {
    // The real timeout shape (probed): `killed: true`, `signal: "SIGTERM"`,
    // and `code` null -- no maxBuffer code. Must keep the timeout wording.
    // Also with `code` absent entirely: `killed` alone is what marks it.
    const shapes = [{ code: null }, {}];
    for (const extra of shapes) {
      installFakeExec((_file, _args, _options, cb) => {
        const err = Object.assign(new Error("Command was killed"), { ...extra, killed: true, signal: "SIGTERM" });
        setImmediate(() => cb(err, "", ""));
      });
      const res = await runTailscaleCli(["status"], { timeoutMs: 250 });
      const label = JSON.stringify(extra);
      assert.equal(res.ok, false, label);
      assert.equal(res.kind, "timeout", label);
      assert.match(res.error ?? "", /timed out after 250ms/, label);
      assert.ok(!/output limit/.test(res.error ?? ""), label);
      assert.equal(res.exitCode, undefined, `a timeout kill produces no exit code (${label})`);
    }
  });

  it("coerces a Buffer stdout to a string", async () => {
    // local-cli-runner.ts defends against non-string stdout with an explicit String()
    // coercion whose comment cites "a future env-level encoding override or a
    // test injecting Buffer". Nothing injected one, so the defence was unproven.
    installFakeExec((_file, _args, _options, cb) => {
      setImmediate(() => cb(null, Buffer.from("1.74.1\n") as unknown as string, ""));
    });
    const res = await runTailscaleCli(["version"]);
    assert.equal(res.ok, true);
    assert.equal(res.rawBody, "1.74.1\n");
    assert.equal(typeof res.rawBody, "string");
  });

  it("parses JSON from a Buffer stdout", async () => {
    installFakeExec((_file, _args, _options, cb) => {
      setImmediate(() => cb(null, Buffer.from(JSON.stringify({ BackendState: "Running" })) as unknown as string, ""));
    });
    const res = await runTailscaleCli<{ BackendState: string }>(["status", "--json"], { parseJson: true });
    assert.equal(res.ok, true);
    assert.equal(res.data?.BackendState, "Running");
  });

  it("maps a null stdout to the empty string, not the literal 'null'", async () => {
    // The nullish guard exists precisely because String(null) is "null", which
    // would be handed back as if the binary had printed it.
    installFakeExec((_file, _args, _options, cb) => {
      setImmediate(() => cb(null, null as unknown as string, null as unknown as string));
    });
    const res = await runTailscaleCli(["version"]);
    assert.equal(res.ok, true);
    assert.equal(res.rawBody, "");
  });

  it("resolves ok:false and frees its slot when execFile throws synchronously", async () => {
    // Node refuses some spawns before any process exists -- a .cmd/.bat on
    // Windows (EINVAL), a NUL byte in an argument -- by THROWING from execFile,
    // so the callback that releases the concurrency slot never runs. Pre-fix
    // each such call rejected and kept its slot, and once all four were gone
    // every later call hung in the queue. More throwing calls than there are
    // slots, then a normal one: a leaked slot leaves that last await pending.
    process.env.TAILSCALE_BINARY = "C:/tools/tailscale.cmd";
    installFakeExec(() => {
      throw Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
    });
    for (let i = 0; i < 6; i++) {
      const res = await runTailscaleCli(["status"]);
      assert.equal(res.ok, false, `call ${i + 1} must resolve, not reject`);
      assert.match(res.error ?? "", /C:\/tools\/tailscale\.cmd/, "the failing binary is named");
      assert.match(res.error ?? "", /EINVAL/);
      assert.equal(res.exitCode, undefined, "nothing ran, so there is no exit code");
      assert.equal(res.kind, undefined);
    }
    // A burst too: the queued waiters must be handed the slots the throwing
    // calls give back.
    const burst = await Promise.all(Array.from({ length: 6 }, () => runTailscaleCli(["status"])));
    assert.ok(burst.every((res) => res.ok === false));

    installFakeExec((_file, _args, _options, cb) => {
      setImmediate(() => cb(null, "1.74.1\n", ""));
    });
    const after = await runTailscaleCli(["version"]);
    assert.equal(after.ok, true, "a slot must still be free after the throwing calls");
  });

  it("a call waiting for a slot times out instead of hanging behind stuck spawns", async () => {
    // Four spawns that never call back hold every slot. A fifth call used to
    // wait in the queue forever; it must instead resolve ok:false with kind
    // "queue-timeout" after its own budget (short here) plus the 1s grace, and a
    // later call must still get through once a slot is freed.
    const stuck: Array<() => void> = [];
    let spawns = 0;
    installFakeExec((_file, _args, _options, cb) => {
      spawns++;
      // The first four are held open; anything that starts after one is freed
      // (the sixth call) completes on its own.
      if (spawns <= 4) stuck.push(() => cb(null, "ok\n", ""));
      else setImmediate(() => cb(null, "ok\n", ""));
    });
    try {
      const firstFour = Array.from({ length: 4 }, () => runTailscaleCli(["status"], { timeoutMs: 50 }));
      const fifth = await runTailscaleCli(["status"], { timeoutMs: 50 });
      assert.equal(fifth.ok, false);
      assert.equal(fifth.kind, "queue-timeout");
      assert.match(fifth.error ?? "", /waited \d+ms for a local-CLI concurrency slot/);
      // The timed-out waiter must be out of the queue: a sixth call queued now
      // has to receive the slot the first freed spawn hands over, rather than
      // the slot going to the dead waiter and this one waiting forever.
      const sixth = runTailscaleCli(["status"], { timeoutMs: 5_000 });
      const releaseOne = stuck.shift();
      releaseOne?.();
      const sixthRes = await sixth;
      assert.equal(sixthRes.ok, true, "a waiter queued after a timed-out one must still get the freed slot");
      // Free the remaining stuck spawns so the suite is not left with a full queue.
      for (const release of stuck.splice(0)) release();
      const results = await Promise.all(firstFour);
      assert.ok(
        results.every((r) => r.ok),
        "the four stuck-then-released calls complete normally",
      );
    } finally {
      for (const release of stuck.splice(0)) release();
    }
  });

  it("returns the cancelled envelope without spawning when the call is already aborted", async () => {
    let spawns = 0;
    installFakeExec((_file, _args, _options, cb) => {
      spawns++;
      setImmediate(() => cb(null, "ok\n", ""));
    });
    const controller = new AbortController();
    controller.abort();
    const viaOption = await runTailscaleCli(["status"], { signal: controller.signal });
    assert.equal(viaOption.ok, false);
    assert.equal(viaOption.kind, "cancelled");
    assert.equal(viaOption.error, "Request cancelled by the client.");
    // The request-context fallback: no explicit option, signal in scope.
    const viaContext = await runWithRequestSignal(controller.signal, () => runTailscaleCli(["status"]));
    assert.equal(viaContext.ok, false);
    assert.equal(viaContext.kind, "cancelled");
    assert.equal(spawns, 0, "a cancelled call must never reach execFile");
  });

  it("passes the signal to execFile and reports cancellation when the child is killed by it", async () => {
    let seenSignal: AbortSignal | undefined;
    installFakeExec((_file, _args, options, cb) => {
      seenSignal = options.signal;
      // What execFile does on abort: kills the child (killed: true) and calls
      // back with an AbortError.
      options.signal?.addEventListener("abort", () => {
        const err = Object.assign(new Error("The operation was aborted"), {
          name: "AbortError",
          code: "ABORT_ERR",
          killed: true,
        });
        cb(err, "", "");
      });
    });
    const controller = new AbortController();
    const pending = runWithRequestSignal(controller.signal, () => runTailscaleCli(["status"]));
    // Let the runner acquire its slot and reach execFile before aborting.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(seenSignal, "the runner must hand its signal to execFile");
    assert.equal(seenSignal, controller.signal, "the request signal reaches execFile unchanged");
    controller.abort();
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.kind, "cancelled", "a client abort must not be reported as a timeout");
    assert.equal(res.error, "Request cancelled by the client.");
    assert.ok(!/timed out/.test(res.error ?? ""));
  });

  it("stops waiting for a slot when the request is cancelled, and leaks no slot", async () => {
    // Four spawns that never call back hold every slot. A fifth call queued
    // behind them is cancelled -- its queue wait must end at once (not at the
    // 6s budget), and the slots the first four still hold must remain theirs.
    const stuck: Array<() => void> = [];
    installFakeExec((_file, _args, _options, cb) => {
      stuck.push(() => cb(null, "ok\n", ""));
    });
    try {
      const firstFour = Array.from({ length: 4 }, () => runTailscaleCli(["status"], { timeoutMs: 50 }));
      // Let the four take their slots before queueing the fifth.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const controller = new AbortController();
      const startedAt = Date.now();
      const fifth = runTailscaleCli(["status"], { timeoutMs: 60_000, signal: controller.signal });
      controller.abort();
      const res = await fifth;
      const elapsed = Date.now() - startedAt;
      assert.equal(res.ok, false);
      assert.equal(res.kind, "cancelled");
      assert.ok(elapsed < 1000, `a cancelled queue wait must end promptly, took ${elapsed}ms`);
      // No slot was taken by the cancelled waiter: only the four held spawns
      // remain, and each completes once released.
      for (const release of stuck.splice(0)) release();
      const results = await Promise.all(firstFour);
      assert.ok(
        results.every((r) => r.ok),
        "the four held spawns complete normally after a cancelled waiter left the queue",
      );
    } finally {
      for (const release of stuck.splice(0)) release();
    }
  });

  it("a slot granted to an aborted queued waiter is handed back, not leaked", async () => {
    // Four stuck spawns hold every slot. A fifth waiter is queued and then
    // aborted; if the slot it was queued for were handed to it anyway (or
    // dropped on the floor), the next caller would sit behind a full queue
    // though only three spawns are really running. Releasing one holder must
    // make the freed slot available to a fresh call at once.
    const stuck: Array<() => void> = [];
    let spawns = 0;
    installFakeExec((_file, _args, _options, cb) => {
      spawns++;
      // The first four (the holders) stay stuck; the fresh call completes.
      if (spawns <= 4) stuck.push(() => cb(null, "ok\n", ""));
      else setImmediate(() => cb(null, "ok\n", ""));
    });
    try {
      const firstFour = Array.from({ length: 4 }, () => runTailscaleCli(["status"], { timeoutMs: 50 }));
      // Let the four take their slots before queueing the fifth.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const controller = new AbortController();
      const fifth = runTailscaleCli(["status"], { timeoutMs: 60_000, signal: controller.signal });
      // Let the fifth reach the queue, then cancel it.
      await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
      const cancelledRes = await fifth;
      assert.equal(cancelledRes.ok, false);
      assert.equal(cancelledRes.kind, "cancelled");
      assert.equal(spawns, 4, "the aborted waiter must never spawn");
      // Free one slot, then immediately compete for it with a short timeout.
      stuck.shift()?.();
      const sixth = await runTailscaleCli(["status"], { timeoutMs: 500 });
      assert.equal(sixth.ok, true, `the freed slot must be available at once, got: ${sixth.error}`);
      assert.equal(spawns, 5, "the fresh call must reach execFile");
      // Free the remaining holders so the suite is not left with a full queue.
      for (const release of stuck.splice(0)) release();
      const results = await Promise.all(firstFour);
      assert.ok(
        results.every((r) => r.ok),
        "the four held spawns still complete normally",
      );
    } finally {
      for (const release of stuck.splice(0)) release();
    }
  });

  it("respects TAILSCALE_BINARY override", async () => {
    process.env.TAILSCALE_BINARY = "/opt/custom/tailscale";
    installFakeExec((file, _args, _options, cb) => {
      captured = { file, args: [], options: {} };
      setImmediate(() => cb(null, "ok", ""));
    });
    await runTailscaleCli(["version"]);
    assert.equal(captured?.file, "/opt/custom/tailscale");
  });

  it("trims TAILSCALE_BINARY, and treats a whitespace-only value as unset", async () => {
    // cmd.exe's `set TAILSCALE_BINARY=C:\...\tailscale.exe && ...` keeps the
    // space before `&&`; spawning that verbatim is an ENOENT on a path that
    // looks right in every message.
    installFakeExec((file, _args, _options, cb) => {
      captured = { file, args: [], options: {} };
      setImmediate(() => cb(null, "ok", ""));
    });
    process.env.TAILSCALE_BINARY = "  /opt/custom/tailscale \t";
    await runTailscaleCli(["version"]);
    assert.equal(captured?.file, "/opt/custom/tailscale");

    // Whitespace-only must fall through to discovery, and an ENOENT must not
    // be diagnosed as a bad TAILSCALE_BINARY.
    // The expected value is computed with the variable DELETED: resolveBinary's
    // override default re-reads TAILSCALE_BINARY, so computing it under "   "
    // would run the same trim as the code under test and could not catch a
    // regression in it.
    delete process.env.TAILSCALE_BINARY;
    const platformDefault = __localCliInternals.resolveBinary(process.platform);
    process.env.TAILSCALE_BINARY = "   ";
    await runTailscaleCli(["version"]);
    assert.notEqual(captured?.file, "   ");
    assert.equal(captured?.file, platformDefault);
    installFakeExec((_file, _args, _options, cb) => {
      const err = Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" });
      setImmediate(() => cb(err, "", ""));
    });
    const res = await runTailscaleCli(["status"]);
    assert.ok(!/where TAILSCALE_BINARY points/.test(res.error ?? ""), `blank override is not set, got: ${res.error}`);
  });

  it("passes through the configured timeout to execFile options", async () => {
    installFakeExec((_file, _args, options, cb) => {
      captured = { file: "", args: [], options };
      setImmediate(() => cb(null, "ok", ""));
    });
    await runTailscaleCli(["status"], { timeoutMs: 7500 });
    assert.equal(captured?.options.timeout, 7500);
  });

  it("drops every TAILSCALE_* variable from the child environment", async () => {
    // The child inherited process.env whole, so TAILSCALE_API_KEY and
    // TAILSCALE_OAUTH_CLIENT_SECRET -- tailnet-admin credentials -- reached a
    // diagnostic subprocess that has no use for them. Set both here so the
    // assertion is not vacuous, plus a third TAILSCALE_* variable that must
    // also be dropped.
    process.env.TAILSCALE_API_KEY = "tskey-api-test-secret";
    process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "oauth-test-secret";
    process.env.TAILSCALE_LOCAL_CLI_PROBE_KEEP = "keep-me";
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, "ok", ""));
    });
    await runTailscaleCli(["version"]);
    const env = captured?.options.env;
    assert.ok(env, "execFile must receive an explicit env");
    assert.equal(env.TAILSCALE_API_KEY, undefined);
    assert.equal(env.TAILSCALE_OAUTH_CLIENT_SECRET, undefined);
    assert.equal(env.TAILSCALE_LOCAL_CLI_PROBE_KEEP, undefined, "no TAILSCALE_* variable may reach the child");
    assert.ok(
      Object.keys(env).every((k) => !k.toUpperCase().startsWith("TAILSCALE_")),
      `no TAILSCALE_* key may reach the child, got: ${Object.keys(env).join(", ")}`,
    );
    // PATH must survive or the binary cannot start. Looked up by the key's own
    // spelling: on Windows the environment block says "Path", and the child env
    // is a plain object, so a bare env.PATH would miss it.
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH");
    assert.ok(pathKey, "the suite runs with a PATH set");
    assert.equal(env[pathKey], process.env[pathKey], "PATH must survive or the binary cannot start");
  });
});

describe("Local CLI binary discovery", () => {
  const {
    resolveBinary,
    describeMissingBinary,
    describeUnexecutableBinary,
    describeSpawnThrow,
    binaryCandidates,
    looksLikeWsl,
  } = __localCliInternals;
  const originalBinary = process.env.TAILSCALE_BINARY;
  const nothingExists = () => false;

  beforeEach(() => {
    // Same reason as the runner block: a real TAILSCALE_BINARY in the
    // contributor's environment is legitimate and would win every lookup here.
    delete process.env.TAILSCALE_BINARY;
  });

  afterEach(() => {
    if (originalBinary === undefined) delete process.env.TAILSCALE_BINARY;
    else process.env.TAILSCALE_BINARY = originalBinary;
  });

  it("finds the macOS app-bundle CLI, which no PATH entry points at", () => {
    // The case that makes this more than a nicety: the default macOS install
    // adds nothing to PATH, so a bare lookup finds nothing however Tailscale
    // was installed, and a client launched from the Dock cannot even see the
    // shell alias the docs suggest.
    const bundle = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
    assert.equal(
      resolveBinary("darwin", (p) => p === bundle),
      bundle,
    );
    assert.equal(
      resolveBinary("darwin", (p) => p === "/opt/homebrew/bin/tailscale"),
      "/opt/homebrew/bin/tailscale",
    );
    // Order matters: with both present the bundle wins, because that is the
    // copy the running GUI daemon belongs to.
    assert.equal(
      resolveBinary("darwin", () => true),
      bundle,
    );
  });

  it("falls back to the bare name so a PATH install still resolves", () => {
    for (const platform of ["darwin", "linux", "win32"]) {
      assert.equal(resolveBinary(platform, nothingExists), "tailscale", `${platform} must keep the PATH fallback`);
    }
  });

  it("prefers TAILSCALE_BINARY over every candidate, and probes nothing when it is set", () => {
    process.env.TAILSCALE_BINARY = "/opt/custom/tailscale";
    let probes = 0;
    const counting = () => {
      probes++;
      return true;
    };
    assert.equal(resolveBinary("darwin", counting), "/opt/custom/tailscale");
    assert.equal(probes, 0, "an explicit override must not be second-guessed by a stat");
  });

  it("answers localCliBinaryAvailable from the override, the install paths, or PATH", () => {
    // Drives the predicate the catalog's local-cli remedy keys on (TAILSCALE_BINARY
    // is deleted by beforeEach here). The platform, exists and env are injected
    // so every branch is pinned deterministically regardless of what the test host
    // has installed.
    //
    // An existing override is a usable binary; a bad one is not.
    assert.equal(
      localCliBinaryAvailable("linux", (p) => p === "/opt/custom/tailscale", "/opt/custom/tailscale", {}),
      true,
      "an existing override is a usable binary",
    );
    assert.equal(
      localCliBinaryAvailable("linux", () => false, join(tmpdir(), "definitely-not-a-real-tailscale-binary"), {}),
      false,
      "a bad override is not a usable binary",
    );
    // A default install path that exists is found without PATH.
    assert.equal(
      localCliBinaryAvailable("linux", (p) => p === "/usr/bin/tailscale", undefined, { PATH: "" }),
      true,
      "an existing install path answers true even with an empty PATH",
    );
    // No install path, but PATH has the bare name.
    const fakeDir = join(tmpdir(), "fake-tailscale-dir");
    const pathCandidate = join(fakeDir, "tailscale");
    assert.equal(
      localCliBinaryAvailable("linux", (p) => p === pathCandidate, undefined, { PATH: fakeDir }),
      true,
      "a tailscale on PATH answers true",
    );
    // Nothing anywhere: false, not a throw.
    assert.equal(
      localCliBinaryAvailable("linux", () => false, undefined, { PATH: fakeDir }),
      false,
      "no candidate and no PATH hit answers false",
    );
    assert.equal(
      localCliBinaryAvailable("linux", () => false, undefined, { PATH: "" }),
      false,
    );
    // Windows: an empty PATHEXT must still try the default .exe list, because
    // the spawn resolves tailscale.exe regardless of the variable. The lookup
    // hits whatever join path separator the host uses.
    const winDir = join(tmpdir(), "fake-win-dir");
    const winCandidate = join(winDir, "tailscale.exe");
    assert.equal(
      localCliBinaryAvailable("win32", (p) => p === winCandidate, undefined, { Path: winDir, PATHEXT: "" }),
      true,
      "PATHEXT='' must fall back to the default .exe list",
    );
  });

  it("never offers tailscale.exe to a Linux process", () => {
    // In WSL that is the only tailscale in reach, Linux cannot exec it, and it
    // answers for the Windows host's tailnet -- so a silent fallthrough would
    // make every tool in this group describe the wrong machine.
    for (const candidate of binaryCandidates("linux")) {
      assert.ok(!candidate.endsWith(".exe"), `${candidate} would report the Windows daemon's tailnet`);
    }
    assert.ok(binaryCandidates("linux").length > 0, "the Linux list is what keeps the .exe out; it cannot be empty");
  });

  it("keeps the three facts an operator needs in every ENOENT message", () => {
    // The assertions the existing runner-level ENOENT case makes, held across
    // all three non-override branches (the TAILSCALE_BINARY branch is a bad
    // path, not an install problem, so it carries no download link -- see the
    // fromEnv test) so a platform-specific message cannot quietly drop the
    // escape hatch or the download link.
    const withEscapeHatch = [
      describeMissingBinary("tailscale", false, "linux", false),
      describeMissingBinary("tailscale", false, "darwin", false),
    ];
    for (const message of withEscapeHatch) {
      assert.match(message, /Could not find the 'tailscale' binary/);
      assert.match(message, /tailscale\.com\/download/);
      assert.match(message, /set TAILSCALE_BINARY to its absolute path/);
    }
    // WSL is the exception on purpose: the only tailscale in reach there is
    // the Windows one, so the message names TAILSCALE_BINARY only to warn
    // against it and points at an in-distro install instead.
    const wsl = describeMissingBinary("tailscale", false, "linux", true);
    assert.match(wsl, /Could not find the 'tailscale' binary/);
    assert.match(wsl, /tailscale\.com\/download\/linux/);
    assert.match(wsl, /Install Tailscale inside the distro/);
    assert.match(wsl, /pointing TAILSCALE_BINARY at it would report the WINDOWS host's tailnet/);
    assert.ok(!/set TAILSCALE_BINARY to/.test(wsl), `WSL must not offer the .exe escape hatch, got: ${wsl}`);
  });

  it("stops blaming PATH when TAILSCALE_BINARY is what failed, and echoes the value", () => {
    // The old message told an operator who had already set TAILSCALE_BINARY to
    // set TAILSCALE_BINARY, blamed a PATH that was never consulted, and never
    // printed the value that did not resolve.
    const message = describeMissingBinary("C:/nope/tailscale.exe", true, "win32", false);
    assert.match(message, /C:\/nope\/tailscale\.exe/, "the failing value is the whole diagnosis");
    assert.match(message, /PATH was never consulted/);
    assert.match(message, /MSYS/, "the /c/... spelling is the sharp edge on Windows");
    assert.ok(!/https:\/\/tailscale\.com\/download/.test(message), "a bad path is not an install problem");
  });

  it("says 'found in PATH' on EACCES only for the bare name PATH actually resolved", () => {
    // The install paths are checked before PATH, so an unexecutable candidate
    // was never a PATH hit and must not be described as one.
    assert.match(describeUnexecutableBinary("tailscale", false), /found in PATH/);
    const candidate = describeUnexecutableBinary("/usr/bin/tailscale", false);
    assert.match(candidate, /'\/usr\/bin\/tailscale', a default install path/);
    assert.ok(!/found in PATH/.test(candidate), `a candidate path is not a PATH hit, got: ${candidate}`);
    const override = describeUnexecutableBinary("/opt/custom/tailscale", true);
    assert.match(override, /where TAILSCALE_BINARY points/);
    assert.ok(!/found in PATH/.test(override));
  });

  it("diagnoses a .cmd/.bat wrapper when execFile throws EINVAL on Windows", () => {
    const einval = Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
    const message = describeSpawnThrow(einval, "C:/tools/tailscale.cmd", true, "win32");
    assert.match(message, /C:\/tools\/tailscale\.cmd/, "the failing value is the whole diagnosis");
    assert.match(message, /TAILSCALE_BINARY/);
    assert.match(message, /\.cmd\/\.bat/);
    assert.match(message, /tailscale\.exe/);
    // The wrapper diagnosis is a Windows fact; elsewhere, and for any other
    // throw (a NUL byte in an argument), Node's own message is the diagnosis.
    assert.equal(describeSpawnThrow(einval, "/opt/ts", true, "linux"), "Could not start '/opt/ts': spawn EINVAL");
    const nul = Object.assign(new TypeError("The argument 'args[0]' must be a string without null bytes"), {
      code: "ERR_INVALID_ARG_VALUE",
    });
    assert.match(describeSpawnThrow(nul, "tailscale", false, "win32"), /Could not start 'tailscale': .*null bytes/);
    assert.equal(describeSpawnThrow("boom", "tailscale", false, "win32"), "Could not start 'tailscale': boom");
  });

  it("warns a WSL user that tailscale.exe answers for the Windows host", () => {
    const message = describeMissingBinary("tailscale", false, "linux", true);
    assert.match(message, /WINDOWS host's tailnet/);
    assert.match(message, /tailscaled/, "a Linux-side daemon is the actual remedy");
  });

  it("detects WSL from the environment and /proc/version, and nowhere else", () => {
    const wslProc = () => "Linux version 5.15.0-microsoft-standard-WSL2";
    const plainProc = () => "Linux version 6.8.0-generic";
    const originalDistro = process.env.WSL_DISTRO_NAME;
    delete process.env.WSL_DISTRO_NAME;
    try {
      assert.equal(looksLikeWsl("linux", wslProc), true);
      assert.equal(looksLikeWsl("linux", plainProc), false);
      // macOS and Windows never read /proc at all.
      assert.equal(looksLikeWsl("darwin", wslProc), false);
      assert.equal(looksLikeWsl("win32", wslProc), false);
      process.env.WSL_DISTRO_NAME = "Ubuntu";
      assert.equal(looksLikeWsl("linux", plainProc), true, "the distro variable is set in every WSL shell");
    } finally {
      if (originalDistro === undefined) delete process.env.WSL_DISTRO_NAME;
      else process.env.WSL_DISTRO_NAME = originalDistro;
    }
  });
});

describe("Local CLI tool handlers", () => {
  let lastArgs: readonly string[] | null = null;

  beforeEach(() => {
    lastArgs = null;
  });

  afterEach(() => {
    __setExecFileForTests(null);
  });

  function installFakeExec(stdoutByArgs: (args: readonly string[]) => string): void {
    const spy: ExecFileSpy = (_file, args, _options, cb) => {
      lastArgs = args;
      setImmediate(() => cb(null, stdoutByArgs(args), ""));
    };
    __setExecFileForTests(spy as unknown as Parameters<typeof __setExecFileForTests>[0]);
  }

  /** Same spy, for the handlers that compose their own message on a failure. */
  function installFailingExec(err: Error & { code?: string | number | null; killed?: boolean }): void {
    const spy: ExecFileSpy = (_file, args, _options, cb) => {
      lastArgs = args;
      setImmediate(() => cb(err, "", ""));
    };
    __setExecFileForTests(spy as unknown as Parameters<typeof __setExecFileForTests>[0]);
  }

  describe("tailscale_local_status", () => {
    // tool.handler is typed as the union of all handler signatures (some take
    // input, some don't). Cast to this tool's variant at the call site; the
    // input is optional, so a bare call has to keep type-checking too.
    type StatusHandler = (input?: { peers?: boolean; activeOnly?: boolean }) => Promise<{
      ok: boolean;
      data?: { BackendState: string };
      error?: string;
      kind?: "output-limit" | "timeout" | "queue-timeout" | "cancelled";
    }>;
    const statusHandler = (): StatusHandler =>
      findToolByName(localCliTools, "tailscale_local_status").handler as StatusHandler;

    it("invokes `tailscale status --json` and returns the parsed payload as data", async () => {
      installFakeExec(() => JSON.stringify({ BackendState: "Running" }));
      // Called with NO argument at all, which is what the handler's default
      // parameter is for: the narrowing inputs must not make the bare call a
      // type error here or a crash on `input.peers` at runtime.
      const res = await statusHandler()();
      assert.deepEqual(lastArgs, ["status", "--json"]);
      assert.equal(res.ok, true);
      assert.equal(res.data?.BackendState, "Running");
    });

    it("adds --peers=false when peers is false", async () => {
      // The `=` form, not a separate value: Go's flag package does not read
      // `--peers false` as a boolean flag plus its value.
      installFakeExec(() => JSON.stringify({ BackendState: "Running" }));
      await statusHandler()({ peers: false });
      assert.deepEqual(lastArgs, ["status", "--json", "--peers=false"]);
    });

    it("adds nothing when peers is true, which is the CLI's own default", async () => {
      installFakeExec(() => JSON.stringify({ BackendState: "Running" }));
      await statusHandler()({ peers: true });
      assert.deepEqual(lastArgs, ["status", "--json"]);
    });

    it("adds --active when activeOnly is true", async () => {
      installFakeExec(() => JSON.stringify({ BackendState: "Running" }));
      await statusHandler()({ activeOnly: true });
      assert.deepEqual(lastArgs, ["status", "--json", "--active"]);
    });

    it("adds nothing when activeOnly is false", async () => {
      installFakeExec(() => JSON.stringify({ BackendState: "Running" }));
      await statusHandler()({ activeOnly: false });
      assert.deepEqual(lastArgs, ["status", "--json"]);
    });

    it("sends both flags when both inputs are given", async () => {
      installFakeExec(() => JSON.stringify({ BackendState: "Running" }));
      await statusHandler()({ peers: false, activeOnly: true });
      assert.deepEqual(lastArgs, ["status", "--json", "--peers=false", "--active"]);
    });

    it("names the narrowing inputs when the output limit is what failed", async () => {
      // Fixture shape taken from the runner's own overflow test above: Node 22
      // emits a RangeError with code ERR_CHILD_PROCESS_STDIO_MAXBUFFER and no
      // `killed`. The runner's message ends "narrow the query if the command
      // supports it" -- this command now does, so the handler says with what.
      installFailingExec(
        Object.assign(new RangeError("stdout maxBuffer length exceeded"), {
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        }),
      );
      const res = await statusHandler()({});
      assert.equal(res.ok, false);
      // The advice branch keys on kind, not message text, so kind has to survive
      // the {...result, error} spread that appends the hint.
      assert.equal(res.kind, "output-limit");
      assert.match(res.error ?? "", /exceeded the 10 MB output limit/);
      assert.match(res.error ?? "", /Retry with peers:false or activeOnly:true\./);
    });

    it("names peers:false, and only peers:false, on a timeout", async () => {
      // The premise this case used to carry -- "a timeout is not something
      // --peers=false or --active fixes" -- was half wrong, and contradicted
      // the tool's own description two lines away. `--peers=false` swaps in the
      // peerless status call BEFORE any peer is serialized, so it cuts the work
      // that made the call slow; `--active` filters peers already in hand, so
      // it cannot. A timeout is also the failure a big tailnet reaches first on
      // slow hardware, where the 10 MB buffer is nowhere near full, so leaving
      // the branch unhinted left the one narrowing that helps unsaid.
      installFailingExec(
        Object.assign(new Error("Command was killed"), { code: null, killed: true, signal: "SIGTERM" }),
      );
      const res = await statusHandler()({});
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /timed out after/);
      assert.match(res.error ?? "", /retry with peers:false/);
      assert.ok(
        !/activeOnly/.test(res.error ?? ""),
        `--active cannot make a slow call finish, so it must not be suggested here, got: ${res.error}`,
      );
    });

    it("does not add the peer-map hint when the timeout was a concurrency-slot wait", async () => {
      // The runner carries its own kind for a queue wait; that failure is not a
      // slow status call, so the peers:false advice must stay off it. Keyed on
      // the discriminant rather than the message text, so a reworded error
      // cannot turn the advice back on.
      const { localStatusHint } = await import("./tools/local-cli.js");
      const queueWait = {
        ok: false,
        kind: "queue-timeout" as const,
        error:
          "'tailscale status --json' waited 31000ms for a local-CLI concurrency slot (4 spawns in flight) and timed out.",
      };
      assert.equal(localStatusHint(queueWait), null);
      const spawnTimeout = {
        ok: false,
        kind: "timeout" as const,
        error: "'tailscale status --json' timed out after 30000ms",
      };
      assert.match(localStatusHint(spawnTimeout) ?? "", /peers:false/);
    });

    it("localStatusHint returns null for a success and for a non-timeout failure", async () => {
      const { localStatusHint } = await import("./tools/local-cli.js");
      assert.equal(localStatusHint({ ok: true }), null);
      assert.equal(localStatusHint({ ok: false, error: "exit 1" }), null);
      assert.equal(localStatusHint({ ok: false, kind: "other", error: "x" }), null);
    });

    it("localStatusHint returns null for kind cancelled", async () => {
      // A client-cancelled status call is not a slow status call: the
      // peers:false advice is about trimming the peer map, and the caller is
      // already gone. A cancelled call must never get that hint.
      const { localStatusHint } = await import("./tools/local-cli.js");
      assert.equal(localStatusHint({ ok: false, kind: "cancelled", error: "Request cancelled by the client." }), null);
    });
  });

  describe("tailscale_ping", () => {
    it("invokes `tailscale ping <target>` with no count flag by default", async () => {
      installFakeExec(() => "pong 1ms via direct\n");
      const tool = findToolByName(localCliTools, "tailscale_ping");
      const handler = tool.handler as (input: { target: string; count?: number }) => Promise<{ ok: boolean }>;
      const res = await handler({ target: "100.64.0.1" });
      assert.deepEqual(lastArgs, ["ping", "100.64.0.1"]);
      assert.equal(res.ok, true);
    });

    it("includes -c <count> when provided", async () => {
      installFakeExec(() => "pong 1ms\npong 2ms\n");
      const tool = findToolByName(localCliTools, "tailscale_ping");
      const handler = tool.handler as (input: { target: string; count?: number }) => Promise<{ ok: boolean }>;
      await handler({ target: "my-laptop", count: 3 });
      assert.deepEqual(lastArgs, ["ping", "-c", "3", "my-laptop"]);
    });

    it("tailscale_ping scales its timeout budget with count", async () => {
      // A high explicit count advertises a longer block, so the spawn budget
      // has to grow with it: a count-20 ping pinned to the 30s default would be
      // killed mid-run on a slow DERP path and read as a connectivity failure.
      // The budget is 15s + 5s per attempt (capped at 120s), and an omitted
      // count stays on the 30s default so the flagless ping is untouched.
      const timeouts: Array<number | undefined> = [];
      const spy: ExecFileSpy = (_file, _args, options, cb) => {
        timeouts.push(options.timeout);
        setImmediate(() => cb(null, "pong 1ms\n", ""));
      };
      __setExecFileForTests(spy as unknown as Parameters<typeof __setExecFileForTests>[0]);
      const tool = findToolByName(localCliTools, "tailscale_ping");
      const handler = tool.handler as (input: { target: string; count?: number }) => Promise<{ ok: boolean }>;
      await handler({ target: "100.64.0.1", count: 1 });
      await handler({ target: "100.64.0.1", count: 20 });
      await handler({ target: "100.64.0.1" });
      assert.deepEqual(timeouts, [20_000, 115_000, 30_000]);
    });

    it("accepts a MagicDNS-style FQDN", async () => {
      installFakeExec(() => "pong\n");
      const tool = findToolByName(localCliTools, "tailscale_ping");
      const handler = tool.handler as (input: { target: string }) => Promise<{ ok: boolean }>;
      const res = await handler({ target: "my-laptop.tail-foo.ts.net" });
      assert.equal(res.ok, true);
    });

    it("accepts an IPv6 address (contains colons)", async () => {
      installFakeExec(() => "pong\n");
      const tool = findToolByName(localCliTools, "tailscale_ping");
      const handler = tool.handler as (input: { target: string }) => Promise<{ ok: boolean }>;
      const res = await handler({ target: "fd7a:115c::1" });
      assert.equal(res.ok, true);
      // Final positional arg is the target -- prove the colon survived
      // validation (the hostname regex rejects ':', but net.isIP catches it).
      assert.equal(lastArgs?.[lastArgs.length - 1], "fd7a:115c::1");
    });

    it("rejects shell metacharacters in the target", async () => {
      const tool = findToolByName(localCliTools, "tailscale_ping");
      const handler = tool.handler as (input: { target: string }) => Promise<unknown>;
      // Backticks, pipes, semicolons, dollar-parens, spaces -- all blockers.
      for (const bad of ["a;rm -rf /", "$(whoami)", "`whoami`", "host | cat", "host with space", "host&"]) {
        await assert.rejects(
          () => handler({ target: bad }),
          /Invalid ping target/,
          `should reject ${JSON.stringify(bad)}`,
        );
      }
    });

    it("rejects empty / overly long targets", async () => {
      const tool = findToolByName(localCliTools, "tailscale_ping");
      const handler = tool.handler as (input: { target: string }) => Promise<unknown>;
      await assert.rejects(() => handler({ target: "" }), /Invalid ping target/);
      await assert.rejects(() => handler({ target: "a".repeat(254) }), /Invalid ping target/);
    });

    it("rejects malformed labels (leading/trailing hyphen, empty label, oversized label)", async () => {
      // Previous regex `[a-zA-Z0-9._-]+` accepted ".foo", "foo.", "foo..bar",
      // "-foo", "foo-" -- all malformed per RFC 1123. Stricter per-label
      // validation surfaces the user mistake at the schema layer instead
      // of waiting for `tailscale ping` to error out.
      const tool = findToolByName(localCliTools, "tailscale_ping");
      const handler = tool.handler as (input: { target: string }) => Promise<unknown>;
      const malformed = [
        "-foo", // label starts with hyphen
        "foo-", // label ends with hyphen
        ".foo", // leading dot -> empty first label
        "foo.", // trailing dot -> empty last label
        "foo..bar", // consecutive dots -> empty middle label
        ".", // just a dot
        `${"a".repeat(64)}.example`, // first label > 63 chars
        "_", // single-underscore label -- RFC 1123 single-char must be alphanumeric
        "_foo", // label starts with underscore
        "foo_", // label ends with underscore
        "_._", // both labels underscore-only
      ];
      for (const bad of malformed) {
        await assert.rejects(
          () => handler({ target: bad }),
          /Invalid ping target/,
          `should reject ${JSON.stringify(bad)}`,
        );
      }
    });

    it("accepts a single-character label and a 63-character label (boundary)", async () => {
      installFakeExec(() => "pong\n");
      const tool = findToolByName(localCliTools, "tailscale_ping");
      const handler = tool.handler as (input: { target: string }) => Promise<{ ok: boolean }>;
      // Single-char label: 'a' is a valid hostname.
      assert.equal((await handler({ target: "a" })).ok, true);
      // 63 chars is the per-label max; total length is well under 253.
      assert.equal((await handler({ target: "a".repeat(63) })).ok, true);
    });

    it("accepts underscores in the middle of a label", async () => {
      // MagicDNS occasionally uses underscores inside hostnames, so they must
      // be allowed in the middle of a label. The edge cases (a label that
      // starts or ends with `_`) are rejected in the malformed list above.
      installFakeExec(() => "pong\n");
      const tool = findToolByName(localCliTools, "tailscale_ping");
      const handler = tool.handler as (input: { target: string }) => Promise<{ ok: boolean }>;
      assert.equal((await handler({ target: "foo_bar" })).ok, true);
      assert.equal((await handler({ target: "a_b.example" })).ok, true);
    });
  });

  describe("tailscale_netcheck", () => {
    it("invokes `tailscale netcheck --format=json` and parses the result", async () => {
      installFakeExec(() => JSON.stringify({ UDP: true, IPv4: true, MappingVariesByDestIP: false }));
      const tool = findToolByName(localCliTools, "tailscale_netcheck");
      const handler = tool.handler as () => Promise<{ ok: boolean; data: { UDP: boolean } }>;
      const res = await handler();
      assert.deepEqual(lastArgs, ["netcheck", "--format=json"]);
      assert.equal(res.ok, true);
      assert.equal(res.data.UDP, true);
    });
  });

  describe("tailscale_local_version", () => {
    it("invokes `tailscale version` and returns the text verbatim as rawBody", async () => {
      installFakeExec(() => "1.74.1\n  tailscale commit: abc123\n  go version: go1.23\n");
      const tool = findToolByName(localCliTools, "tailscale_local_version");
      const handler = tool.handler as () => Promise<{ ok: boolean; rawBody: string }>;
      const res = await handler();
      assert.deepEqual(lastArgs, ["version"]);
      assert.equal(res.ok, true);
      assert.match(res.rawBody, /1\.74\.1/);
    });
  });
});

// Everything above injects a fake execFile, so the actual spawn boundary --
// argv handling, exit codes, stream buffering, and above all the error SHAPES
// Node really produces -- was never exercised. That gap was not theoretical:
// the maxBuffer fixture in this file asserted `killed: true` across two commits
// because no test forced it to agree with reality.
//
// The `tailscale` binary is not present on CI runners or most dev machines, so
// these drive the Node binary already running the suite via TAILSCALE_BINARY
// and `-e` scripts. runTailscaleCli does not care what the binary is; what is
// under test is how it handles the process boundary.
describe("Local CLI runner (real child process)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    // Explicitly drop any injected fake -- these must hit the real execFile.
    __setExecFileForTests(null);
    process.env.TAILSCALE_BINARY = process.execPath;
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it("returns stdout verbatim as rawBody on a clean exit", async () => {
    const res = await runTailscaleCli(["-e", "process.stdout.write('1.74.1\\n')"]);
    assert.equal(res.ok, true);
    assert.equal(res.rawBody, "1.74.1\n");
    assert.equal(res.exitCode, 0);
  });

  it("parses real JSON stdout", async () => {
    const res = await runTailscaleCli<{ BackendState: string }>(
      ["-e", "process.stdout.write(JSON.stringify({BackendState:'Running'}))"],
      { parseJson: true },
    );
    assert.equal(res.ok, true);
    assert.equal(res.data?.BackendState, "Running");
  });

  it("reports a JSON parse failure with the raw output attached", async () => {
    const res = await runTailscaleCli(["-e", "process.stdout.write('not json at all')"], { parseJson: true });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /Failed to parse JSON/);
    assert.equal(res.rawBody, "not json at all");
  });

  it("surfaces stderr and the real exit code on a non-zero exit", async () => {
    const res = await runTailscaleCli(["-e", "process.stderr.write('failed to connect\\n'); process.exit(7)"]);
    assert.equal(res.ok, false);
    assert.equal(res.error, "failed to connect");
    assert.equal(res.exitCode, 7, "the numeric exit code must survive the real spawn");
  });

  it("returns the install hint when the binary genuinely does not exist", async () => {
    process.env.TAILSCALE_BINARY = join(tmpdir(), "definitely-not-a-real-tailscale-binary");
    const res = await runTailscaleCli(["version"]);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /Could not find the 'tailscale' binary/);
    assert.equal(res.exitCode, undefined, "no exit code -- the process never ran");
  });

  it("kills and reports a real timeout", async () => {
    const res = await runTailscaleCli(["-e", "setTimeout(() => {}, 30000)"], { timeoutMs: 300 });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /timed out after 300ms/);
    assert.ok(!/output limit/.test(res.error ?? ""));
  });

  it("reports a real maxBuffer overflow with the output-size message", async () => {
    // ~12 MB against the 10 MB cap, through Node's actual overflow path rather
    // than a hand-built error. This is the test that would have caught the
    // wrong `killed: true` fixture.
    const res = await runTailscaleCli([
      "-e",
      "const c = 'x'.repeat(1024 * 1024); for (let i = 0; i < 12; i++) process.stdout.write(c);",
    ]);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /exceeded the 10 MB output limit/);
    assert.ok(!/timed out/.test(res.error ?? ""), `overflow must not read as a timeout, got: ${res.error}`);
  });
});

// The two subcommands below landed in tailscale 1.102.1. They are exercised
// through the injected-exec path (not a real child process) for the same reason
// the other handler tests are: the binary on a dev box or CI runner is usually
// older than that, so a real invocation would test the local install's version
// rather than this package's argv construction.
describe("Local CLI tools requiring tailscale >= 1.102.1", () => {
  const originalEnv = { ...process.env };
  let captured: CapturedCall | null = null;

  beforeEach(() => {
    captured = null;
  });

  afterEach(() => {
    __setExecFileForTests(null);
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  function installFakeExec(spy: ExecFileSpy): void {
    __setExecFileForTests(spy as unknown as Parameters<typeof __setExecFileForTests>[0]);
  }

  it("tailscale_local_whoami invokes `tailscale whoami` with no extra flags", async () => {
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, "you are someone\n", ""));
    });
    const tool = findToolByName(localCliTools, "tailscale_local_whoami");
    // handler is typed as the union of every local-cli handler signature; cast
    // to the no-arg variant at the call site (same pattern as the tests above).
    const handler = tool.handler as () => Promise<{ ok: boolean; rawBody?: string }>;
    const res = await handler();
    // No --json: the flag's availability is unverified across client versions,
    // and passing an unsupported flag would turn a working text response into a
    // hard failure.
    assert.deepEqual(captured?.args, ["whoami"]);
    assert.equal(res.ok, true);
    assert.equal(res.rawBody, "you are someone\n");
  });

  it("tailscale_local_service_list invokes `tailscale service list`", async () => {
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, "svc:foo\n", ""));
    });
    const tool = findToolByName(localCliTools, "tailscale_local_service_list");
    const handler = tool.handler as () => Promise<{ ok: boolean }>;
    const res = await handler();
    assert.deepEqual(captured?.args, ["service", "list"]);
    assert.equal(res.ok, true);
  });

  it("tailscale_local_whois invokes `tailscale whois --json <ip>` and rejects non-IPs", async () => {
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, JSON.stringify({ Node: { Name: "woods.tail.ts.net." } }), ""));
    });
    const tool = findToolByName(localCliTools, "tailscale_local_whois");
    const handler = tool.handler as (input: { ip: string }) => Promise<{ ok: boolean; data?: unknown }>;
    const res = await handler({ ip: "100.64.0.1" });
    assert.deepEqual(captured?.args, ["whois", "--json", "100.64.0.1"]);
    assert.equal(res.ok, true);
    await assert.rejects(() => handler({ ip: "not-an-ip" }), /Invalid IP address/);
    await assert.rejects(() => handler({ ip: "--flag" }), /Invalid IP address/);
  });

  it("tailscale_local_ip invokes `tailscale ip` with optional family and target", async () => {
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, "100.64.0.2\n", ""));
    });
    const tool = findToolByName(localCliTools, "tailscale_local_ip");
    const handler = tool.handler as (input: { target?: string; family?: "4" | "6" }) => Promise<{
      ok: boolean;
      rawBody?: string;
    }>;
    await handler({});
    assert.deepEqual(captured?.args, ["ip"]);
    await handler({ family: "4" });
    assert.deepEqual(captured?.args, ["ip", "-4"]);
    await handler({ family: "6", target: "my-laptop" });
    assert.deepEqual(captured?.args, ["ip", "-6", "my-laptop"]);
    await handler({ target: "svc:web" });
    assert.deepEqual(captured?.args, ["ip", "svc:web"], "a svc: service name is a documented ip target");
    await assert.rejects(() => handler({ target: "a;rm -rf /" }), /Invalid target/);
    await assert.rejects(() => handler({ target: "svc:" }), /Invalid target/);
    await assert.rejects(() => handler({ target: "svc:-x" }), /Invalid target/);
  });

  it("tailscale_dns_query's schema does not offer record types the CLI rejects", async () => {
    // CAA and ANY are refused by `tailscale dns query` ("unknown DNS message
    // type"), so the advertised JSON Schema enum must not list them.
    const { z } = await import("zod");
    const tool = findToolByName(localCliTools, "tailscale_dns_query");
    const schema = tool.inputSchema as {
      shape: Record<string, unknown>;
      safeParse: (v: unknown) => { success: boolean };
    };
    const js = z.toJSONSchema(z.object(schema.shape as never), { io: "input", unrepresentable: "any" }) as {
      properties: { type?: { enum?: string[] } };
    };
    const offered = js.properties.type?.enum ?? [];
    assert.ok(offered.length > 0, "type must still advertise its enum");
    assert.ok(!offered.includes("CAA"), "CAA is rejected by the CLI");
    assert.ok(!offered.includes("ANY"), "ANY is rejected by the CLI");
    assert.ok(offered.includes("AAAA"));
    assert.equal(schema.safeParse({ name: "example.com", type: "AAAA" }).success, true);
  });

  it("tailscale_dns_status invokes `tailscale dns status --json`", async () => {
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, JSON.stringify({ TailscaleDNS: true }), ""));
    });
    const tool = findToolByName(localCliTools, "tailscale_dns_status");
    const res = await (tool.handler as () => Promise<{ ok: boolean }>)();
    assert.deepEqual(captured?.args, ["dns", "status", "--json"]);
    assert.equal(res.ok, true);
  });

  it("tailscale_dns_query invokes `tailscale dns query --json <name> [type]` and rejects bad names", async () => {
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, JSON.stringify({ Name: "example.com" }), ""));
    });
    const tool = findToolByName(localCliTools, "tailscale_dns_query");
    const handler = tool.handler as (input: { name: string; type?: string }) => Promise<{ ok: boolean }>;
    await handler({ name: "example.com" });
    assert.deepEqual(captured?.args, ["dns", "query", "--json", "example.com"]);
    await handler({ name: "example.com", type: "AAAA" });
    assert.deepEqual(captured?.args, ["dns", "query", "--json", "example.com", "AAAA"]);
    await assert.rejects(() => handler({ name: "a;rm -rf /" }), /Invalid DNS name/);
  });

  it("tailscale_lock_status invokes `tailscale lock status --json`", async () => {
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, JSON.stringify({ Enabled: false }), ""));
    });
    const tool = findToolByName(localCliTools, "tailscale_lock_status");
    const res = await (tool.handler as () => Promise<{ ok: boolean }>)();
    assert.deepEqual(captured?.args, ["lock", "status", "--json"]);
    assert.equal(res.ok, true);
  });

  it("tailscale_lock_log invokes `tailscale lock log --json` with optional --limit", async () => {
    installFakeExec((file, args, options, cb) => {
      captured = { file, args, options };
      setImmediate(() => cb(null, JSON.stringify([]), ""));
    });
    const tool = findToolByName(localCliTools, "tailscale_lock_log");
    const handler = tool.handler as (input: { limit?: number }) => Promise<{ ok: boolean }>;
    await handler({});
    assert.deepEqual(captured?.args, ["lock", "log", "--json"]);
    await handler({ limit: 10 });
    assert.deepEqual(captured?.args, ["lock", "log", "--json", "--limit", "10"]);
  });

  it("tailscale_lock_log rejects limit values outside 1-500", async () => {
    const tool = findToolByName(localCliTools, "tailscale_lock_log");
    const schema = tool.inputSchema as { safeParse: (v: unknown) => { success: boolean } };
    for (const bad of [0, -1, 501, 1.5]) {
      assert.equal(schema.safeParse({ limit: bad }).success, false, `limit=${bad} must be rejected`);
    }
    assert.equal(schema.safeParse({ limit: 1 }).success, true);
    assert.equal(schema.safeParse({ limit: 500 }).success, true);
    assert.equal(schema.safeParse({}).success, true);
  });

  it("surfaces an older client's `unknown subcommand` error verbatim", async () => {
    // The failure an operator on <1.102.1 actually hits. It must reach the agent
    // unmangled so "your client is too old" is distinguishable from "the command
    // ran and failed" -- that is why there is no client-version pre-check in the
    // tool itself.
    installFakeExec((_file, _args, _options, cb) => {
      const err = Object.assign(new Error("Command failed"), { code: 1 });
      setImmediate(() => cb(err, "", "tailscale: unknown subcommand: whoami"));
    });
    const tool = findToolByName(localCliTools, "tailscale_local_whoami");
    const handler = tool.handler as () => Promise<{ ok: boolean; error?: string; exitCode?: number }>;
    const res = await handler();
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /unknown subcommand: whoami/);
    assert.equal(res.exitCode, 1);
  });

  it("every local CLI tool runs on the default 30s timeout budget", async () => {
    // Every handler in the loop below is invoked with only its required input
    // (tailscale_ping gets no count), so each one runs on local-cli-runner.ts's
    // DEFAULT_TIMEOUT_MS. Every other timeout test in this file names its own
    // value, which left the default's VALUE unpinned: a 30_000 -> 3_000 typo, or
    // a new handler that supplies its own tight budget, would ship green and
    // surface only in production, as `tailscale netcheck --format=json` timing
    // out. That command probes DERP regions serially and is the slowest of the
    // set, so the default is sized for it rather than for status. (Its
    // multi-second envelope is Tailscale's documented behavior, not a figure
    // measured in this repo.) tailscale_ping is the one handler that passes its
    // own options.timeoutMs when count is provided; that count-scaled budget is
    // pinned separately in the tailscale_ping block above.
    const optionsSeen: Array<{ timeout?: number }> = [];
    installFakeExec((_file, _args, options, cb) => {
      optionsSeen.push(options);
      setImmediate(() => cb(null, "{}", ""));
    });

    // Each handler is handed only what its inputSchema requires: ping, whois
    // and dns_query need a target/name, and the rest accept {} (status takes
    // optional peers/activeOnly it does not need here).
    const requiredInput: Record<string, Record<string, unknown>> = {
      tailscale_ping: { target: "100.64.0.1" },
      tailscale_local_whois: { ip: "100.64.0.1" },
      tailscale_dns_query: { name: "example.com" },
    };

    for (const tool of localCliTools) {
      const input: Record<string, unknown> = requiredInput[tool.name] ?? {};
      const handler = tool.handler as (input: Record<string, unknown>) => Promise<{ ok: boolean }>;
      await handler(input);
    }

    assert.equal(
      optionsSeen.length,
      localCliTools.length,
      "every tool must reach execFile -- one that short-circuits leaves its budget unasserted",
    );
    for (const [i, tool] of localCliTools.entries()) {
      const timeout = optionsSeen[i]?.timeout;
      // Exact pin only: any value that satisfies `>= 15_000` here also has to
      // satisfy the equality below, so a separate floor assertion could never
      // fail on its own -- a 30s -> 45s widening already fails this check, and a
      // typo fails it harder.
      assert.equal(timeout, 30_000, `${tool.name} must run on DEFAULT_TIMEOUT_MS`);
    }
  });
});

describe("local CLI: an unexecutable TAILSCALE_BINARY", () => {
  afterEach(() => {
    __setExecFileForTests(null);
  });

  it("names the directory / execute-permission cause on EACCES", async () => {
    const saved = process.env.TAILSCALE_BINARY;
    process.env.TAILSCALE_BINARY = "/opt/tailscale";
    try {
      const fake = (
        _file: string,
        _args: readonly string[],
        _options: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        const err = Object.assign(new Error("spawn /opt/tailscale EACCES"), { code: "EACCES" });
        setImmediate(() => cb(err, "", ""));
      };
      __setExecFileForTests(fake as unknown as Parameters<typeof __setExecFileForTests>[0]);
      const res = await runTailscaleCli(["status"]);
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /\/opt\/tailscale/);
      assert.match(res.error ?? "", /not a directory/);
      assert.match(res.error ?? "", /TAILSCALE_BINARY/);
    } finally {
      if (saved === undefined) delete process.env.TAILSCALE_BINARY;
      else process.env.TAILSCALE_BINARY = saved;
    }
  });

  it("tells a Windows user the value must name tailscale.exe, not its folder", () => {
    const message = __localCliInternals.describeMissingBinary("C:/Program Files/Tailscale", true, "win32", false);
    assert.match(message, /not the folder/);
  });
});
