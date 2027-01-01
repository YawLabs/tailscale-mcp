import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findTool, installToolTestHarness, mockFetchResponse } from "../tool-test-harness.js";
import { webhookTools } from "./webhooks.js";

// Read-back verification on tailscale_update_webhook.
//
// The PATCH may return 200 while silently ignoring a field (endpointUrl is not
// in the spec's PATCH body). The handler therefore GETs the same webhook after
// a successful PATCH and compares what came back against what was requested.
// These tests drive the fetch seam directly and answer PATCH and GET
// differently, so the comparison -- not just the request path -- is exercised.

type UpdateResult = {
  ok: boolean;
  status?: number;
  data?: {
    applied: boolean | null;
    results?: { endpointUrl: string; subscriptions: string };
    webhook?: Record<string, unknown>;
    verification?: { error: string; note: string };
  };
};

type Captured = { method: string; url: string; body?: string };

const updateWebhook = findTool(webhookTools, "tailscale_update_webhook");
const updateHandler = updateWebhook.handler as (input: {
  webhookId: string;
  endpointUrl?: string;
  subscriptions?: string[];
}) => Promise<UpdateResult>;

/**
 * Stub fetch: answer PATCH with `patchBody` 200, then GET (the read-back) with
 * `getOutcome`. Records every request so path/method can be asserted.
 */
function stubUpdateAndReadBack(
  patchBody: Record<string, unknown>,
  getOutcome: { status: number; body: unknown },
): Captured[] {
  const requests: Captured[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    requests.push({ method, url, body: init?.body === undefined ? undefined : String(init.body) });
    if (method === "PATCH") return mockFetchResponse(200, patchBody);
    return mockFetchResponse(getOutcome.status, getOutcome.body);
  };
  return requests;
}

describe("tailscale_update_webhook read-back verification", () => {
  installToolTestHarness();

  it("reports endpointUrl as applied when the read-back carries the new URL", async () => {
    const requests = stubUpdateAndReadBack(
      { id: "wh-123" },
      {
        status: 200,
        body: { id: "wh-123", endpointUrl: "https://new.example.com/hook", subscriptions: ["nodeCreated"] },
      },
    );

    const res = await updateHandler({ webhookId: "wh-123", endpointUrl: "https://new.example.com/hook" });

    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.data?.applied, true);
    assert.deepEqual(res.data?.results, { endpointUrl: "applied", subscriptions: "not_requested" });
    assert.equal(res.data?.webhook?.endpointUrl, "https://new.example.com/hook");
    assert.deepEqual(
      requests.map((r) => r.method),
      ["PATCH", "GET"],
      "the PATCH is followed by exactly one read-back GET",
    );
    assert.ok(requests[0]?.url.endsWith("/webhooks/wh-123"), `got ${requests[0]?.url}`);
    assert.ok(requests[1]?.url.endsWith("/webhooks/wh-123"), `read-back got ${requests[1]?.url}`);
  });

  it("marks endpointUrl as ignored when the API returns 200 but keeps the old URL", async () => {
    stubUpdateAndReadBack(
      { id: "wh-123" },
      {
        status: 200,
        body: { id: "wh-123", endpointUrl: "https://old.example.com/hook", subscriptions: ["nodeCreated"] },
      },
    );

    const res = await updateHandler({ webhookId: "wh-123", endpointUrl: "https://new.example.com/hook" });

    assert.equal(res.ok, true);
    assert.equal(res.data?.applied, false, "a requested field that did not land makes applied false");
    assert.deepEqual(res.data?.results, { endpointUrl: "ignored", subscriptions: "not_requested" });
    assert.equal(res.data?.webhook?.endpointUrl, "https://old.example.com/hook");
  });

  it("reports subscriptions as applied regardless of the order the read-back returns them", async () => {
    stubUpdateAndReadBack(
      { id: "wh-123" },
      {
        status: 200,
        // Different order (and a repeated idempotent lookup on the requested
        // side) must still compare equal as SETS.
        body: {
          id: "wh-123",
          endpointUrl: "https://old.example.com/hook",
          subscriptions: ["policyUpdate", "nodeCreated"],
        },
      },
    );

    const res = await updateHandler({
      webhookId: "wh-123",
      subscriptions: ["nodeCreated", "policyUpdate", "nodeCreated"],
    });

    assert.equal(res.ok, true);
    assert.equal(res.data?.applied, true);
    assert.deepEqual(res.data?.results, { endpointUrl: "not_requested", subscriptions: "applied" });
    assert.deepEqual(res.data?.webhook?.subscriptions, ["policyUpdate", "nodeCreated"]);
  });

  it("still returns ok for the PATCH when the read-back GET fails, with applied null and a verification note", async () => {
    const requests = stubUpdateAndReadBack({ id: "wh-123" }, { status: 500, body: { message: "internal error" } });

    const res = await updateHandler({ webhookId: "wh-123", endpointUrl: "https://new.example.com/hook" });

    assert.equal(res.ok, true, "the PATCH succeeded, so the overall result stays ok");
    assert.equal(res.status, 200);
    assert.equal(res.data?.applied, null);
    assert.equal(res.data?.results, undefined, "an unconfirmed read-back has no per-field verdicts");
    assert.equal(res.data?.webhook, undefined);
    assert.equal(
      res.data?.verification?.note,
      "the PATCH succeeded but the read-back failed, so the change is unconfirmed",
    );
    assert.match(res.data?.verification?.error ?? "", /internal error/);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["PATCH", "GET"],
      "a failed read-back must not trigger retries beyond the client's own GET handling",
    );
  });

  it("reports requested subscriptions as ignored when the read-back omits subscriptions entirely", async () => {
    stubUpdateAndReadBack(
      { id: "wh-123" },
      { status: 200, body: { id: "wh-123", endpointUrl: "https://x.example/h" } },
    );

    const res = await updateHandler({ webhookId: "wh-123", subscriptions: ["nodeCreated"] });

    assert.equal(res.ok, true);
    assert.equal(res.data?.applied, false);
    assert.deepEqual(res.data?.results, { endpointUrl: "not_requested", subscriptions: "ignored" });
  });

  it("reports requested subscriptions as ignored when the read-back subscriptions is not an array", async () => {
    for (const subscriptions of ["nodeCreated", 42, { 0: "nodeCreated" }, null]) {
      stubUpdateAndReadBack({ id: "wh-123" }, { status: 200, body: { id: "wh-123", subscriptions } });

      const res = await updateHandler({ webhookId: "wh-123", subscriptions: ["nodeCreated"] });

      assert.equal(res.ok, true, `subscriptions=${JSON.stringify(subscriptions)} must not throw`);
      assert.equal(res.data?.applied, false);
      assert.deepEqual(
        res.data?.results,
        { endpointUrl: "not_requested", subscriptions: "ignored" },
        `subscriptions=${JSON.stringify(subscriptions)} cannot match as a set`,
      );
    }
  });

  it("falls back to HTTP <status> when the failed read-back has an empty body", async () => {
    stubUpdateAndReadBack({ id: "wh-123" }, { status: 500, body: "" });

    const res = await updateHandler({ webhookId: "wh-123", endpointUrl: "https://new.example.com/hook" });

    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.data?.applied, null);
    assert.equal(res.data?.verification?.error, "HTTP 500");
    assert.equal(
      res.data?.verification?.note,
      "the PATCH succeeded but the read-back failed, so the change is unconfirmed",
    );
  });

  it("verifies both fields together and reports each independently", async () => {
    stubUpdateAndReadBack(
      { id: "wh-123" },
      // Subscriptions landed; the URL did not.
      {
        status: 200,
        body: { id: "wh-123", endpointUrl: "https://old.example.com/hook", subscriptions: ["policyUpdate"] },
      },
    );

    const res = await updateHandler({
      webhookId: "wh-123",
      endpointUrl: "https://new.example.com/hook",
      subscriptions: ["policyUpdate"],
    });

    assert.equal(res.ok, true);
    assert.equal(res.data?.applied, false, "one ignored field makes applied false");
    assert.deepEqual(res.data?.results, { endpointUrl: "ignored", subscriptions: "applied" });
    assert.deepEqual(res.data?.webhook, {
      id: "wh-123",
      endpointUrl: "https://old.example.com/hook",
      subscriptions: ["policyUpdate"],
    });
  });

  it("marks subscriptions as ignored when the read-back set differs from what was requested", async () => {
    stubUpdateAndReadBack(
      { id: "wh-123" },
      {
        status: 200,
        body: { id: "wh-123", endpointUrl: "https://old.example.com/hook", subscriptions: ["nodeCreated"] },
      },
    );

    const res = await updateHandler({ webhookId: "wh-123", subscriptions: ["nodeCreated", "policyUpdate"] });

    assert.equal(res.ok, true);
    assert.equal(res.data?.applied, false);
    assert.deepEqual(res.data?.results, { endpointUrl: "not_requested", subscriptions: "ignored" });
  });

  it("ignores the always-on default subscriptions the read-back always carries", async () => {
    // Tailscale always includes test/webhookUpdated/webhookDeleted on every
    // webhook; they cannot be disabled, so they must not make a matching
    // request look ignored.
    stubUpdateAndReadBack(
      { id: "wh-123" },
      {
        status: 200,
        body: {
          id: "wh-123",
          endpointUrl: "https://old.example.com/hook",
          subscriptions: ["nodeCreated", "webhookUpdated", "webhookDeleted", "test"],
        },
      },
    );

    const res = await updateHandler({ webhookId: "wh-123", subscriptions: ["nodeCreated"] });

    assert.equal(res.ok, true);
    assert.equal(res.data?.applied, true, "the always-on defaults must not count as a mismatch");
    assert.deepEqual(res.data?.results, { endpointUrl: "not_requested", subscriptions: "applied" });
  });

  it("still requires an always-on default that the caller explicitly requested", async () => {
    stubUpdateAndReadBack(
      { id: "wh-123" },
      { status: 200, body: { id: "wh-123", subscriptions: ["nodeCreated", "webhookUpdated", "webhookDeleted"] } },
    );

    const res = await updateHandler({ webhookId: "wh-123", subscriptions: ["nodeCreated", "test"] });

    assert.equal(res.ok, true);
    assert.equal(res.data?.applied, false, "a requested default missing from the read-back is still a mismatch");
    assert.deepEqual(res.data?.results, { endpointUrl: "not_requested", subscriptions: "ignored" });
  });

  it("treats an empty 2xx read-back as unconfirmed (applied null), not as everything ignored", async () => {
    // apiRequest returns ok:true with no `data` for an empty 2xx body.
    stubUpdateAndReadBack({ id: "wh-123" }, { status: 200, body: "" as unknown as Record<string, unknown> });

    const res = await updateHandler({
      webhookId: "wh-123",
      endpointUrl: "https://new.example.com/hook",
      subscriptions: ["nodeCreated"],
    });

    assert.equal(res.ok, true, "the PATCH succeeded, so the overall result stays ok");
    assert.equal(res.status, 200);
    assert.equal(res.data?.applied, null);
    assert.equal(res.data?.results, undefined, "an unconfirmed read-back has no per-field verdicts");
    assert.equal(res.data?.webhook, undefined);
    assert.equal(res.data?.verification?.error, "read-back returned no webhook object");
    assert.equal(
      res.data?.verification?.note,
      "the PATCH succeeded but the read-back returned no usable body, so the change is unconfirmed",
    );
  });

  it("treats a non-object (array) read-back as unconfirmed (applied null)", async () => {
    stubUpdateAndReadBack(
      { id: "wh-123" },
      { status: 200, body: JSON.stringify([{ id: "wh-123" }]) as unknown as Record<string, unknown> },
    );

    const res = await updateHandler({ webhookId: "wh-123", subscriptions: ["nodeCreated"] });

    assert.equal(res.ok, true);
    assert.equal(res.data?.applied, null);
    assert.equal(res.data?.results, undefined);
    assert.equal(res.data?.verification?.error, "read-back returned no webhook object");
  });

  it("keeps the local guard: an empty body throws before touching the network", async () => {
    const requests = stubUpdateAndReadBack({}, { status: 200, body: {} });
    await assert.rejects(() => updateHandler({ webhookId: "wh-123" }), { message: /No fields to update/ });
    assert.equal(requests.length, 0, "validation runs before any request");
  });

  it("returns the PATCH failure envelope unchanged and issues no read-back", async () => {
    const requests: Captured[] = [];
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        method: init?.method ?? "GET",
        url: typeof input === "string" ? input : input.toString(),
      });
      return mockFetchResponse(400, { message: "bad request" });
    };

    const res = await updateHandler({ webhookId: "wh-123", endpointUrl: "https://new.example.com/hook" });

    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["PATCH"],
      "a failed PATCH has nothing to verify and must not GET",
    );
  });
});
