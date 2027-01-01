import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findTool, installToolTestHarness, mockFetchResponse } from "../tool-test-harness.js";
import { dnsTools } from "./dns.js";

// Read-merge mode and dryRun on tailscale_set_dns_configuration.
//
// The handler is called directly through findTool (same seam as
// handlers.test.ts); installToolTestHarness supplies the API-key env and a
// default 599 fetch stub so an unstubbed call can never reach the real API.

type DryRunEnvelope = {
  ok: boolean;
  status?: number;
  error?: string;
  data?: { dryRun?: boolean; tool?: string; merge?: boolean; body?: Record<string, unknown> };
};

const DNS_CONFIG_PATH = "/tailnet/test.ts.net/dns/configuration";

const setDnsConfig = () => findTool(dnsTools, "tailscale_set_dns_configuration");

type Captured = { method: string; url: string; body?: string };

/**
 * Install a fetch stub that answers GET with `current` (or `getStatus` when not
 * 200) and every POST with `{}` 200. Returns the captured requests by method.
 */
function stubDns(current: Record<string, unknown>, getStatus = 200): Captured[] {
  const requests: Captured[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    requests.push({ method, url, body: init?.body === undefined ? undefined : String(init.body) });
    if (method === "GET") {
      if (getStatus !== 200) return mockFetchResponse(getStatus, { message: `status ${getStatus}` });
      return mockFetchResponse(200, current);
    }
    return mockFetchResponse(200, {});
  };
  return requests;
}

/**
 * Like stubDns, but the GET answers with a raw body string so an empty 2xx
 * body (apiRequest's no-data case) can be exercised.
 */
function stubDnsRaw(getStatus: number, getBody: string): Captured[] {
  const requests: Captured[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    requests.push({ method, url, body: init?.body === undefined ? undefined : String(init.body) });
    if (method === "GET") return mockFetchResponse(getStatus, getBody);
    return mockFetchResponse(200, {});
  };
  return requests;
}

describe("tailscale_set_dns_configuration merge / dryRun", () => {
  installToolTestHarness();

  describe("without merge or dryRun (unchanged behavior)", () => {
    it("POSTs only the supplied fields and never GETs", async () => {
      const requests = stubDns({ nameservers: [{ address: "9.9.9.9" }], searchPaths: ["existing.example"] });
      const handler = setDnsConfig().handler as (i: unknown) => Promise<{ ok: boolean }>;
      const res = await handler({ preferences: { magicDNS: true } });
      assert.ok(res.ok);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["POST"],
        "a plain call must not read the current configuration first",
      );
      assert.ok(requests[0]?.url.endsWith(DNS_CONFIG_PATH), `got ${requests[0]?.url}`);
      assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), { preferences: { magicDNS: true } });
    });
  });

  describe("merge mode", () => {
    it("overlays the supplied field and keeps the others from the current config", async () => {
      const current = {
        nameservers: [{ address: "8.8.8.8" }],
        searchPaths: ["corp.example"],
        splitDNS: { "corp.example": [{ address: "10.0.0.1" }] },
        preferences: { magicDNS: true, overrideLocalDNS: false },
      };
      const requests = stubDns(current);
      const handler = setDnsConfig().handler as (i: unknown) => Promise<{ ok: boolean }>;
      const res = await handler({ merge: true, searchPaths: ["new.example"] });
      assert.ok(res.ok);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET", "POST"],
        "merge must read the current config before writing",
      );
      assert.ok(requests[0]?.url.includes(DNS_CONFIG_PATH), `got ${requests[0]?.url}`);
      assert.ok(requests[1]?.url.includes(DNS_CONFIG_PATH), `got ${requests[1]?.url}`);
      assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), {
        nameservers: [{ address: "8.8.8.8" }],
        searchPaths: ["new.example"],
        splitDNS: { "corp.example": [{ address: "10.0.0.1" }] },
        preferences: { magicDNS: true, overrideLocalDNS: false },
      });
    });

    it("adds preferences when the current config has none, keeping nameservers and searchPaths", async () => {
      const requests = stubDns({
        nameservers: [{ address: "8.8.8.8" }],
        searchPaths: ["corp.example"],
      });
      const handler = setDnsConfig().handler as (i: unknown) => Promise<{ ok: boolean }>;
      const res = await handler({ merge: true, preferences: { magicDNS: true } });
      assert.ok(res.ok);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET", "POST"],
      );
      assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), {
        nameservers: [{ address: "8.8.8.8" }],
        searchPaths: ["corp.example"],
        preferences: { magicDNS: true },
      });
    });

    it("deep-merges preferences key by key instead of replacing the object", async () => {
      const requests = stubDns({ preferences: { magicDNS: true, overrideLocalDNS: true } });
      const handler = setDnsConfig().handler as (i: unknown) => Promise<{ ok: boolean }>;
      const res = await handler({ merge: true, preferences: { magicDNS: false } });
      assert.ok(res.ok);
      assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}").preferences, {
        magicDNS: false,
        overrideLocalDNS: true,
      });
    });

    it("replaces a supplied collection wholesale rather than unioning it", async () => {
      const requests = stubDns({
        nameservers: [{ address: "8.8.8.8" }],
        splitDNS: { "a.example": [{ address: "10.0.0.1" }] },
      });
      const handler = setDnsConfig().handler as (i: unknown) => Promise<{ ok: boolean }>;
      const res = await handler({
        merge: true,
        nameservers: [{ address: "1.1.1.1" }],
        splitDNS: { "b.example": [{ address: "10.0.0.2" }] },
      });
      assert.ok(res.ok);
      const sent = JSON.parse(requests[1]?.body ?? "{}");
      assert.deepEqual(sent.nameservers, [{ address: "1.1.1.1" }]);
      assert.deepEqual(sent.splitDNS, { "b.example": [{ address: "10.0.0.2" }] });
    });

    it("aborts with the GET's error envelope and sends no POST when the read fails", async () => {
      const requests = stubDns({}, 500);
      const handler = setDnsConfig().handler as (i: unknown) => Promise<DryRunEnvelope>;
      const res = await handler({ merge: true, searchPaths: ["x.example"] });
      assert.equal(res.ok, false);
      assert.equal(res.status, 500);
      assert.match(res.error ?? "", /status 500/);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
        "a failed read must not be followed by a write",
      );
    });

    it("keeps the empty-body refusal before any request", async () => {
      const requests = stubDns({});
      const handler = setDnsConfig().handler as (i: unknown) => Promise<unknown>;
      await assert.rejects(() => handler({ merge: true }), { message: /No fields to update/ });
      assert.equal(requests.length, 0);
    });

    it("fails closed and sends no POST when the read is an empty 200 body", async () => {
      // apiRequest returns ok:true with no `data` for an empty 2xx body.
      const requests = stubDnsRaw(200, "");
      const handler = setDnsConfig().handler as (i: unknown) => Promise<DryRunEnvelope>;
      const res = await handler({ merge: true, preferences: { magicDNS: true } });
      assert.equal(res.ok, false);
      assert.equal(res.status, 200);
      assert.match(res.error ?? "", /could not read the current DNS configuration to merge against/);
      assert.match(res.error ?? "", /no update was sent/);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
        "an unusable read must not be followed by a replace-all POST",
      );
    });

    it("fails closed when the read is a 200 object with none of the known config fields", async () => {
      const requests = stubDns({ unexpected: true });
      const handler = setDnsConfig().handler as (i: unknown) => Promise<DryRunEnvelope>;
      const res = await handler({ merge: true, searchPaths: ["x.example"] });
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /could not read the current DNS configuration/);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
      );
    });

    it("fails closed when the read is a 200 non-object body (array)", async () => {
      const requests = stubDnsRaw(200, JSON.stringify([{ nameservers: [] }]));
      const handler = setDnsConfig().handler as (i: unknown) => Promise<DryRunEnvelope>;
      const res = await handler({ merge: true, nameservers: [{ address: "1.1.1.1" }] });
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /could not read the current DNS configuration/);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
      );
    });
  });

  describe("dryRun", () => {
    it("reports the supplied body and sends no POST when merge is off", async () => {
      const requests = stubDns({ nameservers: [{ address: "9.9.9.9" }] });
      const handler = setDnsConfig().handler as (i: unknown) => Promise<DryRunEnvelope>;
      const res = await handler({ dryRun: true, nameservers: [{ address: "1.1.1.1" }] });
      assert.equal(res.ok, true);
      assert.deepEqual(requests, [], "a dry run with merge off must send no request at all, not even a GET");
      assert.equal(res.data?.dryRun, true);
      assert.equal(res.data?.tool, "tailscale_set_dns_configuration");
      assert.equal(res.data?.merge, false);
      assert.deepEqual(res.data?.body, { nameservers: [{ address: "1.1.1.1" }] });
    });

    it("reports the merged body without POSTing when merge is on", async () => {
      const requests = stubDns({
        nameservers: [{ address: "8.8.8.8" }],
        preferences: { magicDNS: true, overrideLocalDNS: false },
      });
      const handler = setDnsConfig().handler as (i: unknown) => Promise<DryRunEnvelope>;
      const res = await handler({ dryRun: true, merge: true, preferences: { overrideLocalDNS: true } });
      assert.equal(res.ok, true);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET"],
        "a merged dry run reads the current config but must not write",
      );
      assert.equal(res.data?.merge, true);
      assert.deepEqual(res.data?.body, {
        nameservers: [{ address: "8.8.8.8" }],
        preferences: { magicDNS: true, overrideLocalDNS: true },
      });
    });

    it("still refuses an empty body, even with dryRun and merge on", async () => {
      const requests = stubDns({});
      const handler = setDnsConfig().handler as (i: unknown) => Promise<unknown>;
      await assert.rejects(() => handler({ dryRun: true, merge: true }), { message: /No fields to update/ });
      assert.equal(requests.length, 0);
    });
  });

  describe("schema", () => {
    it("accepts merge and dryRun as optional booleans", () => {
      const schema = setDnsConfig().inputSchema;
      assert.equal(schema.safeParse({ nameservers: [{ address: "1.1.1.1" }] }).success, true);
      assert.equal(
        schema.safeParse({ nameservers: [{ address: "1.1.1.1" }], merge: true, dryRun: true }).success,
        true,
      );
      assert.equal(schema.safeParse({ searchPaths: ["a.example"], merge: "yes" }).success, false);
    });
  });
});
