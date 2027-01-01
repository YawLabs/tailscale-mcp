import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { cancelled, currentRequestSignal, runWithRequestSignal } from "./request-context.js";
import { createSlotLimiter } from "./semaphore.js";
import { AMBIENT_ENV } from "./tool-test-harness.js";

// We need to mock fetch before importing api module, so we use dynamic imports
// and mock global.fetch

function mockFetchResponse(status: number, body: unknown, headers?: Record<string, string>) {
  const responseHeaders = new Headers(headers);
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: responseHeaders });
}

/**
 * A fetch rejection that looks like AbortSignal.timeout's: no Response, so
 * nothing says whether the server ran the request. Used by both the transport
 * envelope tests and the ambiguous-DELETE annotation tests (the annotation
 * needs "a prior attempt never returned a response"). Constructing a plain
 * Error with the right `.name` is enough for describeTransportError's
 * branch detection -- we don't need the real
 * DOMException, which isn't reliably constructible across Node versions.
 */
function makeTimeoutError(): Error {
  const err = new Error("signal timed out");
  err.name = "TimeoutError";
  return err;
}

/**
 * Virtual clock for retry-loop tests. `Date` is mocked (apiRequest measures
 * time only through Date.now()), and setTimeout is swapped for one that
 * records the requested delay, advances the mocked clock by it, and fires on
 * the next macrotask. A backoff sleep therefore costs the budget exactly what
 * it asked for and the test no wall-clock time, so assertions pin the delay
 * itself instead of bounding a real elapsed time a loaded runner can blow.
 * Not for tests that rely on AbortSignal.timeout, whose timer this does not
 * touch. Always call restore() in a finally.
 */
function useVirtualSleeps(): { sleeps: number[]; restore: () => void } {
  const realSetTimeout = globalThis.setTimeout;
  const sleeps: number[] = [];
  mock.timers.enable({ apis: ["Date"] });
  const fake = (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const delay = ms ?? 0;
    sleeps.push(delay);
    mock.timers.tick(delay);
    return realSetTimeout(fn, 0, ...args);
  };
  globalThis.setTimeout = fake as unknown as typeof setTimeout;
  return {
    sleeps,
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      mock.timers.reset();
    },
  };
}

describe("API client", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  let apiModule: typeof import("./api.js");

  beforeEach(async () => {
    // Reset env for each test
    process.env.TAILSCALE_API_KEY = "tskey-api-test123";
    process.env.TAILSCALE_TAILNET = "test.tailnet.ts.net";
    // Every variable api.ts reads at call time, not just the OAuth pair: an
    // exported TAILSCALE_DEBUG, TAILSCALE_RETRY_BASE_DELAY_MS,
    // TAILSCALE_MAX_CONCURRENT or TAILSCALE_REQUEST_BUDGET_MS in the
    // developer's shell otherwise changes what these tests observe.
    for (const key of AMBIENT_ENV) delete process.env[key];

    // Dynamic import to get fresh module reference
    apiModule = await import("./api.js");
    // Node caches ESM modules — clear the OAuth token closure so each test
    // starts cold and can observe refresh behavior deterministically.
    apiModule.__resetOAuthTokenCacheForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    // Restore by walking originalEnv too: a key deleted above (or by a test)
    // is no longer in process.env, so the loop over process.env alone would
    // never put an ambient value back.
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value !== undefined) process.env[key] = value;
    }
  });

  describe("getTailnet", () => {
    it("should return the configured tailnet", () => {
      process.env.TAILSCALE_TAILNET = "my.tailnet.ts.net";
      assert.equal(apiModule.getTailnet(), "my.tailnet.ts.net");
    });

    it("should return '-' when no tailnet is configured", () => {
      delete process.env.TAILSCALE_TAILNET;
      assert.equal(apiModule.getTailnet(), "-");
    });

    it("trims surrounding whitespace, and treats whitespace-only as unset", () => {
      // cmd.exe `set TAILSCALE_TAILNET=T1234CNTRL && ...` stores the trailing
      // space; untrimmed it became `%20` in every tailnet path.
      process.env.TAILSCALE_TAILNET = "T1234CNTRL ";
      assert.equal(apiModule.getTailnet(), "T1234CNTRL");
      process.env.TAILSCALE_TAILNET = "   ";
      assert.equal(apiModule.getTailnet(), "-");
    });

    it("stays raw for display while tailnetSegment() confines the path segment", async () => {
      // Pins the split decision, not an accident (see the getTailnet doc comment):
      // the tailnet is operator env and is surfaced verbatim in tool output
      // (tailscale_status), so getTailnet() itself must stay unencoded or the
      // human-readable value is corrupted. A path, though, carries the value as
      // ONE segment -- "/" or ".." there would retarget the request -- so every
      // `/tailnet/${...}/...` interpolation goes through tailnetSegment().
      process.env.TAILSCALE_TAILNET = "org/with-slash";
      assert.equal(apiModule.getTailnet(), "org/with-slash", "getTailnet() is the raw display value");
      let capturedUrl = "";
      globalThis.fetch = async (input: RequestInfo | URL) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        return mockFetchResponse(200, {});
      };
      await apiModule.apiGet(`/tailnet/${apiModule.tailnetSegment()}/devices`);
      assert.ok(
        capturedUrl.includes("/tailnet/org%2Fwith-slash/devices"),
        `expected an encoded segment, got: ${capturedUrl}`,
      );
      assert.ok(
        !capturedUrl.includes("/tailnet/org/with-slash/devices"),
        `a raw slash would retarget the request, got: ${capturedUrl}`,
      );
    });

    it("refuses blank, '.' and '..' as a path segment, like any other identifier", () => {
      // encPath's refusal applies here for the same reason it does to a deviceId:
      // a dot segment is collapsed by the URL parser onto another resource.
      // getTailnet() cannot produce "" itself (it falls back to "-"), so the
      // refusal is reachable only via encPath -- pinned here so tailnetSegment
      // is never reimplemented as a bare encodeURIComponent.
      for (const bad of ["", ".", ".."]) {
        assert.throws(
          () => apiModule.encPath(bad),
          (err: Error) => err.message.includes(JSON.stringify(bad)),
          `${JSON.stringify(bad)} must be refused`,
        );
      }
      process.env.TAILSCALE_TAILNET = "..";
      assert.throws(() => apiModule.tailnetSegment(), /Invalid identifier "\.\."/);
    });
  });

  describe("getAuthSummary", () => {
    // Every case starts from a clean slate: the outer beforeEach sets
    // TAILSCALE_API_KEY, so a summary test has to clear the credential vars it
    // is about to be measured against (the outer afterEach restores the originals).
    const blankCreds = () => {
      delete process.env.TAILSCALE_API_KEY;
      delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
      delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
      delete process.env.TAILSCALE_OAUTH_SCOPES;
      delete process.env.TAILSCALE_OAUTH_TAILNET;
    };
    beforeEach(blankCreds);

    it("reports apiKey when TAILSCALE_API_KEY is set", () => {
      process.env.TAILSCALE_API_KEY = "tskey-api-abc";
      assert.deepEqual(apiModule.getAuthSummary(), { mode: "apiKey" });
    });

    it("reports apiKey for the empty string too: presence wins over content", () => {
      // getAuthConfig's rule is `TAILSCALE_API_KEY !== undefined`, so an empty
      // value masks a perfectly good OAuth pair and fails on the first call.
      // getAuthSummary never throws, so it must still name the mode that won.
      process.env.TAILSCALE_API_KEY = "";
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "cid";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "csecret";
      assert.deepEqual(apiModule.getAuthSummary(), { mode: "apiKey" });
    });

    it("reports apiKey for a whitespace-only key, without reporting a problem", () => {
      // Same precedence, and the summary does not validate: the "set but empty"
      // error belongs to the first real request, not to status reporting.
      process.env.TAILSCALE_API_KEY = "   ";
      assert.deepEqual(apiModule.getAuthSummary(), { mode: "apiKey" });
    });

    it("reports none when no credential is configured", () => {
      assert.deepEqual(apiModule.getAuthSummary(), { mode: "none" });
    });

    it("reports none when the OAuth pair is whitespace-only", () => {
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "   ";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "\t\n";
      assert.deepEqual(apiModule.getAuthSummary(), { mode: "none" });
    });

    it("reports oauth with client id and secret", () => {
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "cid";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "csecret";
      assert.deepEqual(apiModule.getAuthSummary(), { mode: "oauth" });
    });

    it("reports oauth for a half-set pair, which the first request then rejects", () => {
      // A partial pair is a configuration error, not "none": naming oauth is
      // what tells the operator which credential path the server tried.
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "cid";
      assert.deepEqual(apiModule.getAuthSummary(), { mode: "oauth" });
      delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "csecret";
      assert.deepEqual(apiModule.getAuthSummary(), { mode: "oauth" });
    });

    it("includes oauthScopes only when TAILSCALE_OAUTH_SCOPES is set, normalized", () => {
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "cid";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "csecret";
      // Same normalization getOAuthScopes applies to the token exchange: commas
      // and runs of whitespace collapse to one space.
      process.env.TAILSCALE_OAUTH_SCOPES = " devices:core:read,  dns:read ";
      assert.deepEqual(apiModule.getAuthSummary(), {
        mode: "oauth",
        oauthScopes: "devices:core:read dns:read",
      });
      // Blank (or separators only) means unset, matching the token exchange.
      for (const blank of ["   ", ",", " , , "]) {
        process.env.TAILSCALE_OAUTH_SCOPES = blank;
        const summary = apiModule.getAuthSummary();
        assert.equal(summary.oauthScopes, undefined, `blank scopes ${JSON.stringify(blank)} must be omitted`);
        assert.ok(!("oauthScopes" in summary), "the key itself must be absent, not undefined");
      }
    });

    it("includes oauthTailnet only when TAILSCALE_OAUTH_TAILNET is set", () => {
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "cid";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "csecret";
      process.env.TAILSCALE_OAUTH_TAILNET = " api-only-1 ";
      assert.deepEqual(apiModule.getAuthSummary(), { mode: "oauth", oauthTailnet: "api-only-1" });
      process.env.TAILSCALE_OAUTH_TAILNET = "   ";
      assert.ok(!("oauthTailnet" in apiModule.getAuthSummary()), "a blank tailnet is unset");
    });

    it("never carries OAuth fields under apiKey auth", () => {
      // A leftover OAuth knob under an API key changes nothing about the
      // credential in use, so it must not appear in the summary either.
      process.env.TAILSCALE_API_KEY = "tskey-api-abc";
      process.env.TAILSCALE_OAUTH_SCOPES = "dns:read";
      process.env.TAILSCALE_OAUTH_TAILNET = "api-only-1";
      assert.deepEqual(apiModule.getAuthSummary(), { mode: "apiKey" });
    });
  });

  describe("encPath", () => {
    it("percent-encodes the characters that would end or split a path segment", () => {
      assert.equal(apiModule.encPath("../keys/k-1"), "..%2Fkeys%2Fk-1");
      assert.equal(apiModule.encPath("a b?c#d"), "a%20b%3Fc%23d");
      assert.equal(apiModule.encPath("nodeid:123"), "nodeid%3A123");
    });

    it("refuses the segments encodeURIComponent passes through and the URL parser collapses", () => {
      // encodeURIComponent("..") is "..", and fetch resolves the URL before
      // sending, so the encoding step alone never confined these. The first two
      // asserts pin that premise: if either stops holding, the guard is dead
      // code and this test should say so rather than keep passing.
      assert.equal(encodeURIComponent(".."), "..");
      assert.equal(
        new URL("https://api.tailscale.com/api/v2/tailnet/-/keys/..").pathname,
        "/api/v2/tailnet/-/",
        "the URL parser collapses a dot segment onto the parent resource",
      );
      for (const bad of ["", ".", ".."]) {
        assert.throws(
          () => apiModule.encPath(bad),
          (err: Error) => {
            // The message has to name the value: the caller sees only this
            // text, with no stack and no parameter name.
            assert.ok(err.message.includes(JSON.stringify(bad)), `${JSON.stringify(bad)} not named in: ${err.message}`);
            assert.match(err.message, /No request was sent/);
            return true;
          },
        );
      }
    });

    it("accepts dotted values that are not dot segments", () => {
      // Only an exact "." or ".." is collapsed. A third dot, a leading dot or an
      // embedded dot is an ordinary segment (service names and login names
      // carry dots), and the percent-encoded spelling is re-encoded to
      // "%252e", so it cannot be decoded back into one either.
      for (const ok of ["...", ".hidden", "svc.example", "a..b", " "]) {
        assert.doesNotThrow(() => apiModule.encPath(ok));
      }
      assert.equal(apiModule.encPath("%2e%2e"), "%252e%252e");
    });

    it("stops a tool call before any request is dispatched", async () => {
      // The handler interpolates encPath into a template literal, so the throw
      // rejects the handler itself; wrapToolHandler turns that rejection into
      // the tool error. What matters here is that it happens before fetch:
      // unguarded, this DELETE went to /tailnet/<tailnet>/.
      const { keyTools } = await import("./tools/keys.js");
      let fetches = 0;
      globalThis.fetch = async () => {
        fetches++;
        return mockFetchResponse(200, {});
      };
      const tool = keyTools.find((t) => t.name === "tailscale_delete_key");
      assert.ok(tool, "tailscale_delete_key must exist");
      const handler = tool.handler as (input: { keyId: string }) => Promise<unknown>;
      await assert.rejects(async () => handler({ keyId: ".." }), /Invalid identifier "\.\."/);
      assert.equal(fetches, 0, "no request may be sent for a refused id");
    });
  });

  describe("compute429DelayMs (via the internal test accessor)", () => {
    // __computeRetryDelayMsForTests is a test-only export -- it exists so these
    // assertions can read the delay math without paying the sleep it predicts.
    // Exercised directly because the MAX_429_DELAY_MS cap costs a real 30s
    // sleep to observe through apiRequest -- see the accessor's doc comment.
    const compute = () => apiModule.__computeRetryDelayMsForTests;

    it("honors an integer Retry-After in seconds", () => {
      assert.equal(compute()("5", 0), 5_000);
    });

    it("caps a huge integer Retry-After at 30s", () => {
      // Tailscale can legitimately ask for a long cooldown. Without the cap the
      // predicted sleep exceeds the default 90s budget and the call gives up
      // instead of retrying; with it, the retry lands 30s later and succeeds.
      assert.equal(compute()("3600", 0), 30_000);
    });

    it("treats Retry-After: 0 as retry immediately", () => {
      // Zero is a legal delay-seconds value (RFC 7231) and reads as "retry
      // now", so it is honored literally instead of being floored to the
      // backoff base. Deliberately asymmetric with the HTTP-date arm, which
      // refuses a non-positive delta (see the past-date retry test): an
      // explicit numeric 0 is an instruction from the server, a stale date is
      // clock skew. Anyone who disagrees has to change this assertion rather
      // than quietly tighten the guard in compute429DelayMs.
      assert.equal(compute()("0", 0), 0);
    });

    it("ignores a negative Retry-After and falls through to backoff", () => {
      // parseInt("-5") is finite but < 0, so the seconds branch must decline it.
      // Falling through yields the jittered backoff floor, never a negative sleep.
      const delay = compute()("-5", 0);
      assert.ok(delay >= 1_000, `expected the backoff floor, got ${delay}`);
    });

    it("caps a far-future HTTP-date Retry-After at 30s", () => {
      const farFuture = new Date(Date.now() + 3_600_000).toUTCString();
      assert.equal(compute()(farFuture, 0), 30_000);
    });

    it("grows the backoff exponentially and caps it, with jitter bounded by the base", () => {
      // attempt N -> base * 2**N, capped; jitter is [0, min(250, base)).
      for (const [attempt, expectedBase] of [
        [0, 1_000],
        [1, 2_000],
        [2, 4_000],
        [10, 30_000], // 1000 * 2**10 = 1024000 -> capped
      ] as const) {
        const delay = compute()(null, attempt);
        assert.ok(
          delay >= expectedBase && delay < expectedBase + 250,
          `attempt ${attempt}: expected [${expectedBase}, ${expectedBase + 250}), got ${delay}`,
        );
      }
    });

    it("keeps jitter proportional when the base is configured small", () => {
      // With base=10 a flat 250ms jitter would be 25x the delay it perturbs.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "10";
      try {
        for (let i = 0; i < 50; i++) {
          const delay = compute()(null, 0);
          assert.ok(delay >= 10 && delay < 20, `expected [10, 20), got ${delay}`);
        }
      } finally {
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });
  });

  describe("apiGet", () => {
    it("should make a GET request with correct auth header", async () => {
      let capturedRequest: { url: string; method: string; headers: Headers } | undefined;
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        capturedRequest = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers) };
        return mockFetchResponse(200, { devices: [] });
      };

      const res = await apiModule.apiGet("/tailnet/test/devices");
      assert.ok(res.ok);
      assert.equal(res.status, 200);
      assert.ok(capturedRequest);
      assert.equal(capturedRequest.url, "https://api.tailscale.com/api/v2/tailnet/test/devices");
      assert.ok(capturedRequest.headers.get("Authorization")?.startsWith("Basic "));
    });

    it("should return error on non-ok response", async () => {
      // Use 500 here so the test exercises the raw-body fallthrough in
      // extractErrorMessage. 401/403 now go through formatAuthError and produce
      // structured messages -- those are covered by their own dedicated tests
      // ("formatAuthError platform-specific guidance" and the 403 cases).
      globalThis.fetch = async () => mockFetchResponse(500, "Internal Server Error");

      const res = await apiModule.apiGet("/tailnet/test/devices");
      assert.equal(res.ok, false);
      assert.equal(res.status, 500);
      assert.equal(res.error, "Internal Server Error");
    });

    it("should return raw body when acceptRaw is true", async () => {
      globalThis.fetch = async () => mockFetchResponse(200, "raw text content", { etag: '"abc123"' });

      const res = await apiModule.apiGet("/tailnet/test/acl", { acceptRaw: true });
      assert.ok(res.ok);
      assert.equal(res.rawBody, "raw text content");
      assert.equal(res.etag, '"abc123"');
    });

    it("should handle 204 no-content responses", async () => {
      globalThis.fetch = async () => new Response(null, { status: 204 });

      const res = await apiModule.apiGet("/some/endpoint");
      assert.ok(res.ok);
      assert.equal(res.status, 204);
      assert.equal(res.data, undefined);
    });

    it("should include etag in all response types", async () => {
      // JSON success
      globalThis.fetch = async () => mockFetchResponse(200, { ok: true }, { etag: '"json-etag"' });
      let res = await apiModule.apiGet("/test");
      assert.equal(res.etag, '"json-etag"');

      // Error response
      globalThis.fetch = async () => mockFetchResponse(500, "error", { etag: '"err-etag"' });
      res = await apiModule.apiGet("/test");
      assert.equal(res.etag, '"err-etag"');
    });

    it("should treat 200 with Content-Length: 0 as no-content success", async () => {
      // Mirror of the 204 path: JSON parsing must be skipped when the server
      // explicitly signals an empty body via Content-Length.
      globalThis.fetch = async () =>
        new Response(null, { status: 200, headers: new Headers({ "content-length": "0" }) });

      const res = await apiModule.apiGet("/some/endpoint");
      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
      assert.equal(res.data, undefined);
    });

    it("should send the Accept header when the accept option is set", async () => {
      // The ACL tools' headline behavior -- comments and trailing commas
      // preserved -- depends on asking for HuJSON. If this header were dropped
      // the API would answer with plain JSON, the round-trip through
      // tailscale_update_acl would lose the operator's comments, and every
      // other test would still pass because they assert on body, not headers.
      let capturedAccept: string | null = null;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedAccept = new Headers(init?.headers).get("Accept");
        return mockFetchResponse(200, "policy text");
      };
      await apiModule.apiGet("/tailnet/test/acl", { acceptRaw: true, accept: "application/hujson" });
      assert.equal(capturedAccept, "application/hujson");
    });

    it("should not send an Accept header when the accept option is omitted", async () => {
      // Guards the other direction: an unconditional default would override
      // whatever content negotiation the API prefers.
      let capturedAccept: string | null = "sentinel";
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedAccept = new Headers(init?.headers).get("Accept");
        return mockFetchResponse(200, {});
      };
      await apiModule.apiGet("/test");
      assert.equal(capturedAccept, null);
    });

    it("should route acceptRaw 401 through formatAuthError", async () => {
      // Distinct from the JSON-401 path: the acceptRaw branch reads the body
      // as text first, and 401 must still hit the friendly auth-error formatter.
      globalThis.fetch = async () => mockFetchResponse(401, "unauthorized");

      const res = await apiModule.apiGet("/test", { acceptRaw: true });
      assert.equal(res.ok, false);
      assert.equal(res.status, 401);
      assert.match(res.error ?? "", /Authentication failed/);
    });
  });

  describe("404 not-found hint", () => {
    // Tailscale answers 404 both for a genuinely missing id AND for a resource
    // the credential cannot see (wrong tailnet, or a narrow OAuth scope).
    // annotateNotFound appends the tailnet the request was really addressed to
    // so "not found" does not leave the caller guessing between the two.
    it("names the credential's own tailnet when TAILSCALE_TAILNET is unset", async () => {
      delete process.env.TAILSCALE_TAILNET;
      globalThis.fetch = async () => mockFetchResponse(404, { message: "device not found" });
      const res = await apiModule.apiGet("/device/abc123");
      assert.equal(res.status, 404);
      const error = res.error ?? "";
      assert.ok(error.startsWith("device not found"), `the API's own message must lead: ${error}`);
      assert.ok(
        error.includes("(404 in the credential's own tailnet"),
        `expected the own-tailnet wording, got: ${error}`,
      );
      assert.match(error, /check the id and TAILSCALE_TAILNET/);
      assert.ok(error.endsWith("/device/abc123)"), `the hint must name the path, got: ${error}`);
    });

    it("names a configured TAILSCALE_TAILNET in the hint", async () => {
      process.env.TAILSCALE_TAILNET = "acme.com";
      globalThis.fetch = async () => mockFetchResponse(404, { message: "device not found" });
      const res = await apiModule.apiGet("/device/abc123");
      const error = res.error ?? "";
      assert.ok(error.includes('(404 in tailnet "acme.com"'), `expected the named tailnet, got: ${error}`);
      assert.ok(!/credential's own tailnet/.test(error), "a named tailnet is not the own-tailnet case");
    });

    it("follows the effective tailnet: TAILSCALE_OAUTH_TAILNET under OAuth wins over TAILSCALE_TAILNET", async () => {
      // The request was scoped to the API-only tailnet the token was minted
      // for, so a 404 is relative to THAT tailnet, not the display one.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "cid";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "csecret";
      process.env.TAILSCALE_OAUTH_TAILNET = "api-only-1";
      process.env.TAILSCALE_TAILNET = "example.com";
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) return mockFetchResponse(200, { access_token: "tk", expires_in: 3600 });
        return mockFetchResponse(404, { message: "device not found" });
      };
      try {
        const res = await apiModule.apiGet("/device/abc123");
        assert.equal(res.status, 404);
        assert.ok((res.error ?? "").includes('(404 in tailnet "api-only-1"'), res.error);
      } finally {
        delete process.env.TAILSCALE_OAUTH_TAILNET;
      }
    });

    it("gives an empty-body 404 the 'HTTP 404' floor inside the hint", async () => {
      // extractErrorMessage("") returns "", and the bare annotation would then
      // be a hint with no status in it; `error || HTTP 404` keeps the code.
      process.env.TAILSCALE_TAILNET = "-";
      globalThis.fetch = async () => mockFetchResponse(404, "");
      const res = await apiModule.apiGet("/device/abc123");
      const error = res.error ?? "";
      assert.ok(error.startsWith("HTTP 404 ("), `expected the HTTP 404 floor, got: ${error}`);
      assert.ok(error.includes("404 in the credential's own tailnet"), error);
    });

    it("carries the same hint on the acceptRaw arm", async () => {
      // The raw-body branch formats its own error; it must not drop the hint
      // that the JSON path appends (ACL reads use acceptRaw).
      process.env.TAILSCALE_TAILNET = "acme.com";
      globalThis.fetch = async () => mockFetchResponse(404, { message: "acl policy not found" });
      const res = await apiModule.apiGet("/tailnet/acme.com/acl", { acceptRaw: true });
      assert.equal(res.status, 404);
      const error = res.error ?? "";
      assert.ok(error.startsWith("acl policy not found"), error);
      assert.ok(error.includes('(404 in tailnet "acme.com"'), `acceptRaw dropped the hint: ${error}`);
      assert.equal(res.rawBody, JSON.stringify({ message: "acl policy not found" }));
    });
  });

  describe("apiPost", () => {
    it("should send JSON body", async () => {
      let capturedBody: string | undefined;
      let capturedContentType: string | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedBody = init?.body as string;
        capturedContentType = new Headers(init?.headers).get("Content-Type") ?? undefined;
        return mockFetchResponse(200, { success: true });
      };

      await apiModule.apiPost("/test", { key: "value" });
      assert.equal(capturedContentType, "application/json");
      assert.equal(capturedBody, '{"key":"value"}');
    });

    it("should send no body and no Content-Type when called without one", async () => {
      // No body -> no Content-Type header should be set (apiRequest only sets
      // Content-Type when there's a body to describe). Locks in the
      // "empty POST stays empty" contract so a future apiPost refactor can't
      // silently start sending application/json on body-less calls. This used
      // to be pinned through tailscale_create_aws_external_id, which now sends
      // a body of its own; the contract belongs here anyway.
      let capturedBody: string | undefined;
      let capturedContentType: string | null = null;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedBody = init?.body as string | undefined;
        capturedContentType = new Headers(init?.headers).get("Content-Type");
        return mockFetchResponse(200, { success: true });
      };

      await apiModule.apiPost("/test");
      assert.equal(capturedBody, undefined);
      assert.equal(capturedContentType, null);
    });

    it("should send raw body with custom content type", async () => {
      let capturedBody: string | undefined;
      let capturedContentType: string | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedBody = init?.body as string;
        capturedContentType = new Headers(init?.headers).get("Content-Type") ?? undefined;
        return mockFetchResponse(200, { success: true });
      };

      await apiModule.apiPost("/test", undefined, {
        rawBody: "{ /* hujson */ }",
        contentType: "application/hujson",
      });
      assert.equal(capturedContentType, "application/hujson");
      assert.equal(capturedBody, "{ /* hujson */ }");
    });

    it("should send If-Match header when ifMatch is provided", async () => {
      let capturedHeaders: Headers | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedHeaders = new Headers(init?.headers);
        return mockFetchResponse(200, { success: true });
      };

      await apiModule.apiPost("/test", undefined, {
        rawBody: "body",
        ifMatch: '"etag-value"',
      });
      assert.equal(capturedHeaders?.get("If-Match"), '"etag-value"');
    });

    it("should default Content-Type to application/json when rawBody has no explicit contentType", async () => {
      // apiRequest's rawBody branch picks "application/json" when options.contentType is unset.
      let capturedContentType: string | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedContentType = new Headers(init?.headers).get("Content-Type") ?? undefined;
        return mockFetchResponse(200, { success: true });
      };

      await apiModule.apiPost("/x", undefined, { rawBody: "{}" });
      assert.equal(capturedContentType, "application/json");
    });

    it("should honor an explicit contentType even when sending a JSON-serialized body", async () => {
      // The rawBody branch always read options.contentType; the body branch used
      // to hard-code application/json and silently discard it. No production
      // caller passes this combination, so the value here is removing an option
      // that is accepted and ignored -- the worst kind of API surface.
      let capturedContentType: string | undefined;
      let capturedBody: string | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedContentType = new Headers(init?.headers).get("Content-Type") ?? undefined;
        capturedBody = init?.body as string;
        return mockFetchResponse(200, {});
      };
      await apiModule.apiPost("/test", { key: "value" }, { contentType: "application/merge-patch+json" });
      assert.equal(capturedContentType, "application/merge-patch+json");
      // The body is still JSON-serialized -- only the declared type changed.
      assert.equal(capturedBody, '{"key":"value"}');
    });

    it("should handle 204 no-content responses (POST)", async () => {
      // Locks in the no-content path for POST. The apiGet equivalent already
      // exists; mirror it here so a regression in apiRequest's 204 handling
      // can't pass undetected for write verbs (Tailscale's actual responses
      // for POST /authorize, /expire, etc. are typically 200 today, but the
      // 204 branch is real and needs coverage).
      globalThis.fetch = async () => new Response(null, { status: 204 });
      const res = await apiModule.apiPost("/some/endpoint", { foo: "bar" });
      assert.ok(res.ok);
      assert.equal(res.status, 204);
      assert.equal(res.data, undefined);
    });
  });

  describe("apiPut", () => {
    it("should make a PUT request", async () => {
      let capturedMethod: string | undefined;
      let capturedBody: string | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedMethod = init?.method;
        capturedBody = init?.body as string;
        return mockFetchResponse(200, { updated: true });
      };

      const res = await apiModule.apiPut("/test", { key: "value" });
      assert.ok(res.ok);
      assert.equal(capturedMethod, "PUT");
      assert.equal(capturedBody, '{"key":"value"}');
    });
  });

  describe("apiPatch", () => {
    it("should make a PATCH request", async () => {
      let capturedMethod: string | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedMethod = init?.method;
        return mockFetchResponse(200, { updated: true });
      };

      const res = await apiModule.apiPatch("/test", { field: "value" });
      assert.ok(res.ok);
      assert.equal(capturedMethod, "PATCH");
    });
  });

  describe("apiDelete", () => {
    it("should make a DELETE request", async () => {
      let capturedMethod: string | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedMethod = init?.method;
        return mockFetchResponse(200, {});
      };

      const res = await apiModule.apiDelete("/test");
      assert.ok(res.ok);
      assert.equal(capturedMethod, "DELETE");
    });

    it("should handle 204 no-content responses (DELETE)", async () => {
      // DELETE in Tailscale's API frequently returns 204; pin the no-content
      // branch here so handler-level tests can use 200 mocks (which work
      // around Node's "Response with null body status cannot have body" rule)
      // without leaving the 204 path uncovered for write verbs.
      globalThis.fetch = async () => new Response(null, { status: 204 });
      const res = await apiModule.apiDelete("/some/endpoint");
      assert.ok(res.ok);
      assert.equal(res.status, 204);
      assert.equal(res.data, undefined);
    });
  });

  describe("apiRequest with absolute URL", () => {
    it("should use an absolute api.tailscale.com URL as-is without prepending base URL", async () => {
      let capturedUrl: string | undefined;
      globalThis.fetch = async (input: RequestInfo | URL, _init?: RequestInit) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        return mockFetchResponse(200, {});
      };

      await apiModule.apiGet("https://api.tailscale.com/api/v2/some-endpoint");
      assert.equal(capturedUrl, "https://api.tailscale.com/api/v2/some-endpoint");
    });

    it("should refuse to send an absolute URL on a non-tailscale host", async () => {
      // Defense-in-depth: even though no production caller passes an absolute
      // URL through apiRequest today, a future caller that forwarded user
      // input as `path` would emit the Authorization header to whatever host
      // the input named. The allowlist rejects anything off api.tailscale.com
      // before the fetch fires, so credentials never leave the process.
      let fetchCalled = false;
      globalThis.fetch = async () => {
        fetchCalled = true;
        return mockFetchResponse(200, {});
      };

      const res = await apiModule.apiGet("https://attacker.example.com/leak");
      assert.equal(fetchCalled, false, "fetch must not fire for an off-host absolute URL");
      assert.equal(res.ok, false);
      assert.equal(res.status, 0);
      assert.match(res.error ?? "", /not on api\.tailscale\.com/);
    });

    it("should refuse a lookalike host that merely starts with api.tailscale.com", async () => {
      // The allowlist is a prefix check, and it is the trailing slash in
      // "https://api.tailscale.com/" that makes it a HOST check. Without it,
      // api.tailscale.com.attacker.example is a different host that passes a
      // bare "https://api.tailscale.com" prefix test.
      let fetchCalled = false;
      globalThis.fetch = async () => {
        fetchCalled = true;
        return mockFetchResponse(200, {});
      };

      const res = await apiModule.apiGet("https://api.tailscale.com.attacker.example/api/v2/leak");
      assert.equal(fetchCalled, false, "fetch must not fire for a lookalike host");
      assert.equal(res.ok, false);
      assert.equal(res.status, 0);
      assert.match(res.error ?? "", /not on api\.tailscale\.com/);
    });

    it("should refuse plain-http even on api.tailscale.com", async () => {
      // The allowlist is on the full https:// prefix; an http:// URL would
      // downgrade the transport and leak the bearer token on the wire even if
      // the host name is correct.
      let fetchCalled = false;
      globalThis.fetch = async () => {
        fetchCalled = true;
        return mockFetchResponse(200, {});
      };

      const res = await apiModule.apiGet("http://api.tailscale.com/api/v2/some-endpoint");
      assert.equal(fetchCalled, false, "fetch must not fire for an http:// absolute URL");
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /not on api\.tailscale\.com/);
    });
  });

  describe("Authentication", () => {
    it("should throw when no credentials are configured", async () => {
      delete process.env.TAILSCALE_API_KEY;
      delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
      delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;

      globalThis.fetch = async () => mockFetchResponse(200, {});
      await assert.rejects(() => apiModule.apiGet("/test"), { message: /No Tailscale credentials configured/ });
    });

    it("should use Basic auth with API key", async () => {
      process.env.TAILSCALE_API_KEY = "tskey-api-mykey";
      let capturedAuth: string | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedAuth = new Headers(init?.headers).get("Authorization") ?? undefined;
        return mockFetchResponse(200, {});
      };

      await apiModule.apiGet("/test");
      const expected = `Basic ${Buffer.from("tskey-api-mykey:").toString("base64")}`;
      assert.equal(capturedAuth, expected);
    });

    it("should trim surrounding whitespace from TAILSCALE_API_KEY", async () => {
      // A trailing newline from a copy-paste used to flow into the
      // Authorization header verbatim and 401 with a misleading message.
      process.env.TAILSCALE_API_KEY = "  tskey-api-trimmed\n";
      let capturedAuth: string | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedAuth = new Headers(init?.headers).get("Authorization") ?? undefined;
        return mockFetchResponse(200, {});
      };

      await apiModule.apiGet("/test");
      const expected = `Basic ${Buffer.from("tskey-api-trimmed:").toString("base64")}`;
      assert.equal(capturedAuth, expected);
    });

    it("should reject TAILSCALE_API_KEY that is whitespace-only", async () => {
      process.env.TAILSCALE_API_KEY = "   ";
      globalThis.fetch = async () => mockFetchResponse(200, {});
      await assert.rejects(() => apiModule.apiGet("/test"), { message: /set but empty/ });
    });

    it("should reject TAILSCALE_API_KEY that is the empty string", async () => {
      process.env.TAILSCALE_API_KEY = "";
      globalThis.fetch = async () => mockFetchResponse(200, {});
      await assert.rejects(() => apiModule.apiGet("/test"), { message: /set but empty/ });
    });

    it("refuses an auth key (tskey-auth-...) pasted into TAILSCALE_API_KEY, naming both spellings", async () => {
      // An auth key enrolls devices; it cannot call the admin API. Left
      // unchecked it passed the non-empty test and 401'd on every call with an
      // "expired or revoked" message that sent the operator to the wrong page.
      process.env.TAILSCALE_API_KEY = "tskey-auth-k1234CNTRL-abcdef";
      let fetches = 0;
      globalThis.fetch = async () => {
        fetches++;
        return mockFetchResponse(200, {});
      };
      await assert.rejects(
        () => apiModule.apiGet("/test"),
        (err: Error) => {
          assert.match(err.message, /auth key/i);
          assert.match(err.message, /tskey-auth-\.\.\./, `must name the shape it found: ${err.message}`);
          assert.match(err.message, /tskey-api-\.\.\./, `must name the shape to use instead: ${err.message}`);
          return true;
        },
      );
      assert.equal(fetches, 0, "the refusal must happen before any request is sent");
    });

    it("refuses a trimmed auth key too, so surrounding whitespace cannot smuggle it past", async () => {
      // The trim runs before the prefix check -- a copy-pasted key with a
      // trailing newline must be rejected on its trimmed form, not sent with
      // the whitespace in the header.
      process.env.TAILSCALE_API_KEY = "  tskey-auth-xyz\n";
      globalThis.fetch = async () => mockFetchResponse(200, {});
      await assert.rejects(() => apiModule.apiGet("/test"), { message: /auth key \(tskey-auth-\.\.\.\)/ });
    });

    it("accepts an API access token (tskey-api-...) and reaches fetch", async () => {
      // The other side of the refusal: the check keys on the `tskey-auth-`
      // prefix only, so an ordinary API token must go straight through to the
      // request (and be sent as Basic auth with the token as the username).
      process.env.TAILSCALE_API_KEY = "  tskey-api-abc  ";
      let fetches = 0;
      let capturedAuth: string | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        fetches++;
        capturedAuth = new Headers(init?.headers).get("Authorization") ?? undefined;
        return mockFetchResponse(200, {});
      };
      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, true);
      assert.equal(fetches, 1, "a tskey-api- token must reach fetch, not be refused");
      assert.equal(capturedAuth, `Basic ${Buffer.from("tskey-api-abc:").toString("base64")}`);
    });

    it("should trim whitespace from OAuth client id and secret", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "  client-id  ";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "\tclient-secret\n";

      const tokenBodies: string[] = [];
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenBodies.push(init?.body as string);
          return mockFetchResponse(200, { access_token: "tkn", expires_in: 3600 });
        }
        return mockFetchResponse(200, {});
      };

      await apiModule.apiGet("/test");
      assert.equal(tokenBodies.length, 1);
      const params = new URLSearchParams(tokenBodies[0]);
      assert.equal(params.get("client_id"), "client-id");
      assert.equal(params.get("client_secret"), "client-secret");
      assert.equal(params.get("scope"), null, "no scope is sent unless TAILSCALE_OAUTH_SCOPES is set");
    });

    it("should send TAILSCALE_OAUTH_SCOPES as the scope form field, normalized to space-delimited", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      process.env.TAILSCALE_OAUTH_SCOPES = " devices:core:read, dns:read  ";
      const tokenBodies: string[] = [];
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenBodies.push(init?.body as string);
          return mockFetchResponse(200, { access_token: "tkn", expires_in: 3600 });
        }
        return mockFetchResponse(200, {});
      };
      try {
        await apiModule.apiGet("/test");
      } finally {
        delete process.env.TAILSCALE_OAUTH_SCOPES;
      }
      assert.equal(tokenBodies.length, 1);
      assert.equal(new URLSearchParams(tokenBodies[0]).get("scope"), "devices:core:read dns:read");
    });

    it("omits scope when TAILSCALE_OAUTH_SCOPES is blank or only separators", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      for (const blank of ["   ", ",", " , , "]) {
        apiModule.__resetOAuthTokenCacheForTests();
        process.env.TAILSCALE_OAUTH_SCOPES = blank;
        const tokenBodies: string[] = [];
        globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/oauth/token")) {
            tokenBodies.push(init?.body as string);
            return mockFetchResponse(200, { access_token: "tkn", expires_in: 3600 });
          }
          return mockFetchResponse(200, {});
        };
        try {
          await apiModule.apiGet("/test");
        } finally {
          delete process.env.TAILSCALE_OAUTH_SCOPES;
        }
        assert.equal(tokenBodies.length, 1);
        assert.equal(
          new URLSearchParams(tokenBodies[0]).get("scope"),
          null,
          `blank value ${JSON.stringify(blank)} must omit scope entirely`,
        );
      }
    });

    it("should reject OAuth credentials that are whitespace-only", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "   ";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "   ";
      globalThis.fetch = async () => mockFetchResponse(200, {});
      await assert.rejects(() => apiModule.apiGet("/test"), { message: /must both be set and non-empty/ });
    });

    it("should reject OAuth setup with only TAILSCALE_OAUTH_CLIENT_ID set", async () => {
      // Without this branch, half-set OAuth env falls through to the generic
      // "No Tailscale credentials configured" message — confusing because the
      // user clearly did configure something.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
      globalThis.fetch = async () => mockFetchResponse(200, {});
      await assert.rejects(() => apiModule.apiGet("/test"), { message: /must both be set and non-empty/ });
    });

    it("should reject OAuth setup with only TAILSCALE_OAUTH_CLIENT_SECRET set", async () => {
      delete process.env.TAILSCALE_API_KEY;
      delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      globalThis.fetch = async () => mockFetchResponse(200, {});
      await assert.rejects(() => apiModule.apiGet("/test"), { message: /must both be set and non-empty/ });
    });

    it("should reject OAuth setup with empty-string client id", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      globalThis.fetch = async () => mockFetchResponse(200, {});
      await assert.rejects(() => apiModule.apiGet("/test"), { message: /must both be set and non-empty/ });
    });

    it("should use Bearer auth with OAuth", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";

      let callCount = 0;
      let capturedAuth: string | undefined;
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        callCount++;
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          return mockFetchResponse(200, {
            access_token: "oauth-token-123",
            expires_in: 3600,
          });
        }
        capturedAuth = new Headers(init?.headers).get("Authorization") ?? undefined;
        return mockFetchResponse(200, {});
      };

      await apiModule.apiGet("/test");
      assert.equal(capturedAuth, "Bearer oauth-token-123");
      assert.equal(callCount, 2); // token + actual request
    });

    it("should dedupe concurrent OAuth token refresh requests", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";

      let tokenFetches = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetches++;
          // Hold the refresh open long enough for the other concurrent callers
          // to arrive and observe the in-flight promise instead of racing.
          await new Promise((r) => setTimeout(r, 20));
          return mockFetchResponse(200, { access_token: "oauth-dedup-token", expires_in: 3600 });
        }
        return mockFetchResponse(200, {});
      };

      await Promise.all([
        apiModule.apiGet("/a"),
        apiModule.apiGet("/b"),
        apiModule.apiGet("/c"),
        apiModule.apiGet("/d"),
        apiModule.apiGet("/e"),
      ]);

      assert.equal(tokenFetches, 1, `expected 1 token refresh for 5 concurrent callers, got ${tokenFetches}`);
    });

    it("should reuse cached OAuth token on subsequent calls", async () => {
      // Once a token is cached with an expiry comfortably in the future, a
      // second apiGet must NOT hit /oauth/token again.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetches = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetches++;
          return mockFetchResponse(200, { access_token: "tk", expires_in: 3600 });
        }
        return mockFetchResponse(200, {});
      };

      await apiModule.apiGet("/x");
      await apiModule.apiGet("/x");
      assert.equal(tokenFetches, 1, `expected 1 token refresh across 2 sequential calls, got ${tokenFetches}`);
    });

    it("should re-mint the OAuth token after a 401 so a revoked token cannot wedge the process", async () => {
      // The cache is otherwise only invalidated by wall-clock TTL, so a token
      // revoked server-side left every later call replaying the dead bearer
      // until the operator restarted the MCP server -- there was no in-process
      // recovery path at all. Sequence: 200 (mint + cache), 401 (evict), 200
      // (re-mint), so the token endpoint must be hit exactly twice.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetches = 0;
      let apiCalls = 0;
      const sentAuth: Array<string | undefined> = [];
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetches++;
          return mockFetchResponse(200, { access_token: `tk-${tokenFetches}`, expires_in: 3600 });
        }
        apiCalls++;
        sentAuth.push(new Headers(init?.headers).get("Authorization") ?? undefined);
        // The middle call is the revocation.
        if (apiCalls === 2) return mockFetchResponse(401, "unauthorized");
        return mockFetchResponse(200, {});
      };

      assert.equal((await apiModule.apiGet("/one")).ok, true);
      assert.equal((await apiModule.apiGet("/two")).status, 401);
      assert.equal((await apiModule.apiGet("/three")).ok, true);

      assert.equal(tokenFetches, 2, `expected a re-mint after the 401, got ${tokenFetches} token fetches`);
      // Also pins that the eviction is scoped to the 401: the first two calls
      // share one token, and only the post-401 call carries the new one.
      assert.deepEqual(sentAuth, ["Bearer tk-1", "Bearer tk-1", "Bearer tk-2"]);
    });

    it("should re-mint the OAuth token after a 401 on the acceptRaw path, even when its body read fails", async () => {
      // The acceptRaw branch reads the body separately from the JSON path, and
      // the invalidation sits ahead of both reads so a body-stream failure on
      // a 401 cannot skip it. Call 2 is a plain acceptRaw 401; call 3 is an
      // acceptRaw 401 whose body read throws. Each must evict, so three
      // tokens are minted across the four calls.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetches = 0;
      let apiCalls = 0;
      const sentAuth: Array<string | undefined> = [];
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetches++;
          return mockFetchResponse(200, { access_token: `tk-${tokenFetches}`, expires_in: 3600 });
        }
        apiCalls++;
        sentAuth.push(new Headers(init?.headers).get("Authorization") ?? undefined);
        if (apiCalls === 2) return mockFetchResponse(401, "unauthorized");
        if (apiCalls === 3) {
          const response = mockFetchResponse(401, "unauthorized");
          Object.defineProperty(response, "text", {
            value: async () => {
              throw new Error("socket reset while reading body");
            },
          });
          return response;
        }
        return mockFetchResponse(200, "raw");
      };

      assert.equal((await apiModule.apiGet("/one", { acceptRaw: true })).ok, true);
      const plain = await apiModule.apiGet("/two", { acceptRaw: true });
      assert.equal(plain.status, 401);
      assert.match(plain.error ?? "", /Authentication failed \(HTTP 401\)/);
      const unreadable = await apiModule.apiGet("/three", { acceptRaw: true });
      assert.equal(unreadable.status, 401);
      assert.match(unreadable.error ?? "", /Failed to read response body/);
      assert.equal((await apiModule.apiGet("/four", { acceptRaw: true })).ok, true);

      assert.equal(tokenFetches, 3, `expected a re-mint after each acceptRaw 401, got ${tokenFetches} token fetches`);
      assert.deepEqual(sentAuth, ["Bearer tk-1", "Bearer tk-1", "Bearer tk-2", "Bearer tk-3"]);
    });

    it("should NOT re-mint the OAuth token after a 403, which is a scope failure", async () => {
      // A freshly minted token carries the same scopes as the one just refused,
      // so evicting on 403 would burn an extra token exchange on every call and
      // never recover. Pins the 401-only condition against a widened
      // `401 || 403`.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetches = 0;
      const sentAuth: Array<string | undefined> = [];
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetches++;
          return mockFetchResponse(200, { access_token: `tk-${tokenFetches}`, expires_in: 3600 });
        }
        sentAuth.push(new Headers(init?.headers).get("Authorization") ?? undefined);
        return mockFetchResponse(403, "forbidden");
      };

      assert.equal((await apiModule.apiGet("/one")).status, 403);
      assert.equal((await apiModule.apiGet("/two")).status, 403);
      assert.equal((await apiModule.apiGet("/three")).status, 403);

      assert.equal(tokenFetches, 1, `403 must not evict the cached token, got ${tokenFetches} token fetches`);
      assert.deepEqual(sentAuth, ["Bearer tk-1", "Bearer tk-1", "Bearer tk-1"]);
    });

    it("should not let a straggler 401 evict a token minted after that request was sent", async () => {
      // Under concurrency a slow request can return 401 carrying token N long
      // after token N+1 was minted. An unconditional eviction would throw away
      // the good token and force yet another exchange, so the invalidation is
      // gated on the request's Authorization header still matching the cached
      // token. The mid-test cache reset stands in for "the token was refreshed
      // while /slow was in flight": it leaves /slow holding tk-1 while the
      // cache moves on to tk-2.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetches = 0;

      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetches++;
          return mockFetchResponse(200, { access_token: `tk-${tokenFetches}`, expires_in: 3600 });
        }
        if (url.includes("/slow")) {
          // /slow's Authorization header was frozen to tk-1 before this mock
          // ran. Refreshing from inside the mock is the deterministic stand-in
          // for a token rotation landing while /slow is in flight -- no gate
          // promise and no wall-clock timer. Assertions stay in the test body:
          // a throw here would be swallowed as a transport error and retried.
          apiModule.__resetOAuthTokenCacheForTests();
          await apiModule.apiGet("/fresh");
          return mockFetchResponse(401, "unauthorized");
        }
        return mockFetchResponse(200, {});
      };

      const slow = await apiModule.apiGet("/slow");
      assert.equal(slow.status, 401);
      assert.equal(tokenFetches, 2, "the nested /fresh call should have minted tk-2");

      assert.equal((await apiModule.apiGet("/after")).ok, true);
      assert.equal(tokenFetches, 2, `tk-2 must survive the straggler 401, got ${tokenFetches} token fetches`);
    });

    it("should surface the scope-hint guidance on OAuth token exchange 401", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          return mockFetchResponse(401, "unauthorized");
        }
        return mockFetchResponse(200, {});
      };

      await assert.rejects(() => apiModule.apiGet("/x"), /scopes your tools need/);
    });

    it("should surface the scope-hint guidance on OAuth token exchange 403", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          return mockFetchResponse(403, "forbidden");
        }
        return mockFetchResponse(200, {});
      };

      await assert.rejects(
        () => apiModule.apiGet("/x"),
        (err: Error) => {
          assert.match(err.message, /scopes your tools need/);
          // The Trust credentials page, which replaced the OAuth clients page.
          assert.match(err.message, /console\.tailscale\.com\/admin\/settings\/trust-credentials/);
          assert.doesNotMatch(err.message, /settings\/oauth/);
          return true;
        },
      );
    });

    it("should NOT include the scope hint on non-auth OAuth exchange failures", async () => {
      // 500 from the token endpoint is server-side, not a credentials problem;
      // the scope-hint paragraph would be misleading.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          return mockFetchResponse(500, "internal error");
        }
        return mockFetchResponse(200, {});
      };

      await assert.rejects(
        () => apiModule.apiGet("/x"),
        (err: Error) => {
          assert.match(err.message, /OAuth token exchange failed \(500\)/);
          assert.ok(!err.message.includes("scopes your tools need"), `unexpected scope hint in: ${err.message}`);
          return true;
        },
      );
    });

    it("should retry the OAuth exchange on the next call after a rejected refresh (no stuck promise)", async () => {
      // If the finally-block cleanup of oauthRefreshPromise ever regressed, a
      // single transient failure during /oauth/token would wedge every
      // subsequent call in the process -- they'd all reuse the same rejected
      // promise. Each unit test starts cold (the cache is reset in beforeEach),
      // so the bug only ever surfaces in production. This test exercises a
      // failure + recovery sequence within a single test to lock the contract.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetches = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetches++;
          // First exchange fails; second must succeed for the test to prove
          // the rejected promise was cleared and a fresh attempt fired.
          if (tokenFetches === 1) return mockFetchResponse(401, "unauthorized");
          return mockFetchResponse(200, { access_token: "tk-recovered", expires_in: 3600 });
        }
        return mockFetchResponse(200, {});
      };

      await assert.rejects(() => apiModule.apiGet("/first"));
      const res = await apiModule.apiGet("/second");
      assert.equal(tokenFetches, 2, "second call must attempt a fresh OAuth exchange, not reuse the rejected promise");
      assert.ok(res.ok);
    });

    it("should dedupe concurrent OAuth callers even when the exchange fails, then recover", async () => {
      // Companion to "should dedupe concurrent OAuth token refresh requests"
      // (which covers the 200 path). Two contracts at once:
      //  1) All concurrent racers share the single in-flight exchange even on
      //     a 401 (no thundering herd on failure).
      //  2) The finally-block cleanup must still fire on the rejected promise
      //     so a SUBSEQUENT call doesn't dedup onto the stale rejected promise.
      // The sequential recovery test above proves cleanup at the call
      // boundary; this one proves it under concurrent load -- a regression
      // that moved the cleanup outside `finally` could leak the rejected
      // promise to the recovery call here.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetches = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetches++;
          if (tokenFetches === 1) {
            // Hold long enough for B and C to arrive and dedup.
            await new Promise((r) => setTimeout(r, 20));
            return mockFetchResponse(401, "unauthorized");
          }
          return mockFetchResponse(200, { access_token: "tk-after-failure", expires_in: 3600 });
        }
        return mockFetchResponse(200, {});
      };

      const racers = await Promise.allSettled([apiModule.apiGet("/a"), apiModule.apiGet("/b"), apiModule.apiGet("/c")]);
      for (const r of racers) {
        assert.equal(r.status, "rejected", "all concurrent racers must share the single failed exchange");
      }
      assert.equal(tokenFetches, 1, `concurrent racers must dedup onto one exchange, got ${tokenFetches}`);

      // Post-rejection a fresh call must trigger a NEW exchange (cleanup fired).
      const recovery = await apiModule.apiGet("/recovery");
      assert.ok(recovery.ok);
      assert.equal(tokenFetches, 2, "post-rejection cleanup must allow a fresh exchange on the next call");
    });

    it("should reuse a cached token whose remaining lifetime exceeds the 60s skew", async () => {
      // Pins the upper boundary of the cache skew: a 90s TTL leaves 90s of
      // life, which is > the 60s skew, so the second call must NOT refresh.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetches = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetches++;
          return mockFetchResponse(200, { access_token: "tk", expires_in: 90 });
        }
        return mockFetchResponse(200, {});
      };

      await apiModule.apiGet("/x");
      await apiModule.apiGet("/y");
      assert.equal(tokenFetches, 1, "token with 90s TTL must be reused (90s > 60s skew)");
    });

    it("should refresh a cached token whose remaining lifetime is inside the 60s skew", async () => {
      // The lower boundary: a 30s TTL falls inside the 60s skew window, so
      // the cached token is treated as already-stale and the next call must
      // re-exchange. Pinning both ends of the skew prevents a future refactor
      // from silently dropping or inflating the skew constant.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetches = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetches++;
          return mockFetchResponse(200, { access_token: "tk", expires_in: 30 });
        }
        return mockFetchResponse(200, {});
      };

      await apiModule.apiGet("/x");
      await apiModule.apiGet("/y");
      assert.equal(tokenFetches, 2, "token with 30s TTL must be refreshed on the next call (30s < 60s skew)");
    });

    it("should prefer API key over OAuth when both are configured", async () => {
      // Precedence test: API key wins. The /oauth/token endpoint must NOT be
      // hit, and the Authorization header must be Basic (api key form).
      process.env.TAILSCALE_API_KEY = "tskey-api-precedence";
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetched = false;
      let capturedAuth: string | undefined;
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenFetched = true;
          return mockFetchResponse(200, { access_token: "tk", expires_in: 3600 });
        }
        capturedAuth = new Headers(init?.headers).get("Authorization") ?? undefined;
        return mockFetchResponse(200, {});
      };

      await apiModule.apiGet("/test");
      assert.equal(tokenFetched, false, "OAuth token endpoint must not be fetched when API key is set");
      assert.ok(capturedAuth?.startsWith("Basic "), `expected Basic auth, got: ${capturedAuth}`);
    });
  });

  describe("sanitizeDescription", () => {
    it("should replace slashes with hyphens", () => {
      assert.equal(apiModule.sanitizeDescription("CI/CD deploy"), "CI-CD deploy");
    });

    it("should replace underscores with hyphens", () => {
      assert.equal(apiModule.sanitizeDescription("my_key_name"), "my-key-name");
    });

    it("should strip characters outside alphanumeric hyphens and spaces", () => {
      assert.equal(apiModule.sanitizeDescription("test: hello (v1.0)"), "test hello v10");
    });

    it("should strip HTML-like characters", () => {
      assert.equal(apiModule.sanitizeDescription("test <script>alert</script>"), "test scriptalert-script");
    });

    it("should trim whitespace", () => {
      assert.equal(apiModule.sanitizeDescription("  hello  "), "hello");
    });

    it("should collapse multiple spaces", () => {
      assert.equal(apiModule.sanitizeDescription("hello   world"), "hello world");
    });

    it("should truncate to 50 characters", () => {
      const long = "a".repeat(60);
      assert.equal(apiModule.sanitizeDescription(long).length, 50);
    });

    it("does not leave a trailing space when the 50-char cut lands after one", () => {
      assert.equal(apiModule.sanitizeDescription(`${"a".repeat(49)} tail`), "a".repeat(49));
    });

    it("should handle the reported failing description", () => {
      const result = apiModule.sanitizeDescription("census-docs CI/CD deploy");
      assert.equal(result, "census-docs CI-CD deploy");
      assert.ok(!/\//.test(result), "should not contain slashes");
    });

    it("should only contain allowed characters", () => {
      const result = apiModule.sanitizeDescription("Test!@#$%^&*()_+key/name.v2");
      assert.ok(/^[a-zA-Z0-9 -]*$/.test(result), `Result '${result}' contains disallowed characters`);
    });
  });

  describe("validateAndSanitizeDescription", () => {
    it("should return the sanitized value for normal input", () => {
      assert.equal(apiModule.validateAndSanitizeDescription("ci/cd token"), "ci-cd token");
    });

    it("should return undefined for an empty string (omit-the-field signal)", () => {
      assert.equal(apiModule.validateAndSanitizeDescription(""), undefined);
    });

    it("should return undefined for whitespace-only input", () => {
      assert.equal(apiModule.validateAndSanitizeDescription("   "), undefined);
    });

    it("should throw with a specific message when input had content but sanitized to empty", () => {
      // "!!!" has visible content but every char is stripped by the alphanumeric
      // rule. Pre-fix this returned "" and callers fell through to a misleading
      // "No fields to update" error -- now the caller learns exactly what went
      // wrong and why.
      assert.throws(
        () => apiModule.validateAndSanitizeDescription("!!!"),
        (err: Error) => {
          assert.match(err.message, /contains no valid characters after sanitization/);
          assert.match(err.message, /"!!!"/, `expected the offending input quoted, got: ${err.message}`);
          assert.match(err.message, /alphanumeric, spaces, and hyphens/);
          return true;
        },
      );
    });

    it("should throw on a multi-char invalid string after trim", () => {
      // Leading/trailing whitespace must not mask an all-invalid payload.
      assert.throws(() => apiModule.validateAndSanitizeDescription("  ??? "), /contains no valid characters/);
    });
  });

  describe("429 retry", () => {
    it("should retry on 429 honoring Retry-After (seconds)", async () => {
      // A nonzero value, so the sleep it asks for is observable: 2s each time,
      // not the ~1s/~2s exponential backoff an ignored header would produce.
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 3) return mockFetchResponse(429, "rate limited", { "retry-after": "2" });
        return mockFetchResponse(200, { ok: true });
      };
      const clock = useVirtualSleeps();
      try {
        const res = await apiModule.apiGet("/test");
        assert.ok(res.ok);
        assert.equal(attempts, 3);
        assert.deepEqual(clock.sleeps, [2000, 2000]);
      } finally {
        clock.restore();
      }
    });

    it("should give up after MAX_429_RETRIES and surface the 429", async () => {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        return mockFetchResponse(429, "still rate limited", { "retry-after": "0" });
      };
      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.equal(res.status, 429);
      // 1 initial attempt + 3 retries = 4 total
      assert.equal(attempts, 4);
      // The bare API body ("still rate limited") never says the client retried
      // or how long it waited; the final wording has to.
      assert.match(
        res.error ?? "",
        /\(rate limited: gave up after 4 attempts/,
        `expected the exhausted-429 wording, got: ${res.error}`,
      );
      assert.match(res.error ?? "", /TAILSCALE_MAX_CONCURRENT/);
    });

    it("should not retry a 500 (not a gateway condition)", async () => {
      // 500 is the one 5xx deliberately left out of RETRYABLE_STATUSES: it says
      // the server failed to process the request, not that a gateway in front
      // of it gave up, so replaying it just re-runs the same failure.
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        return mockFetchResponse(500, "boom");
      };
      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.equal(res.status, 500);
      assert.equal(attempts, 1);
    });

    it("should NOT retry 429 on POST (non-idempotent)", async () => {
      // Retrying a non-idempotent write could double-create if the original
      // request reached the server but the response was lost.
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        return mockFetchResponse(429, "limited", { "retry-after": "0" });
      };
      const res = await apiModule.apiPost("/test", { foo: "bar" });
      assert.equal(res.ok, false);
      assert.equal(res.status, 429);
      assert.equal(attempts, 1, "POST must not be retried on 429");
      // Singular "attempt": the count is the real number of requests sent, so
      // "1 attempts" would be the tell that the plural was hard-coded.
      assert.match(res.error ?? "", /gave up after 1 attempt --/, `expected the singular wording, got: ${res.error}`);
      assert.ok(!/1 attempts/.test(res.error ?? ""), res.error);
    });

    it("should NOT retry 429 on PATCH (non-idempotent)", async () => {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        return mockFetchResponse(429, "limited", { "retry-after": "0" });
      };
      const res = await apiModule.apiPatch("/test", { foo: "bar" });
      assert.equal(res.ok, false);
      assert.equal(res.status, 429);
      assert.equal(attempts, 1, "PATCH must not be retried on 429");
    });

    it("should retry 429 on PUT (idempotent)", async () => {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) return mockFetchResponse(429, "limited", { "retry-after": "0" });
        return mockFetchResponse(200, { ok: true });
      };
      const res = await apiModule.apiPut("/test", { foo: "bar" });
      assert.ok(res.ok);
      assert.equal(attempts, 2);
    });

    it("should retry 429 on DELETE (idempotent)", async () => {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) return mockFetchResponse(429, "limited", { "retry-after": "0" });
        return mockFetchResponse(200, {});
      };
      const res = await apiModule.apiDelete("/test");
      assert.ok(res.ok);
      assert.equal(attempts, 2);
    });

    it("should give up retrying when the backoff sleep alone would exhaust the budget", async () => {
      // 100ms budget vs 1000ms Retry-After — the sleep alone would push past
      // the budget, leaving no positive time for the retry. Bail with the 429
      // after a single attempt instead of sleeping the budget away.
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "100";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        return mockFetchResponse(429, "limited", { "retry-after": "1" });
      };
      try {
        const res = await apiModule.apiGet("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 429);
        assert.equal(attempts, 1, "should not retry once budget is exhausted");
        // Measured behavior: this budget bail `break`s out of the retry loop
        // with the 429 Response in hand, so it lands on the SAME final 429
        // branch as an exhausted retry chain -- the error carries "gave up
        // after 1 attempt", not a budget-exhaustion sentence. Pinned as-is
        // rather than as the bail path might be assumed to read.
        assert.match(
          res.error ?? "",
          /\(rate limited: gave up after 1 attempt --/,
          `expected the singular exhausted-429 wording, got: ${res.error}`,
        );
        assert.ok(!/exhausted before/.test(res.error ?? ""), `not a budget-sentence path: ${res.error}`);
      } finally {
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
      }
    });

    it("should still retry when the budget can fit the sleep + a short attempt", async () => {
      // Regression: the old bail check added a flat REQUEST_TIMEOUT_MS (30s)
      // to the predicted cost, which spuriously bailed on budgets in the
      // 30-60s range (e.g. budget=35s with retry-after=30s -> bail). The
      // current check is `retryCeilingMs - elapsed - predictedCostMs > 0`,
      // which on a 429 reduces to `budgetMs - elapsed - delay > 0`, so any
      // positive headroom after the sleep is enough to proceed -- the next
      // iteration caps the attempt's fetch timeout to that headroom.
      //
      // Shape-equivalent miniature: budget=2000ms, retry-after=1s. The retry
      // has ~1000ms of attempt-timeout headroom after the sleep -- enough to
      // proceed and let the second response land.
      //
      // On the virtual clock the 1s sleep is billed to the budget in full but
      // costs no real time.
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "2000";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) return mockFetchResponse(429, "limited", { "retry-after": "1" });
        return mockFetchResponse(200, { ok: true });
      };
      const clock = useVirtualSleeps();
      try {
        const res = await apiModule.apiGet("/test");
        assert.ok(res.ok, `expected retry to succeed, got status=${res.ok ? "ok" : res.status}`);
        assert.equal(attempts, 2, "should have retried once after the 1s Retry-After sleep");
        assert.deepEqual(clock.sleeps, [1000]);
      } finally {
        clock.restore();
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
      }
    });

    it("should ignore TAILSCALE_REQUEST_BUDGET_MS that is non-numeric and use the default", async () => {
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "not-a-number";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) return mockFetchResponse(429, "limited", { "retry-after": "0" });
        return mockFetchResponse(200, { ok: true });
      };
      try {
        const res = await apiModule.apiGet("/test");
        assert.ok(res.ok);
        assert.equal(attempts, 2, "default budget should allow normal retry");
      } finally {
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
      }
    });

    it("should honor HTTP-date Retry-After on 429", async () => {
      // Two parts. The delay MATH is asserted through
      // __computeRetryDelayMsForTests -- the multi-second sleep it predicts is
      // exactly what this test used to pay (2-3s of real time, with flake
      // bounds >= 1500 / < 8000 to absorb scheduler jitter). A +3s date floors
      // into (2000, 3000]ms via toUTCString; the fallback backoff for attempt
      // 0 is [1000, 1250)ms and a hot-retry is 0, so the window below fails
      // loudly if the date branch is ignored, misread by parseInt (NaN never
      // reaches it), or floored away.
      const threeSecondDate = new Date(Date.now() + 3000).toUTCString();
      const delay = apiModule.__computeRetryDelayMsForTests(threeSecondDate, 0);
      assert.ok(
        delay >= 1500 && delay <= 3000,
        `expected the date branch's [1500, 3000]ms delay, got ${delay}ms ` +
          `(backoff fallback would be ~1000, a hot-retry 0)`,
      );

      // One slim end-to-end keeps the plumbing honest: mock header ->
      // apiRequest -> compute429DelayMs -> sleep -> retry. On the virtual
      // clock the mocked Date starts on a whole second (the epoch), so a +1s
      // date survives toUTCString's flooring intact and the sleep is exactly
      // 1000ms. The 5000ms base makes an IGNORED header unmistakable: the
      // fallback arm would sleep >= 5000ms.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "5000";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) {
          const retryAfter = new Date(Date.now() + 1000).toUTCString();
          return mockFetchResponse(429, "limited", { "retry-after": retryAfter });
        }
        return mockFetchResponse(200, { ok: true });
      };
      const clock = useVirtualSleeps();
      try {
        const res = await apiModule.apiGet("/test");
        assert.ok(res.ok);
        assert.equal(attempts, 2);
        assert.deepEqual(clock.sleeps, [1000], "a honored +1s date sleeps 1000ms, not the 5000ms backoff base");
      } finally {
        clock.restore();
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should fall back to backoff for a past/clock-skewed Retry-After date", async () => {
      // Mirror of the future-date test above, but for the other arm of the
      // `if (delta > 0)` guard in compute429DelayMs. A Retry-After whose
      // HTTP-date is already in the PAST yields delta <= 0; the date branch
      // must NOT return 0 (which would hot-retry against a server that just
      // said 429), but fall through to the exponential-backoff floor. The
      // backoff base for attempt 0 is DEFAULT_429_DELAY_MS (~1s), so the
      // retry still has a measurable sleep -- this distinguishes "fell
      // through to backoff" from "returned 0 and hot-retried".
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) {
          const retryAfter = new Date(Date.now() - 5000).toUTCString();
          return mockFetchResponse(429, "limited", { "retry-after": retryAfter });
        }
        return mockFetchResponse(200, { ok: true });
      };
      const clock = useVirtualSleeps();
      try {
        const res = await apiModule.apiGet("/test");
        assert.ok(res.ok);
        assert.equal(attempts, 2, "should still retry once after the past-date fell through to backoff");
        // Attempt 0's backoff: the 1000ms base plus [0, 250) jitter. A
        // regression that returns 0 for the past date would record a 0 sleep.
        assert.equal(clock.sleeps.length, 1);
        const [slept] = clock.sleeps;
        assert.ok(slept >= 1000 && slept < 1250, `expected the ~1s backoff floor, slept ${slept}ms`);
      } finally {
        clock.restore();
      }
    });

    it("should retry a 429 with no backoff sleep when Retry-After is 0", async () => {
      // Mirror of the past-date test above, for the other side of the
      // seconds-vs-date asymmetry documented in compute429DelayMs: an explicit
      // numeric 0 means "retry now" and is honored literally.
      //
      // The unit assertion in the compute429DelayMs suite pins the returned 0;
      // this pins that the retry loop actually sleeps it, which that unit test
      // cannot see -- a backoff floor bolted on at the call site would leave it
      // green. The base is raised rather than lowered on purpose: a small base
      // makes the counterfactual sleep invisible, so the timing would no longer
      // discriminate. Honoring the 0 costs ~0ms, so the passing path is still
      // fast; ignoring it would cost a 3s sleep, an order of magnitude above
      // the bound below.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "3000";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) return mockFetchResponse(429, "limited", { "retry-after": "0" });
        return mockFetchResponse(200, { ok: true });
      };
      const clock = useVirtualSleeps();
      try {
        const res = await apiModule.apiGet("/test");
        assert.ok(res.ok);
        assert.equal(attempts, 2, "should have retried after the zero-delay Retry-After");
        assert.deepEqual(clock.sleeps, [0], "Retry-After: 0 must sleep 0ms, not the configured 3s base");
      } finally {
        clock.restore();
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should honor TAILSCALE_RETRY_BASE_DELAY_MS for the backoff sleep", async () => {
      // Exhaust all 4 attempts with a tiny base and pin each recorded sleep to
      // base * 2**attempt plus jitter clamped to that same value. Proves the
      // env var actually reaches compute429DelayMs rather than being read and
      // discarded -- the default base would sleep ~1s, ~2s, ~4s.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "5";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        return mockFetchResponse(429, "limited");
      };
      const clock = useVirtualSleeps();
      try {
        const res = await apiModule.apiGet("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 429);
        assert.equal(attempts, 4, "all retries must still run -- shrinking the base must not skip attempts");
        assert.equal(clock.sleeps.length, 3);
        clock.sleeps.forEach((slept, attempt) => {
          const base = 5 * 2 ** attempt;
          assert.ok(
            slept >= base && slept < 2 * base,
            `attempt ${attempt}: expected [${base}, ${2 * base}), slept ${slept}ms`,
          );
        });
      } finally {
        clock.restore();
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should ignore a malformed TAILSCALE_RETRY_BASE_DELAY_MS and use the default base", async () => {
      // The dangerous failure mode is a bad value collapsing to 0, which would
      // hot-retry against a server that just said 429 -- or to a partial
      // parse ("5abc" -> 5). The strict-parse rule itself (Number() over
      // parseInt, so "5abc" is NaN not 5) is shared with getConcurrencyLimit /
      // getRequestBudgetMs and is enumerated against TAILSCALE_MAX_CONCURRENT
      // in the concurrency suite below.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "5abc";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) return mockFetchResponse(429, "limited");
        return mockFetchResponse(200, { ok: true });
      };
      const clock = useVirtualSleeps();
      try {
        const res = await apiModule.apiGet("/test");
        assert.ok(res.ok);
        assert.equal(attempts, 2);
        assert.equal(clock.sleeps.length, 1);
        const [slept] = clock.sleeps;
        assert.ok(
          slept >= 1000 && slept < 1250,
          `a malformed base must fall back to the 1s default, but the retry slept ${slept}ms`,
        );
      } finally {
        clock.restore();
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should fall back to backoff for unparseable Retry-After", async () => {
      // "soon" parses as neither integer nor Date — must not throw or skip the
      // retry; the exponential-backoff fallback should kick in.
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) return mockFetchResponse(429, "limited", { "retry-after": "soon" });
        return mockFetchResponse(200, { ok: true });
      };
      const clock = useVirtualSleeps();
      try {
        const res = await apiModule.apiGet("/test");
        assert.ok(res.ok);
        assert.equal(attempts, 2);
        assert.equal(clock.sleeps.length, 1);
        const [slept] = clock.sleeps;
        assert.ok(slept >= 1000 && slept < 1250, `expected the ~1s backoff fallback, slept ${slept}ms`);
      } finally {
        clock.restore();
      }
    });
  });

  describe("gateway 5xx retry", () => {
    // 502, 503 and 504 sit alongside 429 in RETRYABLE_STATUSES. Per the OpenAPI
    // spec a 504 ("request took too long to process, please try again later")
    // is attached to every Devices and Services operation and a 502 to the
    // logging reads, so a single gateway blip used to fail a whole tool call
    // that upstream's own message says to retry. 500 stays excluded.
    //
    // Every test here shrinks the backoff: at the default base a four-attempt
    // chain spends ~7s sleeping, which is most of the suite's runtime.
    for (const status of [502, 503, 504]) {
      it(`should retry ${status} on GET and return the eventual success`, async () => {
        process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
        let attempts = 0;
        globalThis.fetch = async () => {
          attempts++;
          if (attempts < 3) return mockFetchResponse(status, { message: "bad gateway" });
          return mockFetchResponse(200, { ok: true });
        };
        try {
          const res = await apiModule.apiGet("/test");
          assert.ok(res.ok, `expected the retry to succeed, got HTTP ${res.status}`);
          assert.equal(attempts, 3);
        } finally {
          delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
        }
      });
    }

    it("should give up after MAX_429_RETRIES and surface the 504 with its message", async () => {
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        return mockFetchResponse(504, { message: "request took too long to process, please try again later" });
      };
      try {
        const res = await apiModule.apiGet("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 504);
        assert.equal(res.error, "request took too long to process, please try again later");
        // 1 initial attempt + 3 retries = 4 total, same budget as 429.
        assert.equal(attempts, 4);
      } finally {
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should NOT retry a 503 on POST or PATCH (non-idempotent)", async () => {
      // Same reasoning as the 429 path: a write that reached the server before
      // the gateway gave up would be replayed.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
      try {
        for (const send of [
          () => apiModule.apiPost("/test", { foo: "bar" }),
          () => apiModule.apiPatch("/test", { foo: "bar" }),
        ]) {
          let attempts = 0;
          globalThis.fetch = async () => {
            attempts++;
            return mockFetchResponse(503, { message: "unavailable" });
          };
          const res = await send();
          assert.equal(res.ok, false);
          assert.equal(res.status, 503);
          assert.equal(attempts, 1, "a non-idempotent write must not be replayed after a gateway error");
        }
      } finally {
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should retry a gateway 5xx on PUT and DELETE (idempotent)", async () => {
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
      try {
        let putAttempts = 0;
        globalThis.fetch = async () => {
          putAttempts++;
          if (putAttempts < 2) return mockFetchResponse(503, { message: "unavailable" });
          return mockFetchResponse(200, { ok: true });
        };
        const put = await apiModule.apiPut("/test", { foo: "bar" });
        assert.ok(put.ok);
        assert.equal(putAttempts, 2);

        let deleteAttempts = 0;
        globalThis.fetch = async () => {
          deleteAttempts++;
          if (deleteAttempts < 2) return mockFetchResponse(504, { message: "gateway timeout" });
          return mockFetchResponse(200, {});
        };
        const del = await apiModule.apiDelete("/test");
        assert.ok(del.ok);
        assert.equal(deleteAttempts, 2);
      } finally {
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should honor Retry-After: 0 on a 503 and retry with no backoff sleep", async () => {
      // Retry-After is legal on a 503, and compute429DelayMs is shared, so the
      // 429 suite's zero-delay case must hold here too. Same trick: a large
      // configured base makes an ignored header visible as a 3s sleep.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "3000";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) return mockFetchResponse(503, "unavailable", { "retry-after": "0" });
        return mockFetchResponse(200, { ok: true });
      };
      const clock = useVirtualSleeps();
      try {
        const res = await apiModule.apiGet("/test");
        assert.ok(res.ok);
        assert.equal(attempts, 2);
        assert.deepEqual(clock.sleeps, [0], "Retry-After: 0 must sleep 0ms, not the configured 3s base");
      } finally {
        clock.restore();
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should surface a slow 504 immediately when the retry could not finish inside the budget", async () => {
      // A 504 only arrives after the gateway has already waited, so the attempt
      // that just failed is the best estimate of what the next one costs.
      // Charging the backoff sleep alone (as the 429 path does, for the reason
      // documented there) would start a retry that cannot land before the
      // budget -- and the client's own outer timeout -- runs out, leaving the
      // agent with silence where it could have had the 504.
      //
      // 600ms budget, so the gateway ceiling is 300ms, against an attempt that
      // takes exactly 200ms on the mocked clock. Elapsed (200) and elapsed plus
      // the <=2ms backoff both sit under the 300ms ceiling, so neither the
      // ceiling alone nor the sleep alone bails; only adding the failed
      // attempt's 200ms as the retry's predicted cost (200 + 2 + 200 > 300)
      // does. Drop that charge and this retries.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "600";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        mock.timers.tick(200);
        return mockFetchResponse(504, { message: "request took too long to process, please try again later" });
      };
      mock.timers.enable({ apis: ["Date"] });
      try {
        const res = await apiModule.apiGet("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 504, "the 504 itself must be surfaced, not a budget-exhaustion string");
        assert.equal(attempts, 1, "elapsed + backoff + another 200ms attempt does not fit the 300ms gateway ceiling");
      } finally {
        mock.timers.reset();
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
      }
    });

    it("should hold a gateway-5xx chain to a tighter ceiling than the 429 path gets", async () => {
      // The latency half of admitting 502/503/504 to the retry set. A 429
      // answers immediately, so a 429 chain's wall clock is its own backoff and
      // the full budget is the right bound. A gateway status arrives only after
      // the gateway waited, so four of them can spend the whole budget and
      // outlast the MCP client's own timeout -- the caller gets silence where
      // the 504 would have fitted. Half the budget bounds that chain.
      //
      // 400ms budget (so the gateway ceiling is 200ms) against a 120ms attempt
      // on the mocked clock: the 5xx path bails on the first answer, because
      // elapsed + the retry's predicted cost (~241ms) is already past 200ms,
      // while the 429 path -- charging its 1ms sleep alone against the
      // untouched 400ms -- keeps going.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "400";
      mock.timers.enable({ apis: ["Date"] });
      try {
        let gatewayAttempts = 0;
        globalThis.fetch = async () => {
          gatewayAttempts++;
          mock.timers.tick(120);
          return mockFetchResponse(504, { message: "request took too long to process, please try again later" });
        };
        const gateway = await apiModule.apiGet("/test");
        assert.equal(gateway.status, 504, "the 504 itself must be surfaced, not a budget-exhaustion string");
        assert.equal(gatewayAttempts, 1, "a 504 chain must not spend the whole request budget");

        let limitedAttempts = 0;
        globalThis.fetch = async () => {
          limitedAttempts++;
          mock.timers.tick(120);
          return mockFetchResponse(429, { message: "rate limited" });
        };
        await apiModule.apiGet("/test");
        assert.ok(
          limitedAttempts > gatewayAttempts,
          `the 429 budget must be untouched by the gateway ceiling, but it stopped after ${limitedAttempts} attempt(s)`,
        );
      } finally {
        mock.timers.reset();
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
      }
    });

    it("should say a DELETE may already have succeeded when a gateway 5xx precedes its 404", async () => {
      // The dangerous shape of this whole change: the attempt that timed out
      // may well have deleted the resource, so the retry's 404 is what success
      // looks like from the second attempt's point of view. Reporting a bare
      // "not found" would tell an agent to go looking for an id it just removed.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) {
          return mockFetchResponse(504, { message: "request took too long to process, please try again later" });
        }
        return mockFetchResponse(404, { message: "device not found" });
      };
      try {
        const res = await apiModule.apiDelete("/device/abc123");
        assert.equal(res.ok, false);
        assert.equal(res.status, 404);
        assert.match(res.error ?? "", /device not found/, "the API's own message must survive");
        assert.match(res.error ?? "", /an earlier attempt returned HTTP 504; the delete may already have succeeded/);
      } finally {
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    // The "prior attempt never returned a response" fetch rejection is the
    // shared makeTimeoutError() at module top (see its doc comment there for
    // why a plain Error with `.name === "TimeoutError"` suffices).

    it("should say a DELETE may already have succeeded when a transport failure precedes its 404", async () => {
      // The gateway case above at least got an answer. This one did not: the
      // request went out, nothing came back, and the retry found the resource
      // gone. That is the SAME ambiguity -- the lost response may have been a
      // 200 -- with strictly less evidence, and it used to reach the caller as
      // a flat "device not found", i.e. "it was never there".
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) throw makeTimeoutError();
        return mockFetchResponse(404, { message: "device not found" });
      };
      try {
        const res = await apiModule.apiDelete("/device/abc123");
        assert.equal(res.ok, false);
        assert.equal(res.status, 404);
        assert.equal(attempts, 2, "the transport failure must have been retried for the 404 to be ambiguous");
        assert.match(res.error ?? "", /device not found/, "the API's own message must survive");
        assert.match(
          res.error ?? "",
          /an earlier attempt never returned a response \(DELETE request timed out after \d+ms\); the delete may already have succeeded/,
          `expected the transport annotation to name what happened, got: ${res.error}`,
        );
      } finally {
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should name both causes when a gateway 5xx and a transport failure both precede a DELETE's 404", async () => {
      // Both flags can be set on one call, and the annotation is built from a
      // list rather than a winner, so neither cause silently hides the other.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts === 1) return mockFetchResponse(504, { message: "request took too long to process" });
        if (attempts === 2) throw makeTimeoutError();
        return mockFetchResponse(404, { message: "device not found" });
      };
      try {
        const res = await apiModule.apiDelete("/device/abc123");
        assert.equal(res.status, 404);
        assert.equal(attempts, 3, `expected 504, transport failure, then the 404, got ${attempts} attempts`);
        const error = res.error ?? "";
        assert.match(error, /earlier attempts returned HTTP 504 and never returned a response/, `got: ${error}`);
        assert.match(error, /the delete may already have succeeded\)$/, `got: ${error}`);
      } finally {
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should say a DELETE may already have succeeded when every attempt fails in transport", async () => {
      // The status-0 arm (annotateTransportFailure): no attempt ever returned
      // a Response, so there is no 404 for the status-based annotation to key
      // on, yet the first three attempts may each have run the delete before
      // the response went missing. The final error names the retried failure
      // and must not fall back to a meaningless "HTTP 0".
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        throw new TypeError("fetch failed");
      };
      const clock = useVirtualSleeps();
      try {
        const res = await apiModule.apiDelete("/device/abc123");
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(attempts, 4, "every transport failure on a DELETE is retried");
        assert.equal(
          res.error,
          "DELETE request failed: fetch failed (an earlier attempt never returned a response " +
            "(DELETE request failed: fetch failed); the delete may already have succeeded)",
        );
        assert.doesNotMatch(res.error ?? "", /HTTP 0/);
      } finally {
        clock.restore();
      }
    });

    it("should not annotate a GET that 404s after a transport failure", async () => {
      // Symmetric with the gateway case: the annotation is about a delete that
      // may have landed. A read that finally answers 404 means the resource is
      // not there, however noisy the road to that answer was.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) throw makeTimeoutError();
        return mockFetchResponse(404, { message: "device not found" });
      };
      try {
        const res = await apiModule.apiGet("/device/abc123");
        assert.equal(res.status, 404);
        // The API's own message leads; the 404 tailnet/id hint may follow, but
        // no delete-ambiguity note ("may already have succeeded") may appear.
        assert.ok(res.error?.startsWith("device not found"), res.error);
        assert.ok(!/may already have succeeded/.test(res.error ?? ""), res.error);
      } finally {
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should leave a DELETE 404 that never retried unannotated", async () => {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        return mockFetchResponse(404, { message: "device not found" });
      };
      const res = await apiModule.apiDelete("/device/abc123");
      assert.equal(res.status, 404);
      assert.equal(attempts, 1);
      assert.ok(res.error?.startsWith("device not found"), res.error);
      assert.ok(!/may already have succeeded/.test(res.error ?? ""), res.error);
    });

    it("should not annotate a GET that 404s after a gateway 5xx", async () => {
      // The annotation is about a delete that may have landed; a read that
      // finally answers 404 means the resource is not there, full stop.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "1";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts < 2) return mockFetchResponse(502, { message: "bad gateway" });
        return mockFetchResponse(404, { message: "device not found" });
      };
      try {
        const res = await apiModule.apiGet("/device/abc123");
        assert.equal(res.status, 404);
        assert.equal(attempts, 2);
        assert.ok(res.error?.startsWith("device not found"), res.error);
        assert.ok(!/may already have succeeded/.test(res.error ?? ""), res.error);
      } finally {
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });
  });

  describe("Transport error handling (fetch reject / response body)", () => {
    // These tests exercise the catch branches added so apiRequest never throws
    // on a transport-level failure -- pre-fix, a fetch reject or response.json()
    // reject escaped apiRequest and surfaced through wrapToolHandler as a raw
    // "Error: fetch failed" / "Unexpected end of JSON input" string. The new
    // behavior maps both to a structured ApiResponse envelope. The rejection
    // fixture is the shared makeTimeoutError() at module top.

    it("should return an envelope (not throw) when fetch rejects with TimeoutError on POST", async () => {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        throw makeTimeoutError();
      };
      const res = await apiModule.apiPost("/test", { foo: "bar" });
      assert.equal(res.ok, false);
      assert.equal(res.status, 0, "transport failure has no HTTP status to report");
      assert.match(res.error ?? "", /POST request timed out/);
      assert.equal(attempts, 1, "POST is not in RETRYABLE_METHODS -- must not retry transport errors");
    });

    it("should retry transport errors on GET (idempotent) up to MAX_429_RETRIES + 1 attempts", async () => {
      // GET is in RETRYABLE_METHODS, so a persistent transport error should
      // exhaust the same retry budget the 429 path uses -- 1 initial + 3
      // retries = 4 total -- before returning the envelope.
      //
      // The budget must be large enough to fit every backoff sleep, or the loop
      // bails early and the test proves nothing. Rather than buy that headroom
      // with real time, shrink the backoff itself: base=5ms makes attempts
      // 0/1/2 sleep ~5+10+20ms instead of ~1s+2s+4s. The retry COUNT is what
      // this test asserts; the sleep durations are covered separately by the
      // Retry-After tests, which run at the default base.
      //
      // A previous form of this test set the budget to 50ms "so backoff sleeps
      // don't slow the suite" -- which made the very first backoff exceed the
      // budget, so it returned after ONE attempt and asserted only
      // `attempts >= 1`. It passed without ever entering the retry path the
      // test name advertises. The exact-equality assertion below is the point.
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        throw makeTimeoutError();
      };
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "60000";
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "5";
      try {
        const res = await apiModule.apiGet("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.match(res.error ?? "", /GET request timed out/);
        assert.equal(attempts, 4, `expected 1 initial attempt + 3 retries, got ${attempts}`);
      } finally {
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should NOT retry transport errors on POST even with an ample budget", async () => {
      // Companion to the GET case above: proves the attempt-count difference is
      // driven by RETRYABLE_METHODS and not by the budget. Same ample budget,
      // same persistent transport error, but POST stops at one attempt.
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        throw makeTimeoutError();
      };
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "60000";
      try {
        const res = await apiModule.apiPost("/test", { foo: "bar" });
        assert.equal(res.ok, false);
        assert.equal(attempts, 1, `POST must not retry transport errors, got ${attempts} attempts`);
      } finally {
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
      }
    });

    it("should surface a non-timeout transport error verbatim (network failure)", async () => {
      // Exercises the non-TimeoutError / non-AbortError branch of
      // describeTransportError. Use a fresh Error whose .name is the default
      // "Error", with a cause -- mirrors how undici reports "fetch failed"
      // wrapping the underlying SystemError on .cause.
      const cause = new Error("getaddrinfo ENOTFOUND api.tailscale.com");
      const wrapped = new Error("fetch failed");
      (wrapped as { cause?: unknown }).cause = cause;
      globalThis.fetch = async () => {
        throw wrapped;
      };
      const res = await apiModule.apiPost("/test", { foo: "bar" });
      assert.equal(res.ok, false);
      assert.equal(res.status, 0);
      assert.match(res.error ?? "", /POST request failed: fetch failed/);
      assert.match(res.error ?? "", /getaddrinfo ENOTFOUND/, "cause chain should surface in the message");
    });

    it("should name undici's coded timeouts as timeouts, with the phase that stalled", async () => {
      // fetch enforces its own connect/headers/body timers apart from the
      // AbortSignal, and rejects with `TypeError: fetch failed` whose cause
      // carries the code -- on Node, and on oam since 0.18.0. Read through the
      // generic branch they rendered as "failed: fetch failed (Connect Timeout
      // Error ...)", which does not say "timed out" at all. The code is the
      // stable part, so the synthetic causes below carry a code and a message
      // that deliberately says nothing about timing.
      for (const [code, phase] of [
        ["UND_ERR_CONNECT_TIMEOUT", "while connecting"],
        ["UND_ERR_HEADERS_TIMEOUT", "waiting for the response headers"],
        ["UND_ERR_BODY_TIMEOUT", "reading the response body"],
      ]) {
        const cause = Object.assign(new Error("opaque"), { code });
        const wrapped = Object.assign(new TypeError("fetch failed"), { cause });
        globalThis.fetch = async () => {
          throw wrapped;
        };
        const res = await apiModule.apiPost("/test", { foo: "bar" });
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(res.error, `POST request timed out ${phase}`, code);
      }
    });

    it("should leave other coded undici causes on the generic branch", async () => {
      // UND_ERR_SOCKET is a dropped connection, not a timeout.
      const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
      const wrapped = Object.assign(new TypeError("fetch failed"), { cause });
      globalThis.fetch = async () => {
        throw wrapped;
      };
      const res = await apiModule.apiPost("/test", { foo: "bar" });
      assert.equal(res.error, "POST request failed: fetch failed (other side closed)");
    });

    it("should name a body-read timeout as one instead of `terminated`", async () => {
      // A body that stalls past bodyTimeout rejects the body read with
      // `TypeError: terminated` and a coded cause. Stubbed on `text`, not
      // `json`: apiRequest reads response.text() first (the empty-2xx-body
      // fix), so a json() stub would never fire and the parse would succeed.
      const cause = Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT" });
      globalThis.fetch = async () => {
        const response = new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
        Object.defineProperty(response, "text", {
          value: async () => {
            throw Object.assign(new TypeError("terminated"), { cause });
          },
        });
        return response;
      };
      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.equal(res.status, 200);
      assert.match(res.error ?? "", /Failed to read response body .*: timed out reading the response body$/);
    });

    it("should return an envelope (not throw) when the body read fails on the acceptRaw path", async () => {
      // The acceptRaw branch has its own response.text() call, ahead of the
      // JSON path's; it shares the outer catch, and this pins that it does.
      globalThis.fetch = async () => {
        const response = new Response("raw policy", { status: 200 });
        Object.defineProperty(response, "text", {
          value: async () => {
            throw new Error("socket reset while reading body");
          },
        });
        return response;
      };
      const res = await apiModule.apiGet("/test", { acceptRaw: true });
      assert.equal(res.ok, false);
      assert.equal(res.status, 200);
      assert.equal(res.rawBody, undefined);
      assert.equal(
        res.error,
        "Failed to read response body from GET https://api.tailscale.com/api/v2/test (HTTP 200): socket reset while reading body",
      );
    });

    it("should return an envelope (not throw) when a 2xx response has unparseable JSON", async () => {
      // 200 with a body that fails JSON.parse exercises the outer try/catch
      // wrapping the response-handling block. Pre-fix, response.json() threw
      // "Unexpected end of JSON input" out of apiRequest and the caller saw
      // it through wrapToolHandler's generic catch. Now it converts to the
      // envelope with the real HTTP status preserved.
      globalThis.fetch = async () =>
        new Response("not-json{", {
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
        });
      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.equal(res.status, 200, "response status is preserved even when the body fails to parse");
      assert.match(res.error ?? "", /Failed to read response body/);
    });
  });

  describe("Per-attempt timeout cap", () => {
    it("should cap the first attempt's fetch timeout to TAILSCALE_REQUEST_BUDGET_MS", async () => {
      // The budget is documented as "total wall-clock per apiRequest". Pre-fix
      // the first attempt always inherited the 30s REQUEST_TIMEOUT_MS, so a
      // 100ms budget could still let the call hang for ~30s. With the cap,
      // AbortSignal.timeout uses min(REQUEST_TIMEOUT_MS, remaining-budget) so
      // the documented contract holds on attempt 1, not just on retries.
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "100";
      let abortedAtMs: number | undefined;
      const startedAt = Date.now();
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          // AbortSignal.timeout uses an UNREFED timer -- without something
          // else keeping the event loop alive, node:test sees the loop go
          // idle and reports "Promise resolution is still pending but the
          // event loop has already resolved" before the abort can fire. The
          // refed fallback timer below keeps the loop alive long enough for
          // the (much shorter) abort signal to land.
          const fallback = setTimeout(() => resolve(new Response(null, { status: 200 })), 5000);
          init?.signal?.addEventListener("abort", () => {
            abortedAtMs = Date.now();
            clearTimeout(fallback);
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      try {
        // apiRequest no longer rethrows transport-level failures -- the
        // AbortError from the timeout is caught and surfaced as an envelope
        // (see "Transport error handling" tests above). The discipline this
        // test asserts is independent: the AbortSignal must have fired within
        // the budget window. We verify the envelope shape AND that the abort
        // actually came from the budget cap, not the 5s fallback.
        const res = await apiModule.apiGet("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.ok(abortedAtMs !== undefined, "AbortSignal should have fired before the fallback");
        const elapsed = abortedAtMs - startedAt;
        // 1500ms is generous vs the 100ms intended cap; if the 30s timeout
        // were still in play, elapsed would be > 25000ms.
        assert.ok(elapsed < 1500, `expected abort within ~100ms budget, took ${elapsed}ms`);
      } finally {
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
      }
    });

    it("should bail without sleeping when the backoff alone would outlast the budget", async () => {
      // Pins the `- delay` term of the transport-error budget bail in
      // apiRequest's catch arm -- `budgetMs - elapsed - delay <= 0`
      // returns "<desc>; request budget exhausted before retry." rather than
      // sleeping a backoff the budget cannot pay for.
      //
      // The scenario is built so that term is the ONLY thing that can decide.
      // The stub rejects synchronously, so elapsed is ~0 and `budget - elapsed`
      // is a healthy +2000ms; only the ~3000ms backoff drives the expression
      // negative. A stub that instead hung until the budget abort fired would
      // leave elapsed ~= the budget, making `budget - elapsed` already <= 0 and
      // the `- delay` term dead weight -- dropping it would still bail, with
      // the same message, just as fast, and the test would see nothing.
      //
      // Both assertions discriminate, on different axes. Drop the `- delay`
      // term (or the whole guard) and the run sleeps the full backoff, loops,
      // and bails at the TOP of the retry loop instead: assert.match fails
      // because that bail emits a different message ("budget of 2000ms
      // exhausted before next attempt could begin"), and the elapsed ceiling
      // fails because ~3000ms of real sleeping happened first.
      //
      // GET (retryable) is required: a non-retryable method returns from the
      // `!isRetryable` arm one line earlier and never reaches this guard.
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "2000";
      // A base delay above the budget is the point: compute429DelayMs(null, 0)
      // is base * 2**0 plus jitter, i.e. ~3000ms, which alone outlasts 2000ms.
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "3000";
      globalThis.fetch = async () => {
        // Rejects immediately, so no AbortSignal is involved and none of the
        // unrefed-timer / event-loop-idle scaffolding the sibling test above
        // needs applies here. It also keeps elapsed at ~0 where the guard runs.
        throw new Error("socket hang up");
      };
      const startedAt = Date.now();
      try {
        const res = await apiModule.apiGet("/test");
        const elapsed = Date.now() - startedAt;
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        // The transport-error description is prefixed, so match on the bail
        // clause only -- the "before retry" wording is what distinguishes this
        // guard from the top-of-loop "before next attempt could begin" bail.
        assert.match(res.error ?? "", /exhausted before retry/);
        // The 429-only wording must not leak onto this path: the bail returns
        // its own envelope with no Response to word an attempt count from, and
        // "gave up after N attempts" would be a lie about a call that never
        // got a status back.
        assert.ok(!/gave up after/.test(res.error ?? ""), `transport bail must not carry 429 wording: ${res.error}`);
        assert.ok(elapsed < 1500, `expected the bail to skip the ~3000ms backoff sleep, took ${elapsed}ms`);
      } finally {
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should name the most recent attempt's 429, not an earlier transport failure, on the top-of-loop budget bail", async () => {
      // The other half of the budget-bail pair. The sibling above pins the
      // catch arm's own guard ("...; request budget exhausted before retry.");
      // this pins the TOP-of-loop bail, which is the only place
      // `lastTransportError` is ever read. That variable is cleared once a
      // later attempt gets a Response, so the bail describes the most recent
      // attempt (the 429) rather than the socket reset that preceded it. Stop
      // clearing it and the message reverts to the stale transport prefix.
      //
      // Reaching this bail after a transport error and a 429 needs
      // wall-clock spent AFTER the 429 headroom guard, and the body drain is
      // exactly that: `await res.text()` sits below the `nextAttemptBudgetMs`
      // check, so a slow body spends budget that guard had no way to predict.
      //
      // Sequence: attempt 1 rejects (records the transport error, sleeps a
      // ~10ms backoff), attempt 2 answers 429 with a body that takes 400ms to
      // arrive, against a 300ms budget. The guard must proceed and the drain
      // must then overshoot, and on the real clock the first half was
      // load-sensitive: everything before the guard (the backoff sleep firing
      // late, the second stub call) is billed to `elapsed`, so a loaded runner
      // could spend the guard's slack there and see the guard bail with the
      // 429 itself instead. So `Date` is mocked: apiRequest measures time only
      // through Date.now(), which now stands still until the drain moves it
      // 400ms forward, putting the guard at elapsed 0 and the next top-of-loop
      // check 100ms past the budget on every run. Real timers stay real, so
      // the ~10ms backoff still sleeps; it just costs no budget.
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "300";
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "10";
      // A streamed body rather than a sleep inside the mock: the delay has to
      // land in res.text(), below the headroom guard, not before the Response
      // is handed back. `pull` with a zero high-water mark runs only when
      // res.text() reads, never at construction, so the clock moves inside the
      // drain and nowhere earlier. Built as a ReadableStream and not an async
      // generator -- undici accepts either at runtime, but only ReadableStream
      // is a BodyInit in the type definitions. Fresh per call, since a stream
      // is single-use.
      const slowBody = () =>
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              mock.timers.tick(400);
              controller.enqueue(new TextEncoder().encode("rate limited"));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts === 1) throw new Error("socket hang up");
        return new Response(slowBody(), { status: 429 });
      };
      mock.timers.enable({ apis: ["Date"] });
      try {
        const res = await apiModule.apiGet("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(attempts, 2, `expected the transport failure then the slow 429, got ${attempts} attempts`);
        assert.equal(
          res.error,
          // The bail sentence already names the 429, so the rate-limit note
          // is not appended a second time.
          "Request budget of 300ms exhausted before the next attempt could begin; the previous attempt returned HTTP 429.",
        );
        assert.doesNotMatch(res.error ?? "", /socket hang up/);
      } finally {
        mock.timers.reset();
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should name a retried 503, not an earlier transport failure, when the budget runs out before the next attempt", async () => {
      // Attempt 1 rejects (transport), attempt 2 answers 503 and is retried
      // past, and the budget is gone before attempt 3 can begin. The bail must
      // describe the most recent attempt -- the 503 -- not the socket reset
      // that came before it. Pre-fix `lastTransportError` was never cleared on
      // a Response, and describeBudgetExhaustion checks it first, so the
      // message named the stale transport failure and dropped the 503.
      //
      // Timing mirrors the 429 sibling above, mocked `Date` included. Budget
      // 300ms, so the gateway ceiling is 150ms. The 503's headroom check
      // charges elapsed plus delay plus the attempt's own duration, and on the
      // real clock a loaded runner spent the whole 150ms before it (observed:
      // "134ms + 145ms of 150ms"), so the check bailed with the 503 itself and
      // the test saw status 503 instead of 0. With the clock frozen the check
      // sees elapsed 0, attempt cost 0 and a <=40ms backoff, so it passes, and
      // the 400ms the drain ticks then overshoots the 150ms ceiling, so the
      // top-of-loop bail fires before attempt 3.
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "300";
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "10";
      const slowBody = () =>
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              mock.timers.tick(400);
              controller.enqueue(new TextEncoder().encode("unavailable"));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (attempts === 1) throw new Error("socket hang up");
        return new Response(slowBody(), { status: 503 });
      };
      mock.timers.enable({ apis: ["Date"] });
      try {
        const res = await apiModule.apiGet("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(attempts, 2, `expected the transport failure then the slow 503, got ${attempts} attempts`);
        assert.equal(
          res.error,
          "Request budget of 150ms exhausted before the next attempt could begin; the previous attempt returned HTTP 503.",
        );
        assert.doesNotMatch(res.error ?? "", /socket hang up/);
      } finally {
        mock.timers.reset();
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should name a retried 504 on a DELETE budget bail once, keeping the may-have-succeeded note", async () => {
      // The bail sentence names the 504 ("the previous attempt returned HTTP
      // 504"), and the DELETE annotation used to name it again ("an earlier
      // attempt returned HTTP 504; ..."). The verdict that the delete may
      // already have landed still has to be there; only the repeat goes.
      // Timing as in the 503 sibling: Date frozen, the drain ticks 400ms past
      // the 150ms gateway ceiling, so the top-of-loop bail fires.
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "300";
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "10";
      const slowBody = () =>
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              mock.timers.tick(400);
              controller.enqueue(new TextEncoder().encode("gateway timeout"));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        return new Response(slowBody(), { status: 504 });
      };
      mock.timers.enable({ apis: ["Date"] });
      try {
        const res = await apiModule.apiDelete("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(attempts, 1);
        assert.equal(
          res.error,
          "Request budget of 150ms exhausted before the next attempt could begin; the previous attempt returned HTTP 504. (the delete may already have succeeded)",
        );
      } finally {
        mock.timers.reset();
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should prefix the transport failure when the backoff sleep itself overruns the budget", async () => {
      // Pins the transport-prefix arm of describeBudgetExhaustion. With
      // lastTransportError cleared on every Response, that arm fires only when
      // the most recent attempt was a transport failure that passed the catch
      // arm's headroom guard and the backoff timer then fired late enough to
      // overrun what was left of the budget -- in production, timer lateness
      // under a busy event loop. This test produces that lateness on purpose.
      //
      // The stub rejects, which reaches the catch arm through microtasks only,
      // so the guard runs with elapsed ~0 and a ~10ms backoff against a 300ms
      // budget, and passes. The setImmediate queued inside the stub runs after
      // that guard has scheduled the backoff timer, and blocks the event loop
      // for 400ms, so the timer fires past the budget and the top-of-loop bail
      // reports with the transport failure as its prefix.
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "300";
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "10";
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        setImmediate(() => {
          const until = Date.now() + 400;
          while (Date.now() < until) {
            // Busy-wait: stands in for an event loop too busy to fire the backoff timer on time.
          }
        });
        throw new Error("socket hang up");
      };
      try {
        const res = await apiModule.apiGet("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(attempts, 1, `expected the bail before a second attempt, got ${attempts} attempts`);
        assert.equal(
          res.error,
          "GET request failed: socket hang up; request budget of 300ms exhausted before next attempt could begin.",
        );
      } finally {
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
      }
    });

    it("should give up at the budget deadline while still queued for a slot", async () => {
      // Tight budget + a slow caller ahead of us in the semaphore queue. The
      // queue wait is bounded by the remaining budget, so the queued call
      // answers with a budget-exhausted error at its deadline instead of
      // waiting for a slot that frees too late to attempt anything.
      process.env.TAILSCALE_MAX_CONCURRENT = "1";
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "100";
      apiModule.__resetConcurrencyStateForTests();
      // Synchronize on state, not on a wall-clock timer: the previous form
      // launched the second caller behind a setTimeout(5) and depended on that
      // 5ms firing before the blocker's 250ms fetch -- two independent timers
      // racing, which only passed because setTimeout never fires early. The
      // second caller must enter the queue while the blocker HOLDS the slot,
      // so the mock signals the moment it is entered (and releases that signal
      // once) and the test awaits that before launching the late caller.
      let blockerEntered: (() => void) | null = null;
      const blockerInFlight = new Promise<void>((resolve) => {
        blockerEntered = resolve;
      });
      // The blocker holds the slot until the test releases it (after the late
      // call settles), with a 2000ms fallback so an unbounded queue wait still
      // ends -- as a failure -- instead of hanging the suite. The mock ignores
      // the abort signal on purpose: honoring it would free the slot at the
      // blocker's own 100ms budget, the same moment the late call's deadline
      // fires, and the test could no longer tell the two apart.
      let releaseBlocker: () => void = () => {};
      let blockerReleased = false;
      let blockerTimer: ReturnType<typeof setTimeout> | undefined;
      globalThis.fetch = async () => {
        if (blockerEntered) {
          blockerEntered();
          blockerEntered = null;
        }
        await new Promise<void>((r) => {
          releaseBlocker = () => {
            blockerReleased = true;
            r();
          };
          blockerTimer = setTimeout(releaseBlocker, 2000);
        });
        return mockFetchResponse(200, { ok: true });
      };
      try {
        const first = apiModule.apiGet("/blocker");
        // Deterministic sync point: the blocker is inside its fetch and the
        // slot is held. Whatever else the loop is doing, the late caller now
        // queues behind it.
        await blockerInFlight;
        const lateStartedAt = Date.now();
        const second = await apiModule.apiGet("/late");
        const lateElapsed = Date.now() - lateStartedAt;
        const settledWhileBlocked = !blockerReleased;
        releaseBlocker();
        clearTimeout(blockerTimer);
        await first;
        // The queue wait itself is bounded by the budget: the late caller must
        // answer at its 100ms deadline while the blocker still holds the slot,
        // not once the slot frees. Ordering is the primary signal; the 1000ms
        // bound leaves a wide margin for a stalled CPU yet sits far below the
        // 2000ms fallback an unbounded wait would hit.
        assert.ok(settledWhileBlocked, "expected the queued call to give up before the blocker freed its slot");
        assert.ok(lateElapsed < 1000, `expected the queued call to give up at its budget, took ${lateElapsed}ms`);
        // The timed-out waiter must have left the queue. Had it stayed, the
        // blocker's release would hand the slot to that dead waiter and leak it,
        // and this next call would queue and time out instead of running.
        globalThis.fetch = async () => mockFetchResponse(200, { ok: true });
        const after = await apiModule.apiGet("/after");
        assert.equal(after.ok, true, `slot leaked to a timed-out waiter: ${after.error}`);
        assert.equal(second.ok, false);
        assert.equal(second.status, 0);
        assert.match(second.error ?? "", /Request budget of 100ms exhausted/);
        // The queue clause is the point. The budget legitimately covers queue
        // time, but the message used to read as a bare timeout, so the operator
        // whose own cap was starving the queue went looking for a network
        // fault. Pin the cause, the measured wait, and the knob that fixes it.
        assert.match(
          second.error ?? "",
          /^Request budget of 100ms exhausted before attempt could begin: \d+ms of it was spent waiting for a free slot under TAILSCALE_MAX_CONCURRENT/,
        );
        assert.match(second.error ?? "", /no request was ever sent/);
        assert.match(second.error ?? "", /this is queueing, not a network fault/);
      } finally {
        releaseBlocker();
        clearTimeout(blockerTimer);
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
        apiModule.__resetConcurrencyStateForTests();
      }
    });

    it("does not claim 'no request was ever sent' when a queued call ran out of budget after a retried status", async () => {
      // A call that queued (queuedForMs > 0) and then drew a 503 it retried
      // past can still hit the top-of-loop bail: the body drain runs after the
      // headroom check, and a slow body overshoots. The queue wording used to
      // win there, saying no request was sent and dropping the 503 -- and a
      // gateway 5xx on a GET gets no other note.
      //
      // Budget 400ms, so the gateway ceiling is 200ms. `Date` is mocked, as in
      // the budget-bail siblings: on the real clock a loaded runner could spend
      // the headroom check's slack before it and bail with the 503 itself. The
      // blocker holds the only slot while the test moves the clock 30ms, so
      // the late call's queuedForMs is 30, not 0 -- which is what lets this
      // test catch the queue wording winning. The late call's first attempt
      // answers 503 with a body whose read ticks the clock 400ms, so the
      // headroom check (elapsed 30 + <=20ms backoff of 200) passes and the
      // drain then overshoots the ceiling.
      process.env.TAILSCALE_MAX_CONCURRENT = "1";
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "400";
      process.env.TAILSCALE_RETRY_BASE_DELAY_MS = "10";
      apiModule.__resetConcurrencyStateForTests();
      const slowBody = () =>
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              mock.timers.tick(400);
              controller.enqueue(new TextEncoder().encode("unavailable"));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
      let blockerEntered: (() => void) | null = null;
      const blockerInFlight = new Promise<void>((resolve) => {
        blockerEntered = resolve;
      });
      let releaseBlocker: () => void = () => {};
      const blockerReleased = new Promise<void>((resolve) => {
        releaseBlocker = resolve;
      });
      let lateAttempts = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/blocker")) {
          blockerEntered?.();
          blockerEntered = null;
          await blockerReleased;
          return mockFetchResponse(200, { ok: true });
        }
        lateAttempts++;
        return new Response(slowBody(), { status: 503 });
      };
      mock.timers.enable({ apis: ["Date"] });
      try {
        const first = apiModule.apiGet("/blocker");
        await blockerInFlight;
        // apiGet queues synchronously: by the time it returns, the late call
        // is waiting behind the blocker with its queue clock started.
        const late = apiModule.apiGet("/late");
        mock.timers.tick(30);
        releaseBlocker();
        const res = await late;
        await first;
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(lateAttempts, 1, `expected one 503 attempt before the bail, got ${lateAttempts}`);
        assert.doesNotMatch(res.error ?? "", /no request was ever sent/);
        assert.match(
          res.error ?? "",
          /^Request budget of 200ms exhausted before the next attempt could begin; the previous attempt returned HTTP 503\.$/,
        );
      } finally {
        releaseBlocker();
        mock.timers.reset();
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
        delete process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
        apiModule.__resetConcurrencyStateForTests();
      }
    });
  });

  describe("Auth resolution under TAILSCALE_MAX_CONCURRENT", () => {
    it("should resolve auth inside the concurrency slot (OAuth refresh does not bypass the cap)", async () => {
      // Pre-fix getAuthHeader ran OUTSIDE withConcurrencyLimit, so an OAuth
      // refresh could fire while another caller's apiRequest fetch was holding
      // the only slot -- peak fetches in flight = 2, breaking the cap.
      //
      // Setup that exposes the race:
      //  * cap = 1
      //  * Two callers (A, B) with OAuth auth and a fresh (empty) token cache
      //  * expires_in = 0 so every getAuthHeader has to refresh
      //
      // The race window is "B launches after A's OAuth fetch resolved but
      // while A's apiRequest fetch is still in flight." We synchronize on
      // that state via a Promise the mock fetch signals -- not on a wall-clock
      // timer. A fixed setTimeout(25) was previously used here, but on slow
      // CI A's OAuth fetch could drift past the gap, B would dedup against
      // A's in-flight refresh promise, and peak would stay at 1 in BOTH
      // pre-fix and post-fix code (false pass).
      //
      // Pre-fix at the sync point: A is mid-apiRequest (in slot), no OAuth
      // refresh is in flight. B's getAuthHeader runs OUTSIDE the slot and
      // fires its own OAuth fetch -> peak = 2.
      // Post-fix at the same point: B's getAuthHeader is inside its (queued)
      // slot, so it can't start until A releases -> peak = 1.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      process.env.TAILSCALE_MAX_CONCURRENT = "1";
      apiModule.__resetOAuthTokenCacheForTests();
      apiModule.__resetConcurrencyStateForTests();

      let active = 0;
      let peak = 0;
      let signalApiRequestStarted: (() => void) | null = null;
      const apiRequestStarted = new Promise<void>((resolve) => {
        signalApiRequestStarted = resolve;
      });
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const isOAuth = url.includes("/oauth/token");
        active++;
        peak = Math.max(peak, active);
        if (!isOAuth && signalApiRequestStarted) {
          // First non-OAuth fetch entering flight = A's apiRequest fetch.
          // Signal the test body so it can launch B from a deterministic state.
          signalApiRequestStarted();
          signalApiRequestStarted = null;
        }
        if (isOAuth) {
          await new Promise((r) => setTimeout(r, 5));
          active--;
          return mockFetchResponse(200, { access_token: "tk", expires_in: 0 });
        }
        await new Promise((r) => setTimeout(r, 80));
        active--;
        return mockFetchResponse(200, {});
      };

      try {
        const a = apiModule.apiGet("/a");
        // Deterministic sync point: A's OAuth has resolved and A's apiRequest
        // fetch is in flight. Slot held; no OAuth refresh in flight.
        await apiRequestStarted;
        const b = apiModule.apiGet("/b");
        await Promise.all([a, b]);
        assert.equal(peak, 1, `with cap=1, peak in-flight fetches (OAuth + apiRequest) must equal 1, got ${peak}`);
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
        delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
        apiModule.__resetOAuthTokenCacheForTests();
        apiModule.__resetConcurrencyStateForTests();
      }
    });
  });

  describe("OAuth exchange time under the request budget", () => {
    it("holds the token exchange to TAILSCALE_REQUEST_BUDGET_MS and names it when it times out", async () => {
      // `startedAt` is stamped BEFORE withConcurrencyLimit while
      // `await getAuthHeader()` runs INSIDE the slot, so an OAuth token
      // exchange is billed against the request budget. apiRequest therefore
      // passes what is left of the budget down as the exchange's own timeout
      // (min(REQUEST_TIMEOUT_MS, remaining)), and a slow token endpoint is
      // aborted at the budget rather than running for the full 30s. README
      // tells operators to lower the budget for tight MCP client timeouts, so
      // this is a configuration the docs recommend.
      //
      // The outcome is a throw, not an envelope: auth resolution is the one
      // part of apiRequest that rejects (see the contract note above its outer
      // try). What this test pins is that the rejection says what happened --
      // the OAuth exchange, a timeout, the budget -- instead of the bare
      // DOMException text that used to escape.
      //
      // The mock has to honour init.signal for any of this to be observable. A
      // mock that just sleeps past the budget never sees the abort, returns a
      // token, and sends the call down the "budget exhausted before attempt
      // could begin" arm -- an outcome real fetch cannot produce here.
      //
      // Blast radius is one call, not the session: getOAuthAccessToken caches
      // on success, so only the exchange-paying call pays -- session start,
      // post-expiry, and after a 401 eviction.
      delete process.env.TAILSCALE_API_KEY;
      delete process.env.TAILSCALE_MAX_CONCURRENT;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      process.env.TAILSCALE_REQUEST_BUDGET_MS = "50";
      apiModule.__resetOAuthTokenCacheForTests();

      let tokenFetches = 0;
      let apiFetches = 0;
      let abortedAtMs: number | undefined;
      const startedAt = Date.now();
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (!url.includes("/oauth/token")) {
          apiFetches++;
          return mockFetchResponse(200, {});
        }
        tokenFetches++;
        return new Promise<Response>((resolve, reject) => {
          // Refed fallback: AbortSignal.timeout's timer is unrefed, so without
          // this node:test sees an idle loop before the abort lands (same
          // reason as in "Per-attempt timeout cap" above). 5s is far past the
          // budget; resolving here means the signal was never honoured, which
          // the assert.rejects below turns into a failure.
          const fallback = setTimeout(
            () => resolve(mockFetchResponse(200, { access_token: "tk", expires_in: 3600 })),
            5000,
          );
          init?.signal?.addEventListener("abort", () => {
            abortedAtMs = Date.now();
            clearTimeout(fallback);
            // Reject with the signal's own reason, as real fetch does: a
            // DOMException named "TimeoutError".
            reject(init.signal?.reason);
          });
        });
      };

      try {
        await assert.rejects(
          () => apiModule.apiGet("/devices"),
          (err: Error) => {
            // \d+ rather than 50: the exchange gets what is LEFT of the budget,
            // which is 50ms less whatever ran before auth resolution.
            assert.match(
              err.message,
              /^OAuth token exchange failed: POST request timed out after \d+ms -- the exchange was held to what was left of TAILSCALE_REQUEST_BUDGET_MS, and no API request was sent$/,
            );
            assert.ok((err as { cause?: unknown }).cause instanceof Error, "the original rejection rides on cause");
            return true;
          },
        );
        assert.equal(tokenFetches, 1, "the exchange must actually have run");
        assert.equal(apiFetches, 0, "auth never resolved, so no API request was dispatched");
        assert.ok(abortedAtMs !== undefined, "the exchange must have been aborted by its signal, not the fallback");
        // Generous vs the 50ms budget; an unclamped exchange would only abort
        // at the 30s REQUEST_TIMEOUT_MS (and the 5s fallback would win first).
        const elapsed = abortedAtMs - startedAt;
        assert.ok(elapsed < 1500, `expected abort within ~50ms budget, took ${elapsed}ms`);
      } finally {
        delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
        delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
        delete process.env.TAILSCALE_REQUEST_BUDGET_MS;
        apiModule.__resetOAuthTokenCacheForTests();
      }
    });

    it("describes a token-exchange network failure instead of rethrowing a bare fetch failed", async () => {
      // undici's shape for DNS / connect failures: TypeError("fetch failed")
      // with the real reason on `cause`. Not a timeout, so no budget clause --
      // the budget did not cause this and naming it would misdirect.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      const original = Object.assign(new TypeError("fetch failed"), {
        cause: new Error("getaddrinfo ENOTFOUND api.tailscale.com"),
      });
      let apiFetches = 0;
      let failExchange = true;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          if (failExchange) throw original;
          return mockFetchResponse(200, { access_token: "tk", expires_in: 3600 });
        }
        apiFetches++;
        return mockFetchResponse(200, {});
      };

      try {
        await assert.rejects(
          () => apiModule.apiGet("/devices"),
          (err: Error) => {
            assert.equal(
              err.message,
              "OAuth token exchange failed: POST request failed: fetch failed (getaddrinfo ENOTFOUND api.tailscale.com)",
            );
            assert.equal((err as { cause?: unknown }).cause, original);
            return true;
          },
        );
        assert.equal(apiFetches, 0);
        // The wrapped throw must still clear the shared refresh promise, or
        // every later call would replay this one failure.
        failExchange = false;
        assert.equal((await apiModule.apiGet("/devices")).ok, true);
        assert.equal(apiFetches, 1);
      } finally {
        delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
        delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
        apiModule.__resetOAuthTokenCacheForTests();
      }
    });

    it("wraps a token-exchange body read that times out instead of rethrowing a bare TimeoutError", async () => {
      // The headers arrived, so fetch resolved, but AbortSignal.timeout is still
      // armed while the body streams: a stall there rejects the read with the
      // signal's reason. That read used to sit outside the try/catch.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      const original = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      let apiFetches = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          const stalled = {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            text: () => Promise.reject(original),
            json: () => Promise.reject(original),
          };
          return stalled as unknown as Response;
        }
        apiFetches++;
        return mockFetchResponse(200, {});
      };

      try {
        await assert.rejects(
          () => apiModule.apiGet("/devices"),
          (err: Error) => {
            assert.match(
              err.message,
              /^OAuth token exchange failed: POST request timed out after \d+ms while reading the HTTP 200 response body/,
            );
            assert.equal((err as { cause?: unknown }).cause, original);
            return true;
          },
        );
        assert.equal(apiFetches, 0);
      } finally {
        delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
        delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
        apiModule.__resetOAuthTokenCacheForTests();
      }
    });

    it("names a non-JSON 200 from the token endpoint instead of rethrowing a bare SyntaxError", async () => {
      // A proxy or captive portal answering the exchange with an HTML page.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();

      let apiFetches = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          return mockFetchResponse(200, "<html><body>Sign in to the network</body></html>", {
            "content-type": "text/html",
          });
        }
        apiFetches++;
        return mockFetchResponse(200, {});
      };

      try {
        await assert.rejects(
          () => apiModule.apiGet("/devices"),
          (err: Error) => {
            assert.equal(
              err.message,
              "OAuth token exchange failed: the token endpoint returned a non-JSON body (HTTP 200): <html><body>Sign in to the network</body></html>",
            );
            assert.ok((err as { cause?: unknown }).cause instanceof SyntaxError, "the parse error rides on cause");
            return true;
          },
        );
        assert.equal(apiFetches, 0);
      } finally {
        delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
        delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
        apiModule.__resetOAuthTokenCacheForTests();
      }
    });
  });

  describe("Error message extraction", () => {
    it("should prefer .message from JSON error bodies", async () => {
      globalThis.fetch = async () => mockFetchResponse(400, { message: "tailnet not found" });
      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.equal(res.error, "tailnet not found");
    });

    it("should prefer .error string when .message absent", async () => {
      globalThis.fetch = async () => mockFetchResponse(400, { error: "bad request" });
      const res = await apiModule.apiGet("/test");
      assert.equal(res.error, "bad request");
    });

    it("should fall back to raw body when JSON has no message/error string", async () => {
      globalThis.fetch = async () => mockFetchResponse(400, { code: 42, details: ["a", "b"] });
      const res = await apiModule.apiGet("/test");
      assert.equal(res.error, '{"code":42,"details":["a","b"]}');
    });

    it("should not extract message on 401 (auth-error formatter wins)", async () => {
      globalThis.fetch = async () => mockFetchResponse(401, { message: "not authenticated" });
      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /Authentication failed/);
    });

    it("should ignore empty-string .message and fall through to .error", async () => {
      // extractErrorMessage only accepts .message when length > 0; otherwise .error wins.
      globalThis.fetch = async () => mockFetchResponse(400, { message: "", error: "real error" });
      const res = await apiModule.apiGet("/test");
      assert.equal(res.error, "real error");
    });

    it("should return the raw body when a JSON-shaped body fails to parse", async () => {
      // Exercises the catch branch in extractErrorMessage: the body starts with
      // `{` (so it passes the startsWith fast-path and JSON.parse is attempted)
      // but is truncated/unterminated, so JSON.parse throws. The catch must fall
      // through to returning the raw body verbatim rather than swallowing it.
      // Use 500 so the error routes through extractErrorMessage, not
      // formatAuthError (which owns 401/403).
      const malformed = '{"message": ';
      globalThis.fetch = async () => mockFetchResponse(500, malformed);
      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.equal(res.status, 500);
      assert.equal(res.error, malformed, "malformed JSON should fall through to the raw body verbatim");
    });
  });

  describe("Error `data` array rendering", () => {
    // The set-ACL failure body, copied verbatim from Tailscale's historical
    // api.md ("Response: failed test error"). The same shape is what the
    // OpenAPI spec documents for POST /acl/validate and what upstream's
    // gitops-pusher decodes. Before this, everything below the `message` was
    // dropped and the agent got "test(s) failed" with nothing to act on.
    const failedTestBody = {
      message: "test(s) failed",
      data: [
        {
          user: "user1@example.com",
          errors: ['address "user2@example.com:400": want: Accept, got: Drop'],
        },
      ],
    };

    it("should name the failing user and assertion on a rejected policy", async () => {
      globalThis.fetch = async () => mockFetchResponse(400, failedTestBody);
      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      const error = res.error ?? "";
      assert.match(error, /^test\(s\) failed\n/, "the message still leads");
      assert.ok(error.includes("For user user1@example.com:"), `expected the user line, got: ${error}`);
      assert.ok(error.includes("Errors found:"), `expected the errors heading, got: ${error}`);
      assert.ok(
        error.includes('- address "user2@example.com:400": want: Accept, got: Drop'),
        `expected the assertion text, got: ${error}`,
      );
    });

    it("should render warnings under their own heading", async () => {
      // openapi.yaml's validateSCIMGroupsNotSynced example. Warnings still fail
      // the run (unchanged); the point of this change is that the operator can
      // now read WHY.
      globalThis.fetch = async () =>
        mockFetchResponse(400, {
          message: "warning(s) found",
          data: [
            {
              user: "group:unknown@example.com",
              warnings: ["group is not syncing from SCIM and will be ignored by rules in the policy file"],
            },
          ],
        });
      const res = await apiModule.apiGet("/test");
      const error = res.error ?? "";
      assert.ok(error.includes("For user group:unknown@example.com:"), `expected the user line, got: ${error}`);
      assert.ok(error.includes("Warnings found:"), `expected the warnings heading, got: ${error}`);
      assert.ok(error.includes("- group is not syncing from SCIM"), `expected the warning text, got: ${error}`);
    });

    it("should return the message alone when data is an empty array", async () => {
      globalThis.fetch = async () => mockFetchResponse(400, { message: "test(s) failed", data: [] });
      const res = await apiModule.apiGet("/test");
      assert.equal(res.error, "test(s) failed", "an empty data array must add no trailing newline");
    });

    it("should return the message alone when data is not an array", async () => {
      globalThis.fetch = async () => mockFetchResponse(400, { message: "test(s) failed", data: { user: "a@b.com" } });
      const res = await apiModule.apiGet("/test");
      assert.equal(res.error, "test(s) failed");
    });

    it("should render an entry with unknown keys as JSON rather than dropping it", async () => {
      // The spec types the data items as a bare `object`, so keys beyond
      // user/errors/warnings are permitted. Anything the structured renderer
      // cannot place has to survive as JSON -- silently printing only the user
      // line would hide the actual diagnostic.
      globalThis.fetch = async () =>
        mockFetchResponse(400, {
          message: "test(s) failed",
          data: [{ user: "user1@example.com", failures: ["port 22 unreachable"] }],
        });
      const res = await apiModule.apiGet("/test");
      const error = res.error ?? "";
      assert.ok(error.includes("port 22 unreachable"), `the unknown key must survive, got: ${error}`);
      assert.ok(error.includes('"failures"'), `expected a JSON render, got: ${error}`);
      assert.ok(!error.includes("For user user1@example.com:"), `expected no partial render, got: ${error}`);
    });

    it("should render a known key with an unexpected value type as JSON", async () => {
      // `errors` is documented as an array of strings. A non-array value has to
      // take the whole entry to the JSON fallback: rendering just the user line
      // would drop the only part that says what went wrong.
      globalThis.fetch = async () =>
        mockFetchResponse(400, { message: "test(s) failed", data: [{ user: "user1@example.com", errors: 3 }] });
      const res = await apiModule.apiGet("/test");
      const error = res.error ?? "";
      assert.ok(error.includes('"errors":3'), `expected a JSON render, got: ${error}`);
      assert.ok(!error.includes("Errors found:"), `expected no structured render, got: ${error}`);
    });

    it("should redact secret-shaped keys in the JSON fallback", async () => {
      // The fallback prints keys nobody has seen, into CI logs and agent
      // transcripts. Key-name matching is coarse on purpose.
      globalThis.fetch = async () =>
        mockFetchResponse(400, {
          message: "test(s) failed",
          data: [{ unknown: true, authToken: "tskey-api-secret", nested: { apiKey: "abc", note: "keep me" } }],
        });
      const res = await apiModule.apiGet("/test");
      const error = res.error ?? "";
      assert.ok(!error.includes("tskey-api-secret"), `the token must not be echoed, got: ${error}`);
      assert.ok(!error.includes('"abc"'), `the nested key must not be echoed, got: ${error}`);
      assert.ok(error.includes("[redacted]"), `expected a redaction marker, got: ${error}`);
      assert.ok(error.includes("keep me"), `non-secret values must survive, got: ${error}`);
    });

    it("should cap a very long data array and say how many ENTRIES were dropped", async () => {
      // A policy with hundreds of failing tests would otherwise bury the
      // message in a wall of text. The cut lands between entries: each entry
      // here is 3 lines, so 33 of them (99 lines) fit under the 100-line
      // budget and the 34th starts the tail.
      const data = Array.from({ length: 200 }, (_, i) => ({
        user: `user${i}@example.com`,
        errors: [`address "10.0.0.${i}:22": want: Accept, got: Drop`],
      }));
      globalThis.fetch = async () => mockFetchResponse(400, { message: "test(s) failed", data });
      const res = await apiModule.apiGet("/test");
      const lines = (res.error ?? "").split("\n");
      // 1 message line + 33 whole entries (99 lines) + the "and N more" line.
      assert.equal(lines.length, 101, `expected 33 whole entries under the 100-line budget, got ${lines.length}`);
      assert.equal(lines[lines.length - 1], "... and 167 more entries", `tail was: ${lines[lines.length - 1]}`);
      assert.ok(lines[1].includes("user0@example.com"), "the first entry must survive the cap");
      // The last kept line is an entry's last error, not its `For user` or
      // `Errors found:` heading -- that is what "stops at a boundary" means.
      assert.match(lines[lines.length - 2], /^- address "10\.0\.0\.32:22"/, `ended on: ${lines[lines.length - 2]}`);
    });

    it("should drop a whole oversized entry rather than cut through it", async () => {
      // The shape the line-only cap got wrong: a small entry, then one carrying
      // 300 errors. The old render printed the big entry's first ~97 errors
      // under its own `Errors found:` heading and stopped, which reads as "that
      // is all of them for this user" -- the opposite of the truth.
      const data = [
        { user: "small@example.com", errors: ['address "10.0.0.1:22": want: Accept, got: Drop'] },
        {
          user: "huge@example.com",
          errors: Array.from({ length: 300 }, (_, i) => `address "10.0.1.${i}:22": want: Accept, got: Drop`),
        },
      ];
      globalThis.fetch = async () => mockFetchResponse(400, { message: "test(s) failed", data });
      const res = await apiModule.apiGet("/test");
      const error = res.error ?? "";
      assert.ok(error.includes("For user small@example.com:"), `the entry that fits must render, got: ${error}`);
      assert.ok(!error.includes("huge@example.com"), "a half-rendered entry is worse than a counted one");
      assert.ok(error.endsWith("\n... and 1 more entry"), `expected a singular entry tail, got: ${error}`);
    });

    it("should still render the start of a single entry that alone exceeds the budget", async () => {
      // The floor: one entry carrying every error must not render as a tail and
      // nothing else, so the first entry -- and only the first -- may be cut at
      // a line boundary, with its own count of what was left out.
      const data = [
        {
          user: "huge@example.com",
          errors: Array.from({ length: 300 }, (_, i) => `address "10.0.1.${i}:22": want: Accept, got: Drop`),
        },
      ];
      globalThis.fetch = async () => mockFetchResponse(400, { message: "test(s) failed", data });
      const res = await apiModule.apiGet("/test");
      const lines = (res.error ?? "").split("\n");
      // 1 message line + 100 lines of the entry + its own truncation line. No
      // entries tail: there is no second entry to count.
      assert.equal(lines.length, 102, `expected the single entry cut at 100 lines, got ${lines.length}`);
      assert.ok(lines[1].includes("For user huge@example.com:"), `expected the user line, got: ${lines[1]}`);
      assert.equal(lines[lines.length - 1], "... and 202 more lines in this entry");
    });

    it("should trim an unknown-shape entry instead of emitting one unbounded line", async () => {
      // The JSON fallback is a single line, so no line cap can trim it -- a
      // 200KB value used to reach the agent transcript whole.
      globalThis.fetch = async () =>
        mockFetchResponse(400, { message: "test(s) failed", data: [{ unknown: "x".repeat(5000) }] });
      const res = await apiModule.apiGet("/test");
      const lines = (res.error ?? "").split("\n");
      assert.equal(lines.length, 2, `the fallback must stay one line, got ${lines.length}`);
      assert.ok(
        lines[1].startsWith('{"unknown":"xxx'),
        `expected the start of the entry, got: ${lines[1].slice(0, 40)}`,
      );
      assert.ok(lines[1].length < 1100, `expected a trimmed line, got ${lines[1].length} characters`);
      assert.match(lines[1], /\.\.\. \(\d+ more characters\)$/, "the trim must be visible, not silent");
    });

    it("should leave the `data` array out when the message is empty", async () => {
      // The `""` result for an empty/messageless body is what the `||`
      // fallbacks downstream depend on, so the renderer must not
      // become a second way for a body to acquire a message.
      globalThis.fetch = async () => mockFetchResponse(500, { data: [{ user: "a@b.com", errors: ["nope"] }] });
      const res = await apiModule.apiGet("/test");
      assert.equal(res.error, '{"data":[{"user":"a@b.com","errors":["nope"]}]}', "no message => raw body verbatim");
    });
  });

  describe("TAILSCALE_DEBUG", () => {
    it("should write request lines to stderr when set to '1'", async () => {
      process.env.TAILSCALE_DEBUG = "1";
      const originalErr = console.error;
      const lines: string[] = [];
      console.error = (...args: unknown[]) => lines.push(args.join(" "));
      try {
        globalThis.fetch = async () => mockFetchResponse(200, {});
        await apiModule.apiGet("/test");
      } finally {
        console.error = originalErr;
        delete process.env.TAILSCALE_DEBUG;
      }
      assert.ok(
        lines.some((l) => l.includes("[tailscale-mcp]") && l.includes("GET")),
        `expected GET log line, got: ${JSON.stringify(lines)}`,
      );
    });

    it("should redact secret-looking query parameters in the logged URL", async () => {
      process.env.TAILSCALE_DEBUG = "1";
      const originalErr = console.error;
      const lines: string[] = [];
      console.error = (...args: unknown[]) => lines.push(args.join(" "));
      try {
        globalThis.fetch = async () => mockFetchResponse(200, {});
        await apiModule.apiGet("/test?token=abc123&end=2&apiKey=zzz");
      } finally {
        console.error = originalErr;
        delete process.env.TAILSCALE_DEBUG;
      }
      const logged = lines.join("\n");
      assert.ok(!logged.includes("abc123"), `token value leaked into debug log: ${logged}`);
      assert.ok(!logged.includes("zzz"), `apiKey value leaked into debug log: ${logged}`);
      assert.ok(logged.includes("end=2"), `non-secret query param must stay for debugging: ${logged}`);
    });

    it("redacts secret-looking parameters case-insensitively", async () => {
      process.env.TAILSCALE_DEBUG = "1";
      const originalErr = console.error;
      const lines: string[] = [];
      console.error = (...args: unknown[]) => lines.push(args.join(" "));
      try {
        globalThis.fetch = async () => mockFetchResponse(200, {});
        await apiModule.apiGet("/test?Token=UP123&Secret=Sec456&CODE=Cod789&keep=ok");
      } finally {
        console.error = originalErr;
        delete process.env.TAILSCALE_DEBUG;
      }
      const logged = lines.join("\n");
      for (const leaked of ["UP123", "Sec456", "Cod789"]) {
        assert.ok(!logged.includes(leaked), `${leaked} leaked into debug log: ${logged}`);
      }
      assert.ok(logged.includes("keep=ok"), `non-secret param must stay: ${logged}`);
    });

    it("should be silent when unset", async () => {
      const originalErr = console.error;
      const lines: string[] = [];
      console.error = (...args: unknown[]) => lines.push(args.join(" "));
      try {
        globalThis.fetch = async () => mockFetchResponse(200, {});
        await apiModule.apiGet("/test");
      } finally {
        console.error = originalErr;
      }
      assert.equal(lines.length, 0);
    });
  });

  describe("TAILSCALE_MAX_CONCURRENT", () => {
    it("should serialize calls when set to 1", async () => {
      process.env.TAILSCALE_MAX_CONCURRENT = "1";
      apiModule.__resetConcurrencyStateForTests();
      let active = 0;
      let peak = 0;
      globalThis.fetch = async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return mockFetchResponse(200, {});
      };
      try {
        await Promise.all([apiModule.apiGet("/a"), apiModule.apiGet("/b"), apiModule.apiGet("/c")]);
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
      assert.equal(peak, 1, `expected serialized execution, observed peak in-flight=${peak}`);
    });

    it("should not cap when unset", async () => {
      apiModule.__resetConcurrencyStateForTests();
      let active = 0;
      let peak = 0;
      globalThis.fetch = async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return mockFetchResponse(200, {});
      };
      await Promise.all([apiModule.apiGet("/a"), apiModule.apiGet("/b"), apiModule.apiGet("/c")]);
      assert.ok(peak >= 2, `expected concurrent execution, observed peak in-flight=${peak}`);
    });

    it("should not cap when set to '0'", async () => {
      // 0 is the explicit no-cap sentinel — getConcurrencyLimit returns 0 and
      // withConcurrencyLimit short-circuits.
      process.env.TAILSCALE_MAX_CONCURRENT = "0";
      apiModule.__resetConcurrencyStateForTests();
      let active = 0;
      let peak = 0;
      globalThis.fetch = async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return mockFetchResponse(200, {});
      };
      try {
        await Promise.all([apiModule.apiGet("/a"), apiModule.apiGet("/b"), apiModule.apiGet("/c")]);
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
      assert.ok(peak >= 2, `expected concurrent execution with TAILSCALE_MAX_CONCURRENT=0, observed peak=${peak}`);
    });

    it("should not cap when set to '-1'", async () => {
      // Negative values are not "positive integer" per the doc — fall through
      // to no-cap behavior rather than throwing or applying as-is.
      process.env.TAILSCALE_MAX_CONCURRENT = "-1";
      apiModule.__resetConcurrencyStateForTests();
      let active = 0;
      let peak = 0;
      globalThis.fetch = async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return mockFetchResponse(200, {});
      };
      try {
        await Promise.all([apiModule.apiGet("/a"), apiModule.apiGet("/b"), apiModule.apiGet("/c")]);
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
      assert.ok(peak >= 2, `expected concurrent execution with TAILSCALE_MAX_CONCURRENT=-1, observed peak=${peak}`);
    });

    it("should not cap when set to a non-numeric value", async () => {
      process.env.TAILSCALE_MAX_CONCURRENT = "not-a-number";
      apiModule.__resetConcurrencyStateForTests();
      let active = 0;
      let peak = 0;
      globalThis.fetch = async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return mockFetchResponse(200, {});
      };
      try {
        await Promise.all([apiModule.apiGet("/a"), apiModule.apiGet("/b"), apiModule.apiGet("/c")]);
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
      assert.ok(
        peak >= 2,
        `expected concurrent execution with TAILSCALE_MAX_CONCURRENT=not-a-number, observed peak=${peak}`,
      );
    });

    it("should not cap when set to a partial-parse value like '3abc'", async () => {
      // Pre-fix this set the cap to 3 (Number.parseInt accepts trailing garbage).
      // Strict parsing via Number() returns NaN for the same input, so it falls
      // through to no-cap behavior. Documenting the stricter contract here so a
      // future regression to parseInt() can't slip past.
      process.env.TAILSCALE_MAX_CONCURRENT = "3abc";
      apiModule.__resetConcurrencyStateForTests();
      let active = 0;
      let peak = 0;
      globalThis.fetch = async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return mockFetchResponse(200, {});
      };
      try {
        // Launch five so a former parseInt-cap of 3 would clamp peak to 3, but
        // strict parsing leaves the cap unset and all five can run together.
        await Promise.all([
          apiModule.apiGet("/a"),
          apiModule.apiGet("/b"),
          apiModule.apiGet("/c"),
          apiModule.apiGet("/d"),
          apiModule.apiGet("/e"),
        ]);
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
      assert.ok(
        peak >= 4,
        `expected unbounded concurrency with TAILSCALE_MAX_CONCURRENT='3abc', observed peak=${peak}`,
      );
    });

    it("should not cap when set to a fractional value like '2.5'", async () => {
      // Number("2.5") is 2.5 -- not an integer. Pre-fix Number.parseInt("2.5")
      // would have returned 2 and applied a cap. Strict integer parsing
      // rejects fractions, so no cap is applied.
      process.env.TAILSCALE_MAX_CONCURRENT = "2.5";
      apiModule.__resetConcurrencyStateForTests();
      let active = 0;
      let peak = 0;
      globalThis.fetch = async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return mockFetchResponse(200, {});
      };
      try {
        await Promise.all([
          apiModule.apiGet("/a"),
          apiModule.apiGet("/b"),
          apiModule.apiGet("/c"),
          apiModule.apiGet("/d"),
        ]);
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
      assert.ok(peak >= 3, `expected unbounded concurrency with TAILSCALE_MAX_CONCURRENT='2.5', observed peak=${peak}`);
    });

    it("should never exceed the cap when many requests fan out and queue", async () => {
      // Stricter-than-existing assertion: peak must equal the cap exactly when
      // there are more concurrent requests than slots. The previous semaphore
      // could temporarily exceed `limit` by 1+ because `inFlight--` in `finally`
      // raced with new arrivals that read the lower count before queued waiters
      // resumed and re-incremented. Direct slot hand-off fixes this; this test
      // pins the contract so a regression to the old "decrement, resolve, let
      // waiter re-increment" pattern would surface.
      process.env.TAILSCALE_MAX_CONCURRENT = "2";
      apiModule.__resetConcurrencyStateForTests();
      let active = 0;
      let peak = 0;
      globalThis.fetch = async () => {
        active++;
        peak = Math.max(peak, active);
        // Two microtask hops + a tick to maximize the chance that resuming
        // waiters and fresh arrivals interleave in the microtask queue.
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return mockFetchResponse(200, {});
      };
      try {
        // 12 requests against a cap of 2 produces the maximum opportunity for
        // hand-off/arrival interleaving.
        await Promise.all(Array.from({ length: 12 }, (_, i) => apiModule.apiGet(`/p${i}`)));
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
      assert.equal(peak, 2, `cap must be honored exactly; observed peak=${peak} with TAILSCALE_MAX_CONCURRENT=2`);
    });

    it("should never exceed the cap under deliberate race-window interleaving", async () => {
      // Reproduce the exact shape of the old bug: keep the cap saturated, then
      // inject fresh callers in the microtask window between an exiting
      // request's `finally` and the queued waiter's resume. Pre-fix this would
      // intermittently let peak climb to limit+1; with direct slot hand-off,
      // fresh arrivals always see `inFlight === limit` and queue.
      process.env.TAILSCALE_MAX_CONCURRENT = "3";
      apiModule.__resetConcurrencyStateForTests();
      let active = 0;
      let peak = 0;
      const ticks = (n: number) => {
        let p = Promise.resolve();
        for (let i = 0; i < n; i++) p = p.then(() => undefined);
        return p;
      };
      globalThis.fetch = async () => {
        active++;
        peak = Math.max(peak, active);
        await ticks(3);
        active--;
        return mockFetchResponse(200, {});
      };
      try {
        // Start the first wave (saturates + queues), then interleave a second
        // wave on each microtask hop so fresh arrivals land in the race window.
        const firstWave = Array.from({ length: 8 }, (_, i) => apiModule.apiGet(`/w1-${i}`));
        await ticks(1);
        const secondWave = Array.from({ length: 8 }, (_, i) => apiModule.apiGet(`/w2-${i}`));
        await ticks(1);
        const thirdWave = Array.from({ length: 8 }, (_, i) => apiModule.apiGet(`/w3-${i}`));
        await Promise.all([...firstWave, ...secondWave, ...thirdWave]);
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
      assert.equal(peak, 3, `cap must be honored exactly across interleaved waves; observed peak=${peak}`);
    });

    it("should release the slot when a wrapped fetch rejects (so queued callers proceed)", async () => {
      // The slot release lives in withConcurrencyLimit's `finally`. Every other
      // cap test resolves its mock fetch -- this one exercises the failure path.
      // If `finally` ever broke (e.g. a refactor moved the increment outside
      // the try, or replaced try/finally with try/catch), a single transient
      // error would silently saturate the cap for the rest of the process
      // lifetime. The signal-on-fetch + setTimeout pattern keeps the second
      // caller queued at the moment the first fails, so the assertion really
      // tests "B inherited A's slot via the finally hand-off", not just
      // "B ran after A finished".
      //
      // Uses apiPost so the transport-error catch doesn't retry -- POST is
      // not in RETRYABLE_METHODS. With a retryable method (GET/PUT/DELETE)
      // the first fetch throws, the catch retries, the second mock fetch
      // returns 200, and A would succeed without exercising the failure path
      // this test is designed to cover.
      process.env.TAILSCALE_MAX_CONCURRENT = "1";
      apiModule.__resetConcurrencyStateForTests();

      let signalFirstStarted: (() => void) | null = null;
      const firstFetchStarted = new Promise<void>((resolve) => {
        signalFirstStarted = resolve;
      });
      let fetchCount = 0;
      globalThis.fetch = async () => {
        fetchCount++;
        if (fetchCount === 1) {
          signalFirstStarted?.();
          // Hold the slot long enough for B to queue, then throw. 100ms is
          // comfortably longer than B's await-chain microtasks need to push
          // it into the queue, so the test reliably exercises the hand-off
          // path even on a slow CI runner.
          await new Promise((r) => setTimeout(r, 100));
          throw new Error("simulated network down");
        }
        return mockFetchResponse(200, { ok: true });
      };

      try {
        const a = apiModule.apiPost("/a", { foo: "bar" });
        // Deterministic sync point: A has taken the slot and entered fetch.
        await firstFetchStarted;
        // B must queue (inFlight=1, cap=1).
        const b = apiModule.apiGet("/b");
        // apiRequest now surfaces fetch rejection as an envelope rather than
        // rethrowing; assert the failed envelope to confirm A's transport
        // error path ran (and the slot is therefore due for release).
        const aRes = await a;
        assert.equal(aRes.ok, false, "A's POST should fail (POST is non-retryable)");
        assert.match(aRes.error ?? "", /simulated network down/);
        const res = await b;
        assert.ok(res.ok, "B must succeed -- slot was released by A's finally block");
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
    });

    it("should release the slot when AUTH RESOLUTION throws (not just when fetch rejects)", async () => {
      // getAuthHeader() runs INSIDE the concurrency slot -- deliberately, so an
      // OAuth refresh counts against the cap. That puts a throwing code path
      // inside the semaphore that the sibling test above (rejecting fetch) does
      // not cover: missing credentials throw before any fetch is attempted.
      //
      // If that throw ever escaped withConcurrencyLimit's try/finally, the slot
      // would never be returned, and a server started with bad credentials
      // would permanently wedge after TAILSCALE_MAX_CONCURRENT failed calls --
      // every later call, including ones made after the operator fixed the env,
      // would queue forever behind leaked slots. Failing every call cleanly is
      // recoverable; deadlocking is not.
      //
      // No __resetConcurrencyStateForTests between the failures and the success
      // on purpose -- resetting would paper over exactly the leak being tested.
      process.env.TAILSCALE_MAX_CONCURRENT = "1";
      apiModule.__resetConcurrencyStateForTests();
      delete process.env.TAILSCALE_API_KEY;
      delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
      delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;

      let fetchCalls = 0;
      globalThis.fetch = async () => {
        fetchCalls++;
        return mockFetchResponse(200, { ok: true });
      };

      try {
        // Burn the single slot several times over with auth failures.
        for (let i = 0; i < 3; i++) {
          await assert.rejects(() => apiModule.apiGet(`/fail-${i}`), /No Tailscale credentials configured/);
        }
        assert.equal(fetchCalls, 0, "auth must fail before any request is dispatched");

        // Now fix the credentials. If the slot leaked, this never settles.
        process.env.TAILSCALE_API_KEY = "tskey-api-recovered";
        // The watchdog handle is hoisted so the passing path can clear it.
        // Promise.race absorbs the loser's rejection, but the timer itself is
        // REFED, so leaving it armed holds the event loop open for the full 2s
        // after this test has already gone green -- ~22% of a single-file run
        // of api.test.ts, for a deadline that was already met. Same
        // clearTimeout discipline as the abort fallback earlier in this file.
        // Deliberately not .unref(): unrefed, a genuinely leaked slot would
        // surface as node:test's "event loop has already resolved" instead of
        // the diagnostic message below, which is the whole point of the race.
        let slotWatchdog: ReturnType<typeof setTimeout> | undefined;
        try {
          const recovery = await Promise.race([
            apiModule.apiGet("/recovery"),
            new Promise<never>((_, reject) => {
              slotWatchdog = setTimeout(
                () => reject(new Error("timed out waiting for a slot -- auth throw leaked one")),
                2_000,
              );
            }),
          ]);
          assert.ok(recovery.ok, "a call after the auth failures must acquire a slot and succeed");
          assert.equal(fetchCalls, 1);
        } finally {
          if (slotWatchdog) clearTimeout(slotWatchdog);
        }
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
    });

    it("should honor a strict cap of 1 (serialized) even with queued + fresh arrivals", async () => {
      // Cap of 1 makes the race the most visible: any double-count immediately
      // shows up as peak=2. With direct hand-off the cap is exact even when
      // requests arrive in a tight interleaved burst.
      process.env.TAILSCALE_MAX_CONCURRENT = "1";
      apiModule.__resetConcurrencyStateForTests();
      let active = 0;
      let peak = 0;
      globalThis.fetch = async () => {
        active++;
        peak = Math.max(peak, active);
        await Promise.resolve();
        await Promise.resolve();
        active--;
        return mockFetchResponse(200, {});
      };
      try {
        await Promise.all(Array.from({ length: 6 }, (_, i) => apiModule.apiGet(`/s${i}`)));
      } finally {
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
      assert.equal(peak, 1, `cap of 1 must serialize; observed peak=${peak}`);
    });
  });

  describe("formatAuthError on 403 (per-call authorization failure)", () => {
    it("should produce a structured 403 message with API key wording", async () => {
      // Pre-fix this returned the raw body verbatim via extractErrorMessage,
      // which hid the actionable guidance. Now 403 routes through
      // formatAuthError just like 401, but with permission-shaped wording.
      process.env.TAILSCALE_API_KEY = "tskey-api-test";
      delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
      delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
      globalThis.fetch = async () => mockFetchResponse(403, "Forbidden");

      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.equal(res.status, 403);
      assert.match(res.error ?? "", /Authorization failed \(HTTP 403\)/);
      assert.match(res.error ?? "", /API key lacks the permission required for this endpoint/);
      assert.match(res.error ?? "", /Adjust the API key permissions/);
      // 403 should NOT mention "expired or been revoked" (that's the 401-shape
      // diagnosis) -- a present-but-insufficient key is a different cause.
      assert.ok(
        !/expired or been revoked/.test(res.error ?? ""),
        `unexpected 401 wording in 403 message: ${res.error}`,
      );
      // The raw API body must still flow through so callers can see what
      // Tailscale actually said.
      assert.match(res.error ?? "", /API response: Forbidden/);
    });

    it("should produce a structured 403 message with OAuth-scope wording", async () => {
      // Most likely real-world 403: OAuth client authenticated successfully at
      // /oauth/token but lacks the specific scope this endpoint requires.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) return mockFetchResponse(200, { access_token: "tk", expires_in: 3600 });
        return mockFetchResponse(403, "missing scope: devices:write");
      };

      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.equal(res.status, 403);
      assert.match(res.error ?? "", /Authorization failed \(HTTP 403\)/);
      assert.match(res.error ?? "", /OAuth client is missing a scope required for this endpoint/);
      // Names the README table that says which scope, not just that one is missing.
      assert.match(res.error ?? "", /scopes per tool group: README, "OAuth scopes by tool group"/);
      assert.match(res.error ?? "", /Adjust the credential's scopes at:/);
      // Tailscale replaced the OAuth clients page with Trust credentials.
      assert.match(res.error ?? "", /console\.tailscale\.com\/admin\/settings\/trust-credentials/);
      assert.doesNotMatch(res.error ?? "", /settings\/oauth/);
      assert.match(res.error ?? "", /API response: missing scope: devices:write/);
    });

    it("should produce a structured 401 message with OAuth-invalid-credentials wording", async () => {
      // The 401+OAuth arm of formatAuthError (api.ts cause line: token revoked
      // or expired, or client credentials invalid). Scopes are NOT a 401 cause
      // -- a missing scope is a 403 -- so the wording must not name them.
      // Distinct from the
      // 403+OAuth case above (scope-missing) and from the 401+apiKey case
      // ("expired or been revoked"). OAuth creds are configured the same way as
      // the 403+OAuth test, but the /oauth/token exchange succeeds and the
      // subsequent tool call returns 401.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) return mockFetchResponse(200, { access_token: "tk", expires_in: 3600 });
        return mockFetchResponse(401, "unauthorized");
      };

      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.equal(res.status, 401);
      assert.match(res.error ?? "", /Authentication failed \(HTTP 401\)/);
      assert.match(
        res.error ?? "",
        /OAuth access token was revoked or expired, or the OAuth client credentials are invalid \(the cached token was dropped; the next call mints a fresh one\)/,
      );
      assert.doesNotMatch(res.error ?? "", /scope/i);
      // OAuth clients live on the trust-credentials page; the API-keys page is
      // the wrong pointer for this mode.
      assert.match(res.error ?? "", /console\.tailscale\.com\/admin\/settings\/trust-credentials/);
      assert.doesNotMatch(res.error ?? "", /settings\/keys/);
      // The 401+OAuth path must NOT surface the apiKey-shaped diagnosis.
      assert.ok(
        !/API key has expired or been revoked/.test(res.error ?? ""),
        `unexpected apiKey wording in 401+OAuth message: ${res.error}`,
      );
    });

    it("should NOT include the Windows env-var hint on a 403 (that's a 401-shaped cause)", async () => {
      // A 403 means the request was authenticated -- so the "env var not
      // visible" hint that the 401 path surfaces would be misdirection here.
      process.env.TAILSCALE_API_KEY = "tskey-api-test";
      delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
      delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;

      const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
      assert.ok(platformDescriptor, "expected process.platform to have an own-property descriptor");
      const realPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      try {
        globalThis.fetch = async () => mockFetchResponse(403, "Forbidden");
        const res = await apiModule.apiGet("/test");
        assert.equal(res.status, 403);
        assert.ok(
          !/On Windows, a stale TAILSCALE_API_KEY/.test(res.error ?? ""),
          `403 message should not surface the 401 Windows hint, got: ${res.error}`,
        );
      } finally {
        Object.defineProperty(process, "platform", platformDescriptor);
        assert.equal(process.platform, realPlatform, "platform restore failed -- subsequent tests would be polluted");
      }
    });

    it("should route 403 through formatAuthError on the acceptRaw path too", async () => {
      // The non-acceptRaw and acceptRaw paths are separate branches in
      // apiRequest -- regression-prone duplicate guard, pin both.
      process.env.TAILSCALE_API_KEY = "tskey-api-test";
      delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
      delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
      globalThis.fetch = async () => mockFetchResponse(403, "Forbidden raw");

      const res = await apiModule.apiGet("/test", { acceptRaw: true });
      assert.equal(res.ok, false);
      assert.equal(res.status, 403);
      assert.match(res.error ?? "", /Authorization failed \(HTTP 403\)/);
      // rawBody must still be populated on acceptRaw paths regardless of the
      // synthesized error message.
      assert.equal(res.rawBody, "Forbidden raw");
    });
  });

  describe("formatAuthError platform-specific guidance", () => {
    it("should include Windows-specific hint when platform is win32 and using API key", async () => {
      // The Windows hint only fires for the non-OAuth path (formatAuthError's win32 arm).
      process.env.TAILSCALE_API_KEY = "tskey-api-test";
      delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
      delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;

      const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
      // Refuse to run if we couldn't snapshot the original -- otherwise we'd
      // leave the process pinned to win32 for every subsequent test in the
      // file. (Defensive; Node always defines this property.)
      assert.ok(platformDescriptor, "expected process.platform to have an own-property descriptor");
      const realPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      try {
        globalThis.fetch = async () => mockFetchResponse(401, "unauthorized");
        const res = await apiModule.apiGet("/test");
        assert.equal(res.ok, false);
        assert.equal(res.status, 401);
        // A key the server cannot see never gets this far (that is the
        // no-credentials error), so the hint must be about a stale key the
        // server CAN see, not about bash/WSL visibility.
        assert.ok(
          res.error?.includes("a stale TAILSCALE_API_KEY set at the Windows user or system level"),
          `expected Windows hint in error, got: ${res.error}`,
        );
        assert.doesNotMatch(res.error ?? "", /bash\/WSL/);
      } finally {
        Object.defineProperty(process, "platform", platformDescriptor);
        // Belt-and-braces sanity check: confirm the restore actually landed.
        assert.equal(process.platform, realPlatform, "platform restore failed -- subsequent tests would be polluted");
      }
    });
  });

  describe("admin console URLs", () => {
    it("points auth errors at console.tailscale.com, not the legacy login host", async () => {
      // Tailscale migrated the admin console to console.tailscale.com in July
      // 2026; login.tailscale.com/admin/... now bounces through a login
      // redirect. These strings are what a stuck operator actually reads.
      process.env.TAILSCALE_API_KEY = "tskey-api-test";
      globalThis.fetch = async () => mockFetchResponse(401, "unauthorized");
      const res = await apiModule.apiGet("/test");
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /console\.tailscale\.com\/admin\/settings\/keys/);
      assert.ok(
        !/login\.tailscale\.com\/admin/.test(res.error ?? ""),
        `must not cite the legacy admin host, got: ${res.error}`,
      );
    });
  });

  describe("TAILSCALE_OAUTH_TAILNET (API-only tailnet targeting)", () => {
    it("omits the tailnet query param by default", async () => {
      // The default path must stay byte-identical for the many existing OAuth
      // users who have TAILSCALE_TAILNET set to an ordinary tailnet name.
      delete process.env.TAILSCALE_API_KEY;
      delete process.env.TAILSCALE_OAUTH_TAILNET;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      let tokenUrl = "";
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenUrl = url;
          return mockFetchResponse(200, { access_token: "tkn", expires_in: 3600 });
        }
        return mockFetchResponse(200, {});
      };
      await apiModule.apiGet("/test");
      assert.equal(tokenUrl, "https://api.tailscale.com/api/v2/oauth/token");
    });

    it("appends the tailnet query param when set, percent-encoded", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      process.env.TAILSCALE_OAUTH_TAILNET = "tail net/1";
      let tokenUrl = "";
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenUrl = url;
          return mockFetchResponse(200, { access_token: "tkn", expires_in: 3600 });
        }
        return mockFetchResponse(200, {});
      };
      await apiModule.apiGet("/test");
      assert.ok(tokenUrl.includes("tailnet=tail%20net%2F1"), `got ${tokenUrl}`);
    });

    it("treats a whitespace-only value as unset", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      process.env.TAILSCALE_OAUTH_TAILNET = "   ";
      let tokenUrl = "";
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) {
          tokenUrl = url;
          return mockFetchResponse(200, { access_token: "tkn", expires_in: 3600 });
        }
        return mockFetchResponse(200, {});
      };
      await apiModule.apiGet("/test");
      assert.equal(tokenUrl, "https://api.tailscale.com/api/v2/oauth/token");
    });

    it("names the target tailnet in the token-exchange failure guidance", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      process.env.TAILSCALE_OAUTH_TAILNET = "api-only-1";
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) return mockFetchResponse(403, "nope");
        return mockFetchResponse(200, {});
      };
      await assert.rejects(() => apiModule.apiGet("/test"), {
        message: /admin\/settings\/trust-credentials[\s\S]*api-only-1[\s\S]*'all' scope/,
      });
    });

    it("caps a long non-ok token-endpoint body at 200 chars, like the non-JSON path", async () => {
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();
      const longBody = `<html>${"x".repeat(5000)}</html>`;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/oauth/token")) return mockFetchResponse(500, longBody);
        return mockFetchResponse(200, {});
      };
      try {
        await assert.rejects(
          () => apiModule.apiGet("/devices"),
          (err: Error) => {
            assert.equal(err.message, `OAuth token exchange failed (500): ${longBody.slice(0, 200)}....`);
            assert.ok(err.message.length < 300, `the body must be an excerpt, got ${err.message.length} chars`);
            return true;
          },
        );
      } finally {
        delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
        delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
        apiModule.__resetOAuthTokenCacheForTests();
      }
    });

    it("returns the cancelled envelope at once when the client cancels during a shared OAuth exchange", async () => {
      // The shared exchange itself is NOT tied to the initiator's signal (a
      // joiner would inherit its abort). Each caller races it against its own
      // signal, so the cancelled caller answers immediately with the cancelled
      // envelope and sends no API request, while the exchange keeps running.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();
      let tokenEntered: (() => void) | null = null;
      const tokenStarted = new Promise<void>((resolve) => {
        tokenEntered = resolve;
      });
      let releaseToken: () => void = () => {};
      let devicesFetches = 0;
      let tokenFetches = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (!url.includes("/oauth/token")) {
          devicesFetches++;
          return mockFetchResponse(200, {});
        }
        tokenFetches++;
        tokenEntered?.();
        tokenEntered = null;
        await new Promise<void>((resolve) => {
          releaseToken = resolve;
        });
        return mockFetchResponse(200, { access_token: "tk-after-cancel", expires_in: 3600 });
      };
      try {
        const controller = new AbortController();
        const pending = runWithRequestSignal(controller.signal, () => apiModule.apiGet("/devices"));
        await tokenStarted;
        controller.abort();
        const res = await pending;
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(res.error, "Request cancelled by the client.");
        assert.equal(devicesFetches, 0, "a cancelled call must not dispatch the API request");
        releaseToken();
        // The exchange still completes and its token is cached for the next call.
        await new Promise((resolve) => setTimeout(resolve, 10));
        const after = await apiModule.apiGet("/after");
        assert.equal(after.ok, true);
        assert.equal(tokenFetches, 1, "the in-flight exchange is reused, not re-fetched");
      } finally {
        releaseToken();
        delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
        delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
        apiModule.__resetOAuthTokenCacheForTests();
      }
    });

    it("a joiner is not failed by another caller cancelling the shared OAuth exchange", async () => {
      // Regression: tying the shared promise to the initiator's signal made one
      // caller's abort fail every concurrent joiner. The joiner must complete
      // and get the token.
      delete process.env.TAILSCALE_API_KEY;
      process.env.TAILSCALE_OAUTH_CLIENT_ID = "client-id";
      process.env.TAILSCALE_OAUTH_CLIENT_SECRET = "client-secret";
      apiModule.__resetOAuthTokenCacheForTests();
      let tokenEntered: (() => void) | null = null;
      const tokenStarted = new Promise<void>((resolve) => {
        tokenEntered = resolve;
      });
      let tokenFetches = 0;
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (!url.includes("/oauth/token")) return mockFetchResponse(200, { ok: true });
        tokenFetches++;
        tokenEntered?.();
        tokenEntered = null;
        return new Promise<Response>((resolve) => {
          setTimeout(() => resolve(mockFetchResponse(200, { access_token: "tk-join", expires_in: 3600 })), 20);
        });
      };
      try {
        const controller = new AbortController();
        const cancelled = runWithRequestSignal(controller.signal, () => apiModule.apiGet("/a"));
        await tokenStarted;
        const joiner = apiModule.apiGet("/b");
        controller.abort();
        const [cancelledRes, joinerRes] = await Promise.all([cancelled, joiner]);
        assert.equal(cancelledRes.error, "Request cancelled by the client.");
        assert.equal(joinerRes.ok, true, `the uncancelled joiner must succeed: ${joinerRes.error}`);
        assert.equal(tokenFetches, 1, "both callers share one exchange");
      } finally {
        delete process.env.TAILSCALE_OAUTH_CLIENT_ID;
        delete process.env.TAILSCALE_OAUTH_CLIENT_SECRET;
        apiModule.__resetOAuthTokenCacheForTests();
      }
    });
  });

  describe("Request cancellation (request-context signal)", () => {
    it("returns the cancelled envelope at once, without queueing or fetching, when already aborted", async () => {
      // Cap 1 with a blocker holding the only slot: an already-cancelled call
      // that queued would wait on the blocker (2s) or burn its budget. The
      // entry check answers before queueing at all, so it returns immediately
      // and the blocker is never joined.
      process.env.TAILSCALE_MAX_CONCURRENT = "1";
      apiModule.__resetConcurrencyStateForTests();
      let fetchCalls = 0;
      let releaseBlocker: () => void = () => {};
      globalThis.fetch = async () => {
        fetchCalls++;
        await new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        });
        return mockFetchResponse(200, { ok: true });
      };
      try {
        const blocker = apiModule.apiGet("/blocker");
        // Let the blocker take the slot.
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(fetchCalls, 1);
        const controller = new AbortController();
        controller.abort();
        const startedAt = Date.now();
        const res = await runWithRequestSignal(controller.signal, () => apiModule.apiGet("/late"));
        const elapsed = Date.now() - startedAt;
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(res.error, "Request cancelled by the client.");
        assert.ok(elapsed < 500, `a cancelled call must not wait for a slot, took ${elapsed}ms`);
        assert.equal(fetchCalls, 1, "the cancelled call must not have fetched");
        releaseBlocker();
        await blocker;
      } finally {
        releaseBlocker();
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
    });

    it("returns the cancelled envelope promptly when a queued call is aborted behind TAILSCALE_MAX_CONCURRENT", async () => {
      // Cap 1 with a blocker holding the slot. The queued caller's signal fires
      // while it is waiting: the slot limiter must drop it from the queue and
      // the call must answer "cancelled" at once, not sit until a slot frees or
      // the budget expires.
      process.env.TAILSCALE_MAX_CONCURRENT = "1";
      apiModule.__resetConcurrencyStateForTests();
      let blockerEntered: (() => void) | null = null;
      const blockerInFlight = new Promise<void>((resolve) => {
        blockerEntered = resolve;
      });
      let releaseBlocker: () => void = () => {};
      globalThis.fetch = async () => {
        blockerEntered?.();
        blockerEntered = null;
        await new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        });
        return mockFetchResponse(200, { ok: true });
      };
      try {
        const blocker = apiModule.apiGet("/blocker");
        await blockerInFlight;
        const controller = new AbortController();
        const startedAt = Date.now();
        const queued = runWithRequestSignal(controller.signal, () => apiModule.apiGet("/queued"));
        // Let the call reach the queue, then abort.
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.abort();
        const res = await queued;
        const elapsed = Date.now() - startedAt;
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(res.error, "Request cancelled by the client.");
        assert.ok(elapsed < 500, `a queued call must answer on abort, took ${elapsed}ms`);
        // The aborted waiter must not hold or leak the slot: after the blocker
        // finishes, a fresh call acquires immediately.
        releaseBlocker();
        await blocker;
        globalThis.fetch = async () => mockFetchResponse(200, { ok: true });
        const after = await apiModule.apiGet("/after");
        assert.equal(after.ok, true, `slot leaked to an aborted waiter: ${after.error}`);
      } finally {
        releaseBlocker();
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
    });

    it("releases the slot when the client aborts in the same turn the blocker releases", async () => {
      // The grant and the abort can land in the same turn: the blocker is told
      // to release and the queued caller's signal fires right after, with the
      // release's microtasks still pending. The exact interleaving of
      // slotLimiter's grant versus the signal's abort is not controllable from
      // this seam (the release runs inside the blocker's async chain), so what
      // is pinned is the observable contract: the queued call answers
      // "cancelled", no fetch is sent for it, and the slot is not leaked -- a
      // fresh call acquires immediately once the blocker has finished.
      process.env.TAILSCALE_MAX_CONCURRENT = "1";
      apiModule.__resetConcurrencyStateForTests();
      let blockerEntered: (() => void) | null = null;
      const blockerInFlight = new Promise<void>((resolve) => {
        blockerEntered = resolve;
      });
      let releaseBlocker: () => void = () => {};
      let fetches = 0;
      globalThis.fetch = async () => {
        fetches++;
        if (fetches === 1) {
          blockerEntered?.();
          blockerEntered = null;
          await new Promise<void>((resolve) => {
            releaseBlocker = resolve;
          });
        }
        return mockFetchResponse(200, { ok: true });
      };
      try {
        const blocker = apiModule.apiGet("/blocker");
        await blockerInFlight;
        const controller = new AbortController();
        const queued = runWithRequestSignal(controller.signal, () => apiModule.apiGet("/queued"));
        // Let the call reach the queue behind the blocker.
        await new Promise((resolve) => setTimeout(resolve, 10));
        releaseBlocker();
        controller.abort();
        const res = await queued;
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(res.error, "Request cancelled by the client.");
        await blocker;
        assert.equal(fetches, 1, "the cancelled queued call must not have fetched");
        const after = await apiModule.apiGet("/after");
        assert.equal(after.ok, true, `slot leaked to an aborted waiter: ${after.error}`);
      } finally {
        releaseBlocker();
        delete process.env.TAILSCALE_MAX_CONCURRENT;
        apiModule.__resetConcurrencyStateForTests();
      }
    });

    it("reports cancellation, not a body-read failure, when the client aborts during response.text()", async () => {
      // Headers already arrived (HTTP 200), then the client aborts and the body
      // read rejects with the AbortError shape. The outer catch used to word this
      // "Failed to read response body ... (HTTP 200): This operation was aborted".
      const controller = new AbortController();
      let textEntered: (() => void) | null = null;
      const textStarted = new Promise<void>((resolve) => {
        textEntered = resolve;
      });
      const responseLike = {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => {
          textEntered?.();
          textEntered = null;
          return new Promise<string>((_resolve, reject) => {
            controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
          });
        },
      } as unknown as Response;
      globalThis.fetch = async () => responseLike;
      const pending = runWithRequestSignal(controller.signal, () => apiModule.apiGet("/slow-body"));
      // Deterministic sync point: headers handled, body read in progress.
      await textStarted;
      controller.abort();
      const res = await pending;
      assert.equal(res.ok, false);
      assert.equal(res.status, 0);
      assert.equal(res.error, "Request cancelled by the client.");
      assert.ok(!/Failed to read response body/.test(res.error ?? ""));
    });

    it("cancels an in-flight fetch and reports cancellation rather than a timeout", async () => {
      // The combined signal (per-attempt timeout + request signal) reaches
      // fetch. Aborting the client rejects the fetch with an AbortError -- the
      // same shape the per-attempt timeout produces -- and the catch arm has to
      // tell them apart: "cancelled", not "timed out".
      let seenSignal: AbortSignal | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          seenSignal = init?.signal ?? undefined;
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      const controller = new AbortController();
      const pending = runWithRequestSignal(controller.signal, () => apiModule.apiGet("/slow"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(seenSignal, "fetch must receive a signal");
      controller.abort();
      const res = await pending;
      assert.equal(res.ok, false);
      assert.equal(res.status, 0);
      assert.equal(res.error, "Request cancelled by the client.");
      assert.ok(!/timed out/.test(res.error ?? ""));
    });

    it("aborts the backoff sleep and does not retry once the client cancels", async () => {
      // A retryable 429 with a 30s Retry-After: without abortable sleeps the
      // call would sit in the backoff for 30s. Aborting during the sleep must
      // wake it, and the loop-top check must return the cancelled envelope
      // without a second attempt.
      let attempts = 0;
      let sleepEntered: () => void = () => {};
      const sleepStarted = new Promise<void>((resolve) => {
        sleepEntered = resolve;
      });
      globalThis.fetch = async () => {
        attempts++;
        // Signal that the retry decision has been made and the sleep is about
        // to start.
        queueMicrotask(() => sleepEntered());
        return mockFetchResponse(429, "slow down", { "retry-after": "30" });
      };
      const controller = new AbortController();
      const startedAt = Date.now();
      const pending = runWithRequestSignal(controller.signal, () => apiModule.apiGet("/rate-limited"));
      await sleepStarted;
      // The loop has drained the body and entered sleepWithSignal by now.
      await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
      const res = await pending;
      const elapsed = Date.now() - startedAt;
      assert.equal(res.ok, false);
      assert.equal(res.status, 0);
      assert.equal(res.error, "Request cancelled by the client.");
      assert.equal(attempts, 1, "a cancelled call must not retry");
      assert.ok(elapsed < 2000, `the backoff sleep must end on abort, took ${elapsed}ms`);
    });

    it("leaves behavior unchanged when no request signal is in context", async () => {
      // The ambient-context read returns undefined outside runWithRequestSignal;
      // apiRequest must still fetch with only AbortSignal.timeout and succeed.
      let seenSignal: AbortSignal | undefined;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        seenSignal = init?.signal ?? undefined;
        return mockFetchResponse(200, { ok: true });
      };
      const res = await apiModule.apiGet("/plain");
      assert.equal(res.ok, true);
      assert.ok(seenSignal instanceof AbortSignal, "fetch still gets a timeout signal");
      assert.equal(currentRequestSignal(), undefined);
    });

    it("runs fn with the signal in scope and restores the previous context after", async () => {
      const controller = new AbortController();
      assert.equal(currentRequestSignal(), undefined);
      assert.equal(cancelled(currentRequestSignal()), false, "no signal means not cancelled");
      const inner = await runWithRequestSignal(controller.signal, async () => {
        assert.equal(currentRequestSignal(), controller.signal);
        assert.equal(cancelled(currentRequestSignal()), false);
        controller.abort();
        assert.equal(cancelled(currentRequestSignal()), true);
        // Nested contexts shadow the outer one and pop back to it.
        const other = new AbortController();
        await runWithRequestSignal(other.signal, async () => {
          assert.equal(currentRequestSignal(), other.signal);
        });
        assert.equal(currentRequestSignal(), controller.signal);
        return "done";
      });
      assert.equal(inner, "done");
      assert.equal(currentRequestSignal(), undefined);
    });
  });

  describe("Shared slot limiter (semaphore.ts)", () => {
    it("hands a released slot straight to the longest waiter, FIFO, without dipping the count", async () => {
      const limiter = createSlotLimiter();
      assert.equal(await limiter.acquire(1, 100), true);
      const order: string[] = [];
      const second = limiter.acquire(1, 1_000).then((got) => {
        order.push("second");
        return got;
      });
      const third = limiter.acquire(1, 1_000).then((got) => {
        order.push("third");
        return got;
      });
      // A fresh arrival while the slot is held must queue behind both waiters.
      const fourth = limiter.acquire(1, 1_000).then((got) => {
        order.push("fourth");
        return got;
      });
      limiter.release(); // handed to second; count stays 1
      // The hand-off never decremented the count, so a fresh arrival issued in
      // the same tick must queue (and here time out) rather than take a slot.
      assert.equal(
        await limiter.acquire(1, 20),
        false,
        "a fresh acquire must queue behind the in-flight hand-off, not steal a slot",
      );
      assert.equal(await second, true);
      limiter.release(); // handed to third
      assert.equal(await third, true);
      limiter.release(); // handed to fourth
      assert.equal(await fourth, true);
      limiter.release(); // nobody waiting: count drops to 0
      assert.deepEqual(order, ["second", "third", "fourth"]);
      // With the count back at 0, a fresh acquire succeeds immediately.
      assert.equal(await limiter.acquire(1, 100), true);
      limiter.release();
    });

    it("times an acquire out without taking a slot, and removes the waiter from the queue", async () => {
      const limiter = createSlotLimiter();
      assert.equal(await limiter.acquire(1, 100), true);
      const got = await limiter.acquire(1, 20);
      assert.equal(got, false, "a waiter past its maxWaitMs resolves false");
      // The timed-out waiter is gone: the release returns the slot to the count
      // (no dead hand-off), so a fresh acquire succeeds immediately.
      limiter.release();
      assert.equal(await limiter.acquire(1, 50), true, "no slot was leaked to the timed-out waiter");
      limiter.release();
    });

    it("reset clears the count and settles queued waiters as false", async () => {
      const limiter = createSlotLimiter();
      assert.equal(await limiter.acquire(1, 100), true);
      const queued = limiter.acquire(1, 5_000);
      limiter.reset();
      assert.equal(await queued, false, "reset must not leave a waiter dangling or grant it a phantom slot");
      assert.equal(await limiter.acquire(1, 100), true, "the count is back to 0 after reset");
      limiter.release();
    });

    it("aborts a queued acquire: resolves false, leaves the queue, and the slot goes to the next waiter", async () => {
      const limiter = createSlotLimiter();
      assert.equal(await limiter.acquire(1, 100), true); // holder
      const controller = new AbortController();
      const aborted = limiter.acquire(1, 5_000, controller.signal);
      const next = limiter.acquire(1, 5_000);
      controller.abort();
      assert.equal(await aborted, false, "an aborted waiter resolves false and holds no slot");
      // The aborted waiter left the queue: the release lands on the next waiter
      // (not a dead hand-off that leaks the slot).
      limiter.release();
      assert.equal(await next, true, "the slot must pass to the waiter behind the aborted one");
      // Count is still 1 by hand-off, so a fresh arrival queues and times out.
      assert.equal(await limiter.acquire(1, 20), false);
      limiter.release(); // nobody waiting: count drops to 0
      assert.equal(await limiter.acquire(1, 50), true, "no slot was leaked to the aborted waiter");
      limiter.release();
    });

    it("an already-aborted signal never queues and never takes a free slot", async () => {
      const limiter = createSlotLimiter();
      const controller = new AbortController();
      controller.abort();
      const res = await limiter.acquireResult(1, 100, controller.signal);
      assert.equal(res.granted, false);
      // Nothing was taken: a fresh acquire succeeds immediately.
      assert.equal(await limiter.acquire(1, 100), true);
      limiter.release();
    });

    it("acquireResult reports waitedMs 0 for an immediate grant and the served wait for a queued one", async () => {
      const limiter = createSlotLimiter();
      const immediate = await limiter.acquireResult(2, 100);
      assert.equal(immediate.granted, true);
      assert.equal(immediate.waitedMs, 0, "an immediate grant must not bill any queue time");
      // Fill the second slot so the next acquire has to queue.
      assert.equal(await limiter.acquire(2, 100), true);
      const queued = limiter.acquireResult(2, 1_000);
      await new Promise((resolve) => setTimeout(resolve, 25));
      limiter.release(); // handed straight to the queued waiter
      const got = await queued;
      assert.equal(got.granted, true);
      assert.ok(got.waitedMs >= 20, `expected queue wait to be reported, got waitedMs=${got.waitedMs}`);
      limiter.reset();
    });
  });
});
