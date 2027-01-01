import { z } from "zod";
import { type ApiResponse, apiGet, tailnetSegment } from "../api.js";

/**
 * Validate that a string is a valid RFC3339 date-time.
 *
 * Requires full shape: date 'T' time, optional fractional seconds, and a timezone
 * designator (Z or +hh:mm / -hh:mm). Stricter than RFC 3339 section 5.6 in one
 * respect: 'T' and 'Z' must be uppercase, which is what Go's time.RFC3339
 * layout (the one Tailscale's Go client formats with) parses. The server's own
 * parser is not visible from here, so the error message states the rule. We also cross-check with Date.parse so malformed
 * but regex-passing strings (e.g. month=13) still fail client-side rather than at
 * the Tailscale API.
 */
export function assertRFC3339(value: string, label: string): void {
  // Hour, minute and second are bounded here rather than left to Date.parse:
  // JS accepts "T24:00:00" (as the next midnight) where Go's RFC3339 parser
  // rejects hour 24, and the date round trip below checks only y/m/d. Second 60
  // (a leap second) is refused too, as Go's parser refuses it.
  const rfc3339 = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
  const err = () =>
    new Error(
      `${label} must be a valid RFC3339 date-time with an uppercase 'T' and 'Z' (e.g. '2026-04-01T00:00:00Z'), got: '${value}'`,
    );
  if (!rfc3339.test(value) || Number.isNaN(Date.parse(value))) {
    throw err();
  }
  // Date.parse silently coerces calendar-impossible dates (Feb 29 in non-leap years,
  // Apr 31, etc.) into the next valid day. Round-trip the literal date segment
  // and compare against the input's stated y/m/d so coercion is caught.
  //
  // Use the input's date text (slice 0..10) rather than the parsed Date's UTC
  // components so that values with non-UTC offsets (e.g. '...T00:00:00-05:00',
  // which parses to the previous UTC day) still validate against their stated
  // calendar date.
  //
  // Construct the round-trip Date from a string, NOT Date.UTC(y, m-1, d):
  // Date.UTC has a legacy quirk where 0..99 maps to 1900+y, which would
  // wrongly reject valid RFC3339 dates with small 4-digit years (e.g. '0099').
  const dateOnly = value.slice(0, 10);
  const [y, m, d] = dateOnly.split("-").map(Number);
  const utc = new Date(`${dateOnly}T00:00:00Z`);
  if (
    Number.isNaN(utc.getTime()) ||
    utc.getUTCFullYear() !== y ||
    utc.getUTCMonth() + 1 !== m ||
    utc.getUTCDate() !== d
  ) {
    throw err();
  }
}

// Tailscale's logging endpoints cap a single query at 30 days; pre-check so the
// agent gets a clear local error instead of a terse API 400.
const MAX_LOG_RANGE_MS = 30 * 24 * 60 * 60 * 1000;
// nowMs is a parameter so the guard and the `end` the handler puts on the wire
// read the SAME value -- both handlers pass `Date.parse(wireEnd)`, the parsed
// form of the exact string they are about to send. With two Date reads, a
// range of exactly 30 days could pass the guard here and then exceed the cap by
// the milliseconds between them; with a millisecond-precision read against a
// second-precision wire value, a start inside the current second passed here
// and inverted on the wire.
//
// `end` stays the caller's own input so the message names `<now>` for an
// omitted one, rather than a timestamp they never typed.
function assertLogRange(start: string, end: string | undefined, label: string, nowMs: number = Date.now()): void {
  const startMs = Date.parse(start);
  const endMs = end ? Date.parse(end) : nowMs;
  if (endMs < startMs) {
    throw new Error(`${label}: end must be >= start. start=${start} end=${end ?? "<now>"}`);
  }
  if (endMs - startMs > MAX_LOG_RANGE_MS) {
    throw new Error(
      `${label}: range exceeds the 30-day Tailscale API limit. start=${start} end=${end ?? "<now>"}. Split the query into <=30-day windows.`,
    );
  }
}

/**
 * The `end` to send when the caller omits it.
 *
 * Both logging endpoints mark `end` required in the OpenAPI spec, the KB pages
 * say "Required.", and the Go client's comment on the network-flow read says
 * "Both start and end parameters are required by the server" -- while nothing
 * upstream documents a server-side default. So fill it in rather than leave it
 * off and hope.
 *
 * Second precision, matching the Go client's `params.End.Format(time.RFC3339)`:
 * no upstream example carries a fractional second.
 *
 * Dropping the milliseconds only moves `end` EARLIER, which is why the 30-day
 * cap still clears on the wire -- but the same property inverts the end >=
 * start check when `start` lands inside the second the handler runs in ("tail
 * the audit log from now"): the guard compared a millisecond-precision `new
 * Date()` and passed, while the wire carried an `end` up to 999ms before
 * `start` and drew a terse API 400. So both handlers compute this value FIRST
 * and hand it to the guard, which measures the value that actually goes on the
 * wire rather than the instant it was derived from.
 *
 * Built from the UTC getters rather than by stripping `\.\d{3}Z$` off
 * toISOString(). The strip assumed exactly three fractional digits, and a
 * pattern that does not match is a silent no-op: on any runtime that formatted
 * a different precision the millisecond-bearing value would flow straight
 * through to the wire, where the difference between this function working and
 * not working is a terse API 400 rather than a local error. Constructing the
 * string cannot miss -- there is no pattern to fail to match -- and it is also
 * immune to the expanded-year form (`+275760-09-13T...`), which a fixed-offset
 * slice would have cut in the wrong place. For every value `new Date()` can
 * produce, the output is character-for-character what the strip produced.
 */
function isoSecond(now: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  return (
    `${pad(now.getUTCFullYear(), 4)}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}` +
    `T${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}Z`
  );
}

// ---------------------------------------------------------------------------
// Bounding for the two log endpoints.
//
// Both endpoints can answer a 30-day window with megabytes of entries, which
// then land inline in the tool result. These options are strictly additive: when
// none of them is supplied the handler returns the apiGet result unchanged
// (byte-identical to the pre-bounding behavior), so an existing caller sees
// exactly what it saw before.
//
// Response shapes observed in this repo: the tests mock both endpoints with
// `{ logs: [] }` (handlers.test.ts), and the live integration suite reads
// `data.logs` as an array on both. The Tailscale API also documents the audit
// log as a bare JSON array in some versions, so the container is detected rather
// than assumed: array -> entries = body; object with a `logs` array -> entries =
// body.logs; object with an `entries` array -> entries = body.entries. Anything
// else is returned untouched -- an unrecognized body is never an error here.
// ---------------------------------------------------------------------------

const LOG_MAX_ENTRIES_DEFAULT = 200;
const LOG_MAX_ENTRIES_LIMIT = 2000;

type LogEntryLocation =
  | { container: "array"; entries: unknown[] }
  | { container: "logs" | "entries"; entries: unknown[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Locate the entry array in a log response body, or null when there is none. */
function locateLogEntries(body: unknown): LogEntryLocation | null {
  if (Array.isArray(body)) return { container: "array", entries: body };
  if (isRecord(body)) {
    if (Array.isArray(body.logs)) return { container: "logs", entries: body.logs };
    if (Array.isArray(body.entries)) return { container: "entries", entries: body.entries };
  }
  return null;
}

/**
 * Earliest and latest timestamp observed across `entries`, or null when no
 * entry carries a parseable timestamp under any of `keys`.
 *
 * The key name on a log entry is not pinned by anything in this repo (the
 * mocked entries are empty), so each tool passes its candidates in priority
 * order -- `created`, `timestamp`, `logged`, `when`, `time` for the audit log
 * (best-effort fallbacks), `logged` then `created` for flow logs -- and the
 * first key on an entry that yields a parseable timestamp wins. The raw
 * strings are reported back rather than a reformatted date, so what the
 * caller sees is what the API sent.
 */
function observeTimeRange(
  entries: readonly unknown[],
  keys: readonly string[],
): { earliest: string; latest: string } | null {
  let earliestMs: number | undefined;
  let latestMs: number | undefined;
  let earliest = "";
  let latest = "";
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    for (const key of keys) {
      const value = entry[key];
      if (typeof value !== "string") continue;
      const ms = Date.parse(value);
      if (Number.isNaN(ms)) continue;
      if (earliestMs === undefined || ms < earliestMs) {
        earliestMs = ms;
        earliest = value;
      }
      if (latestMs === undefined || ms > latestMs) {
        latestMs = ms;
        latest = value;
      }
      break;
    }
  }
  return earliestMs === undefined ? null : { earliest, latest };
}

type LogBoundingOptions = {
  /** Truncate to this many entries (default 200). Ignored in summary mode. */
  maxEntries?: number;
  /** Return an aggregated summary instead of raw entries. */
  summary?: boolean;
  /** Client-side keep-only filter on the entry's `nodeId` field. */
  nodeId?: string;
  /** Timestamp keys to inspect, in priority order. */
  timestampKeys: readonly string[];
  /** Name of the per-bucket count map in summary mode. */
  groupKey: string;
  /** Bucket an entry belongs to; "unknown" when the field is absent. */
  groupOf: (entry: unknown) => string;
};

/**
 * Apply the bounding options to an apiGet result for a log endpoint.
 *
 * Returns `res` untouched when no bounding option was supplied, when the call
 * failed, or when the body has no recognizable entry array -- the "never throw,
 * never invent" rule for shapes we do not recognize.
 *
 * Transformed shape: the original object's keys other than the entry container
 * are preserved at the top level of `data` (the container key is dropped so the
 * full untruncated array never rides along), with entries always reported under
 * `logs`. `total` counts entries received from the API, `matched` counts entries
 * surviving the client-side `nodeId` filter, `returned` counts entries in the
 * sliced `logs` array, and `truncated` says whether anything was cut. Summary
 * mode returns the same totals plus a `summary` object carrying the per-bucket
 * counts and the observed time range, built from the entries received before
 * truncation (and after the `nodeId` filter, when one was supplied), with no
 * raw entries at all.
 */
function boundLogResponse(res: ApiResponse<unknown>, opts: LogBoundingOptions): ApiResponse<unknown> {
  // No bounding option requested: byte-identical to the unbounded path.
  if (opts.maxEntries === undefined && opts.summary !== true && opts.nodeId === undefined) return res;
  if (!res.ok) return res;
  const located = locateLogEntries(res.data);
  if (!located) return res;

  const total = located.entries.length;
  const filtered =
    opts.nodeId === undefined
      ? located.entries
      : located.entries.filter((entry) => isRecord(entry) && entry.nodeId === opts.nodeId);
  const matched = filtered.length;

  // Everything but the entry container survives on the transformed object. The
  // container key is removed rather than copied: leaving `entries` in place
  // beside a sliced `logs` would ship the full array the truncation exists to
  // avoid.
  const rest: Record<string, unknown> = isRecord(res.data)
    ? Object.fromEntries(Object.entries(res.data).filter(([key]) => key !== "logs" && key !== "entries"))
    : {};

  if (opts.summary === true) {
    // Null-prototype map: a bucket key such as "constructor", "toString" or
    // "__proto__" would otherwise read an inherited member as the running count
    // (`counts["constructor"] ?? 0` is Object, and Object + 1 is a string), and
    // "__proto__" would assign the prototype instead of counting. Entries are
    // counted, not merged, so JSON.stringify of a null-prototype object produces
    // the same JSON object shape.
    const counts: Record<string, number> = Object.create(null);
    for (const entry of filtered) {
      const bucket = opts.groupOf(entry);
      counts[bucket] = (counts[bucket] ?? 0) + 1;
    }
    return {
      ok: true,
      status: res.status,
      data: {
        ...rest,
        total,
        matched,
        summary: {
          total,
          matched,
          [opts.groupKey]: counts,
          timeRange: observeTimeRange(filtered, opts.timestampKeys),
        },
      },
    };
  }

  const limit = opts.maxEntries ?? LOG_MAX_ENTRIES_DEFAULT;
  const sliced = filtered.slice(0, limit);
  return {
    ok: true,
    status: res.status,
    data: {
      ...rest,
      logs: sliced,
      total,
      matched,
      returned: sliced.length,
      truncated: matched > sliced.length,
    },
  };
}

// Flow-log entries are reported by node; the API's field name is not pinned by
// anything in this repo, so the filter and the per-node counts read `nodeId`
// when the entry carries it and bucket it as "unknown" otherwise. Client-side
// only: the endpoint documents just start and end, so no query parameter is
// invented for it.
const networkEntryGroup = (entry: unknown): string =>
  isRecord(entry) && typeof entry.nodeId === "string" ? entry.nodeId : "unknown";

// Audit entries: per-event-type counts read `eventType` first, then `event`
// (both take precedence over a composed name -- the repo's mocked entries use
// `eventType`, and the live suite's notes `event` as the field the server-side
// `event` filter takes on its own path). Neither field is confirmed on a real
// configuration audit entry: src/integration.test.ts records that the real
// entry carries no `event` field, and the event name is composed from
// target.type, action and (when present) target.property -- e.g.
// "NODE.CREATE", or "TAILNET.UPDATE.ACL" for a target carrying
// `property: "ACL"`. The composition mirrors integration.test.ts's own
// `[target.type, action, target.property].filter(Boolean).join(".")`, so the
// bucket names line up with the repo's named events and with the strings the
// integration suite feeds the server-side `event` filter. An entry carrying
// neither an explicit field nor a composable shape counts as "unknown".
const auditEntryEventType = (entry: unknown): string => {
  if (!isRecord(entry)) return "unknown";
  if (typeof entry.eventType === "string") return entry.eventType;
  if (typeof entry.event === "string") return entry.event;
  const target = isRecord(entry.target) ? entry.target : undefined;
  const parts = [target?.type, entry.action, target?.property].filter(
    (part): part is string => typeof part === "string" && part !== "",
  );
  if (parts.length > 0) return parts.join(".");
  return "unknown";
};

export const auditTools = [
  {
    name: "tailscale_get_audit_log",
    description:
      "Get the tailnet audit/configuration log. Shows who changed what and when -- useful for troubleshooting and compliance. Optional actor, target and event filters narrow the query server-side, so a targeted question doesn't have to pull the whole window. A wide window can return a very large body, so the result can be bounded client-side: maxEntries (default 200, max 2000) truncates the returned entries and reports total, returned and truncated, and summary: true returns aggregated counts instead of raw entries (total entries, per-event-type counts, earliest and latest timestamp observed). Both options build on the entries received before truncation. With neither option the response is passed through unchanged. When transformed, the response shape is { ok, status, data: { ...other fields, logs, total, returned, truncated } } for a body that carried an object, or { ok, status, data: { logs, total, returned, truncated } } for one that carried a bare array. The entries array is detected at data, data.logs or data.entries; a body with none of those is passed through untouched.",
    annotations: {
      title: "Get audit log",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    // The three filters are free strings rather than the spec's 138-value event
    // enum: that list is still growing (the PAM_* entries are recent), and a
    // hard enum would make a new event type unqueryable rather than merely
    // unvalidated. `.trim().min(1)` is the house idiom -- a bare min(1) admits
    // " ", which goes on the wire as `event=+...` and comes back empty with no
    // error.
    //
    // `.max(1)` for now. The spec declares no style/explode on these array
    // parameters, so repeated keys are inferred from the OpenAPI default and
    // nothing upstream corroborates it: neither the Go client nor Terraform
    // implements this endpoint, and the KB page documents only start and end. A
    // single value is wire-identical whether the server wants repeated keys or a
    // comma-joined list, so it cannot under-report; two values under the wrong
    // guess would return a subset with no error, which in a compliance query
    // reads as "that change never happened". Lift the cap once a live call
    // settles it.
    inputSchema: z.object({
      start: z.string().describe("Start time in RFC3339 format (e.g. '2026-04-01T00:00:00Z'). Required."),
      end: z
        .string()
        .optional()
        .describe(
          "End time in RFC3339 format. Optional: when omitted the tool sends the current time, which Tailscale's API requires.",
        ),
      actor: z
        .array(z.string().trim().min(1))
        .max(1)
        .optional()
        .describe(
          "Server-side filter: one exact actor ID, or '~text' to wildcard-match a login or display name (e.g. '~bob'). One value per call -- how the API reads a repeated filter key is not verified yet.",
        ),
      target: z
        .array(z.string().trim().min(1))
        .max(1)
        .optional()
        .describe(
          "Server-side filter: one string, matched against any part of any of an entry's targets (ID or name). One value per call, as for actor.",
        ),
      event: z
        .array(z.string().trim().min(1))
        .max(1)
        .optional()
        .describe(
          "Server-side filter: one event type from Tailscale's audit event list, e.g. 'TAILNET.UPDATE.ACL', 'TAILNET.UPDATE.DNS_CONFIG', 'NODE.CREATE', 'NODE.DELETE', 'API_KEY.CREATE', 'USER.UPDATE.USER_ROLE', 'WEBHOOK_ENDPOINT.CREATE'. Not a closed set -- the list keeps growing. One value per call, as for actor.",
        ),
      maxEntries: z
        .number()
        .int()
        .min(1)
        .max(LOG_MAX_ENTRIES_LIMIT)
        .optional()
        .describe(
          `Client-side cap on returned entries (default ${LOG_MAX_ENTRIES_DEFAULT}, max ${LOG_MAX_ENTRIES_LIMIT}). The total matched count is always reported.`,
        ),
      summary: z
        .boolean()
        .optional()
        .describe(
          "When true, return an aggregated summary (total entries, per-event-type counts -- the entry's eventType/event when present, otherwise the name composed from target.type, action and target.property -- and earliest and latest timestamp observed) instead of raw entries.",
        ),
    }),
    handler: async (input: {
      start: string;
      end?: string;
      actor?: string[];
      target?: string[];
      event?: string[];
      maxEntries?: number;
      summary?: boolean;
    }) => {
      assertRFC3339(input.start, "start");
      if (input.end) assertRFC3339(input.end, "end");
      // Truthiness, not `??`: assertLogRange treats "" as <now>, and a `??` here
      // would disagree with it and put a bare `end=` on the wire.
      const wireEnd = input.end ? input.end : isoSecond(new Date());
      // The guard reads the value the request carries, not the instant it came
      // from -- see isoSecond. `input.end` is still what it reports, so an
      // omitted end is named as `<now>` rather than as a timestamp the caller
      // never typed.
      assertLogRange(input.start, input.end, "tailscale_get_audit_log", Date.parse(wireEnd));
      const params = new URLSearchParams({ start: input.start, end: wireEnd });
      for (const actor of input.actor ?? []) params.append("actor", actor);
      for (const target of input.target ?? []) params.append("target", target);
      for (const event of input.event ?? []) params.append("event", event);
      const res = await apiGet(`/tailnet/${tailnetSegment()}/logging/configuration?${params}`);
      return boundLogResponse(res, {
        maxEntries: input.maxEntries,
        summary: input.summary,
        // Best-effort fallbacks, in priority order: the audit entry's timestamp
        // field name is not pinned by anything in this repo (the mocked entries
        // are empty), so the first key on an entry that yields a parseable
        // timestamp wins and the raw string is reported back.
        timestampKeys: ["created", "timestamp", "logged", "when", "time"],
        groupKey: "eventTypes",
        groupOf: auditEntryEventType,
      });
    },
  },
  {
    name: "tailscale_get_network_flow_logs",
    description:
      "Get network traffic flow logs showing connections between devices. Shows source/destination nodes, timestamps, and traffic metadata -- useful for security monitoring and debugging connectivity. A wide window can return a very large body, so the result can be bounded client-side: maxEntries (default 200, max 2000) truncates the returned entries and reports total, returned and truncated; nodeId keeps only entries whose nodeId field matches (client-side, when the entry carries one -- the API exposes no node filter); and summary: true returns aggregated counts instead of raw entries (total entries, per-node entry counts, earliest and latest timestamp observed). All three build on the entries received before truncation. With none of them the response is passed through unchanged. When transformed, the response shape is { ok, status, data: { ...other fields, logs, total, returned, truncated } } for a body that carried an object, or { ok, status, data: { logs, total, returned, truncated } } for one that carried a bare array. The entries array is detected at data, data.logs or data.entries; a body with none of those is passed through untouched.",
    annotations: {
      title: "Get network flow logs",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    // The spec gives this endpoint no actor/target/event filters -- they are on
    // the configuration log only.
    inputSchema: z.object({
      start: z.string().describe("Start time in RFC3339 format (e.g. '2026-04-01T00:00:00Z'). Required."),
      end: z
        .string()
        .optional()
        .describe(
          "End time in RFC3339 format. Optional: when omitted the tool sends the current time, which Tailscale's API requires.",
        ),
      maxEntries: z
        .number()
        .int()
        .min(1)
        .max(LOG_MAX_ENTRIES_LIMIT)
        .optional()
        .describe(
          `Client-side cap on returned entries (default ${LOG_MAX_ENTRIES_DEFAULT}, max ${LOG_MAX_ENTRIES_LIMIT}). The total entry count is always reported.`,
        ),
      nodeId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Client-side filter: keep only entries whose nodeId field matches this value exactly (e.g. 'nPM2KNuedB21DEVEL'). Applied when the entry carries a nodeId -- entries without one are dropped when this filter is set. No server-side query parameter is sent; the API documents only start and end.",
        ),
      summary: z
        .boolean()
        .optional()
        .describe(
          "When true, return an aggregated summary (total entries, per-node entry counts, earliest and latest timestamp observed) instead of raw entries.",
        ),
    }),
    handler: async (input: {
      start: string;
      end?: string;
      maxEntries?: number;
      nodeId?: string;
      summary?: boolean;
    }) => {
      assertRFC3339(input.start, "start");
      if (input.end) assertRFC3339(input.end, "end");
      // Same three lines as tailscale_get_audit_log above, and deliberately not
      // shared: each handler calls the guard independently so a refactor that
      // drops one cannot leave the other's tests green.
      const wireEnd = input.end ? input.end : isoSecond(new Date());
      assertLogRange(input.start, input.end, "tailscale_get_network_flow_logs", Date.parse(wireEnd));
      const params = new URLSearchParams({ start: input.start, end: wireEnd });
      const res = await apiGet(`/tailnet/${tailnetSegment()}/logging/network?${params}`);
      return boundLogResponse(res, {
        maxEntries: input.maxEntries,
        summary: input.summary,
        nodeId: input.nodeId,
        timestampKeys: ["logged", "created"],
        groupKey: "perNode",
        groupOf: networkEntryGroup,
      });
    },
  },
] as const;
