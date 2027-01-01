/**
 * Tailscale API client with API key and OAuth authentication.
 */

import { envFlagOn } from "./env-flag.js";
import { cancelled, currentRequestSignal, REQUEST_CANCELLED_ERROR } from "./request-context.js";
import { createSlotLimiter } from "./semaphore.js";

const BASE_URL = "https://api.tailscale.com/api/v2";
const REQUEST_TIMEOUT_MS = 30_000;

// Retry tunables, shared by the 429 and gateway-5xx paths (the MAX_429_* names
// predate the 5xx statuses and are kept to limit churn). Capped so retries
// can't dominate request latency budget; callers (agents) get the failure
// quickly enough to react.
const MAX_429_RETRIES = 3;
const DEFAULT_429_DELAY_MS = 1_000;
const MAX_429_DELAY_MS = 30_000;
// Upper bound on the random jitter added to a backoff sleep. Jitter is also
// clamped to the backoff base itself (see compute429DelayMs) so a small base
// isn't swamped by a proportionally huge random component.
const MAX_429_JITTER_MS = 250;

// Total wall-clock budget per apiRequest, including retries and their sleeps.
// MCP clients usually have their own outer timeout in the 60-120s range; if
// retries push past this, the client gives up while we're still waiting on a
// retry that would arrive too late to be useful. Tunable via env var for
// operators who run with tighter latency budgets.
const MAX_REQUEST_BUDGET_MS = 90_000;

// Share of that budget a chain of gateway 5xx may spend, as a fraction so it
// tracks an operator-lowered TAILSCALE_REQUEST_BUDGET_MS instead of ignoring it.
//
// The two paths are not the same shape. A 429 answers immediately -- the
// limiter refuses before doing any work -- so the wall clock a 429 chain burns
// is its own backoff, which the Retry-After and the caps above bound. A 502,
// 503 or 504 arrives only after the gateway waited out the request behind it,
// so each attempt costs whatever that wait was, and four attempts against a
// gateway that answers 504 after 15s is a minute of silence on a call that
// could have surfaced the 504 at 15s. Half the default budget is 45s, under
// the 60s low end of the client-timeout range named above, so the error still
// reaches the client as an error. Raising TAILSCALE_REQUEST_BUDGET_MS raises
// this with it; the ceiling exists to stay under the CLIENT's timeout, so an
// operator who raises ours is the one who knows theirs.
const GATEWAY_5XX_BUDGET_FRACTION = 0.5;

// Only retry on RFC 7231 idempotent methods. POST/PATCH could double-create or
// double-mutate if the original request reached the server but the response was
// lost. Tailscale almost certainly responds 429 before processing, but the API
// contract is not explicit about that -- and a gateway 5xx says nothing at all
// about whether the request was processed -- so we play conservative.
//
// HEAD is omitted on purpose: no caller in this package emits HEAD requests
// (the convenience wrappers are GET/POST/PUT/PATCH/DELETE only), so keeping it
// in the set would be unreachable code. Add it back if a HEAD wrapper is ever
// introduced.
const RETRYABLE_METHODS = new Set(["GET", "PUT", "DELETE"]);

// Statuses worth another attempt. 429 is the rate limiter; the rest are gateway
// conditions the API documents as transient. Per the OpenAPI spec, 504 carries
// "request took too long to process, please try again later" and is attached to
// every Devices and Services operation, and 502 ("The system was unable to
// communicate with logging server") to the network-flow-log and log-streaming
// reads. 503 is not in the spec; it is included because it is the standard
// load-shed status a fronting proxy returns, and it is the one gateway status
// that commonly carries a Retry-After.
//
// 500 is deliberately excluded: it says the server failed to process the
// request rather than that something in front of it gave up, so a replay just
// re-runs the same failure -- and every 5xx fixture in the suite that is meant
// to fail once uses it.
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

interface OAuthToken {
  access_token: string;
  expires_at: number;
}

let oauthToken: OAuthToken | null = null;
let oauthRefreshPromise: Promise<string> | null = null;

/**
 * Clear the in-memory OAuth token cache. Exists so tests can isolate their
 * assertions from each other — Node's ESM loader caches the module, so a
 * token refreshed in one test would otherwise leak into the next.
 *
 * @internal Not part of the public API. Do not rely on this from production code.
 */
export function __resetOAuthTokenCacheForTests(): void {
  oauthToken = null;
  oauthRefreshPromise = null;
}

type AuthConfig = { kind: "apiKey"; apiKey: string } | { kind: "oauth"; clientId: string; clientSecret: string };

function getAuthConfig(): AuthConfig {
  const apiKey = process.env.TAILSCALE_API_KEY;
  const oauthClientId = process.env.TAILSCALE_OAUTH_CLIENT_ID;
  const oauthClientSecret = process.env.TAILSCALE_OAUTH_CLIENT_SECRET;

  // Precedence: an API key wins over OAuth whenever TAILSCALE_API_KEY is set at
  // all -- the OAuth branch below is unreachable while it is.
  if (apiKey !== undefined) {
    // Trim surrounding whitespace before using the key. Copy-pasted keys often
    // arrive with a trailing newline; without trimming, the literal whitespace
    // flowed into the Authorization header and 401'd with a misleading
    // "expired/revoked" message.
    const trimmedKey = apiKey.trim();
    if (trimmedKey === "") {
      throw new Error("TAILSCALE_API_KEY is set but empty. Provide a valid API key.");
    }
    // An auth key (tskey-auth-...) is for enrolling devices, not calling the
    // admin API: it passes a non-empty check and then 401s on every call with
    // an "expired or revoked" message that sends the operator to the wrong
    // console page. Refuse it up front, at the same point the copy-paste
    // whitespace and empty-value mistakes are caught.
    if (trimmedKey.startsWith("tskey-auth-")) {
      throw new Error(
        "TAILSCALE_API_KEY holds an auth key (tskey-auth-...), which enrolls devices and cannot call the Tailscale admin API. " +
          "Create an API access token (tskey-api-...) at https://console.tailscale.com/admin/settings/keys and set TAILSCALE_API_KEY to that.",
      );
    }
    return { kind: "apiKey", apiKey: trimmedKey };
  }

  if (oauthClientId !== undefined || oauthClientSecret !== undefined) {
    // If either is set, diagnose precisely rather than falling through to the
    // generic "no credentials configured" message — that wording would suggest
    // the user did nothing, when in fact they set one half of the OAuth pair
    // (or set one or both to empty/whitespace).
    const trimmedId = (oauthClientId ?? "").trim();
    const trimmedSecret = (oauthClientSecret ?? "").trim();
    if (trimmedId === "" || trimmedSecret === "") {
      throw new Error("TAILSCALE_OAUTH_CLIENT_ID and TAILSCALE_OAUTH_CLIENT_SECRET must both be set and non-empty.");
    }
    return { kind: "oauth", clientId: trimmedId, clientSecret: trimmedSecret };
  }

  const hint =
    process.platform === "win32"
      ? " On Windows, env vars set in bash/WSL profiles are not visible to MCP servers launched via cmd." +
        ' Either add "env": {"TAILSCALE_API_KEY": "tskey-api-..."} to your .mcp.json,' +
        " or set it as a Windows user environment variable."
      : "";
  throw new Error(
    `No Tailscale credentials configured. Set TAILSCALE_API_KEY, or set both TAILSCALE_OAUTH_CLIENT_ID and TAILSCALE_OAUTH_CLIENT_SECRET.${hint}`,
  );
}

/**
 * Would a request resolve credentials, by the same rules getAuthConfig applies?
 * For startup messages that are gated on "the operator has working creds": raw
 * env truthiness disagrees with getAuthConfig on a whitespace-only value and on
 * `TAILSCALE_API_KEY=""` alongside a valid OAuth pair (the API key wins and is empty).
 */
export function hasUsableCredentials(): boolean {
  try {
    getAuthConfig();
    return true;
  } catch {
    return false;
  }
}

/**
 * The reason credentials are unusable, or null when they resolve. Lets startup
 * print the specifics (empty key, an auth key pasted into TAILSCALE_API_KEY,
 * half an OAuth pair) instead of a generic "not configured".
 */
export function getCredentialProblem(): string | null {
  try {
    getAuthConfig();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Optional target tailnet for the OAuth token exchange.
 *
 * API-only tailnets (created via POST /organizations/{org}/tailnets) are not
 * reachable with a plain client_credentials exchange: you authenticate with an
 * OAuth client belonging to the CREATING tailnet and pass the target tailnet on
 * the token request, which mints a token scoped to that tailnet.
 *
 * Deliberately a SEPARATE env var rather than reusing TAILSCALE_TAILNET.
 * TAILSCALE_TAILNET is already set to an ordinary tailnet -- a Tailnet ID, a
 * legacy org name, or "-" -- by most existing OAuth users, and appending
 * `?tailnet=` unconditionally would change the token request for every one of
 * them against an endpoint whose behavior for non-API-only tailnets we have not
 * verified. Opt-in keeps the default path byte-identical.
 */
function getOAuthTailnet(): string | undefined {
  const raw = process.env.TAILSCALE_OAUTH_TAILNET?.trim();
  return raw ? raw : undefined;
}

/**
 * Optional scope request for the OAuth token exchange: TAILSCALE_OAUTH_SCOPES,
 * e.g. "devices:core:read dns:read". Sent as the `scope` form field, which
 * Tailscale's OAuth-client docs say the endpoint accepts; what the minted token
 * is actually granted has not been verified live (probe P15), so this is a
 * request and not a guarantee. Whitespace collapses so "a, b" or "a  b" both
 * work; unset or blank means no `scope` is sent (the client's full grant, the
 * prior behavior).
 */
function getOAuthScopes(): string | undefined {
  const raw = process.env.TAILSCALE_OAUTH_SCOPES?.trim();
  if (!raw) return undefined;
  return raw
    .split(/[\s,]+/)
    .filter(Boolean)
    .join(" ");
}

/**
 * Lifetime assumed when the token response omits a usable `expires_in`. Short on
 * purpose: long enough that the cache actually serves requests (it must clear the
 * 60s refresh skew below), short enough that a wrong guess costs one extra token
 * exchange rather than a stale token -- and a token that dies early is dropped by
 * invalidateOAuthTokenOnUnauthorized on its first 401 anyway.
 */
const OAUTH_FALLBACK_EXPIRES_IN_SEC = 300;

async function getOAuthAccessToken(
  clientId: string,
  clientSecret: string,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<string> {
  if (oauthToken && Date.now() < oauthToken.expires_at - 60_000) {
    return oauthToken.access_token;
  }

  // Deduplicate concurrent refresh requests
  if (oauthRefreshPromise) {
    return raceWithRequestSignal(oauthRefreshPromise);
  }

  // A caller-supplied deadline only ever shortens the default. It is the
  // INITIATOR's deadline that governs: the dedup check above hands a joiner the
  // in-flight promise before its own timeoutMs is read, so every waiter shares
  // this exchange's timeout. A joiner with a longer budget can therefore be
  // rejected with the initiator's timeout (one retriable call), and one with a
  // shorter budget can wait past its own -- in practice callers only hold
  // materially different budgets when one sat in the TAILSCALE_MAX_CONCURRENT
  // queue.
  const exchangeTimeoutMs = Math.min(REQUEST_TIMEOUT_MS, Math.max(1, timeoutMs));

  oauthRefreshPromise = (async () => {
    try {
      const oauthScopes = getOAuthScopes();
      // The tailnet target rides as a query param, not a form field -- the body
      // is the standard client_credentials grant and Tailscale reads `tailnet`
      // off the URL.
      const oauthTailnet = getOAuthTailnet();
      const tokenUrl = oauthTailnet
        ? `${BASE_URL}/oauth/token?tailnet=${encodeURIComponent(oauthTailnet)}`
        : `${BASE_URL}/oauth/token`;
      // Every transport-level failure of the exchange -- the fetch itself and
      // the body read after it, which runs while AbortSignal.timeout below is
      // still armed -- is rethrown through this. Left alone such a rejection
      // reached the agent as a bare "fetch failed" / "The operation was aborted
      // due to timeout" -- no cause, and nothing saying it was the token
      // exchange rather than the API call the tool asked for. Still a throw,
      // like every other failure in this function (see the contract note in
      // apiRequest); only the message changes.
      //
      // The budget clause is conditional on the deadline having been
      // shortened: apiRequest is the only caller that passes less than
      // REQUEST_TIMEOUT_MS, and it does so from what is left of the budget.
      const exchangeFailure = (err: unknown, during = ""): Error => {
        const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        const budgetNote =
          timedOut && exchangeTimeoutMs < REQUEST_TIMEOUT_MS
            ? " -- the exchange was held to what was left of TAILSCALE_REQUEST_BUDGET_MS, and no API request was sent"
            : "";
        return new Error(
          `OAuth token exchange failed: ${describeTransportError(err, "POST", exchangeTimeoutMs)}${during}${budgetNote}`,
          { cause: err },
        );
      };

      // The shared exchange is NOT tied to any one caller's request signal: a
      // joiner would inherit the initiator's abort and fail as well (and the
      // whole session would lose the refresh). Each caller instead races this
      // promise against its own signal in raceWithRequestSignal, so only the
      // cancelled caller stops waiting; the exchange itself rides its timeout
      // (the initiator's budget-clamped deadline).
      let res: Response;
      try {
        res = await fetch(tokenUrl, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: "client_credentials",
            // Optional down-scoping: a space-delimited scope list per the
            // OAuth client docs ("requests to the OAuth token endpoint can
            // include scope and tags request parameters"). Absent, the token
            // carries the client's full grant, unchanged from before.
            ...(oauthScopes ? { scope: oauthScopes } : {}),
          }),
          signal: AbortSignal.timeout(exchangeTimeoutMs),
        });
      } catch (err) {
        // No Response at all: DNS failure, reset, or the timeout above.
        throw exchangeFailure(err);
      }

      // Read as text in both arms, so a body that stalls or resets mid-read is
      // told apart from a body that arrived but is not JSON.
      let body: string;
      try {
        body = await res.text();
      } catch (err) {
        throw exchangeFailure(err, ` while reading the HTTP ${res.status} response body`);
      }

      if (!res.ok) {
        // Friendlier guidance specific to the OAuth exchange path. The downstream
        // formatAuthError covers per-call 401s; this catches "wrong client id /
        // secret / scopes from the start" before any tool call runs.
        const guidance =
          res.status === 401 || res.status === 403
            ? " Verify TAILSCALE_OAUTH_CLIENT_ID and TAILSCALE_OAUTH_CLIENT_SECRET, and that the client has the scopes your tools need (https://console.tailscale.com/admin/settings/trust-credentials)." +
              (oauthTailnet
                ? ` Targeting tailnet "${oauthTailnet}" via TAILSCALE_OAUTH_TAILNET -- that requires an OAuth client from the CREATING tailnet with the 'all' scope.`
                : "")
            : "";
        // Capped like the non-JSON excerpt below: a proxy or gateway error page
        // can run to kilobytes, and the whole body has no place in a message
        // the agent reads.
        const excerpt = body.length > 200 ? `${body.slice(0, 200)}...` : body;
        throw new Error(`OAuth token exchange failed (${res.status}): ${excerpt}.${guidance}`);
      }

      // Validated, not cast. A missing access_token would otherwise be cached and sent
      // as `Bearer undefined`, and the resulting 401 blames the client credentials. A
      // missing or non-numeric expires_in (RFC 6749 makes it RECOMMENDED, not required)
      // would make expires_at NaN, so the cache never hits and every request re-mints.
      // A 2xx that is not JSON at all (a proxy or captive-portal HTML page) is named
      // as such rather than escaping as a bare SyntaxError; the excerpt is capped
      // because such pages run to kilobytes.
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch (err) {
        const excerpt = body.length > 200 ? `${body.slice(0, 200)}...` : body;
        throw new Error(
          `OAuth token exchange failed: the token endpoint returned a non-JSON body (HTTP ${res.status}): ${excerpt}`,
          { cause: err },
        );
      }
      // JSON null, an array or a bare scalar parses fine but has no fields; treat
      // it as the missing access_token it is rather than dereferencing null.
      const data = (parsed !== null && typeof parsed === "object" ? parsed : {}) as {
        access_token?: unknown;
        expires_in?: unknown;
      };
      if (typeof data.access_token !== "string" || data.access_token === "") {
        throw new Error("OAuth token exchange succeeded but the response carried no access_token.");
      }
      const expiresInSec =
        typeof data.expires_in === "number" && Number.isFinite(data.expires_in)
          ? data.expires_in
          : OAUTH_FALLBACK_EXPIRES_IN_SEC;
      oauthToken = {
        access_token: data.access_token,
        expires_at: Date.now() + expiresInSec * 1000,
      };
      return oauthToken.access_token;
    } finally {
      oauthRefreshPromise = null;
    }
  })();

  return raceWithRequestSignal(oauthRefreshPromise);
}

/**
 * Race a shared promise (the OAuth exchange) against the CALLER's own request
 * signal, so a cancelled caller stops waiting without killing the shared
 * exchange or affecting other joiners. A rejection from the underlying promise
 * propagates unchanged; an abort rejects with the same AbortError shape the
 * exchange's own timeout produces, which apiRequest maps to a cancelled
 * envelope / the caller's auth-failure path.
 */
function raceWithRequestSignal<T>(promise: Promise<T>): Promise<T> {
  const signal = currentRequestSignal();
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error(REQUEST_CANCELLED_ERROR));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason ?? new Error(REQUEST_CANCELLED_ERROR));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Drop the cached OAuth token after a request made WITH it came back 401.
 *
 * The cache is otherwise invalidated only by wall-clock expiry (the skew check
 * in getOAuthAccessToken), so a token revoked server-side -- or orphaned by an
 * OAuth client rotation -- left this process replaying a dead bearer token on
 * every subsequent call. A stdio MCP server lives for the whole session, so the
 * only recovery was for the operator to restart it.
 *
 * Two deliberate limits keep this from turning into a request amplifier:
 *
 *  - 401 only. A 403 is a SCOPE problem, and a freshly minted token carries the
 *    same scopes as the one just refused, so re-minting on 403 would burn an
 *    extra token exchange on every call and still never recover.
 *  - The header that produced the 401 must still match the cached token. Under
 *    concurrency a slow request can 401 with token N well after token N+1 was
 *    minted; without this check that straggler evicts a perfectly good token and
 *    forces another exchange. The comparison also makes the API-key path a
 *    no-op for free, since a Basic header can never match a Bearer one.
 *
 * Clearing the cache is the entire fix. The failed request is still returned to
 * the caller as a 401 -- retrying it here would double the request rate against
 * a tailnet that is already refusing us, to salvage only the narrow case where
 * the token died mid-flight.
 */
function invalidateOAuthTokenOnUnauthorized(authorizationHeader: string | undefined): void {
  if (!oauthToken) return;
  if (authorizationHeader !== `Bearer ${oauthToken.access_token}`) return;
  oauthToken = null;
}

async function getAuthHeader(timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<string> {
  const config = getAuthConfig();

  if (config.kind === "apiKey") {
    return `Basic ${Buffer.from(`${config.apiKey}:`).toString("base64")}`;
  }

  const token = await getOAuthAccessToken(config.clientId, config.clientSecret, timeoutMs);
  return `Bearer ${token}`;
}

/**
 * The tailnet name as the operator configured it -- the RAW (trimmed) value,
 * for display: surfaced verbatim in some tool responses (e.g. tailscale_status)
 * and in error text.
 *
 * NOT for URL interpolation. Every `/tailnet/{name}/...` path must use
 * `tailnetSegment()` instead: TAILSCALE_TAILNET is env, so a value carrying
 * "/", "..", "?" or "#" would retarget or truncate the request rather than be
 * sent as one segment. Encoding here would corrupt the human-readable display
 * value, which is why the two are separate functions.
 *
 * Trimmed like every other credential-adjacent env var (see env-flag.ts): a
 * cmd.exe `set TAILSCALE_TAILNET=T1234CNTRL && ...` stores a trailing space,
 * which became `%20` in every tailnet path and a 404 on every call. A
 * whitespace-only value falls back to "-" rather than sending a blank segment.
 */
export function getTailnet(): string {
  return process.env.TAILSCALE_TAILNET?.trim() || "-";
}

/**
 * The tailnet as ONE URL path segment, for `/tailnet/${tailnetSegment()}/...`.
 *
 * Separate from `getTailnet()` because the two callers want different things:
 * paths need the value confined to one segment, display needs the operator's
 * own spelling. Encoding is a no-op for the real values a tailnet holds
 * ("T1234CNTRL", an org slug, "-") and encPath's refusal of "", "." and ".."
 * cannot fire on them (getTailnet falls back to "-" for blank input) -- the
 * encode exists for the value that is neither, so it cannot leave its slot.
 */
export function tailnetSegment(): string {
  return encPath(getTailnet());
}

/**
 * The tailnet the configured credentials actually address: TAILSCALE_OAUTH_TAILNET
 * when OAuth is the auth in use and it names an API-only target (the tailnet the
 * minted token is scoped to), else getTailnet(). The precedence test is
 * getAuthConfig's own (`TAILSCALE_API_KEY !== undefined` means the API key wins
 * and TAILSCALE_OAUTH_TAILNET is never read), so a leftover OAuth target under
 * API-key auth cannot become anyone's default. Kept here so that rule has one home.
 */
export function getEffectiveTailnet(): string {
  const oauthTarget = isOAuthInUse() ? getOAuthTailnet() : undefined;
  return oauthTarget ?? getTailnet();
}

/**
 * True when OAuth is the auth in use: getAuthConfig lets an API key win whenever
 * TAILSCALE_API_KEY is set at all. Exported so callers that explain the
 * tailnet resolution (delete_tailnet's '-' refusal) test the same condition.
 */
export function isOAuthInUse(): boolean {
  return process.env.TAILSCALE_API_KEY === undefined;
}

export interface AuthSummary {
  mode: "apiKey" | "oauth" | "none";
  /** The scopes requested on the OAuth token exchange, when TAILSCALE_OAUTH_SCOPES is set. */
  oauthScopes?: string;
  /** Present only under OAuth when TAILSCALE_OAUTH_TAILNET targets an API-only tailnet. */
  oauthTailnet?: string;
}

/**
 * Which credential the server will use, by the same precedence as getAuthConfig
 * (an API key wins whenever TAILSCALE_API_KEY is set at all). Does not validate
 * the credential -- never throws -- so status can report it even when the key is
 * malformed; the first real call is what surfaces a bad value.
 */
export function getAuthSummary(): AuthSummary {
  if (process.env.TAILSCALE_API_KEY !== undefined) return { mode: "apiKey" };
  const hasOAuth =
    (process.env.TAILSCALE_OAUTH_CLIENT_ID ?? "").trim() !== "" ||
    (process.env.TAILSCALE_OAUTH_CLIENT_SECRET ?? "").trim() !== "";
  if (!hasOAuth) return { mode: "none" };
  const summary: AuthSummary = { mode: "oauth" };
  const scopes = getOAuthScopes();
  if (scopes) summary.oauthScopes = scopes;
  const oauthTailnet = getOAuthTailnet();
  if (oauthTailnet) summary.oauthTailnet = oauthTailnet;
  return summary;
}

/**
 * URL-encode a caller-supplied path segment so it cannot leave its slot.
 *
 * Encoding alone is not enough: encodeURIComponent returns "." and ".."
 * unchanged, and fetch's URL parser then collapses them, so
 * `/tailnet/-/keys/${encPath("..")}` was sent as `/tailnet/-/` -- a different
 * resource, reached from a tool whose guards were written for the keys path. An
 * empty segment is the same class of bug (`/keys/` is the collection, not a
 * key). None of the three can be a real identifier, so they are refused.
 *
 * Throws rather than returning an envelope because every caller interpolates
 * the result straight into a template literal. wrapToolHandler's catch renders
 * the message as the tool error. The message claims only that nothing was sent
 * for THIS identifier: a fan-out handler (tailscale_set_devices_authorized)
 * catches it per id and still sends the valid ones.
 */
export function encPath(segment: string): string {
  if (segment === "" || segment === "." || segment === "..") {
    throw new Error(
      `Invalid identifier ${JSON.stringify(segment)}: it cannot be used as a URL path segment (an empty value, "." and ".." would address a different resource). No request was sent for it.`,
    );
  }
  return encodeURIComponent(segment);
}

/**
 * Appended to every `deviceId` parameter description across devices.ts,
 * invites.ts and services.ts -- the three files whose deviceId values all flow
 * through `encPath` into the spec's shared `deviceId` path parameter.
 *
 * Lives here rather than in devices.ts so the three files share one string: 17
 * of the 18 inputs said "The device ID" and nothing else, which left the
 * identifier an agent copies up to whichever one it saw last. Per that shared
 * `deviceId` parameter, "Using the device's `nodeId` is preferred, but its
 * numeric `id` value can also be used" -- and Tailscale's Go client marks the
 * numeric form legacy. Both still work; the wording just stops steering agents
 * at the one upstream is moving away from.
 *
 * Terse on purpose: 18 inputs interpolate it, so every character is paid 18
 * times in every `tools/list`. Each clause is load-bearing -- which identifier
 * to prefer, the tool that hands it to you, that the numeric form still works,
 * and the one value callers actually confuse it with -- so the trimming came
 * out of the prose around them, not out of the facts.
 */
export const DEVICE_ID_HINT =
  "nodeId from tailscale_list_devices (e.g. nPM2KNuedB21DEVEL); numeric id ok; not the nodeKey.";

/**
 * Validate that all ACL tags use the required `tag:` prefix. Accepts undefined/empty
 * so callers with optional `tags` fields can invoke unconditionally.
 */
export function validateTags(tags: string[] | undefined): void {
  if (!tags || tags.length === 0) return;
  const invalid = tags.filter((t) => !t.startsWith("tag:"));
  if (invalid.length > 0) {
    throw new Error(`All tags must start with 'tag:' prefix. Invalid tags: ${invalid.join(", ")}`);
  }
}

/**
 * Sanitize a human-readable description for the Tailscale API.
 * Per the API spec: max 50 alphanumeric characters, hyphens and spaces allowed.
 * Common substitutions are applied before stripping (e.g. `/` and `_` become `-`).
 */
export function sanitizeDescription(value: string): string {
  return (
    value
      .replace(/[/_]/g, "-")
      .replace(/[^a-zA-Z0-9 -]/g, "")
      .replace(/ {2,}/g, " ")
      .trim()
      .slice(0, 50)
      // Trimmed again because the cut can land just after a space.
      .trimEnd()
  );
}

/**
 * Sanitize a caller-supplied description and validate that the result is usable.
 * Returns the sanitized string, or `undefined` when the caller passed empty or
 * whitespace-only input (those are treated as "no description" -- match the
 * historical comment in keys.ts and let callers omit the field).
 *
 * Throws when the input had visible content but every character was stripped
 * by the alphanumeric/space/hyphen rule (e.g. "!!!"). This used to fall through
 * to a misleading `No fields to update` error -- now the user gets a specific
 * message naming the offending input.
 */
export function validateAndSanitizeDescription(value: string): string | undefined {
  const sanitized = sanitizeDescription(value);
  if (sanitized.length > 0) return sanitized;
  if (value.trim().length === 0) return undefined;
  throw new Error(
    `description ${JSON.stringify(value)} contains no valid characters after sanitization. ` +
      "Allowed characters: alphanumeric, spaces, and hyphens (max 50 chars).",
  );
}

/**
 * The README heading of the per-group OAuth scope table, which the OAuth 403
 * hint quotes. release-metadata.test.ts fails when README.md has no heading by
 * this name, so the hint cannot be left pointing at a renamed section.
 */
export const OAUTH_SCOPE_TABLE_HEADING = "OAuth scopes by tool group";

function formatAuthError(status: 401 | 403, apiBody: string): string {
  // Derive the auth mode from the same source the request path uses
  // (getAuthConfig) so the wording can't drift from the actual selection. By
  // the time a 401/403 reaches here a request was already sent, so getAuthConfig
  // resolved cleanly; the catch only guards the unlikely case of env mutating
  // mid-process, in which case the API-key wording is the safer default.
  let usingOAuth = false;
  try {
    usingOAuth = getAuthConfig().kind === "oauth";
  } catch {
    usingOAuth = false;
  }

  const headline =
    status === 401
      ? "Authentication failed (HTTP 401)."
      : "Authorization failed (HTTP 403): the request was authenticated but not permitted for this resource.";

  const cause =
    status === 401
      ? usingOAuth
        ? "  - OAuth access token was revoked or expired, or the OAuth client credentials are invalid (the cached token was dropped; the next call mints a fresh one)"
        : "  - API key has expired or been revoked"
      : usingOAuth
        ? `  - OAuth client is missing a scope required for this endpoint (scopes per tool group: README, "${OAUTH_SCOPE_TABLE_HEADING}")`
        : "  - API key lacks the permission required for this endpoint";

  const lines = [headline, "", "Possible causes:", cause];

  if (status === 401 && process.platform === "win32" && !usingOAuth) {
    lines.push(
      // A key the server cannot see at all never reaches a 401 -- it fails
      // earlier with the no-credentials error. What does reach one on Windows is
      // a stale key the server DOES see: an old TAILSCALE_API_KEY at the Windows
      // user or system level (or in .mcp.json) shadowing the one just updated.
      "  - On Windows, a stale TAILSCALE_API_KEY set at the Windows user or system level may be overriding the one you updated",
      "",
      "Fix options:",
      '  1. Put the current key in your .mcp.json: "env": {"TAILSCALE_API_KEY": "tskey-api-..."}',
      "  2. Update or remove the old TAILSCALE_API_KEY under System Properties > Environment Variables (both user and system), then restart the MCP client",
    );
  }

  // OAuth clients live on the trust-credentials page, not the API-keys page,
  // for both statuses -- the same page the token-exchange failure points at.
  const link =
    status === 401
      ? usingOAuth
        ? "Check or recreate the OAuth client at: https://console.tailscale.com/admin/settings/trust-credentials"
        : "Generate a new key at: https://console.tailscale.com/admin/settings/keys"
      : usingOAuth
        ? "Adjust the credential's scopes at: https://console.tailscale.com/admin/settings/trust-credentials"
        : "Adjust the API key permissions at: https://console.tailscale.com/admin/settings/keys";
  lines.push("", link);

  if (apiBody) {
    lines.push("", `API response: ${apiBody}`);
  }

  return lines.join("\n");
}

/**
 * Budgets for a rendered `data` array. A policy with hundreds of failing tests
 * would otherwise bury the message it hangs under in a wall of text.
 *
 * Three numbers rather than one, because the spec types the array's items as a
 * bare `object` and each shape spends a different budget. A structured entry is
 * many short lines, so the line cap binds. An entry that falls to the JSON
 * fallback is ONE line of arbitrary length, which a line cap cannot trim at
 * all -- hence a per-entry character cap on that path, and a total character
 * cap so a hundred such lines cannot add up to a megabyte either.
 */
const ERROR_DATA_MAX_LINES = 100;
const ERROR_DATA_MAX_CHARS = 8000;
const ERROR_DATA_MAX_JSON_CHARS = 1000;

/**
 * Keys whose values are replaced with `[redacted]` in the JSON fallback below.
 * The fallback exists so nothing is dropped, which means it prints keys nobody
 * has documented -- into CI logs and agent transcripts. Matching on the key
 * name is coarse on purpose: over-redacting an unknown field costs nothing,
 * echoing a credential costs a rotation.
 */
const SENSITIVE_DATA_KEY = /secret|token|password|credential|key/i;

function redactSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_DATA_KEY.test(key) ? "[redacted]" : redactSensitive(inner);
  }
  return out;
}

/** An array of strings, or undefined when the value is any other shape. */
function asStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : undefined;
}

/**
 * The JSON fallback for one entry, as a single bounded line.
 *
 * Trimmed rather than dropped: the fallback exists so no diagnostic is
 * summarised away, and the start of a 200KB line still names the keys the
 * entry carried. The cut leaves the line unparseable, which costs nothing --
 * nothing downstream parses it, and a reader could not have read 200KB on one
 * line either. The character count is printed so the trim is visible rather
 * than silent.
 *
 * `?? String(value)`: JSON.stringify returns undefined for `undefined` (and
 * for a function), which would otherwise put the literal string "undefined"
 * into the render through the template below -- or, before this, push
 * `undefined` into a string[] and have join() render it as an empty line.
 */
function renderJsonEntry(value: unknown): string {
  const json = JSON.stringify(redactSensitive(value)) ?? String(value);
  if (json.length <= ERROR_DATA_MAX_JSON_CHARS) return json;
  return `${json.slice(0, ERROR_DATA_MAX_JSON_CHARS)}... (${json.length - ERROR_DATA_MAX_JSON_CHARS} more characters)`;
}

/**
 * Join per-entry blocks, stopping at an ENTRY boundary once either budget is
 * spent, and saying how many entries were left out.
 *
 * Entry-aware rather than line-aware. The previous form flattened every entry
 * into one list and cut at line 100, so a single entry carrying 300 errors was
 * truncated mid-list under its own `Errors found:` heading -- an operator read
 * the tail as "that is all of them for this user" -- and the "... and N more"
 * counted LINES while reading as entries. Both are fixed by cutting between
 * entries and naming the unit.
 *
 * One case still cuts inside an entry: a FIRST entry that alone exceeds the
 * budget. Dropping it whole would leave a tail and nothing else, so it is cut
 * at a line boundary and says so in its own words. That entry is allowed to
 * overrun the character budget as well -- the floor is "always render
 * something", and the line cap already bounds it.
 */
function joinErrorDataBlocks(blocks: string[][]): string {
  const out: string[] = [];
  let lines = 0;
  let chars = 0;
  let shown = 0;
  for (const block of blocks) {
    // +1 per line for the newline that joins it, so the cap measures the
    // rendered string rather than its content.
    const blockChars = block.reduce((n, line) => n + line.length + 1, 0);
    if (lines + block.length <= ERROR_DATA_MAX_LINES && chars + blockChars <= ERROR_DATA_MAX_CHARS) {
      out.push(...block);
      lines += block.length;
      chars += blockChars;
      shown++;
      continue;
    }
    if (shown === 0) {
      const kept = block.slice(0, ERROR_DATA_MAX_LINES);
      out.push(...kept);
      if (kept.length < block.length) out.push(`... and ${block.length - kept.length} more lines in this entry`);
      shown++;
    }
    break;
  }
  const dropped = blocks.length - shown;
  if (dropped > 0) out.push(`... and ${dropped} more ${dropped === 1 ? "entry" : "entries"}`);
  return out.join("\n");
}

/**
 * Render the `data` array Tailscale attaches to an ACL validation or test
 * failure, in the shape upstream's gitops-pusher prints: `For user <u>:`, then
 * `Errors found:` / `Warnings found:` with one `- ` line each. Returns "" for
 * anything that is not a non-empty array.
 *
 * The OpenAPI spec types the array's items as a bare `object`, so `user`,
 * `errors` and `warnings` are the documented keys rather than the only possible
 * ones. An entry whose keys were not all consumed by the structured render --
 * an unknown key, or a known key holding an unexpected type -- renders as its
 * JSON instead, so a diagnostic never gets summarised away. Values under
 * secret-shaped keys are redacted on that path.
 *
 * Each entry is rendered into its own block so the budgets below can cut
 * between entries rather than through one -- see joinErrorDataBlocks.
 */
export function formatApiErrorData(data: unknown): string {
  if (!Array.isArray(data) || data.length === 0) return "";

  const blocks: string[][] = [];
  for (const entry of data) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      blocks.push([renderJsonEntry(entry)]);
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const consumed = new Set<string>();
    const rendered: string[] = [];

    if (typeof obj.user === "string") {
      consumed.add("user");
      // Empty user => no heading, as gitops-pusher does; the errors still print.
      if (obj.user.length > 0) rendered.push(`For user ${obj.user}:`);
    }
    for (const [key, heading] of [
      ["errors", "Errors found:"],
      ["warnings", "Warnings found:"],
    ] as const) {
      const items = asStringArray(obj[key]);
      if (!items) continue;
      consumed.add(key);
      if (items.length > 0) rendered.push(heading, ...items.map((item) => `- ${item}`));
    }

    if (rendered.length > 0 && Object.keys(obj).every((key) => consumed.has(key))) blocks.push(rendered);
    else blocks.push([renderJsonEntry(obj)]);
  }

  return joinErrorDataBlocks(blocks);
}

/**
 * Extract a human-readable message from a JSON error body, falling back to the
 * raw text. Tailscale's v2 API returns shapes like `{"message": "..."}` for most
 * errors; surfacing the message verbatim is friendlier than dumping the JSON.
 * When the body also carries a `data` array -- which the ACL endpoints use to
 * say WHICH test failed and for which user -- the rendered array follows the
 * message on its own lines.
 *
 * Every other path is unchanged, and deliberately so: an empty body still
 * returns "", which is the value the `||` fallbacks downstream (server-wiring.ts,
 * tools/status.ts and several tool modules) rely on to fall through to
 * `HTTP <status>`. A body with a `data` array and no message is NOT given one here.
 *
 * (An earlier version of this comment said cli.ts calls this to normalize its
 * own 200-with-diagnostics validate body. It does not -- cli.ts has its own
 * parser, because validate's success contract is "empty or `{}`" rather than
 * "no message". The two share formatApiErrorData above, not this function.)
 */
export function extractErrorMessage(body: string): string {
  if (!body) return body;
  const trimmed = body.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return body;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const message =
        typeof obj.message === "string" && obj.message.length > 0
          ? obj.message
          : typeof obj.error === "string" && obj.error.length > 0
            ? obj.error
            : undefined;
      if (message !== undefined) {
        const details = formatApiErrorData(obj.data);
        return details ? `${message}\n${details}` : message;
      }
    }
  } catch {
    // Not valid JSON — fall through.
  }
  return body;
}

export interface ApiResponse<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  rawBody?: string;
  etag?: string;
}

export interface ApiRequestOptions {
  rawBody?: string;
  acceptRaw?: boolean;
  accept?: string;
  contentType?: string;
  ifMatch?: string;
}

/**
 * Optional in-flight concurrency cap. When TAILSCALE_MAX_CONCURRENT is set to a
 * positive integer, no more than that many apiRequest() calls run in parallel —
 * additional callers queue. Default is unlimited (no behavior change for users
 * who don't opt in). Useful for agents that fan out aggressively against a
 * tailnet with strict per-tenant rate limits.
 */
const slotLimiter = createSlotLimiter();

// Use Number() rather than Number.parseInt(): parseInt("3abc", 10) silently
// returns 3, which would let typos in TAILSCALE_MAX_CONCURRENT through as a
// partial parse. Number("3abc") is NaN, which fails the isInteger check.
//
// Read on each call (vs caching at module load) on purpose: test cases set
// TAILSCALE_MAX_CONCURRENT mid-suite to exercise the cap/uncap/parse-failure
// branches, and module-load caching would force every test to drive the env
// before the first import of api.ts — brittle and a worse DX than the
// negligible cost of a per-call env lookup. Real-world processes don't mutate
// env vars at runtime, so there's no production downside.
function getConcurrencyLimit(): number {
  const raw = process.env.TAILSCALE_MAX_CONCURRENT;
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * Total wall-clock budget for an apiRequest, including retries. Tunable via
 * TAILSCALE_REQUEST_BUDGET_MS for operators with tight latency requirements.
 * Bad/zero/negative values fall back to the default.
 *
 * Per-call read for the same reason as `getConcurrencyLimit` above: it keeps
 * the test suite ergonomic without changing observed behavior in production.
 */
function getRequestBudgetMs(): number {
  const raw = process.env.TAILSCALE_REQUEST_BUDGET_MS;
  if (!raw) return MAX_REQUEST_BUDGET_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : MAX_REQUEST_BUDGET_MS;
}

/**
 * Base delay for the exponential backoff between retries: attempt N sleeps
 * `base * 2**N` (capped at MAX_429_DELAY_MS, plus jitter). Tunable via
 * TAILSCALE_RETRY_BASE_DELAY_MS. Bad/zero/negative values fall back to the
 * default.
 *
 * Pairs with TAILSCALE_REQUEST_BUDGET_MS: lowering the budget alone doesn't buy
 * you more retries, it just makes the backoff exhaust it sooner and bail. An
 * operator who wants "retry hard but fail fast" has to shrink the backoff too,
 * and previously couldn't. Same per-call read rationale as `getConcurrencyLimit`.
 *
 * It also makes the retry loop testable without real multi-second sleeps -- at
 * the default base, exercising all MAX_429_RETRIES attempts costs ~7s of
 * wall-clock, which is most of the test suite's runtime for one assertion.
 */
function getRetryBaseDelayMs(): number {
  const raw = process.env.TAILSCALE_RETRY_BASE_DELAY_MS;
  if (!raw) return DEFAULT_429_DELAY_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_429_DELAY_MS;
}

type ConcurrencyGateOptions<T> = {
  maxWaitMs: number;
  requestSignal: AbortSignal | undefined;
  onQueueTimeout: (queuedForMs: number) => T;
  onCancelled: () => T;
};

async function withConcurrencyLimit<T>(
  options: ConcurrencyGateOptions<T>,
  fn: (queuedForMs: number) => Promise<T>,
): Promise<T> {
  const { maxWaitMs, requestSignal, onQueueTimeout, onCancelled } = options;
  const limit = getConcurrencyLimit();
  if (limit === 0) return fn(0);
  // The wait is bounded by `maxWaitMs` (what is left of the request budget) and
  // ends early when the client cancels. On timeout the waiter removes itself
  // from the queue and never held a slot; on abort the same, and "cancelled"
  // is reported rather than a queue-budget message.
  const { granted: gotSlot, waitedMs: queuedForMs } = await slotLimiter.acquireResult(limit, maxWaitMs, requestSignal);
  if (!gotSlot) {
    if (cancelled(requestSignal)) return onCancelled();
    return onQueueTimeout(queuedForMs);
  }
  // A signal that aborted in the same tick as the grant: the slot was handed
  // over, so give it back before answering.
  if (cancelled(requestSignal)) {
    slotLimiter.release();
    return onCancelled();
  }
  // `queuedForMs` rides into `fn` so a budget bail can name the queue as the
  // cause, and is 0 when no queueing happened (see SlotLimiter.acquireResult).
  try {
    return await fn(queuedForMs);
  } finally {
    slotLimiter.release();
  }
}

/**
 * Reset internal concurrency state. Test-only. The semaphore counters are
 * module-level closures, so a test that injects a slow fetch and never resolves
 * it would otherwise leak in-flight count and queue entries into the next test.
 *
 * @internal
 */
export function __resetConcurrencyStateForTests(): void {
  slotLimiter.reset();
}

/**
 * Strip any query parameter that looks like a secret before a URL reaches the
 * stderr debug log. No credential travels in a query string today, but the log
 * is a durable record (bug reports paste it) and the guard costs one regex.
 */
function redactUrlForLog(url: string): string {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (/token|secret|key|auth|code|password|signature/i.test(key)) u.searchParams.set(key, "REDACTED");
    }
    return u.toString();
  } catch {
    return url;
  }
}

function debugLog(...parts: unknown[]): void {
  if (envFlagOn(process.env.TAILSCALE_DEBUG)) {
    console.error("[tailscale-mcp]", ...parts);
  }
}

/**
 * Compute milliseconds to wait before retrying a 429. Honors a `Retry-After`
 * header in either the seconds-integer form or the HTTP-date form. Falls back
 * to exponential backoff capped at MAX_429_DELAY_MS.
 */
function compute429DelayMs(retryAfter: string | null, attempt: number): number {
  if (retryAfter) {
    const asInt = Number.parseInt(retryAfter, 10);
    if (Number.isFinite(asInt) && asInt >= 0) {
      // `>= 0`, not `> 0`: zero is a legal delay-seconds value (RFC 7231) and
      // reads as "retry now", so honor it literally -- no floor. Deliberately
      // NOT symmetric with the date branch below, which refuses a non-positive
      // delta: an explicit numeric 0 is an instruction from the server, while a
      // past or equal date is clock skew -- a broken input, not an instruction.
      // See that branch's comment for the skew reasoning; both arms are pinned
      // by tests, so "fixing" the asymmetry has to redden one.
      return Math.min(asInt * 1000, MAX_429_DELAY_MS);
    }
    const asDate = Date.parse(retryAfter);
    if (Number.isFinite(asDate)) {
      const delta = asDate - Date.now();
      // Only honor a Retry-After date that is still in the future. A past or
      // clock-skewed date yields delta <= 0; returning 0 here would retry
      // immediately against a server that just said 429 (and under skew all
      // attempts could fire back-to-back, defeating the backoff). Fall through
      // to the exponential-backoff floor below instead.
      if (delta > 0) return Math.min(delta, MAX_429_DELAY_MS);
    }
  }
  // Exponential backoff with light jitter so simultaneous retries don't lockstep.
  // Jitter is clamped to the base as well as to MAX_429_JITTER_MS: at the default
  // base (1000ms) that clamp is inert, but with a small configured base a flat
  // 250ms would dominate the delay it is supposed to only perturb.
  const base = Math.min(getRetryBaseDelayMs() * 2 ** attempt, MAX_429_DELAY_MS);
  return base + Math.floor(Math.random() * Math.min(MAX_429_JITTER_MS, base));
}

/**
 * Test-only accessor for `compute429DelayMs`.
 *
 * The MAX_429_DELAY_MS cap is not observable through apiRequest without a real
 * 30s sleep: a Retry-After above the cap only changes the outcome when the
 * request budget exceeds 30s, and at that point the retry actually waits the
 * capped 30s. Below that budget, capped and uncapped both bail identically, so
 * a black-box test cannot tell the cap from its absence. Exposing the pure
 * function lets the cap, the negative/past-date arms, and the jitter bounds be
 * asserted in microseconds.
 *
 * @internal Not part of the public API. Do not rely on this from production code.
 */
export function __computeRetryDelayMsForTests(retryAfter: string | null, attempt: number): number {
  return compute429DelayMs(retryAfter, attempt);
}

/**
 * Backoff sleep that ends early when `signal` aborts. Resolves (never rejects)
 * either way; the caller's next loop-top cancellation check decides the
 * outcome, so the retry loop keeps one return path for a cancelled call.
 */
function sleepWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function requestCancelledResponse<T>(): ApiResponse<T> {
  return { ok: false, status: 0, error: REQUEST_CANCELLED_ERROR };
}

async function executeFetch(
  method: string,
  url: string,
  headers: Record<string, string>,
  body: string | undefined,
  timeoutMs: number,
  requestSignal?: AbortSignal,
) {
  return fetch(url, {
    method,
    headers,
    body,
    // Combined so an aborted client cancels the in-flight fetch, while the
    // per-attempt timeout keeps bounding a call nobody cancelled.
    signal: requestSignal
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), requestSignal])
      : AbortSignal.timeout(timeoutMs),
  });
}

/**
 * The undici timer that fired, as a phrase, or null when `err` is not one.
 *
 * Node's fetch and oam's (since 0.18.0) enforce their own connect, headers and
 * body timeouts independently of the AbortSignal above, and report them as a
 * plain rejection whose `cause.code` names the phase: UND_ERR_CONNECT_TIMEOUT
 * (10 s to establish the connection), UND_ERR_HEADERS_TIMEOUT and
 * UND_ERR_BODY_TIMEOUT. The code is the stable part; the messages differ
 * between runtimes, so they are not matched on.
 */
const UNDICI_TIMEOUT_PHASES: Record<string, string> = {
  UND_ERR_CONNECT_TIMEOUT: "while connecting",
  UND_ERR_HEADERS_TIMEOUT: "waiting for the response headers",
  UND_ERR_BODY_TIMEOUT: "reading the response body",
};

function undiciTimeoutPhase(err: unknown): string | null {
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" ? (UNDICI_TIMEOUT_PHASES[code] ?? null) : null;
}

/**
 * Render a fetch / response-body failure as a stable, operator-friendly string.
 * Used wherever a transport-level error needs to land in the `error` slot of
 * an ApiResponse envelope instead of being thrown out of apiRequest (which
 * would surface to the agent as the raw "fetch failed" / "Unexpected end of
 * JSON input" string via wrapToolHandler's generic catch).
 *
 * AbortSignal.timeout(ms) rejects with DOMException name="TimeoutError" on
 * modern Node; older runtimes / some undici versions surface "AbortError".
 * Treat both as a timeout so the message is accurate either way.
 *
 * undici wraps the underlying SystemError on `cause`; we surface both layers
 * so an operator sees "fetch failed (getaddrinfo ENOTFOUND ...)" rather than
 * the opaque outer message.
 *
 * undici's OWN timeouts are a third shape: neither a TimeoutError nor an
 * AbortError, but `TypeError: fetch failed` (or `terminated`, for a body read)
 * whose cause carries a code -- see undiciTimeoutPhase. They are named as
 * timeouts too, with the phase that stalled, rather than as a generic failure.
 */
function describeTransportError(err: unknown, method: string, attemptTimeoutMs: number): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return `${method} request timed out after ${attemptTimeoutMs}ms`;
    }
    const phase = undiciTimeoutPhase(err);
    if (phase) return `${method} request timed out ${phase}`;
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      return `${method} request failed: ${err.message} (${cause.message})`;
    }
    return `${method} request failed: ${err.message}`;
  }
  return `${method} request failed: ${String(err)}`;
}

/**
 * Message for the top-of-loop bail when the total request budget is gone.
 *
 * The queue clause exists because `startedAt` is stamped BEFORE
 * withConcurrencyLimit, so time spent waiting for a TAILSCALE_MAX_CONCURRENT
 * slot is billed to the budget. That accounting is deliberate -- the caller
 * really did wait that long -- but the message read like a plain timeout, so an
 * operator whose own concurrency cap was starving the queue went looking for a
 * network fault that was never there. Naming the queue is the fix; the
 * accounting stays as it was.
 */
function describeBudgetExhaustion(
  budgetMs: number,
  queuedForMs: number,
  lastTransportError?: string,
  lastRetriedStatus?: number,
): string {
  // Reachable only when the most recent attempt was a transport failure that
  // passed the catch arm's headroom guard and the backoff timer then fired
  // late enough to overrun the budget (a busy event loop), since apiRequest
  // clears lastTransportError on every Response.
  if (lastTransportError) {
    return `${lastTransportError}; request budget of ${budgetMs}ms exhausted before next attempt could begin.`;
  }
  // A status means an attempt already went out and drew it, so the queue
  // wording below ("no request was ever sent") would be false -- and it would
  // drop the status that was retried past. Reachable because the body drain and
  // the backoff sleep run after the retry's headroom check.
  if (lastRetriedStatus !== undefined) {
    return `Request budget of ${budgetMs}ms exhausted before the next attempt could begin; the previous attempt returned HTTP ${lastRetriedStatus}.`;
  }
  if (queuedForMs > 0) {
    return (
      `Request budget of ${budgetMs}ms exhausted before attempt could begin: ${queuedForMs}ms of it was spent ` +
      "waiting for a free slot under TAILSCALE_MAX_CONCURRENT, so no request was ever sent. Raise " +
      "TAILSCALE_MAX_CONCURRENT or TAILSCALE_REQUEST_BUDGET_MS -- this is queueing, not a network fault."
    );
  }
  return `Request budget of ${budgetMs}ms exhausted before attempt could begin.`;
}

/**
 * One-line diagnosis for a 404: name the tailnet the request was addressed to,
 * and say that Tailscale also answers 404 when the credential cannot see the
 * resource. Without it "not found" leaves the caller guessing between a wrong id
 * and a wrong TAILSCALE_TAILNET / scope.
 */
function annotateNotFound(error: string, status: number, path: string): string {
  if (status !== 404) return error;
  const effective = getEffectiveTailnet();
  const credential = effective === "-" || effective === "" ? "the credential's own tailnet" : `tailnet "${effective}"`;
  const base = error || `HTTP 404`;
  return `${base} (404 in ${credential}: the id does not exist there, or the credential cannot see it -- check the id and TAILSCALE_TAILNET; ${path})`;
}

/**
 * Annotate the final error of a DELETE that retried past an ambiguous attempt
 * and then saw a 404.
 *
 * Retrying a DELETE is the one case where the retry itself can manufacture a
 * misleading answer: the attempt that drew the 502/503/504 may have reached the
 * server and deleted the resource, in which case a 404 on the retry is what
 * SUCCESS looks like. Handing an agent a bare "not found" sends it looking for
 * an id it has already removed, or retrying the delete forever. Saying what
 * preceded the 404 lets the caller decide.
 *
 * A retried transport failure is the same hazard and, if anything, the worse
 * half of it. A gateway at least answered, so the 502/503/504 is evidence the
 * request reached something; a reset socket or a client-side timeout leaves no
 * evidence either way about whether the server ran the delete before the
 * response went missing. It carried no annotation at all until now, so the
 * shape with LESS to go on was the one reported as a flat "not found".
 *
 * Both can precede the same 404 -- a 504, a retry, then a timeout -- so the
 * causes are collected rather than ranked, and the sentence names every one.
 *
 * `error || HTTP <status>` rather than a bare append: a bodiless 404 yields ""
 * from extractErrorMessage, and the `||` fallbacks downstream would see
 * a truthy annotation with no status in it.
 *
 * Status gate: 404 is the response-status arm's ambiguity -- the retry answered
 * "not found" where the earlier attempt may have already deleted. The transport
 * bails have no Response at all and pass 0; anything non-404 therefore still
 * annotates a retried DELETE. What does NOT annotate: non-DELETE methods (the
 * method gate below) and DELETEs whose prior-attempt trackers are both unset --
 * no earlier attempt, nothing ambiguous, message returned byte-identical.
 */
function annotateAmbiguousDelete(
  error: string,
  status: number,
  method: string,
  priorGatewayStatus: number | undefined,
  priorTransportError: string | undefined,
  gatewayStatusNamed = false,
): string {
  if (status !== 404 && status !== 0) return error;
  if (method.toUpperCase() !== "DELETE") return error;
  if (priorGatewayStatus === undefined && priorTransportError === undefined) return error;
  const causes: string[] = [];
  // `gatewayStatusNamed`: the error already says "the previous attempt returned
  // HTTP <that status>" (a budget bail after the retry decision), so repeating
  // it as a cause would read twice. The ambiguity verdict still applies.
  if (priorGatewayStatus !== undefined && !gatewayStatusNamed) causes.push(`returned HTTP ${priorGatewayStatus}`);
  if (priorTransportError !== undefined) causes.push(`never returned a response (${priorTransportError})`);
  const base = error || `HTTP ${status}`;
  if (causes.length === 0) return `${base} (the delete may already have succeeded)`;
  const subject = causes.length > 1 ? "earlier attempts" : "an earlier attempt";
  return `${base} (${subject} ${causes.join(" and ")}; the delete may already have succeeded)`;
}

/**
 * Status-0 arm of the annotation: the transport-failure and budget-bail returns
 * above have no Response and no numeric status, so they route through here.
 * Passing 0 straight into annotateAmbiguousDelete would print "HTTP 0" via its
 * `error || HTTP ${status}` floor -- but only for a DELETE with no prior
 * attempt, where the whole point is that NOTHING is appended and the message
 * stays byte-identical. So this wrapper asserts the annotation preconditions
 * itself (method + at least one prior attempt) and falls through to the raw
 * error without invoking the status-based function at all.
 *
 * Both trackers count as a prior attempt: a gateway 5xx that was retried past
 * and then a final transport failure is exactly as ambiguous as a retried
 * transport error -- the 504 attempt may have run the delete before the chain
 * died on the wire. And a bare priorGatewayStatus with NO final transport
 * failure ends on the Response path instead, which handles it via the 404
 * status gate as before.
 */
function annotateTransportFailure(
  error: string,
  method: string,
  priorGatewayStatus: number | undefined,
  priorTransportError: string | undefined,
  gatewayStatusNamed = false,
): string {
  if (method.toUpperCase() !== "DELETE") return error;
  if (priorGatewayStatus === undefined && priorTransportError === undefined) return error;
  return annotateAmbiguousDelete(error, 0, method, priorGatewayStatus, priorTransportError, gatewayStatusNamed);
}

export async function apiRequest<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  options?: ApiRequestOptions,
): Promise<ApiResponse<T>> {
  // Build the request shape up front (cheap, sync). Auth resolution is
  // deferred to inside the concurrency wrapper below so an OAuth token
  // refresh consumes a slot rather than racing against in-flight apiRequest
  // fetches under TAILSCALE_MAX_CONCURRENT.
  const headers: Record<string, string> = {};

  if (options?.accept) {
    headers.Accept = options.accept;
  }

  if (options?.ifMatch) {
    headers["If-Match"] = options.ifMatch;
  }

  let fetchBody: string | undefined;

  if (options?.rawBody !== undefined) {
    headers["Content-Type"] = options.contentType || "application/json";
    fetchBody = options.rawBody;
  } else if (body !== undefined) {
    // Honor an explicit contentType here too. Previously only the rawBody
    // branch read it, so `apiPost(path, body, { contentType: "..." })` silently
    // sent application/json and dropped the caller's choice on the floor. No
    // caller passes that combination today -- every contentType call site pairs
    // it with rawBody -- so this changes no live behavior, it just removes a
    // footgun where the option is accepted and ignored.
    headers["Content-Type"] = options?.contentType || "application/json";
    fetchBody = JSON.stringify(body);
  }

  // Strict prefix check: `startsWith("http")` would mis-classify a typoed
  // path like "httpapi.tailscale.com/..." as absolute and skip the base-URL
  // prepend, sending the request to a nonsense URL. All real absolute URLs
  // a caller would pass start with "http://" or "https://", so reject the
  // ambiguous middle ground.
  const isAbsolute = path.startsWith("http://") || path.startsWith("https://");
  // Defense-in-depth allowlist: if a caller passes an absolute URL, it MUST
  // be on api.tailscale.com. No production caller does today (every tool
  // module builds paths from `/tailnet/...` / `/device/...` templates), but
  // a future caller that forwards user input as `path` would otherwise emit
  // the Authorization header to an attacker-controlled host -- SSRF +
  // credential exfiltration in one step. Restricting to the Tailscale API
  // origin keeps the absolute-URL branch for such a future caller while
  // sealing the exfiltration shape; today only tests exercise it. The origin
  // is spelled out rather than derived from BASE_URL on purpose, so the
  // allowlist cannot widen by accident if BASE_URL is ever made configurable.
  if (isAbsolute && !path.startsWith("https://api.tailscale.com/")) {
    return {
      ok: false,
      status: 0,
      error: `Absolute URL ${JSON.stringify(path)} is not on api.tailscale.com -- refusing to send an authenticated request elsewhere.`,
    };
  }
  const url = isAbsolute ? path : `${BASE_URL}${path}`;

  // A call the client already cancelled has no reason to queue or send
  // anything: answer at once with the cancelled envelope.
  const requestSignal = currentRequestSignal();
  if (cancelled(requestSignal)) return requestCancelledResponse<T>();

  const startedAt = Date.now();
  debugLog(`${method} ${redactUrlForLog(url)}`);

  const isRetryable = RETRYABLE_METHODS.has(method.toUpperCase());
  const requestBudgetMs = getRequestBudgetMs();

  // Budget ran out while still queued: nothing was sent, so this is the queue
  // wording of the same top-of-loop message, delivered at the deadline instead
  // of whenever a slot happened to free.
  const onQueueTimeout = (queuedForMs: number): ApiResponse<T> => ({
    ok: false,
    status: 0,
    error: describeBudgetExhaustion(requestBudgetMs, queuedForMs),
  });
  const maxQueueWaitMs = requestBudgetMs - (Date.now() - startedAt);

  // Concurrency wrapper options: the queue wait, the cancel signal, the
  // timeout wording, and the cancelled envelope returned on abort.
  const gateOptions = {
    maxWaitMs: maxQueueWaitMs,
    requestSignal,
    onQueueTimeout,
    onCancelled: (): ApiResponse<T> => requestCancelledResponse<T>(),
  };
  return withConcurrencyLimit(gateOptions, async (queuedForMs) => {
    // A cancel that landed while queueing, or right after the slot was granted,
    // must not start an OAuth exchange or a fetch. The slot is released by the
    // wrapper's finally.
    if (cancelled(requestSignal)) return requestCancelledResponse<T>();
    // Resolve auth inside the slot. An OAuth refresh that fires here counts
    // against TAILSCALE_MAX_CONCURRENT (otherwise it could race a concurrent
    // apiRequest fetch and bypass the cap). The refresh is dedup'd in
    // getOAuthAccessToken so multiple waiters share the same exchange.
    //
    // The exchange is bounded by what's left of the budget, not by the bare
    // 30s REQUEST_TIMEOUT_MS: startedAt is stamped before this callback ran, so
    // queueing time has already been billed, and an uncapped 30s exchange could
    // spend the whole budget before the first attempt's check below -- which
    // then reported a bare "exhausted before attempt could begin" naming
    // neither the exchange nor the time it had already burned. With the clamp
    // an exchange that outlasts the budget is aborted instead, and
    // getOAuthAccessToken throws "OAuth token exchange failed: POST request
    // timed out after <n>ms ..." naming both -- whether the deadline lands on
    // the fetch or on the response-body read that follows it. Auth timeout is
    // clamped rather than checked first: an already-cached token (the common
    // case) costs nothing, so bailing on a 0ms remaining budget would reject
    // calls that never needed the budget at all.
    //
    // requestBudgetMs here, not budgetMs: that's the ceiling this call starts
    // with (the gateway tightening below is only reachable after an attempt,
    // which cannot happen before auth resolves).
    const authTimeoutMs = Math.min(REQUEST_TIMEOUT_MS, requestBudgetMs - (Date.now() - startedAt));
    try {
      headers.Authorization = await getAuthHeader(authTimeoutMs);
    } catch (err) {
      // The caller's own signal aborted while waiting on the (shared) OAuth
      // exchange: answer the cancelled envelope rather than throwing. Other
      // joiners keep their share of the exchange.
      if (cancelled(requestSignal)) return requestCancelledResponse<T>();
      throw err;
    }

    let res: Response | undefined;
    // Tracks the most recent transport-level failure so the "budget exhausted"
    // bail can surface what was failing (timeout? DNS? reset?) instead of a
    // generic "exhausted before attempt could begin" message.
    let lastTransportError: string | undefined;
    // The gateway 5xx an earlier attempt of THIS call drew, kept so a DELETE
    // that ends on a 404 can say the delete may already have landed. Set only
    // when we actually retried past that status, not merely on seeing it.
    let priorGatewayStatus: number | undefined;
    // Same purpose for the transport path: the description of a failure THIS
    // call retried past. Distinct from lastTransportError above, which records
    // every transport failure including the final one -- this is set only when
    // another attempt followed, which is the condition that makes a later 404
    // ambiguous rather than final.
    let priorTransportError: string | undefined;
    // Set once this call retries past a 429. A later attempt that fails at the
    // transport level -- typically because the Retry-After sleep left it only a
    // sliver of the budget -- would otherwise report a bare "timed out", dropping
    // the rate limit that actually explains the failure.
    let priorRateLimited = false;
    const withRateLimitNote = (error: string): string =>
      priorRateLimited ? `${error} (an earlier attempt was rate-limited: HTTP 429)` : error;
    // How many attempts this call actually sent. Used to word an exhausted 429:
    // the bare API body ("rate limited") never says the client retried, how
    // long it waited in total, or that the rate limit is what it is looking at.
    let attemptsMade = 0;
    // The ceiling this call is measured against. It starts at the operator's
    // budget and tightens to the gateway share for good once this call decides
    // to retry past a 502/503/504 -- from that point the whole chain, including
    // a later attempt that ends in a transport timeout, is bounded by it. A
    // call that never sees a gateway 5xx keeps the full budget.
    let budgetMs = requestBudgetMs;
    for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
      attemptsMade++;
      // Top-of-loop cancellation check: covers a client abort that landed
      // while queued, during auth, or during an abortable backoff sleep -- the
      // sleep resolves early and this is the single return path for it.
      if (cancelled(requestSignal)) return requestCancelledResponse<T>();
      // Cap each attempt's fetch timeout to whatever's left of the total
      // budget. Default budget (90s) comfortably exceeds REQUEST_TIMEOUT_MS
      // (30s) so this is a no-op for typical users. Tight budgets (e.g.
      // TAILSCALE_REQUEST_BUDGET_MS=5000) used to be silently extended to 30s
      // on the first attempt; now they're honored.
      const remaining = budgetMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        // `res` is set only once an earlier attempt of this call got a
        // Response it retried past, so it doubles as "a request was sent".
        // describeBudgetExhaustion names that status only when no later
        // transport failure superseded it (lastTransportError is cleared on
        // every Response); the notes appended below skip whatever it already
        // named, so a 429 or 504 is not reported twice in one sentence.
        const namedStatus = lastTransportError === undefined ? res?.status : undefined;
        const bailError = annotateTransportFailure(
          describeBudgetExhaustion(budgetMs, queuedForMs, lastTransportError, res?.status),
          method,
          priorGatewayStatus,
          priorTransportError,
          namedStatus !== undefined && namedStatus === priorGatewayStatus,
        );
        return {
          ok: false,
          status: 0,
          error: namedStatus === 429 ? bailError : withRateLimitNote(bailError),
        };
      }
      const attemptTimeoutMs = Math.min(REQUEST_TIMEOUT_MS, remaining);

      // Stamped per attempt so the gateway-5xx bail below can charge the retry
      // with what the attempt that just failed actually cost.
      const attemptStartedAt = Date.now();
      let attemptRes: Response | undefined;
      try {
        attemptRes = await executeFetch(method, url, headers, fetchBody, attemptTimeoutMs, requestSignal);
      } catch (err) {
        // A client abort cancels the in-flight fetch too, so it arrives here as
        // the same AbortError a per-attempt timeout produces. Tell them apart
        // before describeTransportError would word it "timed out".
        if (cancelled(requestSignal)) return requestCancelledResponse<T>();
        // Transport-level failure (network error, AbortSignal.timeout, undici
        // socket reset). No Response was produced -- there is no status to
        // map and no body to read. Pre-fix this rejection escaped apiRequest
        // and was caught by wrapToolHandler's generic envelope, surfacing as
        // a raw "Error: fetch failed" / "This operation was aborted" string.
        // Now we return the structured envelope ourselves AND, for idempotent
        // methods (same RETRYABLE_METHODS set the 429 path uses), retry once
        // per remaining attempt with the same exponential backoff -- network
        // blips are exactly what the retry budget exists for.
        const desc = describeTransportError(err, method, attemptTimeoutMs);
        lastTransportError = desc;
        if (!isRetryable || attempt === MAX_429_RETRIES) {
          return {
            ok: false,
            status: 0,
            error: withRateLimitNote(annotateTransportFailure(desc, method, priorGatewayStatus, priorTransportError)),
          };
        }
        const delay = compute429DelayMs(null, attempt);
        const elapsed = Date.now() - startedAt;
        if (budgetMs - elapsed - delay <= 0) {
          return {
            ok: false,
            status: 0,
            error: withRateLimitNote(
              annotateTransportFailure(
                `${desc}; request budget exhausted before retry.`,
                method,
                priorGatewayStatus,
                priorTransportError,
              ),
            ),
          };
        }
        debugLog(
          `  -> transport error (attempt ${attempt + 1}/${MAX_429_RETRIES + 1}): ${desc}, retrying in ${delay}ms`,
        );
        // Recorded here, past every bail above, so it means "we retried past
        // this" rather than "we saw this". A failure that ends the call is the
        // call's own error and needs no annotation on a later status.
        priorTransportError = desc;
        await sleepWithSignal(delay, requestSignal);
        continue;
      }

      res = attemptRes;
      // This attempt got a Response, so an earlier attempt's transport failure
      // no longer describes the most recent attempt; drop it so a budget bail
      // below reports this status instead.
      lastTransportError = undefined;
      if (!RETRYABLE_STATUSES.has(res.status) || attempt === MAX_429_RETRIES || !isRetryable) break;
      // Retry-After is legal on a 503 as well as a 429, and the backoff,
      // jitter and caps are the same for both, so the 429 helper is reused
      // verbatim.
      const delay = compute429DelayMs(res.headers.get("retry-after"), attempt);
      // On 429, bail when the backoff sleep alone would exhaust the budget,
      // leaving no positive wall-clock for the retry. The previous form added a
      // flat REQUEST_TIMEOUT_MS to the predicted cost, which spuriously bailed
      // on operator-set budgets in the REQUEST_TIMEOUT_MS .. REQUEST_TIMEOUT_MS
      // + max-delay range (e.g. a 35s budget with a 30s Retry-After never
      // retried). The next iteration's `attemptTimeoutMs` clamp will still cap
      // the actual fetch timeout to whatever's left of the budget; this check
      // only gates whether there's any positive headroom left to bother trying.
      //
      // A gateway 5xx also charges the duration of the attempt that just
      // failed. A 429 comes back immediately -- the limiter answers before
      // doing any work -- but a 504 arrives only after the gateway has waited
      // out the slow request behind it, so the next attempt most likely costs
      // the same again. Betting the remaining budget on a retry that cannot
      // land in time hands the client silence where it could have had the 504.
      //
      // And it is measured against the tighter ceiling, computed BEFORE the
      // decision rather than after it, so no attempt is started that the
      // ceiling would not have room for. Four 15s gateway timeouts inside the
      // 90s budget is ~67s of silence against a client that gives up at 60;
      // the same chain now surfaces the 504 at ~31s. The 429 arm is untouched.
      // Off requestBudgetMs, not budgetMs: taking the fraction of an already
      // tightened ceiling would shrink it again on every gateway status in the
      // same chain, so the second 504 would be held to a quarter of the budget
      // for no stated reason. `min` keeps an operator's tighter budget winning.
      const gatewayCeilingMs = Math.min(budgetMs, Math.floor(requestBudgetMs * GATEWAY_5XX_BUDGET_FRACTION));
      const retryCeilingMs = res.status === 429 ? budgetMs : gatewayCeilingMs;
      const elapsed = Date.now() - startedAt;
      const predictedCostMs = res.status === 429 ? delay : delay + (Date.now() - attemptStartedAt);
      const nextAttemptBudgetMs = retryCeilingMs - elapsed - predictedCostMs;
      if (nextAttemptBudgetMs <= 0) {
        debugLog(
          `  -> ${res.status} (attempt ${attempt + 1}), giving up: budget exhausted (${elapsed}ms + ${predictedCostMs}ms of ${retryCeilingMs}ms)`,
        );
        break;
      }
      debugLog(`  -> ${res.status} (attempt ${attempt + 1}/${MAX_429_RETRIES + 1}), retrying in ${delay}ms`);
      if (res.status === 429) {
        priorRateLimited = true;
      } else {
        priorGatewayStatus = res.status;
        budgetMs = retryCeilingMs;
      }
      // Drain the body so the connection can be reused.
      await res.text().catch(() => undefined);
      await sleepWithSignal(delay, requestSignal);
    }
    // res is always defined here: the loop only exits via break (which sets
    // res from the most recent attemptRes) or via early return inside the
    // transport-error catch (which never falls through to this point).
    const response = res as Response;

    const etag = response.headers.get("etag") || undefined;
    const elapsed = Date.now() - startedAt;
    debugLog(`  <- ${response.status} (${elapsed}ms)`);

    // Ahead of the body-read branches on purpose: both the acceptRaw and the
    // JSON path return a 401 through formatAuthError, and a body-stream failure
    // would otherwise skip the invalidation entirely.
    if (response.status === 401) {
      invalidateOAuthTokenOnUnauthorized(headers.Authorization);
    }

    // Single outer catch covers the three remaining throw surfaces:
    //   - `response.text()` on the acceptRaw branches (rare: body-stream
    //     reset after headers were received)
    //   - `response.text()` on the non-acceptRaw error path
    //   - `JSON.parse` on a 2xx with an unparseable body (server bug
    //     or proxy injecting non-JSON)
    // All three previously rejected out of apiRequest; now they convert to
    // the envelope so wrapToolHandler renders a friendly message.
    //
    // Scope of that guarantee: every failure that happens AFTER a request is
    // dispatched lands in the envelope. Auth RESOLUTION is the deliberate
    // exception -- the `await getAuthHeader()` that opens this concurrency-slot
    // callback still throws (missing or empty credentials, or a failed OAuth
    // token exchange), and callers rely on that: the credential messages carry
    // the setup guidance (Windows env-var hint, OAuth scope link) and are
    // surfaced by wrapToolHandler's generic catch. A token exchange that failed
    // in transport (DNS, reset, or a timeout on the fetch or on reading its
    // body) or answered a 2xx with a non-JSON body throws on the same path; it
    // has no setup guidance to carry, so getOAuthAccessToken words it as
    // "OAuth token exchange failed: ..." (via describeTransportError for the
    // transport cases) and names the exchange.
    // So the contract is "apiRequest never throws once auth resolved", NOT
    // "apiRequest never throws".
    try {
      if (options?.acceptRaw) {
        const rawBody = await response.text();
        if (!response.ok) {
          const error =
            response.status === 401 || response.status === 403
              ? formatAuthError(response.status as 401 | 403, rawBody)
              : response.status === 404
                ? annotateNotFound(extractErrorMessage(rawBody), response.status, path)
                : extractErrorMessage(rawBody);
          return {
            ok: false,
            status: response.status,
            error: annotateAmbiguousDelete(error, response.status, method, priorGatewayStatus, priorTransportError),
            rawBody,
            etag,
          };
        }
        return { ok: true, status: response.status, rawBody, etag };
      }

      if (!response.ok) {
        const errorBody = await response.text();
        const error =
          response.status === 401 || response.status === 403
            ? formatAuthError(response.status as 401 | 403, errorBody)
            : response.status === 404
              ? annotateNotFound(extractErrorMessage(errorBody), response.status, path)
              : extractErrorMessage(errorBody);
        const finalError =
          response.status === 429
            ? `${error} (rate limited: gave up after ${attemptsMade} attempt${attemptsMade === 1 ? "" : "s"} -- wait and retry, or set TAILSCALE_MAX_CONCURRENT to cap requests in flight)`
            : error;
        return {
          ok: false,
          status: response.status,
          error: annotateAmbiguousDelete(finalError, response.status, method, priorGatewayStatus, priorTransportError),
          etag,
        };
      }

      if (response.status === 204 || response.headers.get("content-length") === "0") {
        return { ok: true, status: response.status, etag };
      }

      // Read as text first rather than response.json(): an empty 2xx body is a
      // success with no data whether or not the server (or a proxy in front of it)
      // sent `content-length: 0` -- chunked and compressed responses carry none, and
      // json() throws on "", which used to turn a bodiless 200 into ok:false.
      const text = await response.text();
      if (text.trim() === "") {
        return { ok: true, status: response.status, etag };
      }
      const data = JSON.parse(text) as T;
      return { ok: true, status: response.status, data, etag };
    } catch (err) {
      // A client abort during the body read rejects text() with the same
      // AbortError shape; report it as cancelled, not a body failure.
      if (cancelled(requestSignal)) return requestCancelledResponse<T>();
      return {
        ok: false,
        status: response.status,
        error: `Failed to read response body from ${method} ${url} (HTTP ${response.status}): ${
          undiciTimeoutPhase(err)
            ? `timed out ${undiciTimeoutPhase(err)}`
            : err instanceof Error
              ? err.message
              : String(err)
        }`,
        etag,
      };
    }
  });
}

export async function apiGet<T = unknown>(
  path: string,
  options?: { acceptRaw?: boolean; accept?: string },
): Promise<ApiResponse<T>> {
  return apiRequest<T>("GET", path, undefined, options);
}

export async function apiPost<T = unknown>(
  path: string,
  body?: unknown,
  options?: ApiRequestOptions,
): Promise<ApiResponse<T>> {
  return apiRequest<T>("POST", path, body, options);
}

export async function apiPut<T = unknown>(
  path: string,
  body?: unknown,
  options?: ApiRequestOptions,
): Promise<ApiResponse<T>> {
  return apiRequest<T>("PUT", path, body, options);
}

export async function apiPatch<T = unknown>(
  path: string,
  body?: unknown,
  options?: ApiRequestOptions,
): Promise<ApiResponse<T>> {
  return apiRequest<T>("PATCH", path, body, options);
}

export async function apiDelete<T = unknown>(path: string, options?: ApiRequestOptions): Promise<ApiResponse<T>> {
  return apiRequest<T>("DELETE", path, undefined, options);
}
