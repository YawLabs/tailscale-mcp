import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findTool, installToolTestHarness, mockFetchResponse } from "../tool-test-harness.js";
import { auditTools } from "./audit.js";

// Exercises the client-side bounding added to the two log reads:
// tailscale_get_network_flow_logs (maxEntries / nodeId / summary) and
// tailscale_get_audit_log (maxEntries / summary). Both endpoints are mocked
// with `{ logs: [...] }` here, the same body shape the rest of the suite uses
// for them; the bare-array and `{ entries: [...] }` containers are covered by
// the container-detection cases.

type LogResult = {
  ok: boolean;
  status?: number;
  data?: Record<string, unknown>;
  error?: string;
  rawBody?: string;
};

const START = "2026-04-01T00:00:00Z";
const END = "2026-04-15T00:00:00Z";

const netTool = () => findTool(auditTools, "tailscale_get_network_flow_logs");
const auditTool = () => findTool(auditTools, "tailscale_get_audit_log");
const netHandler = () => netTool().handler as (i: Record<string, unknown>) => Promise<LogResult>;
const auditHandler = () => auditTool().handler as (i: Record<string, unknown>) => Promise<LogResult>;

/** Stub fetch with a fixed body and return every URL requested. */
function stubBody(body: unknown): string[] {
  const urls: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    urls.push(typeof input === "string" ? input : input.toString());
    return mockFetchResponse(200, body);
  };
  return urls;
}

/** Stub fetch with a fixed non-200 status and body; returns every URL requested. */
function stubStatus(status: number, body: unknown): string[] {
  const urls: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    urls.push(typeof input === "string" ? input : input.toString());
    return mockFetchResponse(status, body);
  };
  return urls;
}

const flowEntry = (nodeId: string, logged: string, extra: Record<string, unknown> = {}) => ({
  nodeId,
  logged,
  ...extra,
});

const auditEntry = (eventType: string, created: string, extra: Record<string, unknown> = {}) => ({
  eventType,
  created,
  ...extra,
});

describe("tailscale_get_network_flow_logs bounding", () => {
  installToolTestHarness();

  it("returns the API body unchanged when no bounding option is supplied", async () => {
    // Same body the rest of the suite mocks for this endpoint. With none of
    // maxEntries/nodeId/summary the handler must hand back exactly what apiGet
    // returned -- no `returned`/`total`/`truncated` keys bolted on.
    const body = { logs: [flowEntry("n-a", "2026-04-02T00:00:00Z")], other: "kept" };
    const urls = stubBody(body);
    const res = await netHandler()({ start: START, end: END });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, body);
    assert.ok(urls[0]?.includes("/logging/network"));
    assert.ok(!urls[0]?.includes("maxEntries"));
    assert.ok(!urls[0]?.includes("nodeId"));
  });

  it("truncates to maxEntries and reports returned/total/truncated", async () => {
    const entries = Array.from({ length: 5 }, (_, i) => flowEntry(`n-${i}`, "2026-04-02T00:00:00Z"));
    stubBody({ logs: entries, requestId: "r-1" });
    const res = await netHandler()({ start: START, end: END, maxEntries: 2 });
    assert.equal(res.ok, true);
    assert.equal(res.data?.total, 5);
    assert.equal(res.data?.matched, 5);
    assert.equal(res.data?.returned, 2);
    assert.equal(res.data?.truncated, true);
    assert.equal((res.data?.logs as unknown[])?.length, 2);
    // Other fields on the object body survive the transform.
    assert.equal(res.data?.requestId, "r-1");
  });

  it("reports truncated: false when the entries fit under maxEntries", async () => {
    stubBody({ logs: [flowEntry("n-a", "2026-04-02T00:00:00Z")] });
    const res = await netHandler()({ start: START, end: END, maxEntries: 10 });
    assert.equal(res.data?.total, 1);
    assert.equal(res.data?.returned, 1);
    assert.equal(res.data?.truncated, false);
  });

  it("defaults maxEntries to 200 when only nodeId or summary is supplied", async () => {
    const entries = Array.from({ length: 250 }, (_, i) => flowEntry("n-a", "2026-04-02T00:00:00Z", { i }));
    stubBody({ logs: entries });
    const res = await netHandler()({ start: START, end: END, nodeId: "n-a" });
    assert.equal(res.data?.returned, 200);
    assert.equal(res.data?.truncated, true);
  });

  it("filters client-side on nodeId with no node query parameter on the wire", async () => {
    const entries = [
      flowEntry("n-a", "2026-04-02T00:00:00Z"),
      flowEntry("n-b", "2026-04-02T01:00:00Z"),
      { logged: "2026-04-02T02:00:00Z" }, // no nodeId:
    ];
    const urls = stubBody({ logs: entries });
    const res = await netHandler()({ start: START, end: END, nodeId: "n-a" });
    assert.equal(res.data?.total, 3);
    assert.equal(res.data?.matched, 1);
    assert.equal(res.data?.returned, 1);
    const kept = res.data?.logs as Array<Record<string, unknown>>;
    assert.equal(kept.length, 1);
    assert.equal(kept[0]?.nodeId, "n-a");
    // The API documents only start and end -- the filter must not leak out as
    // an invented query parameter.
    assert.ok(!new URL(urls[0] ?? "").searchParams.has("nodeId"));
  });

  it("summary mode aggregates per-node counts and the observed time range instead of raw entries", async () => {
    const entries = [
      flowEntry("n-a", "2026-04-03T00:00:00Z"),
      flowEntry("n-a", "2026-04-01T12:00:00Z"),
      flowEntry("n-b", "2026-04-05T06:00:00Z"),
    ];
    stubBody({ logs: entries });
    const res = await netHandler()({ start: START, end: END, summary: true });
    assert.equal(res.ok, true);
    assert.equal(res.data?.total, 3);
    assert.equal("logs" in (res.data ?? {}), false, "summary mode must not ship raw entries");
    const summary = res.data?.summary as {
      total: number;
      perNode: Record<string, number>;
      timeRange: { earliest: string; latest: string } | null;
    };
    assert.equal(summary.total, 3);
    // The count map is null-prototype (prototype-key safe), so spread it into a
    // plain object before the strict deepEqual comparison.
    assert.deepEqual({ ...summary.perNode }, { "n-a": 2, "n-b": 1 });
    assert.deepEqual(summary.timeRange, { earliest: "2026-04-01T12:00:00Z", latest: "2026-04-05T06:00:00Z" });
  });

  it("summary mode buckets entries without a nodeId under unknown and reports a null range when no timestamps exist", async () => {
    stubBody({ logs: [{ foo: 1 }, { foo: 2 }] });
    const res = await netHandler()({ start: START, end: END, summary: true });
    const summary = res.data?.summary as {
      perNode: Record<string, number>;
      timeRange: { earliest: string; latest: string } | null;
    };
    assert.deepEqual({ ...summary.perNode }, { unknown: 2 });
    assert.equal(summary.timeRange, null);
  });

  it("passes an unrecognized body shape through unchanged and never throws", async () => {
    // Objects and arrays come through apiGet parsed as JSON; a non-JSON text
    // body never reaches a tool as `data` at all (apiGet reports ok:false with
    // the raw text), so the shapes to sweep are the JSON ones.
    for (const body of [{}, { logs: "not-an-array" }, { entries: null }, { unexpected: true }, 42, null]) {
      stubBody(body);
      const res = await netHandler()({ start: START, end: END, maxEntries: 5 });
      assert.equal(res.ok, true, `body ${JSON.stringify(body)} should stay ok`);
      assert.deepEqual(res.data, body);
    }
  });

  it("detects a bare-array body and returns the documented array-container shape", async () => {
    const body = [flowEntry("n-a", "2026-04-02T00:00:00Z"), flowEntry("n-a", "2026-04-03T00:00:00Z")];
    stubBody(body);
    const res = await netHandler()({ start: START, end: END, maxEntries: 1 });
    assert.equal(res.data?.total, 2);
    assert.equal(res.data?.returned, 1);
    assert.equal(res.data?.truncated, true);
    assert.equal((res.data?.logs as unknown[])?.length, 1);
  });

  it("detects an { entries: [...] } object body and drops the original container key", async () => {
    stubBody({ entries: [flowEntry("n-a", "2026-04-02T00:00:00Z")], note: "x" });
    const res = await netHandler()({ start: START, end: END, maxEntries: 1 });
    assert.equal(res.data?.total, 1);
    assert.equal(res.data?.returned, 1);
    assert.equal(res.data?.note, "x");
    assert.equal("entries" in (res.data ?? {}), false, "the untruncated container must not ride along");
  });

  it("passes a failed envelope through untouched even when bounding options are supplied", async () => {
    for (const status of [403, 500]) {
      stubStatus(status, { message: `boom ${status}` });
      const res = await netHandler()({ start: START, end: END, maxEntries: 5, nodeId: "n-a", summary: true });
      assert.equal(res.ok, false);
      assert.equal(res.status, status);
      assert.deepEqual(
        Object.keys(res).sort(),
        ["error", "etag", "ok", "status"],
        "the error envelope must not gain data/total/returned/truncated/summary keys",
      );
      assert.equal("data" in res, false, "a failed response must not carry a synthesized data object");
      assert.ok((res.error ?? "").includes(`boom ${status}`), `got ${res.error}`);
    }
  });

  it("summary mode combined with nodeId counts only matches, keeps total, and scopes timeRange to matches", async () => {
    const entries = [
      flowEntry("n-a", "2026-04-03T00:00:00Z"),
      flowEntry("n-b", "2026-04-01T00:00:00Z"), // outside the matched range
      flowEntry("n-a", "2026-04-05T00:00:00Z"),
      flowEntry("n-b", "2026-04-09T00:00:00Z"), // outside the matched range
      { logged: "2026-04-07T00:00:00Z" }, // no nodeId: dropped by the filter
    ];
    stubBody({ logs: entries });
    const res = await netHandler()({ start: START, end: END, summary: true, nodeId: "n-a" });
    assert.equal(res.ok, true);
    assert.equal(res.data?.total, 5, "total stays the full count received from the API");
    assert.equal(res.data?.matched, 2);
    assert.equal("logs" in (res.data ?? {}), false, "summary mode must not ship raw entries");
    const summary = res.data?.summary as {
      total: number;
      matched: number;
      perNode: Record<string, number>;
      timeRange: { earliest: string; latest: string } | null;
    };
    assert.equal(summary.total, 5);
    assert.equal(summary.matched, 2);
    assert.deepEqual({ ...summary.perNode }, { "n-a": 2 });
    assert.deepEqual(summary.timeRange, { earliest: "2026-04-03T00:00:00Z", latest: "2026-04-05T00:00:00Z" });
  });

  it("handles an empty entries array with maxEntries and with summary", async () => {
    stubBody({ logs: [] });
    const truncatedRes = await netHandler()({ start: START, end: END, maxEntries: 10 });
    assert.equal(truncatedRes.ok, true);
    assert.deepEqual(truncatedRes.data, { logs: [], total: 0, matched: 0, returned: 0, truncated: false });

    stubBody({ logs: [] });
    const summaryRes = await netHandler()({ start: START, end: END, summary: true });
    assert.equal(summaryRes.ok, true);
    assert.equal(summaryRes.data?.total, 0);
    assert.equal(summaryRes.data?.matched, 0);
    assert.equal("logs" in (summaryRes.data ?? {}), false, "summary mode must not ship raw entries");
    const summary = summaryRes.data?.summary as {
      total: number;
      matched: number;
      perNode: Record<string, number>;
      timeRange: unknown;
    };
    assert.equal(summary.total, 0);
    assert.equal(summary.matched, 0);
    assert.deepEqual({ ...summary.perNode }, {});
    assert.equal(summary.timeRange, null);
  });

  it("prefers logs over entries and drops both container keys from the returned data", async () => {
    const logs = [flowEntry("n-from-logs", "2026-04-02T00:00:00Z")];
    const entries = [
      flowEntry("n-from-entries", "2026-04-03T00:00:00Z"),
      flowEntry("n-from-entries", "2026-04-04T00:00:00Z"),
    ];
    stubBody({ logs, entries, other: "kept" });
    const res = await netHandler()({ start: START, end: END, maxEntries: 200 });
    assert.equal(res.ok, true);
    assert.equal(res.data?.total, 1, "logs wins over entries");
    assert.equal(res.data?.other, "kept");
    assert.equal("entries" in (res.data ?? {}), false, "the untruncated entries container must not ride along");
    const kept = res.data?.logs as Array<Record<string, unknown>>;
    assert.equal(kept.length, 1);
    assert.equal(kept[0]?.nodeId, "n-from-logs");

    stubBody({ logs, entries, other: "kept" });
    const summaryRes = await netHandler()({ start: START, end: END, summary: true });
    assert.equal(summaryRes.data?.total, 1, "summary uses logs when both containers are present");
    assert.equal(summaryRes.data?.other, "kept");
    assert.equal("logs" in (summaryRes.data ?? {}), false);
    assert.equal("entries" in (summaryRes.data ?? {}), false);
    const summary = summaryRes.data?.summary as { perNode: Record<string, number> };
    assert.deepEqual({ ...summary.perNode }, { "n-from-logs": 1 });
  });

  it("bases truncated on matched rather than total", async () => {
    // 5 entries in total, only 2 match n-a; maxEntries 200 fits both, so
    // nothing was cut even though total (5) exceeds matched (2).
    const entries = [
      flowEntry("n-a", "2026-04-02T00:00:00Z"),
      flowEntry("n-b", "2026-04-02T01:00:00Z"),
      flowEntry("n-a", "2026-04-02T02:00:00Z"),
      flowEntry("n-b", "2026-04-02T03:00:00Z"),
      flowEntry("n-c", "2026-04-02T04:00:00Z"),
    ];
    stubBody({ logs: entries });
    const res = await netHandler()({ start: START, end: END, nodeId: "n-a", maxEntries: 200 });
    assert.equal(res.data?.total, 5);
    assert.equal(res.data?.matched, 2);
    assert.equal(res.data?.returned, 2);
    assert.equal(res.data?.truncated, false, "truncated keys off matched, not total");
  });

  it("validates the new schema inputs: maxEntries bounds and a non-empty nodeId", async () => {
    const schema = netTool().inputSchema as { safeParse: (v: unknown) => { success: boolean } };
    assert.equal(schema.safeParse({ start: START, maxEntries: 0 }).success, false);
    assert.equal(schema.safeParse({ start: START, maxEntries: 2001 }).success, false);
    assert.equal(schema.safeParse({ start: START, maxEntries: 1.5 }).success, false);
    assert.equal(schema.safeParse({ start: START, maxEntries: 2000 }).success, true);
    assert.equal(schema.safeParse({ start: START, nodeId: "   " }).success, false);
    assert.equal(schema.safeParse({ start: START, nodeId: "n-a" }).success, true);
    assert.equal(schema.safeParse({ start: START, summary: true }).success, true);
  });
});

describe("tailscale_get_audit_log bounding", () => {
  installToolTestHarness();

  it("returns the API body unchanged when no bounding option is supplied", async () => {
    const body = { logs: [auditEntry("NODE.CREATE", "2026-04-02T00:00:00Z")], cursor: "c-1" };
    const urls = stubBody(body);
    const res = await auditHandler()({ start: START, end: END });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, body);
    assert.ok(urls[0]?.includes("/logging/configuration"));
    assert.ok(!urls[0]?.includes("maxEntries"));
  });

  it("truncates to maxEntries and reports returned/total/truncated", async () => {
    const entries = Array.from({ length: 4 }, () => auditEntry("NODE.CREATE", "2026-04-02T00:00:00Z"));
    stubBody({ logs: entries, cursor: "c-2" });
    const res = await auditHandler()({ start: START, end: END, maxEntries: 3 });
    assert.equal(res.data?.total, 4);
    assert.equal(res.data?.matched, 4);
    assert.equal(res.data?.returned, 3);
    assert.equal(res.data?.truncated, true);
    assert.equal(res.data?.cursor, "c-2");
  });

  it("keeps the existing filters working alongside maxEntries", async () => {
    const urls = stubBody({ logs: [auditEntry("ACL.UPDATE", "2026-04-02T00:00:00Z")] });
    await auditHandler()({ start: START, end: END, event: ["ACL.UPDATE"], maxEntries: 5 });
    const params = new URL(urls[0] ?? "").searchParams;
    assert.equal(params.get("event"), "ACL.UPDATE");
    assert.equal(params.get("maxEntries"), null, "maxEntries is client-side only");
  });

  it("summary mode aggregates per-event-type counts and the observed time range", async () => {
    const entries = [
      auditEntry("NODE.CREATE", "2026-04-04T00:00:00Z"),
      auditEntry("NODE.CREATE", "2026-04-02T00:00:00Z"),
      auditEntry("ACL.UPDATE", "2026-04-06T00:00:00Z"),
      // `event` is the fallback when `eventType` is absent.
      { event: "KEY.CREATE", created: "2026-04-03T00:00:00Z" },
      // Neither field nor a timestamp: bucketed as unknown, excluded from range.
      { actor: "someone" },
    ];
    stubBody({ logs: entries });
    const res = await auditHandler()({ start: START, end: END, summary: true });
    assert.equal(res.ok, true);
    assert.equal(res.data?.total, 5);
    assert.equal("logs" in (res.data ?? {}), false, "summary mode must not ship raw entries");
    const summary = res.data?.summary as {
      total: number;
      eventTypes: Record<string, number>;
      timeRange: { earliest: string; latest: string } | null;
    };
    assert.equal(summary.total, 5);
    assert.deepEqual({ ...summary.eventTypes }, { "NODE.CREATE": 2, "ACL.UPDATE": 1, "KEY.CREATE": 1, unknown: 1 });
    assert.deepEqual(summary.timeRange, { earliest: "2026-04-02T00:00:00Z", latest: "2026-04-06T00:00:00Z" });
  });

  it("counts prototype-named buckets as plain keys without inherited members", async () => {
    // A bucket named "constructor"/"toString"/"__proto__" would read Object
    // members from a `{}` map: `counts["constructor"] ?? 0` is a function, so
    // Object + 1 yields "function Object() { [native code] }1", and assigning
    // "__proto__" mutates the prototype instead of counting.
    const entries = [
      auditEntry("constructor", "2026-04-02T00:00:00Z"),
      auditEntry("constructor", "2026-04-02T00:00:00Z"),
      auditEntry("__proto__", "2026-04-02T00:00:00Z"),
      auditEntry("toString", "2026-04-02T00:00:00Z"),
    ];
    stubBody({ logs: entries });
    const res = await auditHandler()({ start: START, end: END, summary: true });
    const summary = res.data?.summary as { eventTypes: Record<string, number> };
    // JSON round-trip: a plain-prototype object with the counts, no mangled
    // values and no duplicate keys ("__proto__" as an own key survives).
    assert.deepEqual(
      JSON.parse(JSON.stringify(summary.eventTypes)),
      JSON.parse('{"constructor":2,"__proto__":1,"toString":1}'),
    );
    // The map itself is null-prototype, and reads back plain numbers.
    assert.equal(Object.getPrototypeOf(summary.eventTypes), null);
    assert.equal(summary.eventTypes.constructor, 2);
    assert.equal(summary.eventTypes.toString, 1);
    assert.equal(Object.hasOwn(summary.eventTypes, "__proto__"), true);
  });

  it("same prototype-key handling for per-node flow-log buckets", async () => {
    stubBody({
      logs: [flowEntry("constructor", "2026-04-02T00:00:00Z"), flowEntry("__proto__", "2026-04-02T00:00:00Z")],
    });
    const res = await netHandler()({ start: START, end: END, summary: true });
    const summary = res.data?.summary as { perNode: Record<string, number> };
    assert.deepEqual(JSON.parse(JSON.stringify(summary.perNode)), JSON.parse('{"constructor":1,"__proto__":1}'));
    assert.equal(Object.getPrototypeOf(summary.perNode), null);
  });

  it("composes the event bucket from target.type, action and target.property when no event field exists", async () => {
    // The shape a real configuration audit entry carries: no `event`/`eventType`,
    // event name composed as [target.type, action, target.property].filter(Boolean).join(".").
    const entries = [
      { action: "CREATE", target: { type: "NODE" }, created: "2026-04-02T00:00:00Z" },
      { action: "CREATE", target: { type: "NODE" }, created: "2026-04-02T01:00:00Z" },
      { action: "UPDATE", target: { type: "TAILNET", property: "ACL" }, created: "2026-04-03T00:00:00Z" },
      { action: "UPDATE", target: { type: "TAILNET", property: "DNS_CONFIG" }, timestamp: "2026-04-04T00:00:00Z" },
      // Explicit eventType/event still take precedence over a composed name.
      { eventType: "EXPLICIT.TYPE", action: "X", target: { type: "NODE" }, created: "2026-04-05T00:00:00Z" },
      { event: "EXPLICIT.EVENT", action: "X", target: { type: "NODE" }, created: "2026-04-05T01:00:00Z" },
      // Only one composable part, and nothing at all.
      { action: "LOGOUT", created: "2026-04-06T00:00:00Z" },
      { target: { type: "USER" }, created: "2026-04-06T01:00:00Z" },
      { actor: "someone" },
    ];
    stubBody({ logs: entries });
    const res = await auditHandler()({ start: START, end: END, summary: true });
    const summary = res.data?.summary as {
      eventTypes: Record<string, number>;
      timeRange: { earliest: string; latest: string } | null;
    };
    assert.deepEqual(
      { ...summary.eventTypes },
      {
        "NODE.CREATE": 2,
        "TAILNET.UPDATE.ACL": 1,
        "TAILNET.UPDATE.DNS_CONFIG": 1,
        "EXPLICIT.TYPE": 1,
        "EXPLICIT.EVENT": 1,
        LOGOUT: 1,
        USER: 1,
        unknown: 1,
      },
    );
    assert.deepEqual(summary.timeRange, { earliest: "2026-04-02T00:00:00Z", latest: "2026-04-06T01:00:00Z" });
  });

  it("finds audit timestamps under the extended fallback keys, first parseable key wins", async () => {
    const entries = [
      { eventType: "A", timestamp: "2026-04-02T00:00:00Z" },
      { eventType: "A", when: "2026-04-03T00:00:00Z" },
      { eventType: "A", time: "2026-04-04T00:00:00Z" },
      { eventType: "A", logged: "2026-04-05T00:00:00Z" },
      // Unparseable higher-priority key falls through to the next one.
      { eventType: "A", created: "not-a-date", logged: "2026-04-06T00:00:00Z" },
      // Priority: created beats timestamp on the same entry.
      { eventType: "A", created: "2026-04-07T00:00:00Z", timestamp: "2026-01-01T00:00:00Z" },
    ];
    stubBody({ logs: entries });
    const res = await auditHandler()({ start: START, end: END, summary: true });
    const summary = res.data?.summary as { timeRange: { earliest: string; latest: string } | null };
    assert.deepEqual(summary.timeRange, { earliest: "2026-04-02T00:00:00Z", latest: "2026-04-07T00:00:00Z" });
  });

  it("builds the summary from all entries received, not from a truncated slice", async () => {
    const entries = Array.from({ length: 10 }, () => auditEntry("NODE.CREATE", "2026-04-02T00:00:00Z"));
    stubBody({ logs: entries });
    const res = await auditHandler()({ start: START, end: END, summary: true, maxEntries: 2 });
    const summary = res.data?.summary as { total: number; eventTypes: Record<string, number> };
    assert.equal(res.data?.total, 10);
    assert.equal(summary.total, 10);
    assert.deepEqual({ ...summary.eventTypes }, { "NODE.CREATE": 10 });
  });

  it("passes an unrecognized body shape through unchanged", async () => {
    for (const body of [{}, { logs: 5 }, { entries: "x" }, { unexpected: true }, null, 42]) {
      stubBody(body);
      const res = await auditHandler()({ start: START, end: END, maxEntries: 5 });
      assert.equal(res.ok, true, `body ${JSON.stringify(body)} should stay ok`);
      assert.deepEqual(res.data, body);
    }
  });

  it("handles a bare-array audit body", async () => {
    stubBody([auditEntry("NODE.CREATE", "2026-04-02T00:00:00Z"), auditEntry("NODE.DELETE", "2026-04-03T00:00:00Z")]);
    const res = await auditHandler()({ start: START, end: END, summary: true });
    const summary = res.data?.summary as { eventTypes: Record<string, number> };
    assert.equal(res.data?.total, 2);
    assert.deepEqual({ ...summary.eventTypes }, { "NODE.CREATE": 1, "NODE.DELETE": 1 });
  });

  it("passes a failed envelope through untouched even when maxEntries and summary are supplied", async () => {
    for (const status of [403, 500]) {
      stubStatus(status, { message: `boom ${status}` });
      const res = await auditHandler()({ start: START, end: END, maxEntries: 5, summary: true });
      assert.equal(res.ok, false);
      assert.equal(res.status, status);
      assert.deepEqual(
        Object.keys(res).sort(),
        ["error", "etag", "ok", "status"],
        "the error envelope must not gain data/total/returned/truncated/summary keys",
      );
      assert.equal("data" in res, false, "a failed response must not carry a synthesized data object");
      assert.ok((res.error ?? "").includes(`boom ${status}`), `got ${res.error}`);
    }
  });

  it("handles an empty entries array with maxEntries and with summary", async () => {
    stubBody({ logs: [] });
    const truncatedRes = await auditHandler()({ start: START, end: END, maxEntries: 10 });
    assert.equal(truncatedRes.ok, true);
    assert.deepEqual(truncatedRes.data, { logs: [], total: 0, matched: 0, returned: 0, truncated: false });

    stubBody({ logs: [] });
    const summaryRes = await auditHandler()({ start: START, end: END, summary: true });
    assert.equal(summaryRes.ok, true);
    assert.equal(summaryRes.data?.total, 0);
    assert.equal(summaryRes.data?.matched, 0);
    assert.equal("logs" in (summaryRes.data ?? {}), false, "summary mode must not ship raw entries");
    const summary = summaryRes.data?.summary as {
      total: number;
      matched: number;
      eventTypes: Record<string, number>;
      timeRange: unknown;
    };
    assert.equal(summary.total, 0);
    assert.equal(summary.matched, 0);
    assert.deepEqual({ ...summary.eventTypes }, {});
    assert.equal(summary.timeRange, null);
  });

  it("prefers logs over entries and drops both container keys from the returned data", async () => {
    const logs = [auditEntry("FROM_LOGS", "2026-04-02T00:00:00Z")];
    const entries = [
      auditEntry("FROM_ENTRIES", "2026-04-03T00:00:00Z"),
      auditEntry("FROM_ENTRIES", "2026-04-04T00:00:00Z"),
    ];
    stubBody({ logs, entries, cursor: "kept" });
    const res = await auditHandler()({ start: START, end: END, maxEntries: 200 });
    assert.equal(res.ok, true);
    assert.equal(res.data?.total, 1, "logs wins over entries");
    assert.equal(res.data?.cursor, "kept");
    assert.equal("entries" in (res.data ?? {}), false, "the untruncated entries container must not ride along");
    const kept = res.data?.logs as Array<Record<string, unknown>>;
    assert.equal(kept.length, 1);
    assert.equal(kept[0]?.eventType, "FROM_LOGS");

    stubBody({ logs, entries, cursor: "kept" });
    const summaryRes = await auditHandler()({ start: START, end: END, summary: true });
    assert.equal(summaryRes.data?.total, 1, "summary uses logs when both containers are present");
    assert.equal(summaryRes.data?.cursor, "kept");
    assert.equal("logs" in (summaryRes.data ?? {}), false);
    assert.equal("entries" in (summaryRes.data ?? {}), false);
    const summary = summaryRes.data?.summary as { eventTypes: Record<string, number> };
    assert.deepEqual({ ...summary.eventTypes }, { FROM_LOGS: 1 });
  });

  it("skips non-record entries and non-string timestamps, falling through to the next key", async () => {
    const entries = [
      null,
      "x",
      42,
      // Numeric epoch `created` is skipped; the string `timestamp` is used.
      { eventType: "A", created: 1700000000000, timestamp: "2026-04-02T00:00:00Z" },
      // Null `created` is skipped; falls through to `logged`.
      { eventType: "B", created: null, logged: "2026-04-03T00:00:00Z" },
      // Unparseable string falls through to `when`.
      { eventType: "C", created: "not-a-date", when: "2026-04-04T00:00:00Z" },
      // Boolean and numeric timestamp values only: excluded from the range.
      { eventType: "D", created: true, timestamp: 1700000000001 },
    ];
    stubBody({ logs: entries });
    const res = await auditHandler()({ start: START, end: END, summary: true });
    assert.equal(res.ok, true);
    assert.equal(res.data?.total, 7);
    const summary = res.data?.summary as {
      eventTypes: Record<string, number>;
      timeRange: { earliest: string; latest: string } | null;
    };
    assert.deepEqual({ ...summary.eventTypes }, { A: 1, B: 1, C: 1, D: 1, unknown: 3 });
    assert.deepEqual(summary.timeRange, { earliest: "2026-04-02T00:00:00Z", latest: "2026-04-04T00:00:00Z" });
  });

  it("reports a null timeRange when entries only carry numeric timestamps", async () => {
    stubBody({
      logs: [
        { eventType: "A", created: 1700000000000 },
        { eventType: "B", created: 1700000001000, timestamp: 1700000002000 },
      ],
    });
    const res = await auditHandler()({ start: START, end: END, summary: true });
    assert.equal(res.ok, true);
    const summary = res.data?.summary as { timeRange: unknown };
    assert.equal(summary.timeRange, null, "numeric timestamps are not parsed; no string timestamp means no range");
  });

  it("validates the new schema inputs: maxEntries bounds and summary boolean", async () => {
    const schema = auditTool().inputSchema as { safeParse: (v: unknown) => { success: boolean } };
    assert.equal(schema.safeParse({ start: START, maxEntries: 0 }).success, false);
    assert.equal(schema.safeParse({ start: START, maxEntries: 2001 }).success, false);
    assert.equal(schema.safeParse({ start: START, maxEntries: 2000 }).success, true);
    assert.equal(schema.safeParse({ start: START, summary: "yes" }).success, false);
  });
});
