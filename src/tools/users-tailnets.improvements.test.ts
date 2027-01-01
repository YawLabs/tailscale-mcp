import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { __resetOAuthTokenCacheForTests } from "../api.js";
import { findTool, installToolTestHarness, mockFetchResponse } from "../tool-test-harness.js";
import { tailnetsTools } from "./tailnets.js";
import { userTools } from "./users.js";

// dryRun on the irreversible user and tailnet deletes. A dry run must run the
// same local validation the real call runs (schema id checks, the confirm
// guard) and then send NOTHING.

type Envelope = {
  ok: boolean;
  status?: number;
  data?: { dryRun?: boolean; tool?: string; userId?: string; action?: string; tailnetId?: string; confirmed?: boolean };
};

type Captured = { method: string; url: string };

/** Stub fetch that records every request and answers 200 `{}`. */
function recordFetch(): Captured[] {
  const requests: Captured[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      method: init?.method ?? "GET",
      url: typeof input === "string" ? input : input.toString(),
    });
    return mockFetchResponse(200, {});
  };
  return requests;
}

describe("tailscale_delete_user dryRun", () => {
  installToolTestHarness();

  it("returns a dry-run envelope and sends no DELETE", async () => {
    const requests = recordFetch();
    const handler = findTool(userTools, "tailscale_delete_user").handler as (i: unknown) => Promise<Envelope>;
    const res = await handler({ userId: "u-123", dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(requests.length, 0, "a dry run must not reach the wire");
    assert.equal(res.data?.dryRun, true);
    assert.equal(res.data?.tool, "tailscale_delete_user");
    assert.equal(res.data?.userId, "u-123");
    assert.equal(res.data?.action, "delete");
  });

  it("still POSTs the delete when dryRun is omitted or false", async () => {
    const requests = recordFetch();
    const handler = findTool(userTools, "tailscale_delete_user").handler as (i: unknown) => Promise<Envelope>;
    await handler({ userId: "u-123" });
    await handler({ userId: "u-123", dryRun: false });
    assert.deepEqual(
      requests.map((r) => r.method),
      ["POST", "POST"],
    );
    assert.ok(requests[0]?.url.endsWith("/users/u-123/delete"), `got ${requests[0]?.url}`);
  });

  it("rejects a blank userId at the schema even with dryRun set", () => {
    const schema = findTool(userTools, "tailscale_delete_user").inputSchema;
    assert.equal(schema.safeParse({ userId: "   ", dryRun: true }).success, false);
    assert.equal(schema.safeParse({ userId: "u-123", dryRun: true }).success, true);
  });

  it("refuses an unresolvable userId (..) on dryRun exactly like the real call", async () => {
    const requests = recordFetch();
    const handler = findTool(userTools, "tailscale_delete_user").handler as (i: unknown) => Promise<Envelope>;
    await assert.rejects(() => handler({ userId: "..", dryRun: true }), { message: /Invalid identifier "\.\."/ });
    assert.equal(requests.length, 0);
  });
});

describe("tailscale_suspend_user dryRun", () => {
  installToolTestHarness();

  it("returns a dry-run envelope and sends no request", async () => {
    const requests = recordFetch();
    const handler = findTool(userTools, "tailscale_suspend_user").handler as (i: unknown) => Promise<Envelope>;
    const res = await handler({ userId: "u-123", dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(requests.length, 0);
    assert.equal(res.data?.dryRun, true);
    assert.equal(res.data?.tool, "tailscale_suspend_user");
    assert.equal(res.data?.userId, "u-123");
    assert.equal(res.data?.action, "suspend");
  });

  it("refuses an unresolvable userId (..) on dryRun exactly like the real call", async () => {
    const requests = recordFetch();
    const handler = findTool(userTools, "tailscale_suspend_user").handler as (i: unknown) => Promise<Envelope>;
    await assert.rejects(() => handler({ userId: "..", dryRun: true }), { message: /Invalid identifier "\.\."/ });
    assert.equal(requests.length, 0);
  });

  it("still POSTs the suspend when dryRun is omitted", async () => {
    const requests = recordFetch();
    const handler = findTool(userTools, "tailscale_suspend_user").handler as (i: unknown) => Promise<Envelope>;
    await handler({ userId: "u-123" });
    assert.deepEqual(
      requests.map((r) => r.method),
      ["POST"],
    );
    assert.ok(requests[0]?.url.endsWith("/users/u-123/suspend"), `got ${requests[0]?.url}`);
  });
});

describe("tailscale_delete_tailnet dryRun", () => {
  // Same harness as src/tools/tailnets.test.ts: API-key auth on test.ts.net with
  // OAuth env cleared. The OAuth cases below mint a token, so the token cache is
  // reset after each test.
  installToolTestHarness();

  afterEach(() => {
    __resetOAuthTokenCacheForTests();
  });

  const deleteTailnet = () =>
    findTool(tailnetsTools, "tailscale_delete_tailnet").handler as (i: unknown) => Promise<Envelope>;

  it("returns a dry-run envelope for the configured tailnet and sends no DELETE", async () => {
    const requests = recordFetch();
    const res = await deleteTailnet()({ confirmTailnet: "test.ts.net", dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(requests.length, 0, "a dry run must not reach the wire");
    assert.equal(res.data?.dryRun, true);
    assert.equal(res.data?.tool, "tailscale_delete_tailnet");
    assert.equal(res.data?.tailnetId, "test.ts.net");
    assert.equal(res.data?.confirmed, true);
  });

  it("reports the explicit target, not the configured tailnet", async () => {
    const requests = recordFetch();
    const res = await deleteTailnet()({ tailnet: "other-tailnet", confirmTailnet: "other-tailnet", dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(requests.length, 0);
    assert.equal(res.data?.tailnetId, "other-tailnet");
  });

  it("still refuses a mismatched confirmTailnet when dryRun is set", async () => {
    const requests = recordFetch();
    await assert.rejects(() => deleteTailnet()({ confirmTailnet: "wrong.ts.net", dryRun: true }), {
      message: /does not match the configured tailnet/,
    });
    assert.equal(requests.length, 0);
  });

  it("still refuses a mismatched confirmTailnet on the explicit-target path with dryRun", async () => {
    const requests = recordFetch();
    await assert.rejects(
      () => deleteTailnet()({ tailnet: "other-tailnet", confirmTailnet: "test.ts.net", dryRun: true }),
      { message: /does not match the tailnet you named "other-tailnet"/ },
    );
    assert.equal(requests.length, 0);
  });

  it("still refuses the '-' self-reference with dryRun", async () => {
    delete process.env.TAILSCALE_TAILNET;
    const requests = recordFetch();
    await assert.rejects(() => deleteTailnet()({ confirmTailnet: "-", dryRun: true }), {
      message: /nothing specific to confirm against/,
    });
    assert.equal(requests.length, 0);
  });

  it("resolves the OAuth tailnet under OAuth auth and sends no DELETE", async () => {
    // OAuth credentials, not the fixture's API key: api.ts reads
    // TAILSCALE_OAUTH_TAILNET only on the OAuth path. The token request is
    // allowed through because it is auth, not the delete.
    delete process.env.TAILSCALE_API_KEY;
    process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
    process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
    process.env.TAILSCALE_OAUTH_TAILNET = "api-only-1";
    __resetOAuthTokenCacheForTests();
    const requests: Captured[] = [];
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      requests.push({ method, url });
      if (url.includes("/oauth/token")) return mockFetchResponse(200, { access_token: "tok", expires_in: 3600 });
      return mockFetchResponse(200, {});
    };
    const res = await deleteTailnet()({ confirmTailnet: "api-only-1", dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(res.data?.tailnetId, "api-only-1");
    assert.deepEqual(
      requests.filter((r) => r.method === "DELETE"),
      [],
      "a dry run must send no DELETE",
    );
  });

  it("refuses an unresolvable tailnet target (..) on dryRun exactly like the real call", async () => {
    const requests = recordFetch();
    await assert.rejects(() => deleteTailnet()({ tailnet: "..", confirmTailnet: "..", dryRun: true }), {
      message: /Invalid identifier "\.\."/,
    });
    assert.equal(requests.length, 0);
  });

  it("accepts dryRun as an optional boolean at the schema", () => {
    const schema = findTool(tailnetsTools, "tailscale_delete_tailnet").inputSchema;
    assert.equal(schema.safeParse({ confirmTailnet: "test.ts.net", dryRun: true }).success, true);
    assert.equal(schema.safeParse({ confirmTailnet: "test.ts.net", dryRun: "yes" }).success, false);
  });
});
