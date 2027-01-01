import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findTool, installToolTestHarness, mockFetchResponse } from "../tool-test-harness.js";
import { keyTools } from "./keys.js";

// Improvements in src/tools/keys.ts: tailscale_update_oauth_app (read-merge then
// PUT), client-side filters on tailscale_list_keys, and dryRun on the two
// delete tools.
//
// Handlers are called directly through findTool (the same seam handlers.test.ts
// uses); installToolTestHarness supplies the API-key env and a default 599
// fetch stub so an unstubbed call can never reach the real API.

const listKeys = () => findTool(keyTools, "tailscale_list_keys");
const updateOauthApp = () => findTool(keyTools, "tailscale_update_oauth_app");
const deleteKey = () => findTool(keyTools, "tailscale_delete_key");
const deleteOauthApp = () => findTool(keyTools, "tailscale_delete_oauth_app");

type Captured = { method: string; url: string; body?: string };

/** Install a fetch stub answering every request with `respond` and recording it. */
function stubFetch(respond: (method: string, url: string) => Response): Captured[] {
  const requests: Captured[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    requests.push({ method, url, body: init?.body === undefined ? undefined : String(init.body) });
    return respond(method, url);
  };
  return requests;
}

describe("key tools improvements", () => {
  installToolTestHarness();

  describe("tailscale_update_oauth_app annotations", () => {
    it("is a destructive, idempotent write titled 'Update OAuth app'", () => {
      const tool = updateOauthApp();
      assert.equal(tool.annotations.readOnlyHint, false);
      assert.equal(tool.annotations.destructiveHint, true);
      assert.equal(tool.annotations.idempotentHint, true);
      assert.equal(tool.annotations.openWorldHint, true);
    });

    it("announces the title 'Update OAuth app'", () => {
      const raw = keyTools.find((t) => t.name === "tailscale_update_oauth_app");
      assert.ok(raw, "tool must exist");
      assert.equal(raw.annotations.title, "Update OAuth app");
    });
  });

  describe("tailscale_update_oauth_app validation", () => {
    it("rejects a blank appId at the schema and trims a padded one", () => {
      const schema = updateOauthApp().inputSchema;
      for (const blank of ["", "   "]) {
        assert.equal(schema.safeParse({ appId: blank, name: "x" }).success, false);
      }
      const parsed = schema.safeParse({ appId: "  app-1  ", name: "x" });
      assert.equal(parsed.success, true);
      assert.equal(parsed.data?.appId, "app-1");
    });

    it("rejects a non-URL redirect URI and an empty list at the schema", () => {
      const schema = updateOauthApp().inputSchema;
      assert.equal(schema.safeParse({ appId: "app-1", redirectUris: ["not-a-url"] }).success, false);
      assert.equal(schema.safeParse({ appId: "app-1", redirectUris: [] }).success, false);
      assert.equal(schema.safeParse({ appId: "app-1", redirectUris: ["https://example.com/cb"] }).success, true);
    });

    it("throws 'No fields to update' naming the fields, and sends nothing", async () => {
      const requests = stubFetch(() => mockFetchResponse(200, {}));
      const handler = updateOauthApp().handler as (i: unknown) => Promise<unknown>;
      await assert.rejects(() => handler({ appId: "app-1" }), {
        message: /No fields to update.*name, description, redirectUris, scopes, allowedNodeAttributes/,
      });
      assert.equal(requests.length, 0, "no request may be sent when no fields are supplied");
    });
  });

  describe("tailscale_update_oauth_app read-merge-PUT", () => {
    it("GETs the app then PUTs the merged body, reading redirects from the response's redirectURIs spelling", async () => {
      const requests = stubFetch((method) => {
        if (method === "GET") {
          return mockFetchResponse(200, {
            id: "app-1",
            name: "Old App",
            description: "old desc",
            redirectURIs: ["https://old.example.com/cb"],
            scopes: ["auth_keys:create:once"],
            allowedNodeAttributes: ["custom:team"],
          });
        }
        return mockFetchResponse(200, { id: "app-1" });
      });
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean }>;
      const res = await handler({ appId: "app-1", name: "New App" });
      assert.ok(res.ok, `expected ok, got: ${JSON.stringify(res)}`);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET", "PUT"],
        "update must read the current app before writing",
      );
      assert.ok(requests[0]?.url.includes("/tailnet/test.ts.net/oauth-apps/app-1"), `got ${requests[0]?.url}`);
      assert.ok(requests[1]?.url.includes("/tailnet/test.ts.net/oauth-apps/app-1"), `got ${requests[1]?.url}`);
      const body = JSON.parse(requests[1]?.body ?? "{}");
      assert.equal(body.name, "New App", "the caller's name wins");
      assert.equal(body.description, "old desc", "description is carried forward");
      assert.deepEqual(body.scopes, ["auth_keys:create:once"], "scopes are carried forward");
      assert.deepEqual(body.allowedNodeAttributes, ["custom:team"], "allowedNodeAttributes is carried forward");
      assert.deepEqual(
        body.redirectUris,
        ["https://old.example.com/cb"],
        "the response's redirectURIs is read and sent back as redirectUris",
      );
      assert.ok(!("redirectURIs" in body), "the request must use the redirectUris spelling, as create does");
    });

    it("also reads the current redirects from the request-side redirectUris spelling when present", async () => {
      const requests = stubFetch((method) => {
        if (method === "GET") {
          return mockFetchResponse(200, { redirectUris: ["https://alt.example.com/cb"], scopes: ["x"] });
        }
        return mockFetchResponse(200, {});
      });
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean }>;
      await handler({ appId: "app-1", scopes: ["auth_keys:create:once"] });
      const body = JSON.parse(requests[1]?.body ?? "{}");
      assert.deepEqual(body.redirectUris, ["https://alt.example.com/cb"]);
    });

    it("lets the caller's redirectUris override the current value", async () => {
      const requests = stubFetch((method) => {
        if (method === "GET") return mockFetchResponse(200, { redirectURIs: ["https://old.example.com/cb"] });
        return mockFetchResponse(200, {});
      });
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean }>;
      await handler({ appId: "app-1", redirectUris: ["https://new.example.com/cb"] });
      const body = JSON.parse(requests[1]?.body ?? "{}");
      assert.deepEqual(body.redirectUris, ["https://new.example.com/cb"]);
    });

    it("percent-encodes the appId in both the GET and the PUT", async () => {
      const requests = stubFetch((method) =>
        method === "GET"
          ? mockFetchResponse(200, { redirectURIs: ["https://old.example.com/cb"], scopes: ["x"] })
          : mockFetchResponse(200, {}),
      );
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean }>;
      await handler({ appId: "app:1", name: "x" });
      assert.ok(requests[0]?.url.includes("/oauth-apps/app%3A1"), `got ${requests[0]?.url}`);
      assert.ok(requests[1]?.url.includes("/oauth-apps/app%3A1"), `got ${requests[1]?.url}`);
    });

    it("returns the GET's failure envelope with a no-update-sent note and no PUT", async () => {
      const requests = stubFetch(() => mockFetchResponse(404, { message: "app not found" }));
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean; error?: string }>;
      const res = await handler({ appId: "app-missing", name: "x" });
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /Could not read OAuth app app-missing.*No update was sent/);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
        "a failed read must not be followed by a PUT",
      );
    });

    it("fails closed and sends no PUT when the GET is an empty 200 body", async () => {
      // apiRequest returns ok:true with no `data` for an empty 2xx body.
      const requests = stubFetch((method) =>
        method === "GET" ? mockFetchResponse(200, "") : mockFetchResponse(200, {}),
      );
      const handler = updateOauthApp().handler as (
        i: unknown,
      ) => Promise<{ ok: boolean; status?: number; error?: string }>;
      const res = await handler({ appId: "app-1", name: "x" });
      assert.equal(res.ok, false);
      assert.equal(res.status, 200);
      assert.match(
        res.error ?? "",
        /could not read OAuth app app-1 to merge against.*no redirect URIs or scopes present.*no update was sent/,
      );
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
        "an unusable read must not be followed by a sparse PUT",
      );
    });

    it("fails closed when the GET is a 200 object with no redirect URIs and no scopes", async () => {
      const requests = stubFetch((method) =>
        method === "GET" ? mockFetchResponse(200, { id: "app-1", name: "Some App" }) : mockFetchResponse(200, {}),
      );
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean; error?: string }>;
      const res = await handler({ appId: "app-1", name: "x" });
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /could not read OAuth app app-1 to merge against/);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
      );
    });

    it("fails closed when the GET is a 200 non-object body (array)", async () => {
      const requests = stubFetch((method) =>
        method === "GET"
          ? mockFetchResponse(200, JSON.stringify([{ redirectURIs: ["https://a.example/cb"] }]))
          : mockFetchResponse(200, {}),
      );
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean; error?: string }>;
      const res = await handler({ appId: "app-1", name: "x" });
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /could not read OAuth app app-1 to merge against/);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
      );
    });

    it("fails closed when the GET returns redirectURIs: null (present but not a list) and sends no PUT", async () => {
      // `redirectURIs: null` is a key that EXISTS, so the old `=== undefined`
      // check let it through: `null ?? undefined` became undefined and a sparse
      // PUT went out, clearing every field the caller omitted.
      const requests = stubFetch((method) =>
        method === "GET" ? mockFetchResponse(200, { id: "app-1", redirectURIs: null }) : mockFetchResponse(200, {}),
      );
      const handler = updateOauthApp().handler as (
        i: unknown,
      ) => Promise<{ ok: boolean; status?: number; error?: string }>;
      const res = await handler({ appId: "app-1", name: "x" });
      assert.equal(res.ok, false);
      assert.equal(res.status, 200);
      assert.match(res.error ?? "", /could not read OAuth app app-1 to merge against/);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
        "a null redirectURIs list is not a baseline to merge against",
      );
    });

    it("fails closed when every redirect list and scopes are present-but-null", async () => {
      const requests = stubFetch((method) =>
        method === "GET"
          ? mockFetchResponse(200, { redirectURIs: null, redirectUris: null, scopes: null })
          : mockFetchResponse(200, {}),
      );
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean; error?: string }>;
      const res = await handler({ appId: "app-1", name: "x" });
      assert.equal(res.ok, false);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
      );
    });

    it("accepts the GET when only scopes is an array (redirectURIs absent)", async () => {
      const requests = stubFetch((method) =>
        method === "GET"
          ? mockFetchResponse(200, { name: "App", scopes: ["auth_keys:create:once"] })
          : mockFetchResponse(200, {}),
      );
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean }>;
      const res = await handler({ appId: "app-1", name: "Renamed" });
      assert.ok(res.ok, `expected ok, got: ${JSON.stringify(res)}`);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET", "PUT"],
      );
      assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), {
        name: "Renamed",
        scopes: ["auth_keys:create:once"],
      });
    });

    it("sends the caller's description, scopes and allowedNodeAttributes in the PUT body", async () => {
      const requests = stubFetch((method) =>
        method === "GET"
          ? mockFetchResponse(200, {
              id: "app-1",
              name: "Old App",
              description: "old desc",
              redirectURIs: ["https://old.example.com/cb"],
              scopes: ["auth_keys:create:once"],
              allowedNodeAttributes: ["custom:team"],
            })
          : mockFetchResponse(200, {}),
      );
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean }>;
      const res = await handler({
        appId: "app-1",
        description: "new desc",
        scopes: ["auth_keys:create:once", "dns:read"],
        allowedNodeAttributes: ["custom:team", "custom:env"],
      });
      assert.ok(res.ok);
      const body = JSON.parse(requests[1]?.body ?? "{}");
      assert.equal(body.description, "new desc");
      assert.deepEqual(body.scopes, ["auth_keys:create:once", "dns:read"]);
      assert.deepEqual(body.allowedNodeAttributes, ["custom:team", "custom:env"]);
      assert.equal(body.name, "Old App", "an omitted name is still carried forward");
      assert.deepEqual(body.redirectUris, ["https://old.example.com/cb"]);
    });

    it("does not copy non-allowlisted GET fields (id, clientSecret, keyType) into the PUT body", async () => {
      const requests = stubFetch((method) =>
        method === "GET"
          ? mockFetchResponse(200, {
              id: "app-1",
              clientId: "client-abc",
              clientSecret: "tskey-secret-do-not-echo",
              keyType: "client",
              createdAt: "2026-01-01T00:00:00Z",
              redirectURIs: ["https://old.example.com/cb"],
              scopes: ["auth_keys:create:once"],
            })
          : mockFetchResponse(200, {}),
      );
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean }>;
      await handler({ appId: "app-1", name: "Renamed" });
      const body = JSON.parse(requests[1]?.body ?? "{}");
      assert.deepEqual(Object.keys(body).sort(), ["name", "redirectUris", "scopes"]);
      for (const leaked of ["id", "clientId", "clientSecret", "keyType", "createdAt"]) {
        assert.ok(!(leaked in body), `${leaked} must not be copied into the PUT body`);
      }
      assert.ok(!(requests[1]?.body ?? "").includes("tskey-secret-do-not-echo"), "the secret must never be echoed");
    });

    it("prefers redirectURIs over redirectUris when the GET carries both, falling back to redirectUris", async () => {
      const both = stubFetch((method) =>
        method === "GET"
          ? mockFetchResponse(200, {
              redirectURIs: ["https://upper.example.com/cb"],
              redirectUris: ["https://lower.example.com/cb"],
              scopes: ["auth_keys:create:once"],
            })
          : mockFetchResponse(200, {}),
      );
      const handler = updateOauthApp().handler as (i: unknown) => Promise<{ ok: boolean }>;
      await handler({ appId: "app-1", name: "x" });
      assert.deepEqual(JSON.parse(both[1]?.body ?? "{}").redirectUris, ["https://upper.example.com/cb"]);

      // Fallback: no redirectURIs (or a non-array one) -> the redirectUris spelling is used.
      const fallback = stubFetch((method) =>
        method === "GET"
          ? mockFetchResponse(200, {
              redirectURIs: null,
              redirectUris: ["https://lower.example.com/cb"],
              scopes: ["auth_keys:create:once"],
            })
          : mockFetchResponse(200, {}),
      );
      await handler({ appId: "app-1", name: "x" });
      assert.deepEqual(JSON.parse(fallback[1]?.body ?? "{}").redirectUris, ["https://lower.example.com/cb"]);
    });

    it("passes a PUT 400 error envelope through with its status (no swallow)", async () => {
      const requests = stubFetch((method) =>
        method === "GET"
          ? mockFetchResponse(200, { redirectURIs: ["https://old.example.com/cb"], scopes: ["x"] })
          : mockFetchResponse(400, { message: "invalid redirect uri" }),
      );
      const handler = updateOauthApp().handler as (
        i: unknown,
      ) => Promise<{ ok: boolean; status?: number; error?: string }>;
      const res = await handler({ appId: "app-1", redirectUris: ["https://new.example.com/cb"] });
      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
      assert.match(res.error ?? "", /invalid redirect uri/);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET", "PUT"],
      );
      assert.equal(requests.length, 2, "a non-retryable 400 must not be retried");
    });
  });

  describe("tailscale_update_oauth_app encPath refusal", () => {
    it("refuses appId '..' with Invalid identifier before any GET", async () => {
      const requests = stubFetch(() => mockFetchResponse(200, {}));
      const handler = updateOauthApp().handler as (i: unknown) => Promise<unknown>;
      await assert.rejects(() => handler({ appId: "..", name: "x" }), /Invalid identifier "\.\."/);
      assert.equal(requests.length, 0, "the id must be refused before the read");
    });
  });

  describe("tailscale_list_keys filters", () => {
    const SAMPLE_KEYS = [
      { id: "k-valid", keyType: "auth", expires: null },
      { id: "k-invalid", keyType: "auth", invalid: true },
      { id: "k-revoked", keyType: "client", revoked: true },
      { id: "k-api", keyType: "api" },
    ];

    it("returns the API body unchanged when no filter is supplied", async () => {
      const requests = stubFetch(() => mockFetchResponse(200, { keys: SAMPLE_KEYS }));
      const handler = listKeys().handler as (i: unknown) => Promise<{ ok: boolean; data: unknown }>;
      const res = await handler({});
      assert.ok(res.ok);
      assert.deepEqual(res.data, { keys: SAMPLE_KEYS }, "no filter must return the API body byte-identically");
      assert.ok(!requests[0]?.url.includes("?"), `no query string expected, got ${requests[0]?.url}`);
    });

    it("still sends only ?all=true on the wire when filters are supplied", async () => {
      const requests = stubFetch(() => mockFetchResponse(200, { keys: SAMPLE_KEYS }));
      const handler = listKeys().handler as (i: unknown) => Promise<unknown>;
      await handler({ all: true, keyType: "auth", includeInvalid: true });
      assert.ok(requests[0]?.url.endsWith("/keys?all=true"), `got ${requests[0]?.url}`);
    });

    it("filters by keyType and reports filter metadata", async () => {
      stubFetch(() => mockFetchResponse(200, { keys: SAMPLE_KEYS }));
      const handler = listKeys().handler as (i: unknown) => Promise<{ ok: boolean; data: Record<string, unknown> }>;
      const res = await handler({ keyType: "api" });
      assert.ok(res.ok);
      const data = res.data as { keys: Array<{ id: string }>; filtersApplied: Record<string, unknown> };
      assert.deepEqual(
        data.keys.map((k) => k.id),
        ["k-api"],
      );
      assert.equal(data.filtersApplied.keyType, "api");
      assert.equal(data.filtersApplied.includeInvalid, false);
      assert.equal(res.data.totalBefore, 4);
      assert.equal(res.data.totalAfter, 1);
    });

    it("drops invalid and revoked keys by default, and keeps them with includeInvalid", async () => {
      stubFetch(() => mockFetchResponse(200, { keys: SAMPLE_KEYS }));
      const handler = listKeys().handler as (i: unknown) => Promise<{ data: { keys: Array<{ id: string }> } }>;
      const dropped = await handler({ includeInvalid: false });
      assert.deepEqual(
        dropped.data.keys.map((k) => k.id),
        ["k-valid", "k-api"],
      );
      const kept = await handler({ includeInvalid: true });
      assert.deepEqual(
        kept.data.keys.map((k) => k.id),
        ["k-valid", "k-invalid", "k-revoked", "k-api"],
      );
    });

    it("keeps only keys expiring within N days, dropping expired and never-expiring keys", async () => {
      const now = Date.now();
      const inDays = (d: number) => new Date(now + d * 86_400_000).toISOString();
      const keys = [
        { id: "k-soon", expires: inDays(2) },
        { id: "k-later", expires: inDays(30) },
        { id: "k-past", expires: inDays(-1) },
        { id: "k-never" },
        { id: "k-null", expires: null },
      ];
      stubFetch(() => mockFetchResponse(200, { keys }));
      const handler = listKeys().handler as (i: unknown) => Promise<{ data: { keys: Array<{ id: string }> } }>;
      const res = await handler({ expiringWithinDays: 7 });
      assert.deepEqual(
        res.data.keys.map((k) => k.id),
        ["k-soon"],
      );
    });

    it("returns a failed GET envelope unchanged even when filters are supplied", async () => {
      stubFetch(() => mockFetchResponse(500, { message: "boom" }));
      const handler = listKeys().handler as (i: unknown) => Promise<{ ok: boolean; status: number; error?: string }>;
      const res = await handler({ keyType: "auth" });
      assert.equal(res.ok, false);
      assert.equal(res.status, 500);
      assert.match(res.error ?? "", /boom/);
    });

    it("returns a 200 body with no keys array unchanged when a filter is set (no fabricated empty list)", async () => {
      stubFetch(() => mockFetchResponse(200, { unexpected: true }));
      const handler = listKeys().handler as (i: unknown) => Promise<{ ok: boolean; data?: unknown }>;
      const res = await handler({ keyType: "auth" });
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, { unexpected: true }, "must not invent keys: [] / filtersApplied");
    });

    it("returns a 200 non-object body unchanged when a filter is set", async () => {
      stubFetch(() => mockFetchResponse(200, JSON.stringify(["not", "an", "object"])));
      const handler = listKeys().handler as (i: unknown) => Promise<{ ok: boolean; data?: unknown }>;
      const res = await handler({ expiringWithinDays: 3 });
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, ["not", "an", "object"]);
    });

    it("applies the includeInvalid=false default when only expiringWithinDays is set", async () => {
      const now = Date.now();
      const soon = new Date(now + 2 * 86_400_000).toISOString();
      stubFetch(() =>
        mockFetchResponse(200, {
          keys: [
            { id: "k-expiring-valid", expires: soon },
            { id: "k-expiring-invalid", expires: soon, invalid: true },
            { id: "k-expiring-revoked", expires: soon, revoked: true },
          ],
        }),
      );
      const handler = listKeys().handler as (
        i: unknown,
      ) => Promise<{ data: { keys: Array<{ id: string }>; filtersApplied: Record<string, unknown> } }>;
      const res = await handler({ expiringWithinDays: 7 });
      assert.deepEqual(
        res.data.keys.map((k) => k.id),
        ["k-expiring-valid"],
        "an expiring key that is also invalid/revoked is dropped by the default includeInvalid=false",
      );
      assert.equal(res.data.filtersApplied.includeInvalid, false);
      assert.equal(res.data.filtersApplied.expiringWithinDays, 7);
    });

    it("expiry boundary: a key expiring exactly at now is dropped and one exactly at the N-day cutoff is kept", async () => {
      // keys.ts: `expires <= now` -> dropped; `expires > cutoff` -> dropped.
      // Pin both edges with a frozen clock so "exactly now" is exact.
      const realNow = Date.now;
      const fixedNow = realNow();
      Date.now = () => fixedNow;
      try {
        const cutoff = fixedNow + 7 * 86_400_000;
        const keys = [
          { id: "k-at-now", expires: new Date(fixedNow).toISOString() },
          { id: "k-at-cutoff", expires: new Date(cutoff).toISOString() },
          { id: "k-past-cutoff", expires: new Date(cutoff + 1000).toISOString() },
          { id: "k-before-now", expires: new Date(fixedNow - 1000).toISOString() },
        ];
        stubFetch(() => mockFetchResponse(200, { keys }));
        const handler = listKeys().handler as (i: unknown) => Promise<{ data: { keys: Array<{ id: string }> } }>;
        const res = await handler({ expiringWithinDays: 7 });
        assert.deepEqual(
          res.data.keys.map((k) => k.id),
          ["k-at-cutoff"],
          "expires === now is already dead (dropped); expires === cutoff is within the window (kept)",
        );
      } finally {
        Date.now = realNow;
      }
    });

    it("a null or non-object entry inside keys does not throw when filtering", async () => {
      stubFetch(() =>
        mockFetchResponse(200, {
          keys: [null, "junk", { id: "k-ok", keyType: "auth" }, { id: "k-invalid", keyType: "auth", invalid: true }],
        }),
      );
      const handler = listKeys().handler as (
        i: unknown,
      ) => Promise<{ ok: boolean; data: { keys: unknown[]; totalBefore: number; totalAfter: number } }>;
      const res = await handler({ keyType: "auth" });
      assert.equal(res.ok, true);
      assert.deepEqual(
        res.data.keys.map((k) => (k as { id: string }).id),
        ["k-ok"],
        "non-object entries never match a keyType filter and must not throw",
      );
      assert.equal(res.data.totalBefore, 4);
      assert.equal(res.data.totalAfter, 1);
    });

    it("accepts the filter params at the schema and rejects bad values", () => {
      const schema = listKeys().inputSchema;
      assert.equal(schema.safeParse({}).success, true);
      assert.equal(schema.safeParse({ keyType: "api", includeInvalid: true, expiringWithinDays: 7 }).success, true);
      assert.equal(schema.safeParse({ keyType: "bogus" }).success, false);
      for (const bad of [0, -1, 1.5]) {
        assert.equal(schema.safeParse({ expiringWithinDays: bad }).success, false, `${bad} must be rejected`);
      }
    });
  });

  describe("dryRun on the delete tools", () => {
    it("delete_key with dryRun sends no request and reports the planned DELETE", async () => {
      const requests = stubFetch(() => mockFetchResponse(200, {}));
      const handler = deleteKey().handler as (i: unknown) => Promise<{ ok: boolean; data: Record<string, unknown> }>;
      const res = await handler({ keyId: "k:1", dryRun: true });
      assert.equal(requests.length, 0, "a dry run must send no request");
      assert.equal(res.ok, true);
      assert.equal(res.data.dryRun, true);
      assert.equal(res.data.tool, "tailscale_delete_key");
      assert.equal(res.data.keyId, "k:1");
      assert.equal(res.data.action, "delete key");
      assert.equal(res.data.wouldSend, "DELETE /tailnet/test.ts.net/keys/k%3A1");
    });

    it("delete_key with dryRun still refuses an unusable id and sends nothing", async () => {
      const requests = stubFetch(() => mockFetchResponse(200, {}));
      const handler = deleteKey().handler as (i: unknown) => Promise<unknown>;
      await assert.rejects(() => handler({ keyId: "..", dryRun: true }), /Invalid identifier "\.\."/);
      assert.equal(requests.length, 0);
    });

    it("delete_key without dryRun still sends the real DELETE", async () => {
      const requests = stubFetch(() => mockFetchResponse(200, {}));
      const handler = deleteKey().handler as (i: unknown) => Promise<unknown>;
      await handler({ keyId: "k:1" });
      assert.deepEqual(
        requests.map((r) => r.method),
        ["DELETE"],
      );
      assert.ok(requests[0]?.url.endsWith("/tailnet/test.ts.net/keys/k%3A1"));
    });

    it("delete_oauth_app with dryRun sends no request and reports the planned DELETE", async () => {
      const requests = stubFetch(() => mockFetchResponse(200, {}));
      const handler = deleteOauthApp().handler as (
        i: unknown,
      ) => Promise<{ ok: boolean; data: Record<string, unknown> }>;
      const res = await handler({ appId: "app:1", dryRun: true });
      assert.equal(requests.length, 0, "a dry run must send no request");
      assert.equal(res.ok, true);
      assert.equal(res.data.dryRun, true);
      assert.equal(res.data.tool, "tailscale_delete_oauth_app");
      assert.equal(res.data.appId, "app:1");
      assert.equal(res.data.action, "delete oauth app");
      assert.equal(res.data.wouldSend, "DELETE /tailnet/test.ts.net/oauth-apps/app%3A1");
    });

    it("delete_oauth_app with dryRun still refuses an unusable id and sends nothing", async () => {
      const requests = stubFetch(() => mockFetchResponse(200, {}));
      const handler = deleteOauthApp().handler as (i: unknown) => Promise<unknown>;
      await assert.rejects(() => handler({ appId: "..", dryRun: true }), /Invalid identifier "\.\."/);
      assert.equal(requests.length, 0);
    });
  });
});
