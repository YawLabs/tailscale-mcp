import { z } from "zod";
import { apiDelete, apiGet, apiPatch, apiPost, encPath, tailnetSegment } from "../api.js";
import { parseGroupList } from "../filter.js";

// Static snapshot of Tailscale's webhook event-type catalog. New event types
// shipped by Tailscale will be rejected at the schema layer until this list
// is updated and a release goes out -- the trade-off is intentional: a strict
// catalog catches typos and stale event names at validation time, which is
// friendlier than a terse 400 from the API.
//
// Operators who need a new event before a release ships can set
// TAILSCALE_EXTRA_WEBHOOK_EVENTS=eventA,eventB to add events to the allowed
// set at runtime. Please also open an issue so the static list catches up:
// https://github.com/YawLabs/tailscale-mcp/issues
//
// Refresh the list below against `components.schemas.subscriptions` in
// Tailscale's OpenAPI spec (https://tailscale.com/api): that enum, not the KB
// page, is the authoritative catalog of individual events. The categories
// further down have their own source, named there.
const STATIC_WEBHOOK_EVENT_TYPES = [
  "nodeCreated",
  "nodeNeedsApproval",
  "nodeApproved",
  "nodeKeyExpiringInOneDay",
  "nodeKeyExpired",
  "nodeDeleted",
  "nodeSigned",
  "nodeNeedsSignature",
  "policyUpdate",
  "userCreated",
  "userNeedsApproval",
  "userSuspended",
  "userRestored",
  "userDeleted",
  "userApproved",
  "userRoleUpdated",
  "subnetIPForwardingNotEnabled",
  "exitNodeIPForwardingNotEnabled",
] as const;

// Umbrella subscriptions. Each one stands for a whole category of events and,
// per the Go client, "will include any future events added below" -- so a
// webhook subscribed to a category also picks up events Tailscale adds to it
// later, which is exactly the staleness the strict catalog above otherwise
// guarantees. Sourced from tailscale-client-go-v2's webhooks.go and the
// Terraform provider's resource_webhook.go; neither value is in the OpenAPI
// enum. Kept out of the list above so "the static list IS the spec enum" stays
// a statement someone can check in one pass at refresh time.
const WEBHOOK_CATEGORY_SUBSCRIPTIONS = ["categoryTailnetManagement", "categoryDeviceMisconfigurations"] as const;

// Audit notes, 2026-08 (checked against https://tailscale.com/kb/1213/webhooks):
//
//  - `test`, `webhookDeleted` and `webhookUpdated` appear in the docs but are
//    deliberately NOT listed above. Tailscale subscribes them by default and
//    they cannot be disabled, so accepting them in a `subscriptions` array
//    would invite callers to send a value the API does not take.
//  - `nodeAuthorized` / `nodeNeedsAuthorization` are documented as deprecated
//    aliases and are likewise omitted; `nodeApproved` / `nodeNeedsApproval` are
//    the current names.
//  - `userSuspended`, `userRestored` and `userDeleted` are listed above but do
//    NOT appear on that page. Resolved 2026-09: all three are in both of the
//    spec's `subscriptions` enums, in tailscale-client-go-v2 and in the
//    Terraform provider, so the KB page simply omits them. They stay listed.

/**
 * Resolve the runtime set of webhook events accepted by the schema. Per-call
 * (not memoized) so the test suite can set/unset TAILSCALE_EXTRA_WEBHOOK_EVENTS
 * between cases without a reset hook, and so operators editing their MCP
 * config see the change on the next tool call. The per-call cost is a single
 * env-var read + a small split, dwarfed by the network round-trip that follows.
 */
function getAllowedWebhookEvents(): ReadonlySet<string> {
  // parseGroupList is the package's one comma-list parse (split, trim, drop
  // empties; null when nothing is left), shared with posture.ts's extras var.
  const extras = parseGroupList(process.env.TAILSCALE_EXTRA_WEBHOOK_EVENTS) ?? [];
  return new Set<string>([...STATIC_WEBHOOK_EVENT_TYPES, ...WEBHOOK_CATEGORY_SUBSCRIPTIONS, ...extras]);
}

// HTTPS-only endpoint URL. Shared between create and update so the two
// schemas can't drift -- e.g. if we ever add a length cap or block specific
// hosts, the rule lands in one place. Tailscale's webhook delivery requires
// HTTPS, so plain `http://` is rejected at the schema layer.
// The scheme is checked on the parsed URL, not as a raw prefix: schemes are
// case-insensitive (RFC 3986 3.1), so `HTTPS://` is a valid https URL that a
// startsWith("https://") test rejects.
const endpointUrlSchema = z.url().refine((u) => {
  try {
    return new URL(u).protocol === "https:";
  } catch {
    return false;
  }
}, "endpointUrl must use https://");

// Array-level superRefine so the allowed set is resolved at parse time (vs at
// module load via z.enum), letting TAILSCALE_EXTRA_WEBHOOK_EVENTS take effect
// without a process restart, AND so a subscriptions array of N events only
// builds the allowed set once (not N times). The "Known events: ..." string
// is built lazily on the first rejection and reused across subsequent ones in
// the same parse, so the formatting cost is paid at most once per call.
//
// We use superRefine rather than refine + function-message because Zod 4
// dropped the function-form second arg on refine.
// The item schema carries `.meta({ enum })` for the same reason posture.ts does:
// a bare z.string() emits `items: {"type":"string"}`, so the event catalog
// never reached the client's JSON Schema at all and an agent had nothing but
// the prose description to go on. Resolved at module load, so a server started
// with TAILSCALE_EXTRA_WEBHOOK_EVENTS advertises those too.
const webhookSubscriptionsSchema = z
  .array(z.string().meta({ enum: [...getAllowedWebhookEvents()].sort() }))
  .min(1)
  .superRefine((arr, ctx) => {
    const allowed = getAllowedWebhookEvents();
    let knownEventsList: string | null = null;
    for (let i = 0; i < arr.length; i++) {
      const value = arr[i];
      if (!allowed.has(value)) {
        // Lazy + memoized within this parse: build once on first miss, reuse
        // for any further misses in the same call.
        knownEventsList ??= [...allowed].sort().join(", ");
        ctx.addIssue({
          code: "custom",
          // `path: [i]` so the issue locates the bad element. Zod prepends the
          // parent path (e.g. "subscriptions") when reporting through the
          // surrounding object schema, producing a final path of
          // ["subscriptions", i] in error.issues.
          path: [i],
          message:
            `Unknown webhook event ${JSON.stringify(value)}. ` +
            `Known events: ${knownEventsList}. ` +
            `To allow a new event Tailscale has shipped before this package updates, ` +
            `set TAILSCALE_EXTRA_WEBHOOK_EVENTS=eventName1,eventName2 in your MCP config.`,
        });
      }
    }
  });

// Outcome of one requested field after the update's read-back. "not_requested"
// is the caller leaving the field out of the PATCH; the other two say whether
// the value that came back matches what was asked for.
type UpdateFieldResult = "applied" | "ignored" | "not_requested";

// Events Tailscale subscribes every webhook to by default and that cannot be
// disabled (see the audit note at the top of this file). A read-back therefore
// always carries them even when the caller never asked for them, so an
// exact-set comparison against the request would call every such update
// "ignored". They are dropped from the read-back side ONLY when the caller did
// not request them: a default the caller explicitly requested is still
// required to be present.
const ALWAYS_ON_WEBHOOK_SUBSCRIPTIONS: ReadonlySet<string> = new Set(["test", "webhookUpdated", "webhookDeleted"]);

/**
 * Compare a requested subscriptions list against what the webhook read-back
 * carries, as SETS: the API is free to return the same subscriptions in any
 * order (and duplicates collapse the same way on both sides), so only
 * membership counts. A read-back that is not an array of strings cannot match.
 * Always-on defaults (ALWAYS_ON_WEBHOOK_SUBSCRIPTIONS) in the read-back are
 * left out of the comparison unless the caller requested them.
 */
function sameSubscriptionSet(requested: readonly string[], actual: unknown): boolean {
  if (!Array.isArray(actual)) return false;
  const requestedSet = new Set(requested);
  const actualSet = new Set<string>();
  for (const value of actual) {
    if (typeof value !== "string") return false;
    if (ALWAYS_ON_WEBHOOK_SUBSCRIPTIONS.has(value) && !requestedSet.has(value)) continue;
    actualSet.add(value);
  }
  if (actualSet.size !== requestedSet.size) return false;
  for (const value of requestedSet) {
    if (!actualSet.has(value)) return false;
  }
  return true;
}

export const webhookTools = [
  {
    name: "tailscale_list_webhooks",
    description: "List all webhooks configured for your tailnet.",
    annotations: {
      title: "List webhooks",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      return apiGet(`/tailnet/${tailnetSegment()}/webhooks`);
    },
  },
  {
    name: "tailscale_get_webhook",
    description: "Get details for a specific webhook.",
    annotations: {
      title: "Get webhook",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      webhookId: z.string().trim().min(1).describe("The webhook ID"),
    }),
    handler: async (input: { webhookId: string }) => {
      return apiGet(`/webhooks/${encPath(input.webhookId)}`);
    },
  },
  {
    name: "tailscale_create_webhook",
    description:
      "Create a new webhook. The response includes the webhook's signing secret -- this is the only opportunity to capture it; save it immediately. Set providerType when the endpoint is a Slack, Mattermost, Google Chat or Discord incoming-webhook URL, so the events arrive in the format that provider renders.\n\nSECURITY: the response body contains the secret verbatim. MCP clients commonly persist tool responses to logs and conversation transcripts; treat this response as sensitive.",
    annotations: {
      title: "Create webhook",
      readOnlyHint: false,
      // Returns the signing secret once; it cannot be retrieved again.
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      endpointUrl: endpointUrlSchema.describe("The HTTPS URL to send webhook events to"),
      providerType: z
        .enum(["slack", "mattermost", "googlechat", "discord"])
        .optional()
        .describe(
          "Format deliveries for a chat provider's incoming-webhook URL. Omit for raw Tailscale JSON -- the default, and what a custom receiver verifying signatures wants. Set once: it cannot be changed after creation.",
        ),
      subscriptions: webhookSubscriptionsSchema.describe(
        "Event types to subscribe to (at least one). 'categoryTailnetManagement' and 'categoryDeviceMisconfigurations' subscribe to a whole category, including events Tailscale adds to it later.",
      ),
    }),
    handler: async (input: {
      endpointUrl: string;
      providerType?: "slack" | "mattermost" | "googlechat" | "discord";
      subscriptions: string[];
    }) => {
      const body: Record<string, unknown> = {
        endpointUrl: input.endpointUrl,
        subscriptions: input.subscriptions,
      };
      // Only when the caller set it. The spec's enum has no empty member, so an
      // unconditional key would put a "" on the wire for every create that left
      // the field out -- the Go client sends that, but nothing documents it.
      if (input.providerType !== undefined) body.providerType = input.providerType;
      return apiPost(`/tailnet/${tailnetSegment()}/webhooks`, body);
    },
  },
  {
    name: "tailscale_update_webhook",
    // endpointUrl on this PATCH is NOT guaranteed upstream: the OpenAPI spec's
    // PATCH body carries subscriptions alone, so the API may reject the field or
    // return 200 and ignore it -- the harmful case, where events keep flowing
    // to the old URL. Tracked as finding C4, gated on the live probe
    // P7-C4-webhook-patch (scripts/lib/probe-plans/p7-c4-webhook-patch.mjs).
    // Instead of relying on the probe's answer, the handler now reads the
    // webhook back after a successful PATCH and reports per-field whether the
    // requested change actually landed, so a silent ignore is visible to the
    // caller rather than inferred from the 200.
    description:
      "Update an existing webhook's subscriptions and/or endpoint URL. Every update is VERIFIED by reading the webhook back after the PATCH succeeds: the response reports, per requested field, whether it was `applied` or silently `ignored` by the API (`applied: true` only when every requested field matched), together with the webhook object as it now stands. Subscriptions are compared as sets, ignoring the always-on defaults Tailscale adds to every webhook (`test`, `webhookUpdated`, `webhookDeleted`) unless you requested one of them explicitly -- so a read-back carrying those in addition to what you asked for still reports `applied`. Tailscale's API spec documents only `subscriptions` on this update, so a changed `endpointUrl` may be accepted with a 200 yet not applied -- if `endpointUrl` shows ignored, the webhook keeps delivering to the old URL, so create a new webhook and delete this one. If the read-back itself fails or returns no usable webhook object (e.g. an empty 2xx body), the PATCH still succeeded but `applied` is null and a `verification` note says the change is unconfirmed.",
    annotations: {
      title: "Update webhook",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      webhookId: z.string().trim().min(1).describe("The webhook ID to update"),
      endpointUrl: endpointUrlSchema.optional().describe("New HTTPS URL to send webhook events to"),
      subscriptions: webhookSubscriptionsSchema
        .optional()
        .describe(
          "Updated list of event types to subscribe to (at least one). 'categoryTailnetManagement' and 'categoryDeviceMisconfigurations' subscribe to a whole category, including events Tailscale adds to it later.",
        ),
    }),
    handler: async (input: { webhookId: string; endpointUrl?: string; subscriptions?: string[] }) => {
      const body: Record<string, unknown> = {};
      if (input.endpointUrl !== undefined) body.endpointUrl = input.endpointUrl;
      if (input.subscriptions !== undefined) body.subscriptions = input.subscriptions;
      if (Object.keys(body).length === 0) {
        throw new Error("No fields to update. Provide at least one of: endpointUrl, subscriptions.");
      }
      const webhookPath = `/webhooks/${encPath(input.webhookId)}`;
      const patchResponse = await apiPatch(webhookPath, body);

      // A failed PATCH is returned as-is: there is nothing to verify, and the
      // error envelope (status, message, ambiguous-delete annotation) is the
      // answer the caller wants.
      if (!patchResponse.ok) return patchResponse;

      // Read the webhook back through the SAME path both handlers use for a
      // single webhook (`/webhooks/{id}`, not the tailnet-scoped list path).
      const readBack = await apiGet(webhookPath);
      if (!readBack.ok) {
        // The PATCH succeeded; only the confirmation is missing. Keep ok:true
        // so a caller does not retry a write that already landed, and say
        // plainly that the change is unconfirmed.
        return {
          ok: true,
          status: patchResponse.status,
          data: {
            applied: null,
            verification: {
              error: readBack.error || `HTTP ${readBack.status}`,
              note: "the PATCH succeeded but the read-back failed, so the change is unconfirmed",
            },
          },
        };
      }

      const webhook = readBack.data;
      // An ok:true read-back with no usable object (an empty 2xx body carries
      // no `data` at all) says nothing about what landed. Coercing it to {}
      // would report every requested field as "ignored" -- a verdict the empty
      // body does not support. Treat it like a failed read-back: applied:null.
      if (webhook === null || typeof webhook !== "object" || Array.isArray(webhook)) {
        return {
          ok: true,
          status: patchResponse.status,
          data: {
            applied: null,
            verification: {
              error: "read-back returned no webhook object",
              note: "the PATCH succeeded but the read-back returned no usable body, so the change is unconfirmed",
            },
          },
        };
      }
      const returned = webhook as {
        endpointUrl?: unknown;
        subscriptions?: unknown;
      };

      const endpointUrlResult: UpdateFieldResult =
        input.endpointUrl === undefined
          ? "not_requested"
          : returned.endpointUrl === input.endpointUrl
            ? "applied"
            : "ignored";
      const subscriptionsResult: UpdateFieldResult =
        input.subscriptions === undefined
          ? "not_requested"
          : sameSubscriptionSet(input.subscriptions, returned.subscriptions)
            ? "applied"
            : "ignored";

      return {
        ok: true,
        status: patchResponse.status,
        data: {
          applied: endpointUrlResult !== "ignored" && subscriptionsResult !== "ignored",
          results: {
            endpointUrl: endpointUrlResult,
            subscriptions: subscriptionsResult,
          },
          webhook,
        },
      };
    },
  },
  {
    name: "tailscale_delete_webhook",
    description: "Delete a webhook. This is irreversible -- the webhook secret cannot be recovered.",
    annotations: {
      title: "Delete webhook",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      // `.trim().min(1)`, not a bare string: a whitespace-only webhook id
      // encodes to "%20" and this irreversible delete returns a 404 that reads
      // like the webhook is already gone (rationale: tailnets.ts delete_tailnet).
      webhookId: z.string().trim().min(1).describe("The webhook ID to delete"),
    }),
    handler: async (input: { webhookId: string }) => {
      return apiDelete(`/webhooks/${encPath(input.webhookId)}`);
    },
  },
  {
    name: "tailscale_rotate_webhook_secret",
    description:
      "Rotate a webhook's secret. Returns the new secret -- save it immediately, as it cannot be retrieved again. The old secret is immediately invalidated.\n\nSECURITY: the response body contains the secret verbatim. MCP clients commonly persist tool responses to logs and conversation transcripts; treat this response as sensitive.",
    annotations: {
      title: "Rotate webhook secret",
      readOnlyHint: false,
      // Irreversibly invalidates the old secret: every receiver verifying with
      // it starts rejecting deliveries until it is given the new one.
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      webhookId: z.string().trim().min(1).describe("The webhook ID whose secret to rotate"),
    }),
    handler: async (input: { webhookId: string }) => {
      return apiPost(`/webhooks/${encPath(input.webhookId)}/rotate`);
    },
  },
  {
    name: "tailscale_test_webhook",
    description: "Send a test event to a webhook endpoint to verify it is configured correctly and receiving events.",
    annotations: {
      title: "Test webhook",
      readOnlyHint: false,
      destructiveHint: false,
      // Each invocation delivers a separate test event to the endpoint —
      // not idempotent in the strict sense.
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      webhookId: z.string().trim().min(1).describe("The webhook ID to test"),
    }),
    handler: async (input: { webhookId: string }) => {
      return apiPost(`/webhooks/${encPath(input.webhookId)}/test`);
    },
  },
] as const;
