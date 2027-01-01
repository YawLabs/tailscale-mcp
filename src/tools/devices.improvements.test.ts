import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findTool, installToolTestHarness, mockFetchResponse } from "../tool-test-harness.js";
import { deviceTools } from "./devices.js";

// Exercises the device-tool improvements: tailscale_find_devices's client-side
// predicates/projection/limit, add/remove modes on set_device_routes and
// set_device_tags, dryRun on the four destructive device tools, and the
// client-side query/select on tailscale_list_devices.

type Captured = { method: string; url: string; body?: string };

/** Stub fetch that records every request and answers with `respond(url, method)`. */
function stubFetch(respond: (url: string, method: string) => Response): Captured[] {
  const requests: Captured[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    requests.push({ method, url, body: init?.body === undefined ? undefined : String(init.body) });
    return respond(url, method);
  };
  return requests;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

const findDevices = () => findTool(deviceTools, "tailscale_find_devices");
const findDevicesHandler = () =>
  findDevices().handler as (i: Record<string, unknown>) => Promise<{
    ok: boolean;
    status?: number;
    data?: {
      tailnet: string;
      totalDevices: number;
      matched: number;
      returned: number;
      truncated: boolean;
      filters: Record<string, unknown>;
      devices: Array<Record<string, unknown>>;
      unmatchedSelectFields?: string[];
    };
  }>;

function installDevices(devices: Array<Record<string, unknown>>): Captured[] {
  return stubFetch(() => mockFetchResponse(200, { devices }));
}

const SAMPLE_DEVICES: Array<Record<string, unknown>> = [
  {
    id: "1",
    nodeId: "n-web",
    name: "web-01.tail.ts.net",
    hostname: "web-01",
    addresses: ["100.64.0.1", "fd7a:115c::1"],
    os: "linux",
    tags: ["tag:server", "tag:prod"],
    authorized: true,
    connectedToControl: true, // online now -- lastSeen deliberately omitted
    expires: iso(5 * DAY_MS),
    keyExpiryDisabled: false,
  },
  {
    id: "2",
    nodeId: "n-laptop",
    name: "laptop.tail.ts.net",
    hostname: "laptop",
    addresses: ["100.64.0.2"],
    os: "macOS",
    tags: ["tag:dev"],
    authorized: true,
    connectedToControl: false,
    lastSeen: iso(-1 * DAY_MS),
    expires: iso(40 * DAY_MS),
    keyExpiryDisabled: false,
  },
  {
    id: "3",
    nodeId: "n-old",
    name: "old-server.tail.ts.net",
    hostname: "old-server",
    addresses: ["100.64.0.3"],
    os: "Linux",
    tags: ["tag:server"],
    authorized: false,
    connectedToControl: false,
    lastSeen: iso(-30 * DAY_MS),
    expires: iso(-2 * DAY_MS), // already past
    keyExpiryDisabled: false,
  },
  {
    id: "4",
    nodeId: "n-never",
    name: "never-seen.tail.ts.net",
    hostname: "never-seen",
    addresses: ["100.64.0.4"],
    os: "windows",
    authorized: false,
    // neither connectedToControl nor lastSeen: never seen
  },
  {
    id: "5",
    nodeId: "n-disabled",
    name: "expiry-disabled.tail.ts.net",
    hostname: "expiry-disabled",
    addresses: ["100.64.0.5"],
    os: "linux",
    authorized: true,
    connectedToControl: false,
    lastSeen: iso(-10 * DAY_MS),
    expires: iso(2 * DAY_MS),
    keyExpiryDisabled: true,
  },
];

describe("tailscale_find_devices", () => {
  installToolTestHarness();

  it("GETs /tailnet/{t}/devices?fields=all and reports totals and echoed filters", async () => {
    const requests = installDevices(SAMPLE_DEVICES);
    const res = await findDevicesHandler()({ os: "linux" });
    assert.equal(res.ok, true);
    const get = requests.find((r) => r.method === "GET");
    assert.ok(get, "expected a GET");
    assert.ok(get.url.includes("/tailnet/test.ts.net/devices?fields=all"), `got ${get.url}`);
    assert.equal(res.data?.tailnet, "test.ts.net");
    assert.equal(res.data?.totalDevices, 5);
    assert.equal(res.data?.matched, 3, "linux (ids 1, 5) and Linux (id 3) match case-insensitively");
    assert.equal(res.data?.returned, 3);
    assert.equal(res.data?.truncated, false);
    assert.deepEqual(res.data?.filters, { os: "linux" });
  });

  it("has the requested annotations", () => {
    assert.deepEqual(findDevices().annotations, {
      title: "Find devices",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  it("query matches name, hostname, or addresses case-insensitively", async () => {
    installDevices(SAMPLE_DEVICES);
    const byName = await findDevicesHandler()({ query: "WEB-01" });
    assert.deepEqual(
      byName.data?.devices.map((d) => d.id),
      ["1"],
    );
    const byAddress = await findDevicesHandler()({ query: "fd7a:115c::1" });
    assert.deepEqual(
      byAddress.data?.devices.map((d) => d.id),
      ["1"],
    );
    const byHostname = await findDevicesHandler()({ query: "LAPTOP" });
    assert.deepEqual(
      byHostname.data?.devices.map((d) => d.id),
      ["2"],
    );
  });

  it("tag is an exact membership match on tags", async () => {
    installDevices(SAMPLE_DEVICES);
    const res = await findDevicesHandler()({ tag: "tag:server" });
    assert.deepEqual(
      res.data?.devices.map((d) => d.id),
      ["1", "3"],
    );
  });

  it("authorized and keyExpiryDisabled match the boolean fields", async () => {
    installDevices(SAMPLE_DEVICES);
    const auth = await findDevicesHandler()({ authorized: false });
    assert.deepEqual(
      auth.data?.devices.map((d) => d.id),
      ["3", "4"],
    );
    const disabled = await findDevicesHandler()({ keyExpiryDisabled: true });
    assert.deepEqual(
      disabled.data?.devices.map((d) => d.id),
      ["5"],
    );
  });

  it("staleDays never flags a connected device whose lastSeen is absent, but flags a never-seen one", async () => {
    installDevices(SAMPLE_DEVICES);
    const res = await findDevicesHandler()({ staleDays: 7 });
    const ids = res.data?.devices.map((d) => d.id);
    // id 1 (connected, no lastSeen) is online now -> not stale; id 3 (30 days)
    // and id 5 (10 days) are stale; id 4 (never seen) counts as stale; id 2
    // (seen 1 day ago) is fresh.
    assert.deepEqual(ids, ["3", "4", "5"]);
    assert.ok(!ids?.includes("1"), "connected device with no lastSeen must not be stale");
    assert.ok(ids?.includes("4"), "never-seen device counts as stale");
  });

  it("staleDays boundary is inclusive (>= N days)", async () => {
    installDevices([
      { id: "at", connectedToControl: false, lastSeen: iso(-7 * DAY_MS) },
      { id: "under", connectedToControl: false, lastSeen: iso(-6.9 * DAY_MS) },
    ]);
    const res = await findDevicesHandler()({ staleDays: 7 });
    assert.deepEqual(
      res.data?.devices.map((d) => d.id),
      ["at"],
    );
  });

  it("expiringWithinDays includes past-due expiries, boundary <= N days, and skips keyExpiryDisabled", async () => {
    installDevices(SAMPLE_DEVICES);
    // N=7: id 1 (5 days out) and id 3 (2 days past) match; id 2 (40 days) is
    // out; id 5 (2 days out but disabled) is skipped; id 4 has no expires.
    const res = await findDevicesHandler()({ expiringWithinDays: 7 });
    assert.deepEqual(
      res.data?.devices.map((d) => d.id),
      ["1", "3"],
    );
  });

  it("expiringWithinDays boundary is inclusive (<= N days)", async () => {
    installDevices([
      { id: "at", expires: iso(3 * DAY_MS) },
      { id: "over", expires: iso(3.1 * DAY_MS) },
      { id: "past", expires: iso(-1 * DAY_MS) },
      { id: "disabled", expires: iso(1 * DAY_MS), keyExpiryDisabled: true },
      { id: "none" },
    ]);
    const res = await findDevicesHandler()({ expiringWithinDays: 3 });
    assert.deepEqual(
      res.data?.devices.map((d) => d.id),
      ["at", "past"],
    );
  });

  it("ANDs multiple predicates", async () => {
    installDevices(SAMPLE_DEVICES);
    const res = await findDevicesHandler()({ os: "linux", tag: "tag:server", authorized: true });
    assert.deepEqual(
      res.data?.devices.map((d) => d.id),
      ["1"],
    );
    assert.deepEqual(res.data?.filters, { os: "linux", tag: "tag:server", authorized: true });
  });

  it("projects returned devices with select", async () => {
    installDevices(SAMPLE_DEVICES);
    const res = await findDevicesHandler()({ tag: "tag:server", select: ["id", "name", "missingField"] });
    assert.deepEqual(res.data?.devices, [
      { id: "1", name: "web-01.tail.ts.net" },
      { id: "3", name: "old-server.tail.ts.net" },
    ]);
  });

  it("defaults to 100 returned with truncated reported, and honors limit", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ id: String(i), name: `dev-${i}` }));
    installDevices(many);
    const res = await findDevicesHandler()({});
    assert.equal(res.data?.matched, 120);
    assert.equal(res.data?.returned, 100);
    assert.equal(res.data?.devices.length, 100);
    assert.equal(res.data?.truncated, true);

    const limited = await findDevicesHandler()({ limit: 5 });
    assert.equal(limited.data?.returned, 5);
    assert.equal(limited.data?.truncated, true);
  });

  it("caps limit at 500 at the schema", () => {
    const schema = findDevices().inputSchema;
    assert.equal(schema.safeParse({ limit: 500 }).success, true);
    assert.equal(schema.safeParse({ limit: 501 }).success, false);
    assert.equal(schema.safeParse({ limit: 0 }).success, false);
    assert.equal(schema.safeParse({ limit: 1.5 }).success, false);
  });

  it("returns the GET's error envelope untouched when the list read fails", async () => {
    stubFetch(() => mockFetchResponse(500, "boom"));
    const res = await findDevicesHandler()({});
    assert.equal(res.ok, false);
    assert.equal(res.status, 500);
  });

  it("returns a 2xx body without a devices array unchanged (no totalDevices: 0)", async () => {
    stubFetch(() => mockFetchResponse(200, { unexpected: true }));
    const res = (await findDevicesHandler()({})) as unknown as { ok: boolean; status: number; data?: unknown };
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { unexpected: true });
    assert.ok(!(res.data as Record<string, unknown> | undefined)?.totalDevices, "must not fabricate a total");
  });

  it("skips a null or non-object entry instead of throwing during query filtering and projection", async () => {
    installDevices([
      null as unknown as Record<string, unknown>,
      "not-a-device" as unknown as Record<string, unknown>,
      { id: "1", name: "web-01", hostname: "web-01" },
    ]);
    const res = await findDevicesHandler()({ query: "web", select: ["id", "name"] });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data?.devices, [{ id: "1", name: "web-01" }]);
    // Without any filter, non-object rows are still skipped rather than
    // projected or counted as matches.
    const all = await findDevicesHandler()({ select: ["id"] });
    assert.equal(all.ok, true);
    assert.deepEqual(all.data?.devices, [{ id: "1" }]);
    assert.equal(all.data?.matched, 1);
  });

  it("reports unmatched select fields and omits the key when every field matched", async () => {
    installDevices(SAMPLE_DEVICES);
    const partial = await findDevicesHandler()({ select: ["id", "missingField", "alsoMissing"] });
    assert.deepEqual(partial.data?.unmatchedSelectFields, ["missingField", "alsoMissing"]);
    const all = await findDevicesHandler()({ select: ["id", "name"] });
    assert.equal("unmatchedSelectFields" in (all.data ?? {}), false);
  });

  it("treats null, empty and whitespace-only lastSeen as never-seen, but keeps garbage not-stale", async () => {
    installDevices([
      { id: "null", connectedToControl: false, lastSeen: null },
      { id: "empty", connectedToControl: false, lastSeen: "" },
      { id: "blank", connectedToControl: false, lastSeen: "   " },
      { id: "garbage", connectedToControl: false, lastSeen: "not a date" },
    ]);
    const res = await findDevicesHandler()({ staleDays: 1 });
    assert.deepEqual(
      res.data?.devices.map((d) => d.id),
      ["null", "empty", "blank"],
    );
  });

  it("echoes query, staleDays, expiringWithinDays and keyExpiryDisabled when supplied, and omits them when not", async () => {
    installDevices(SAMPLE_DEVICES);
    const full = await findDevicesHandler()({
      query: "tail",
      staleDays: 5,
      expiringWithinDays: 10,
      keyExpiryDisabled: false,
    });
    assert.deepEqual(full.data?.filters, {
      query: "tail",
      staleDays: 5,
      expiringWithinDays: 10,
      keyExpiryDisabled: false,
    });

    const none = await findDevicesHandler()({});
    assert.deepEqual(none.data?.filters, {}, "an unfiltered call echoes no filter keys at all");
    for (const key of ["query", "staleDays", "expiringWithinDays", "keyExpiryDisabled"]) {
      assert.ok(!(key in (none.data?.filters ?? {})), `${key} must be omitted when not supplied`);
    }

    // A falsy-but-supplied value (authorized: false, keyExpiryDisabled: false)
    // is still echoed -- presence is what is checked, not truthiness.
    const falsy = await findDevicesHandler()({ authorized: false, keyExpiryDisabled: false });
    assert.deepEqual(falsy.data?.filters, { authorized: false, keyExpiryDisabled: false });
  });

  it("a non-string os (e.g. null) and missing authorized/keyExpiryDisabled do not throw or match spuriously", async () => {
    installDevices([
      { id: "os-null", os: null, authorized: true, keyExpiryDisabled: false },
      { id: "os-num", os: 7, authorized: true, keyExpiryDisabled: false },
      { id: "no-flags", os: "linux" },
      { id: "linux", os: "linux", authorized: true, keyExpiryDisabled: false },
    ]);
    const byOs = await findDevicesHandler()({ os: "linux" });
    assert.equal(byOs.ok, true);
    assert.deepEqual(
      byOs.data?.devices.map((d) => d.id),
      ["no-flags", "linux"],
      "a null or numeric os is not a string and must not match",
    );

    const authTrue = await findDevicesHandler()({ authorized: true });
    assert.equal(authTrue.ok, true);
    assert.deepEqual(
      authTrue.data?.devices.map((d) => d.id),
      ["os-null", "os-num", "linux"],
      "a device missing authorized must not satisfy authorized:true",
    );

    const authFalse = await findDevicesHandler()({ authorized: false });
    assert.deepEqual(
      authFalse.data?.devices.map((d) => d.id),
      [],
      "a device missing authorized must not satisfy authorized:false either",
    );

    const disabledFalse = await findDevicesHandler()({ keyExpiryDisabled: false });
    assert.deepEqual(
      disabledFalse.data?.devices.map((d) => d.id),
      ["os-null", "os-num", "linux"],
      "a device missing keyExpiryDisabled must not satisfy keyExpiryDisabled:false",
    );

    const disabledTrue = await findDevicesHandler()({ keyExpiryDisabled: true });
    assert.deepEqual(
      disabledTrue.data?.devices.map((d) => d.id),
      [],
    );
  });

  it("query matching tolerates non-string name, hostname and addresses entries without throwing", async () => {
    installDevices([
      { id: "weird", name: null, hostname: 42, addresses: [null, 99, { nested: true }, "100.64.9.9"] },
      { id: "missing", addresses: "not-an-array" },
    ]);
    const res = await findDevicesHandler()({ query: "100.64.9.9" });
    assert.equal(res.ok, true);
    assert.deepEqual(
      res.data?.devices.map((d) => d.id),
      ["weird"],
      "only the string entry in addresses is matched; other types are skipped",
    );
    const noMatch = await findDevicesHandler()({ query: "not-an-array" });
    assert.equal(noMatch.ok, true);
    assert.deepEqual(
      noMatch.data?.devices.map((d) => d.id),
      [],
      "a non-array addresses field is treated as no addresses",
    );
  });
});

describe("tailscale_set_device_routes add/remove", () => {
  installToolTestHarness();

  const setRoutes = () =>
    findTool(deviceTools, "tailscale_set_device_routes").handler as (i: Record<string, unknown>) => Promise<{
      ok: boolean;
      status?: number;
      error?: string;
    }>;

  it("keeps the replace-all path unchanged (single POST, no GET)", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    const res = await setRoutes()({ deviceId: "dev-1", routes: ["10.0.0.0/24"] });
    assert.equal(res.ok, true);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["POST"],
    );
    assert.ok(requests[0]?.url.endsWith("/device/dev-1/routes"), `got ${requests[0]?.url}`);
    assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), { routes: ["10.0.0.0/24"] });
  });

  it("add/remove reads enabledRoutes, applies adds then removes, and POSTs the merged list", async () => {
    const requests = stubFetch((_url, method) =>
      method === "GET"
        ? mockFetchResponse(200, { advertisedRoutes: [], enabledRoutes: ["10.0.0.0/24", "10.0.1.0/24"] })
        : mockFetchResponse(200, {}),
    );
    const res = await setRoutes()({
      deviceId: "dev-1",
      add: ["192.168.0.0/16", "10.0.0.0/24"],
      remove: ["10.0.1.0/24", "10.0.0.0/24"],
    });
    assert.equal(res.ok, true);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["GET", "POST"],
    );
    assert.ok(requests[0]?.url.endsWith("/device/dev-1/routes"), `got ${requests[0]?.url}`);
    assert.ok(requests[1]?.url.endsWith("/device/dev-1/routes"), `got ${requests[1]?.url}`);
    // Adds first (deduped against existing), then removes wins for a CIDR in both.
    assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { routes: ["192.168.0.0/16"] });
  });

  it("refuses routes combined with add/remove, sending nothing", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    await assert.rejects(() => setRoutes()({ deviceId: "dev-1", routes: ["10.0.0.0/24"], add: ["10.1.0.0/24"] }), {
      message: /Cannot combine 'routes'/,
    });
    await assert.rejects(() => setRoutes()({ deviceId: "dev-1", routes: [], remove: ["10.0.0.0/24"] }), {
      message: /Cannot combine 'routes'/,
    });
    assert.equal(requests.length, 0);
  });

  it("refuses a call with neither routes nor add/remove, sending nothing", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    await assert.rejects(() => setRoutes()({ deviceId: "dev-1" }), { message: /Provide either 'routes'/ });
    assert.equal(requests.length, 0);
  });

  it("returns the GET error envelope and sends no POST when the read fails", async () => {
    const requests = stubFetch(() => mockFetchResponse(404, "device not found"));
    const res = await setRoutes()({ deviceId: "dev-1", add: ["10.0.0.0/24"] });
    assert.equal(res.ok, false);
    assert.equal(res.status, 404);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["GET"],
    );
  });

  it("refuses to merge when the 200 GET body has no enabledRoutes array (sends no POST)", async () => {
    const requests = stubFetch((_url, method) =>
      method === "GET" ? mockFetchResponse(200, { advertisedRoutes: ["10.9.0.0/24"] }) : mockFetchResponse(200, {}),
    );
    const res = await setRoutes()({ deviceId: "dev-1", add: ["10.9.0.0/24"] });
    assert.equal(res.ok, false);
    assert.equal(res.status, 200);
    assert.match(res.error ?? "", /no enabledRoutes array/);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["GET"],
      "must not POST over an unreadable baseline",
    );
  });

  it("merges a genuinely empty enabledRoutes array", async () => {
    const requests = stubFetch((_url, method) =>
      method === "GET"
        ? mockFetchResponse(200, { advertisedRoutes: ["10.9.0.0/24"], enabledRoutes: [] })
        : mockFetchResponse(200, {}),
    );
    const res = await setRoutes()({ deviceId: "dev-1", add: ["10.9.0.0/24"] });
    assert.equal(res.ok, true);
    assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { routes: ["10.9.0.0/24"] });
  });

  it("validates add/remove entries as CIDRs at the schema", () => {
    const schema = findTool(deviceTools, "tailscale_set_device_routes").inputSchema;
    assert.equal(schema.safeParse({ deviceId: "d", add: ["10.0.0.0/24"] }).success, true);
    assert.equal(schema.safeParse({ deviceId: "d", remove: ["fd7a:115c::/48"] }).success, true);
    assert.equal(schema.safeParse({ deviceId: "d", add: ["1.2.3/8"] }).success, false);
    assert.equal(schema.safeParse({ deviceId: "d", remove: ["nope"] }).success, false);
  });

  it("remove-only still reads the current routes and POSTs the merged list", async () => {
    const requests = stubFetch((_url, method) =>
      method === "GET"
        ? mockFetchResponse(200, { enabledRoutes: ["10.0.0.0/24", "10.0.1.0/24"] })
        : mockFetchResponse(200, {}),
    );
    const res = await setRoutes()({ deviceId: "dev-1", remove: ["10.0.0.0/24"] });
    assert.equal(res.ok, true);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["GET", "POST"],
    );
    assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { routes: ["10.0.1.0/24"] });
  });

  it("an empty add: [] still performs the read-merge write (no early return, no wipe)", async () => {
    const requests = stubFetch((_url, method) =>
      method === "GET" ? mockFetchResponse(200, { enabledRoutes: ["10.0.0.0/24"] }) : mockFetchResponse(200, {}),
    );
    const res = await setRoutes()({ deviceId: "dev-1", add: [] });
    assert.equal(res.ok, true);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["GET", "POST"],
      "an empty add list is still an incremental call: it reads then writes the unchanged set",
    );
    assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { routes: ["10.0.0.0/24"] });
  });

  it("refuses a '..' deviceId before any GET in incremental mode and before any POST in replace mode", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    await assert.rejects(() => setRoutes()({ deviceId: "..", add: ["10.0.0.0/24"] }), /Invalid identifier "\.\."/);
    await assert.rejects(() => setRoutes()({ deviceId: "..", remove: ["10.0.0.0/24"] }), /Invalid identifier "\.\."/);
    await assert.rejects(() => setRoutes()({ deviceId: "..", routes: ["10.0.0.0/24"] }), /Invalid identifier "\.\."/);
    assert.equal(requests.length, 0, "no request may leave for an unusable id");
  });
});

describe("tailscale_set_device_tags add/remove", () => {
  installToolTestHarness();

  const setTags = () =>
    findTool(deviceTools, "tailscale_set_device_tags").handler as (i: Record<string, unknown>) => Promise<{
      ok: boolean;
      status?: number;
      error?: string;
    }>;

  it("keeps the replace-all path unchanged (single POST, no GET)", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    const res = await setTags()({ deviceId: "dev-1", tags: ["tag:server"] });
    assert.equal(res.ok, true);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["POST"],
    );
    assert.ok(requests[0]?.url.endsWith("/device/dev-1/tags"), `got ${requests[0]?.url}`);
    assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), { tags: ["tag:server"] });
  });

  it("add/remove reads current tags from GET /device/{id} and POSTs the merged list", async () => {
    const requests = stubFetch((_url, method) =>
      method === "GET"
        ? mockFetchResponse(200, { id: "dev-1", tags: ["tag:server", "tag:old"] })
        : mockFetchResponse(200, {}),
    );
    const res = await setTags()({ deviceId: "dev-1", add: ["tag:prod"], remove: ["tag:old"] });
    assert.equal(res.ok, true);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["GET", "POST"],
    );
    assert.ok(requests[0]?.url.endsWith("/device/dev-1"), `got ${requests[0]?.url}`);
    assert.ok(!requests[0]?.url?.includes("/tags"), "incremental mode reads the device, not the tags endpoint");
    assert.ok(requests[1]?.url.endsWith("/device/dev-1/tags"), `got ${requests[1]?.url}`);
    assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { tags: ["tag:server", "tag:prod"] });
  });

  it("a tag in both add and remove ends up removed", async () => {
    const requests = stubFetch((_url, method) =>
      method === "GET" ? mockFetchResponse(200, { tags: ["tag:a"] }) : mockFetchResponse(200, {}),
    );
    const res = await setTags()({ deviceId: "dev-1", add: ["tag:b"], remove: ["tag:b"] });
    assert.equal(res.ok, true);
    assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { tags: ["tag:a"] });
  });

  it("refuses tags combined with add/remove, sending nothing", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    await assert.rejects(() => setTags()({ deviceId: "dev-1", tags: ["tag:a"], add: ["tag:b"] }), {
      message: /Cannot combine 'tags'/,
    });
    assert.equal(requests.length, 0);
  });

  it("validates incremental tags with the tag: prefix rule before reading anything", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    await assert.rejects(() => setTags()({ deviceId: "dev-1", add: ["server"] }), {
      message: /must start with 'tag:'/,
    });
    await assert.rejects(() => setTags()({ deviceId: "dev-1", remove: ["bad"] }), {
      message: /must start with 'tag:'/,
    });
    assert.equal(requests.length, 0);
  });

  it("returns the GET error envelope and sends no POST when the read fails", async () => {
    const requests = stubFetch(() => mockFetchResponse(404, "device not found"));
    const res = await setTags()({ deviceId: "dev-1", add: ["tag:x"] });
    assert.equal(res.ok, false);
    assert.equal(res.status, 404);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["GET"],
    );
  });

  it("refuses to merge when the 200 GET body has no tags field (sends no POST)", async () => {
    const requests = stubFetch((_url, method) =>
      method === "GET" ? mockFetchResponse(200, { id: "dev-1" }) : mockFetchResponse(200, {}),
    );
    const res = await setTags()({ deviceId: "dev-1", add: ["tag:prod"] });
    assert.equal(res.ok, false);
    assert.equal(res.status, 200);
    assert.match(res.error ?? "", /no tags array/);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["GET"],
      "must not POST over an unreadable baseline",
    );
  });

  it("treats tags: null as untagged and still merges", async () => {
    const requests = stubFetch((_url, method) =>
      method === "GET" ? mockFetchResponse(200, { id: "dev-1", tags: null }) : mockFetchResponse(200, {}),
    );
    const res = await setTags()({ deviceId: "dev-1", add: ["tag:prod"] });
    assert.equal(res.ok, true);
    assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { tags: ["tag:prod"] });
  });

  it("refuses a call with none of tags/add/remove, sending nothing", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    await assert.rejects(() => setTags()({ deviceId: "dev-1" }), { message: /Provide either 'tags'/ });
    assert.equal(requests.length, 0, "must fail locally before touching the wire");
  });

  it("remove-only still reads the current tags and POSTs the merged list", async () => {
    const requests = stubFetch((_url, method) =>
      method === "GET" ? mockFetchResponse(200, { id: "dev-1", tags: ["tag:a", "tag:b"] }) : mockFetchResponse(200, {}),
    );
    const res = await setTags()({ deviceId: "dev-1", remove: ["tag:a"] });
    assert.equal(res.ok, true);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["GET", "POST"],
    );
    assert.ok(requests[0]?.url.endsWith("/device/dev-1"), `got ${requests[0]?.url}`);
    assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { tags: ["tag:b"] });
  });

  it("empty add: [] and remove: [] still perform the read-merge write", async () => {
    for (const input of [{ add: [] as string[] }, { remove: [] as string[] }]) {
      const requests = stubFetch((_url, method) =>
        method === "GET" ? mockFetchResponse(200, { id: "dev-1", tags: ["tag:keep"] }) : mockFetchResponse(200, {}),
      );
      const res = await setTags()({ deviceId: "dev-1", ...input });
      assert.equal(res.ok, true);
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET", "POST"],
        `${JSON.stringify(input)} must still read then write the unchanged set`,
      );
      assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { tags: ["tag:keep"] });
    }
  });

  it("refuses a '..' deviceId before any GET in incremental mode and before any POST in replace mode", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    await assert.rejects(() => setTags()({ deviceId: "..", add: ["tag:a"] }), /Invalid identifier "\.\."/);
    await assert.rejects(() => setTags()({ deviceId: "..", remove: ["tag:a"] }), /Invalid identifier "\.\."/);
    await assert.rejects(() => setTags()({ deviceId: "..", tags: ["tag:a"] }), /Invalid identifier "\.\."/);
    assert.equal(requests.length, 0, "no request may leave for an unusable id");
  });
});

describe("dryRun on the destructive device tools", () => {
  installToolTestHarness();

  type DryRunEnvelope = {
    ok: boolean;
    data?: {
      dryRun?: boolean;
      tool?: string;
      deviceId?: string;
      action?: string;
      authorized?: boolean;
      deviceIds?: string[];
      count?: number;
      wouldSend?: string;
      attributeKeys?: string[];
      deletes?: number;
      sets?: number;
    };
  };

  const tool = (name: string) =>
    findTool(deviceTools, name).handler as (i: Record<string, unknown>) => Promise<DryRunEnvelope & { ok: boolean }>;

  it("tailscale_delete_device dryRun sends nothing; real call still DELETEs", async () => {
    let requests = stubFetch(() => mockFetchResponse(200, {}));
    const dry = await tool("tailscale_delete_device")({ deviceId: "dev-1", dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(requests.length, 0, "dry run must not reach the wire");
    assert.equal(dry.data?.dryRun, true);
    assert.equal(dry.data?.tool, "tailscale_delete_device");
    assert.equal(dry.data?.deviceId, "dev-1");
    assert.equal(dry.data?.action, "delete");

    requests = stubFetch(() => mockFetchResponse(200, {}));
    await tool("tailscale_delete_device")({ deviceId: "dev-1" });
    await tool("tailscale_delete_device")({ deviceId: "dev-1", dryRun: false });
    assert.deepEqual(
      requests.map((r) => r.method),
      ["DELETE", "DELETE"],
    );
  });

  it("tailscale_deauthorize_device dryRun sends nothing; real call still POSTs authorized:false", async () => {
    let requests = stubFetch(() => mockFetchResponse(200, {}));
    const dry = await tool("tailscale_deauthorize_device")({ deviceId: "dev-1", dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(requests.length, 0);
    assert.equal(dry.data?.dryRun, true);
    assert.equal(dry.data?.tool, "tailscale_deauthorize_device");
    assert.equal(dry.data?.deviceId, "dev-1");
    assert.equal(dry.data?.action, "deauthorize");

    requests = stubFetch(() => mockFetchResponse(200, {}));
    await tool("tailscale_deauthorize_device")({ deviceId: "dev-1" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, "POST");
    assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), { authorized: false });
  });

  it("tailscale_set_devices_authorized dryRun sends zero POSTs and reports the deduped fan-out", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    const dry = await tool("tailscale_set_devices_authorized")({
      deviceIds: ["a", "a", "b", "c", "b"],
      authorized: false,
      dryRun: true,
    });
    assert.equal(dry.ok, true);
    assert.equal(requests.length, 0, "dry run must not fan out POSTs");
    assert.equal(dry.data?.dryRun, true);
    assert.equal(dry.data?.tool, "tailscale_set_devices_authorized");
    assert.equal(dry.data?.authorized, false);
    assert.deepEqual(dry.data?.deviceIds, ["a", "b", "c"]);
    assert.equal(dry.data?.count, 3);
    assert.equal(dry.data?.wouldSend, "3 POST /device/<id>/authorized");
  });

  it("tailscale_set_devices_authorized dryRun resolves encPath and reports locally refused ids", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    const dry = await tool("tailscale_set_devices_authorized")({
      deviceIds: ["a", "..", "b", ".."],
      authorized: true,
      dryRun: true,
    });
    assert.equal(dry.ok, true);
    assert.equal(requests.length, 0);
    assert.deepEqual(dry.data?.deviceIds, ["a", "..", "b"]);
    assert.equal(dry.data?.count, 3);
    assert.equal(dry.data?.wouldSend, "2 POST /device/<id>/authorized", "only the ids that would be posted count");
    const refused = (dry.data as { wouldFailLocally?: Array<{ deviceId: string; error: string }> } | undefined)
      ?.wouldFailLocally;
    assert.equal(refused?.length, 1);
    assert.equal(refused?.[0]?.deviceId, "..");
    assert.match(refused?.[0]?.error ?? "", /Invalid identifier "\.\."/);
  });

  it("tailscale_delete_device and tailscale_deauthorize_device dryRun refuse an unresolvable id like the real call", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    await assert.rejects(() => tool("tailscale_delete_device")({ deviceId: "..", dryRun: true }), {
      message: /Invalid identifier "\.\."/,
    });
    await assert.rejects(() => tool("tailscale_deauthorize_device")({ deviceId: "..", dryRun: true }), {
      message: /Invalid identifier "\.\."/,
    });
    assert.equal(requests.length, 0);
  });

  it("tailscale_batch_update_posture_attributes dryRun counts deletes vs sets and sends no PATCH", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    const dry = await tool("tailscale_batch_update_posture_attributes")({
      nodes: {
        "dev-a": { "custom:compliant": { value: true } },
        "dev-b": { "custom:flag": { value: "ok", expiry: "2026-12-01T00:00:00Z" }, "custom:old": null },
        "dev-c": { "custom:old": null },
      },
      comment: "preview",
      dryRun: true,
    });
    assert.equal(dry.ok, true);
    assert.equal(requests.length, 0, "dry run must not send the PATCH");
    assert.equal(dry.data?.dryRun, true);
    assert.equal(dry.data?.tool, "tailscale_batch_update_posture_attributes");
    assert.deepEqual(dry.data?.deviceIds, ["dev-a", "dev-b", "dev-c"]);
    assert.deepEqual(dry.data?.attributeKeys, ["custom:compliant", "custom:flag", "custom:old"]);
    assert.equal(dry.data?.sets, 2);
    assert.equal(dry.data?.deletes, 2);
  });

  it("batch_update_posture_attributes dryRun still runs local validations", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, {}));
    await assert.rejects(
      () =>
        tool("tailscale_batch_update_posture_attributes")({
          nodes: { "dev-a": { badKey: { value: "v" } } },
          dryRun: true,
        }),
      { message: /must start with 'custom:'/ },
    );
    await assert.rejects(
      () =>
        tool("tailscale_batch_update_posture_attributes")({
          nodes: { "dev-a": { "custom:ok": { value: true, expiry: "next week" } } },
          dryRun: true,
        }),
      { message: /must be a valid RFC3339/ },
    );
    assert.equal(requests.length, 0, "a rejected dry run must not reach the wire");
  });

  it("schema accepts dryRun as an optional boolean on all four tools", () => {
    assert.equal(
      findTool(deviceTools, "tailscale_delete_device").inputSchema.safeParse({ deviceId: "d", dryRun: true }).success,
      true,
    );
    assert.equal(
      findTool(deviceTools, "tailscale_deauthorize_device").inputSchema.safeParse({ deviceId: "d", dryRun: true })
        .success,
      true,
    );
    assert.equal(
      findTool(deviceTools, "tailscale_set_devices_authorized").inputSchema.safeParse({
        deviceIds: ["a"],
        authorized: true,
        dryRun: true,
      }).success,
      true,
    );
    assert.equal(
      findTool(deviceTools, "tailscale_batch_update_posture_attributes").inputSchema.safeParse({
        nodes: {},
        dryRun: true,
      }).success,
      true,
    );
    assert.equal(
      findTool(deviceTools, "tailscale_delete_device").inputSchema.safeParse({ deviceId: "d", dryRun: "yes" }).success,
      false,
    );
  });
});

describe("tailscale_list_devices client-side query and select", () => {
  installToolTestHarness();

  type ListEnvelope = { ok: boolean; status?: number; data?: Record<string, unknown> };
  const listHandler = () =>
    findTool(deviceTools, "tailscale_list_devices").handler as (i: Record<string, unknown>) => Promise<ListEnvelope>;

  it("is unchanged when neither query nor select is set (exact URL, response pass-through)", async () => {
    const payload = { devices: SAMPLE_DEVICES, extraServerField: "kept" };
    const requests = stubFetch(() => mockFetchResponse(200, payload));
    const res = await listHandler()({});
    assert.equal(requests.length, 1);
    assert.ok(requests[0]?.url.endsWith("/tailnet/test.ts.net/devices"), `got ${requests[0]?.url}`);
    assert.equal(res.ok, true);
    // The envelope is returned untouched, including fields beyond `devices`.
    assert.deepEqual(res.data, payload);
  });

  it("filters client-side with query (case-insensitive on name/hostname/addresses)", async () => {
    const requests = stubFetch(() => mockFetchResponse(200, { devices: SAMPLE_DEVICES }));
    const res = await listHandler()({ query: "WEB-01" });
    assert.equal(requests.length, 1);
    assert.ok(Array.isArray(res.data?.devices), "expected a devices array");
    assert.deepEqual(
      (res.data.devices as Array<{ id: string }>).map((d) => d.id),
      ["1"],
    );
    // Other keys on the response are preserved.
    assert.equal(res.status, 200);
  });

  it("projects each device with select", async () => {
    stubFetch(() => mockFetchResponse(200, { devices: SAMPLE_DEVICES }));
    const res = await listHandler()({ select: ["id", "hostname"] });
    assert.deepEqual(res.data?.devices, [
      { id: "1", hostname: "web-01" },
      { id: "2", hostname: "laptop" },
      { id: "3", hostname: "old-server" },
      { id: "4", hostname: "never-seen" },
      { id: "5", hostname: "expiry-disabled" },
    ]);
  });

  it("combines query and select after the GET", async () => {
    stubFetch(() => mockFetchResponse(200, { devices: SAMPLE_DEVICES }));
    const res = await listHandler()({ query: "100.64.0.3", select: ["id", "name"] });
    assert.deepEqual(res.data?.devices, [{ id: "3", name: "old-server.tail.ts.net" }]);
  });

  it("returns the GET error envelope untouched even when query/select are set", async () => {
    stubFetch(() => mockFetchResponse(500, "boom"));
    const res = await listHandler()({ query: "x", select: ["id"] });
    assert.equal(res.ok, false);
    assert.equal(res.status, 500);
  });

  it("reports unmatched select fields and omits the key when every field matched", async () => {
    stubFetch(() => mockFetchResponse(200, { devices: SAMPLE_DEVICES }));
    const partial = await listHandler()({ select: ["id", "nope"] });
    assert.deepEqual(partial.data?.unmatchedSelectFields, ["nope"]);
    const all = await listHandler()({ select: ["id", "hostname"] });
    assert.equal("unmatchedSelectFields" in (all.data ?? {}), false);
  });

  it("skips a null entry under query instead of throwing", async () => {
    stubFetch(() => mockFetchResponse(200, { devices: [null, { id: "1", name: "web-01" }] }));
    const res = await listHandler()({ query: "web" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data?.devices, [{ id: "1", name: "web-01" }]);
  });

  it("returns a 200 body without a devices array unchanged when query and/or select is set", async () => {
    const body = { unexpected: true };
    stubFetch(() => mockFetchResponse(200, body));
    for (const input of [{ query: "web" }, { select: ["id"] }, { query: "web", select: ["id"] }]) {
      const res = await listHandler()(input);
      assert.equal(res.ok, true, `${JSON.stringify(input)}: expected ok`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.data, body, `${JSON.stringify(input)}: envelope must pass through unchanged`);
    }
  });
});
