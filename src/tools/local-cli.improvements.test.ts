import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { __setExecFileForTests } from "../local-cli-runner.js";
import { localCliTools } from "./local-cli.js";

/**
 * tailscale_local_serve_status and tailscale_local_funnel_status -- the two
 * read-only Serve/Funnel status tools. Both wrap a `status --json` subcommand
 * whose success contract includes the empty object `{}` (probed against client
 * 1.104.6 on a node with nothing configured: exit 0, stdout `{}`), so the tests
 * assert BOTH the exact argv sent and that `{}` is reported as a success rather
 * than a "no configuration" failure.
 *
 * Same mocking approach as src/local-cli.test.ts: swap execFile through
 * __setExecFileForTests so no real tailscale binary is needed.
 */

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

describe("Local CLI serve/funnel status tools", () => {
  let captured: CapturedCall | null = null;

  beforeEach(() => {
    captured = null;
  });

  afterEach(() => {
    __setExecFileForTests(null);
  });

  function installFakeExec(spy: ExecFileSpy): void {
    __setExecFileForTests(spy as unknown as Parameters<typeof __setExecFileForTests>[0]);
  }

  describe("tailscale_local_serve_status", () => {
    type StatusHandler = () => Promise<{
      ok: boolean;
      data?: Record<string, unknown>;
      error?: string;
      exitCode?: number;
    }>;
    const serveStatus = (): StatusHandler =>
      findToolByName(localCliTools, "tailscale_local_serve_status").handler as StatusHandler;

    it("invokes `tailscale serve status --json` exactly", async () => {
      installFakeExec((file, args, options, cb) => {
        captured = { file, args, options };
        setImmediate(() => cb(null, JSON.stringify({ TCP: { "443": { HTTPS: true } } }), ""));
      });
      const res = await serveStatus()();
      assert.deepEqual(captured?.args, ["serve", "status", "--json"]);
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, { TCP: { "443": { HTTPS: true } } });
    });

    it("treats an empty object as a valid success, not a failure", async () => {
      // Measured on client 1.104.6 with nothing served: exit 0, stdout `{}`.
      // The runner's parseJson branch must surface that as ok:true, data:{}.
      installFakeExec((_file, _args, _options, cb) => {
        setImmediate(() => cb(null, "{}\n", ""));
      });
      const res = await serveStatus()();
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, {});
      assert.equal(res.exitCode, 0);
    });

    it("surfaces a non-zero exit verbatim instead of a parse error", async () => {
      installFakeExec((_file, _args, _options, cb) => {
        const err = Object.assign(new Error("Command failed"), { code: 1 });
        setImmediate(() => cb(err, "", "tailscale: unknown subcommand: serve\n"));
      });
      const res = await serveStatus()();
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /unknown subcommand: serve/);
      assert.equal(res.exitCode, 1);
    });

    it("requires no input and sends nothing extra for `{}`", async () => {
      installFakeExec((_file, args, _options, cb) => {
        captured = { file: "", args, options: {} };
        setImmediate(() => cb(null, "{}", ""));
      });
      const tool = findToolByName(localCliTools, "tailscale_local_serve_status");
      assert.equal(tool.inputSchema.safeParse({}).success, true);
      assert.deepEqual(Object.keys(tool.inputSchema.shape), [], "the input schema must have no fields");
      await serveStatus()();
      assert.deepEqual(captured?.args, ["serve", "status", "--json"]);
    });
  });

  describe("tailscale_local_funnel_status", () => {
    type StatusHandler = () => Promise<{
      ok: boolean;
      data?: Record<string, unknown>;
      error?: string;
      exitCode?: number;
    }>;
    const funnelStatus = (): StatusHandler =>
      findToolByName(localCliTools, "tailscale_local_funnel_status").handler as StatusHandler;

    it("invokes `tailscale funnel status --json` exactly", async () => {
      installFakeExec((file, args, options, cb) => {
        captured = { file, args, options };
        setImmediate(() => cb(null, JSON.stringify({ Web: { "node.ts.net:443": { Handlers: {} } } }), ""));
      });
      const res = await funnelStatus()();
      assert.deepEqual(captured?.args, ["funnel", "status", "--json"]);
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, { Web: { "node.ts.net:443": { Handlers: {} } } });
    });

    it("treats an empty object as a valid success", async () => {
      // `tailscale funnel status --json` on 1.104.6 with nothing funneled:
      // exit 0, stdout `{}` (the --json flag is documented by
      // `tailscale funnel status --help` and mirrors serve status --json).
      installFakeExec((_file, _args, _options, cb) => {
        setImmediate(() => cb(null, "{}\n", ""));
      });
      const res = await funnelStatus()();
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, {});
    });

    it("rejects a malformed JSON response via the runner's parse-error envelope", async () => {
      installFakeExec((_file, _args, _options, cb) => {
        setImmediate(() => cb(null, "no funnel configured", ""));
      });
      const res = await funnelStatus()();
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /Failed to parse JSON/);
    });

    it("requires no input and sends no flags beyond --json", async () => {
      installFakeExec((_file, args, _options, cb) => {
        captured = { file: "", args, options: {} };
        setImmediate(() => cb(null, "{}", ""));
      });
      const tool = findToolByName(localCliTools, "tailscale_local_funnel_status");
      assert.equal(tool.inputSchema.safeParse({}).success, true);
      assert.deepEqual(Object.keys(tool.inputSchema.shape), [], "the input schema must have no fields");
      await funnelStatus()();
      assert.deepEqual(captured?.args, ["funnel", "status", "--json"]);
    });
  });

  it("both new tools are read-only, non-destructive, idempotent, open-world, with unique titles", () => {
    const names = ["tailscale_local_serve_status", "tailscale_local_funnel_status"];
    const titles = new Set(localCliTools.map((t) => t.annotations.title));
    assert.equal(titles.size, localCliTools.length, "titles must be unique across the local-cli module");
    for (const name of names) {
      const tool = findToolByName(localCliTools, name);
      assert.equal(tool.annotations.readOnlyHint, true, `${name} must be read-only`);
      assert.equal(tool.annotations.destructiveHint, false, `${name} must not be destructive`);
      assert.equal(tool.annotations.idempotentHint, true, `${name} must be idempotent`);
      assert.equal(tool.annotations.openWorldHint, true, `${name} must be open-world`);
      assert.ok(tool.annotations.title.length > 0, `${name} must have a title`);
    }
  });

  it("does not expose any mutating serve/funnel subcommand", () => {
    // Defense against a future refactor adding e.g. tailscale_local_serve_reset:
    // every local-cli tool whose name mentions serve or funnel must be status-only.
    const serveOrFunnel = localCliTools.filter((t) => /serve|funnel/.test(t.name));
    assert.equal(
      serveOrFunnel.length,
      2,
      `expected exactly the two status tools, got: ${serveOrFunnel.map((t) => t.name).join(", ")}`,
    );
    for (const tool of serveOrFunnel) {
      assert.match(tool.name, /_status$/, `${tool.name} is not a status tool`);
    }
  });
});
