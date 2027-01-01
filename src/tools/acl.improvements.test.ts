import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findTool, installToolTestHarness, mockFetchResponse } from "../tool-test-harness.js";
import { aclTools } from "./acl.js";

/**
 * tailscale_get_acl's `details` mode and tailscale_apply_acl's guard sequence.
 * Both talk to endpoints whose success contract is "empty or `{}`" rather than
 * a status code alone, so these drive the fetch seam directly and assert BOTH
 * what went out (paths, headers, bodies) and that a refused guard sent NO write.
 */

const BASE_POLICY = '{"acls":[{"action":"accept","src":["alice@example.com"],"dst":["tag:prod:22"]}]}';
const PROPOSED_POLICY = '{"acls":[{"action":"accept","src":["alice@example.com"],"dst":[]}]}';
const ETAG = '"acl-etag-1"';

interface RecordedRequest {
  method: string;
  url: string;
  accept: string | null;
  contentType: string | null;
  ifMatch: string | null;
  body: string;
}

function record(input: RequestInfo | URL, init?: RequestInit): RecordedRequest {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const headers = new Headers(init?.headers);
  return {
    method: init?.method ?? "GET",
    url: `${url.pathname}${url.search}`,
    accept: headers.get("accept"),
    contentType: headers.get("content-type"),
    ifMatch: headers.get("if-match"),
    body: (init?.body as string) ?? "",
  };
}

describe("tailscale_get_acl details mode", () => {
  installToolTestHarness();

  it("requests ?details=true with Accept: application/json", async () => {
    const seen: RecordedRequest[] = [];
    const policyB64 = Buffer.from(BASE_POLICY, "utf8").toString("base64");
    globalThis.fetch = async (input, init) => {
      seen.push(record(input, init));
      return mockFetchResponse(200, { acl: policyB64, warnings: [], errors: [] }, { etag: ETAG });
    };
    const handler = findTool(aclTools, "tailscale_get_acl").handler;

    const res = (await handler({ details: true })) as {
      ok: boolean;
      etag?: string;
      data?: { acl?: string; aclDecoded?: string; warnings?: unknown[]; errors?: unknown[] };
      rawBody?: string;
    };

    assert.equal(res.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.method, "GET");
    assert.equal(seen[0]?.url, "/api/v2/tailnet/test.ts.net/acl?details=true");
    assert.equal(seen[0]?.accept, "application/json");
    // The raw fields are kept alongside the decoded copy, and no ETag footer is
    // stamped onto a JSON details body.
    assert.equal(res.data?.acl, policyB64);
    assert.equal(res.data?.aclDecoded, BASE_POLICY);
    assert.deepEqual(res.data?.warnings, []);
    assert.deepEqual(res.data?.errors, []);
    assert.equal(res.etag, ETAG);
    assert.equal(res.rawBody, undefined);
  });

  it("leaves the response unchanged when acl is missing, empty or not a string", async () => {
    const handler = findTool(aclTools, "tailscale_get_acl").handler;
    for (const body of [
      { warnings: [], errors: [] },
      { acl: "", warnings: [] },
      { acl: 42, warnings: [] },
    ]) {
      globalThis.fetch = async () => mockFetchResponse(200, body);
      const res = (await handler({ details: true })) as {
        ok: boolean;
        data?: Record<string, unknown>;
        rawBody?: string;
      };
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, body);
      assert.equal("aclDecoded" in (res.data ?? {}), false);
      assert.equal(res.rawBody, undefined, "rawBody would outrank data in wrapToolHandler");
    }
  });

  it("does not throw on an acl field that is not valid UTF-8", async () => {
    // Buffer.from(..., "base64") is lenient, so the throw comes from the fatal
    // UTF-8 decode -- which is exactly the failure mode a non-HuJSON payload
    // (random bytes) hits. The handler must return the body unchanged instead.
    const invalidUtf8 = Buffer.from([0xff, 0xfe, 0xfd]).toString("base64");
    globalThis.fetch = async () => mockFetchResponse(200, { acl: invalidUtf8, warnings: [], errors: [] });
    const handler = findTool(aclTools, "tailscale_get_acl").handler;
    const res = (await handler({ details: true })) as { ok: boolean; data?: Record<string, unknown> };
    assert.equal(res.ok, true);
    assert.equal(res.data?.acl, invalidUtf8);
    assert.equal("aclDecoded" in (res.data ?? {}), false);
  });

  it("returns the plain HuJSON policy untouched when the API ignores details", async () => {
    // The loud failure this replaces: Accept: application/json made apiRequest
    // JSON.parse a HuJSON body (comments / trailing commas) and turn a
    // successful GET into an ok:false "Unexpected token" error envelope.
    const hujson =
      '{\n  // a comment the API leaves in the plain policy\n  "acls": [{"action": "accept", "src": ["*"], "dst": ["*:*"],},],\n}\n';
    const seen: RecordedRequest[] = [];
    globalThis.fetch = async (request, init) => {
      seen.push(record(request, init));
      return mockFetchResponse(200, hujson, { etag: ETAG });
    };
    const handler = findTool(aclTools, "tailscale_get_acl").handler;
    const res = (await handler({ details: true })) as {
      ok: boolean;
      status?: number;
      etag?: string;
      rawBody?: string;
      data?: unknown;
      error?: string;
    };

    assert.equal(seen[0]?.accept, "application/json");
    assert.equal(res.ok, true, res.error ?? "");
    assert.equal(res.status, 200);
    assert.equal(res.rawBody, hujson, "the unimplemented details mode must return the plain policy verbatim");
    assert.equal(res.etag, ETAG);
    assert.equal(res.data, undefined);
  });

  it("passes a non-ok HTTP envelope through unchanged", async () => {
    // The details GET failing must reach the caller as the same envelope any
    // other GET failure returns -- status, error and rawBody intact, no data.
    globalThis.fetch = async () => mockFetchResponse(403, { message: "forbidden" }, { etag: ETAG });
    const handler = findTool(aclTools, "tailscale_get_acl").handler;
    const res = (await handler({ details: true })) as {
      ok: boolean;
      status?: number;
      error?: string;
      etag?: string;
      rawBody?: string;
      data?: unknown;
    };
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.equal(res.etag, ETAG);
    assert.equal(res.rawBody, JSON.stringify({ message: "forbidden" }));
    assert.match(res.error ?? "", /HTTP 403/);
    assert.equal(res.data, undefined);
  });

  it("returns a non-object JSON body (array or scalar) as data with no aclDecoded", async () => {
    const handler = findTool(aclTools, "tailscale_get_acl").handler;
    // Arrays and scalars parse fine but carry no `acl` field, so the handler
    // hands the parsed value back untouched.
    for (const body of [[1, 2, 3], "just a string", 42]) {
      // JSON-encode explicitly: mockFetchResponse passes a string body through
      // verbatim, which for a scalar string would be unparseable JSON.
      globalThis.fetch = async () => mockFetchResponse(200, JSON.stringify(body));
      const res = (await handler({ details: true })) as {
        ok: boolean;
        data?: unknown;
        rawBody?: string;
      };
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, body, `parsed ${JSON.stringify(body)} must be returned as data`);
      assert.equal(res.rawBody, undefined, "rawBody would outrank data in wrapToolHandler");
      if (res.data !== null && typeof res.data === "object") {
        assert.equal("aclDecoded" in (res.data as unknown as Record<string, unknown>), false);
      }
    }
  });

  it("leaves a plain non-base64 acl string undecoded (the field is decorative)", async () => {
    // Buffer.from(..., "base64") is lenient and ignores characters outside the
    // base64 alphabet, so "not base64!" decodes to bytes 9e 8b 5b 6a c7 ba,
    // which are not valid UTF-8 -- the fatal TextDecoder throws and the handler
    // returns the details body unchanged, `acl` included, with no aclDecoded.
    // The `acl` field is decorative: a non-base64 payload is never read as text.
    const plain = "not base64!";
    globalThis.fetch = async () => mockFetchResponse(200, { acl: plain, warnings: [], errors: [] });
    const handler = findTool(aclTools, "tailscale_get_acl").handler;
    const res = (await handler({ details: true })) as { ok: boolean; data?: Record<string, unknown> };
    assert.equal(res.ok, true);
    assert.equal(res.data?.acl, plain);
    assert.equal("aclDecoded" in (res.data ?? {}), false);
  });

  it("strips two stacked ETag footer blocks in one pass", async () => {
    // A stored policy that survived two get_acl round-trips carries two footer
    // blocks; both must come off so the footer cannot grow without bound.
    const footer = (etag: string) =>
      [
        "",
        `// ETag: ${etag}`,
        "// Pass this ETag to tailscale_update_acl when updating the policy.",
        "// (HuJSON treats // as a comment -- safe to leave in or strip before re-submitting.)",
        "",
      ].join("\n");
    const stacked = `${BASE_POLICY}${footer('"old-1"')}${footer('"old-2"')}`;
    // get_acl strips the stacked footers before stamping the current one, so
    // the returned body carries exactly one `// ETag:` line.
    globalThis.fetch = async () => mockFetchResponse(200, stacked, { etag: '"fresh"' });
    const handler = findTool(aclTools, "tailscale_get_acl").handler;
    const got = (await handler()) as { ok: boolean; rawBody?: string };
    assert.equal(got.ok, true);
    assert.ok(got.rawBody?.startsWith(BASE_POLICY), "the policy text survives");
    assert.deepEqual(got.rawBody?.match(/^\/\/ ETag: .*$/gm), ['// ETag: "fresh"']);
    assert.doesNotMatch(got.rawBody ?? "", /old-1|old-2/);

    // And update_acl posts the stripped body: both blocks gone, policy intact.
    let sent = "";
    globalThis.fetch = async (_input, init) => {
      sent = String(init?.body ?? "");
      return mockFetchResponse(200, "{}");
    };
    await findTool(aclTools, "tailscale_update_acl").handler({ policy: stacked, etag: '"fresh"' });
    assert.equal(sent, BASE_POLICY, "both stacked footer blocks must be stripped in one pass");
  });

  it("keeps the plain HuJSON request and ETag footer when details is omitted or false", async () => {
    const handler = findTool(aclTools, "tailscale_get_acl").handler;
    for (const input of [{}, { details: false }]) {
      const seen: RecordedRequest[] = [];
      globalThis.fetch = async (request, init) => {
        seen.push(record(request, init));
        return mockFetchResponse(200, BASE_POLICY, { etag: ETAG });
      };
      const res = (await handler(input)) as { ok: boolean; rawBody?: string };
      assert.equal(seen[0]?.url, "/api/v2/tailnet/test.ts.net/acl");
      assert.equal(seen[0]?.accept, "application/hujson");
      assert.ok(res.rawBody?.startsWith(BASE_POLICY));
      assert.match(res.rawBody ?? "", /\/\/ ETag: "acl-etag-1"/);
    }
  });
});

type ApplyResult = {
  ok: boolean;
  status?: number;
  error?: string;
  rawBody?: string;
  data?: {
    applied?: boolean;
    validation?: string;
    accessCheck?: {
      summary: string;
      principalsCompared: number;
      principalsFailed?: number;
      truncated?: boolean;
      changed: Array<{ principal: string; lost: string[]; gained: string[] }>;
      failed?: Array<{ principal: string; error: string }>;
    } | null;
    policy?: string;
  };
};

/**
 * Route the four endpoints tailscale_apply_acl can touch, recording every
 * request. `previewForProposed` picks the port list the PROPOSED policy grants
 * (the baseline always grants tag:prod:22); `validate` is the raw validate
 * response body (status 200 unless `validateStatus` says otherwise).
 */
function installApplyFetch(opts: {
  validate: string;
  validateStatus?: number;
  validateBody?: unknown;
  previewForProposed?: (principal: string) => string[];
  previewStatusForProposed?: (principal: string) => number | undefined;
  updateStatus?: number;
  updateBody?: unknown;
  users?: string[];
  onUsersServed?: () => void;
}) {
  const seen: RecordedRequest[] = [];
  globalThis.fetch = async (input, init) => {
    const req = record(input, init);
    seen.push(req);
    const pathname = req.url.split("?")[0] ?? "";
    if (pathname.endsWith("/acl/validate")) {
      return mockFetchResponse(opts.validateStatus ?? 200, opts.validateBody ?? opts.validate);
    }
    if (pathname.endsWith("/acl/preview")) {
      const principal = new URL(`http://x${req.url}`).searchParams.get("previewFor") ?? "";
      const proposed = req.body !== BASE_POLICY;
      const failStatus = proposed ? opts.previewStatusForProposed?.(principal) : undefined;
      if (failStatus !== undefined) return mockFetchResponse(failStatus, { message: "preview rejected" });
      const ports = proposed ? (opts.previewForProposed?.(principal) ?? ["tag:prod:22"]) : ["tag:prod:22"];
      return mockFetchResponse(200, { matches: [{ users: [principal], ports }], type: "user", previewFor: principal });
    }
    if (pathname.endsWith("/users")) {
      opts.onUsersServed?.();
      return mockFetchResponse(200, {
        users: (opts.users ?? ["alice@example.com"]).map((loginName) => ({ loginName })),
      });
    }
    if (req.method === "GET" && pathname.endsWith("/acl")) {
      return mockFetchResponse(200, BASE_POLICY, { etag: ETAG });
    }
    if (req.method === "POST" && pathname.endsWith("/acl")) {
      return mockFetchResponse(opts.updateStatus ?? 200, opts.updateBody ?? BASE_POLICY, { etag: ETAG });
    }
    return mockFetchResponse(599, "unexpected URL in test");
  };
  const writes = () => seen.filter((r) => r.method === "POST" && r.url.split("?")[0]?.endsWith("/acl"));
  return { seen, writes };
}

describe("tailscale_apply_acl", () => {
  installToolTestHarness();

  type Input = {
    policy: string;
    etag: string;
    allowAccessLoss?: boolean;
    principals?: string[];
    maxPrincipals?: number;
    skipAccessCheck?: boolean;
  };
  const run = (input: Input) => findTool(aclTools, "tailscale_apply_acl").handler(input) as Promise<ApplyResult>;

  it("sends no write when validation reports the policy invalid", async () => {
    const { writes } = installApplyFetch({
      validate: JSON.stringify({ message: "line 1, column 1: invalid literal" }),
    });
    const res = await run({ policy: PROPOSED_POLICY, etag: ETAG });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /ACL validation failed/);
    assert.match(res.error ?? "", /invalid literal/);
    assert.equal(writes().length, 0, "an invalid policy must never reach the write");
  });

  it("treats an unrecognized non-empty validate body as invalid (fails closed)", async () => {
    for (const body of ["not json", "[]", '{"data":[]}']) {
      const { writes } = installApplyFetch({ validate: body });
      const res = await run({ policy: PROPOSED_POLICY, etag: ETAG });
      assert.equal(res.ok, false, `body ${JSON.stringify(body)} must not be read as valid`);
      assert.equal(writes().length, 0);
    }
  });

  it("stops with no write when the access check fails hard", async () => {
    // Validate returns `{}` (valid), but /users comes back 500 so the diff can
    // never be completed -- an unanswered "who loses access?" is a refusal.
    const { seen, writes } = installApplyFetch({ validate: "{}" });
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const req = record(input, init);
      if (req.url.includes("/users")) {
        seen.push(req);
        return mockFetchResponse(500, { message: "boom" });
      }
      return baseFetch(input, init);
    };
    const res = await run({ policy: PROPOSED_POLICY, etag: ETAG });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /access check could not be completed/);
    assert.equal(writes().length, 0);
  });

  it("refuses by default when a user loses access, and sends no write", async () => {
    const { writes } = installApplyFetch({
      validate: "{}",
      previewForProposed: () => [],
    });
    const res = await run({ policy: PROPOSED_POLICY, etag: ETAG });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /1 of 1 users compared would lose access/);
    assert.match(res.error ?? "", /allowAccessLoss: true/);
    assert.equal(writes().length, 0, "lost access must block the write unless explicitly allowed");
  });

  it("writes when allowAccessLoss is true and returns the access-check summary", async () => {
    const { writes } = installApplyFetch({
      validate: "{}",
      previewForProposed: () => [],
    });
    const res = await run({ policy: PROPOSED_POLICY, etag: "etag-1", allowAccessLoss: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(writes().length, 1);
    assert.equal(res.data?.applied, true);
    assert.equal(res.data?.validation, "ok");
    assert.match(res.data?.accessCheck?.summary ?? "", /1 of 1 users compared lose access/);
    assert.equal(res.data?.accessCheck?.principalsCompared, 1);
    assert.equal(res.data?.policy, BASE_POLICY);
    assert.equal(res.rawBody, undefined, "rawBody would outrank data in wrapToolHandler and hide the summary");
  });

  it("refuses by default when a preview failed, naming the principal, and sends no write", async () => {
    // alice's proposed preview 500s: she lands in `failed`, NOT `changed`, so
    // the losing-users check sees nothing -- yet "who loses access?" is
    // unanswered for her. The guard must fail closed, not write.
    const { writes } = installApplyFetch({
      validate: "{}",
      previewStatusForProposed: (p) => (p === "alice@example.com" ? 500 : undefined),
    });
    const res = await run({
      policy: PROPOSED_POLICY,
      etag: ETAG,
      principals: ["alice@example.com", "bob@example.com"],
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.match(res.error ?? "", /incomplete/);
    assert.match(res.error ?? "", /1 of 2 users could not be compared/);
    assert.match(res.error ?? "", /alice@example\.com/);
    assert.match(res.error ?? "", /allowAccessLoss: true/);
    assert.equal(writes().length, 0, "a failed preview must block the write unless explicitly allowed");
  });

  it("refuses by default when the access check was truncated, naming the stop reason", async () => {
    const { writes } = installApplyFetch({ validate: "{}" });
    const res = await run({
      policy: PROPOSED_POLICY,
      etag: ETAG,
      principals: ["alice@example.com", "bob@example.com"],
      maxPrincipals: 1,
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.match(res.error ?? "", /truncated/);
    assert.match(res.error ?? "", /maxPrincipals cap/);
    assert.match(res.error ?? "", /allowAccessLoss: true/);
    assert.equal(writes().length, 0, "uncompared principals must block the write unless explicitly allowed");
  });

  it("writes when allowAccessLoss is true over a failed preview and returns the failures", async () => {
    const { writes } = installApplyFetch({
      validate: "{}",
      previewStatusForProposed: (p) => (p === "alice@example.com" ? 500 : undefined),
    });
    const res = await run({
      policy: PROPOSED_POLICY,
      etag: ETAG,
      principals: ["alice@example.com", "bob@example.com"],
      allowAccessLoss: true,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(writes().length, 1);
    assert.equal(res.data?.accessCheck?.principalsFailed, 1);
    assert.equal(res.data?.accessCheck?.failed?.[0]?.principal, "alice@example.com");
    assert.match(res.data?.accessCheck?.summary ?? "", /1 of 2 users could not be checked/);
    assert.equal(res.rawBody, undefined);
  });

  it("happy path: validates, previews, then POSTs the stripped policy with If-Match", async () => {
    const { seen, writes } = installApplyFetch({ validate: "{}" });
    // Carry a get_acl ETag footer, the way an agent round-trips rawBody.
    const decorated = `${BASE_POLICY}\n// ETag: "stale"\n// Pass this ETag to tailscale_update_acl when updating the policy.\n`;
    const res = await run({ policy: decorated, etag: "etag-1", principals: ["alice@example.com"] });
    assert.equal(res.ok, true, JSON.stringify(res));

    // Order: validate, then the two previews, then the write.
    const order = seen.map((r) => `${r.method} ${r.url.split("?")[0]}`);
    assert.deepEqual(order.slice(0, 2), [
      "POST /api/v2/tailnet/test.ts.net/acl/validate",
      "GET /api/v2/tailnet/test.ts.net/acl",
    ]);
    assert.equal(order.at(-1), "POST /api/v2/tailnet/test.ts.net/acl");

    const validate = seen.find((r) => r.url.endsWith("/acl/validate"));
    assert.equal(validate?.contentType, "application/hujson");
    assert.doesNotMatch(validate?.body ?? "", /ETag/, "the footer must be stripped before validation");
    assert.equal(validate?.body, BASE_POLICY);

    const write = writes()[0];
    assert.equal(write?.ifMatch, '"etag-1"', "a quote-less etag is normalized into the If-Match header");
    assert.equal(write?.contentType, "application/hujson");
    assert.equal(write?.accept, "application/hujson");
    assert.equal(write?.body, BASE_POLICY, "the written body is the stripped policy, no footer");

    assert.equal(res.data?.applied, true);
    assert.equal(res.data?.validation, "ok");
    assert.match(res.data?.accessCheck?.summary ?? "", /0 of 1 users compared lose access/);
  });

  it("skipAccessCheck skips every preview and returns the raw update response", async () => {
    const { seen, writes } = installApplyFetch({
      validate: "{}",
      previewForProposed: () => [],
    });
    const res = await run({ policy: PROPOSED_POLICY, etag: ETAG, skipAccessCheck: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(
      seen.some((r) => r.url.includes("/preview")),
      false,
      "no preview requests when the check is skipped",
    );
    assert.equal(
      seen.some((r) => r.url.includes("/users")),
      false,
    );
    assert.equal(writes().length, 1);
    // Same shape tailscale_update_acl returns: the raw API response.
    assert.equal(res.rawBody, BASE_POLICY);
    assert.equal(res.data, undefined);
  });

  it("returns the error envelope, not applied:true, when the final POST is refused", async () => {
    // 412 is the ETag precondition losing a race; 400 is a policy the API
    // rejected at write time. Neither may be reported as a successful apply.
    for (const status of [412, 400]) {
      const { writes } = installApplyFetch({
        validate: "{}",
        updateStatus: status,
        updateBody: { message: `write refused (${status})` },
      });
      const res = await run({ policy: PROPOSED_POLICY, etag: ETAG, principals: ["alice@example.com"] });
      assert.equal(res.ok, false, `HTTP ${status} must not be reported as applied`);
      assert.equal(res.status, status, "the upstream status is preserved");
      assert.match(res.error ?? "", new RegExp(`write refused \\(${status}\\)`));
      assert.equal(res.data, undefined, "no applied:true envelope on a failed write");
      assert.equal(writes().length, 1, "the POST was attempted once (POST is not retried)");
    }
  });

  it("fails closed with no preview or write when the validate endpoint answers HTTP 500", async () => {
    const { seen, writes } = installApplyFetch({
      validate: "{}",
      validateStatus: 500,
      validateBody: { message: "internal error" },
    });
    const res = await run({ policy: PROPOSED_POLICY, etag: ETAG });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /ACL validation failed/);
    assert.match(res.error ?? "", /internal error/);
    assert.equal(
      seen.some((r) => r.url.includes("/preview")),
      false,
      "a validate HTTP failure must not reach the access check",
    );
    assert.equal(
      seen.some((r) => r.url.includes("/users")),
      false,
      "a validate HTTP failure must not enumerate users",
    );
    assert.equal(writes().length, 0);
  });

  it("treats a 200 validate with an empty body as valid and proceeds to the write", async () => {
    // Tailscale's documented success contract is "empty or {}".
    const { seen, writes } = installApplyFetch({ validate: "" });
    const res = await run({ policy: PROPOSED_POLICY, etag: ETAG, principals: ["alice@example.com"] });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data?.applied, true);
    assert.equal(res.data?.validation, "ok");
    assert.equal(
      seen.some((r) => r.url.includes("/preview")),
      true,
    );
    assert.equal(writes().length, 1);
  });

  it("refuses on stoppedOnAuthFailure and names the refused credential", async () => {
    // alice compares cleanly, bob's proposed preview 403s (not retried, so the
    // refusal survives), and carol is never reached: the run is truncated by
    // the auth stop, which must be named as the stop cause.
    const { writes } = installApplyFetch({
      validate: "{}",
      users: ["alice@example.com", "bob@example.com", "carol@example.com"],
      previewStatusForProposed: (p) => (p === "bob@example.com" ? 403 : undefined),
    });
    const res = await run({ policy: PROPOSED_POLICY, etag: ETAG });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.match(res.error ?? "", /incomplete/);
    assert.match(res.error ?? "", /stoppedOnAuthFailure \(credential refused\)/);
    assert.match(res.error ?? "", /allowAccessLoss: true/);
    assert.equal(writes().length, 0, "an auth-refused access check must block the write");
  });

  it("refuses on stoppedOnTimeBudget and names the 60s budget", async () => {
    // alice's previews finish, then the clock jumps past the 60s budget so the
    // loop stops before bob: truncated with the time-budget cause.
    installApplyFetch({
      validate: "{}",
      users: ["alice@example.com", "bob@example.com"],
    });
    const routed = globalThis.fetch;
    const realNow = Date.now;
    let offset = 0;
    let previewsServed = 0;
    globalThis.fetch = async (input, init) => {
      const res = await routed(input, init);
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/acl/preview")) {
        previewsServed++;
        if (previewsServed === 2) offset += 61_000;
      }
      return res;
    };
    Date.now = () => realNow() + offset;
    let res: ApplyResult;
    try {
      res = await run({ policy: PROPOSED_POLICY, etag: ETAG });
    } finally {
      Date.now = realNow;
    }
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.match(res.error ?? "", /incomplete/);
    assert.match(res.error ?? "", /stoppedOnTimeBudget \(60s time budget\)/);
    assert.match(res.error ?? "", /allowAccessLoss: true/);
  });

  it("schema defaults are optional and cap the policy at the shared limit", () => {
    const schema = findTool(aclTools, "tailscale_apply_acl").inputSchema;
    assert.equal(schema.safeParse({ policy: PROPOSED_POLICY, etag: ETAG }).success, true);
    const atCap = "a".repeat(256 * 1024);
    assert.equal(schema.safeParse({ policy: atCap, etag: ETAG }).success, true);
    assert.equal(schema.safeParse({ policy: `${atCap}a`, etag: ETAG }).success, false);
    assert.equal(schema.safeParse({ policy: PROPOSED_POLICY, etag: " " }).success, false);
  });
});

describe("tailscale_diff_acl_access schema cap", () => {
  installToolTestHarness();

  it("caps the policy text at 256 KiB, the same limit as validate/update/apply/preview", () => {
    const schema = findTool(aclTools, "tailscale_diff_acl_access").inputSchema;
    const atCap = "a".repeat(256 * 1024);
    assert.equal(schema.safeParse({ policy: atCap }).success, true, "256 KiB must pass");
    assert.equal(schema.safeParse({ policy: `${atCap}a` }).success, false, "256 KiB + 1 must fail");
  });
});
