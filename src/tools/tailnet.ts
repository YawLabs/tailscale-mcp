import { z } from "zod";
import { apiGet, apiPatch, apiPost, encPath, tailnetSegment } from "../api.js";

/** TailnetSettings.routeSelection in Tailscale's published API spec. */
export const ROUTE_SELECTIONS = [
  "active-passive-failover",
  "regional-routing",
  "regional-routing-failover",
  "magicroute",
] as const;

export const tailnetTools = [
  {
    name: "tailscale_get_tailnet_settings",
    description: "Get your tailnet settings (device approval, key expiry, HTTPS certificates, etc.).",
    annotations: {
      title: "Get tailnet settings",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      return apiGet(`/tailnet/${tailnetSegment()}/settings`);
    },
  },
  {
    name: "tailscale_update_tailnet_settings",
    description:
      "Update tailnet settings (device approval, auto-updates, key expiry, HTTPS certificates, network flow logging, route selection, posture identity collection, admin console session timeout).",
    annotations: {
      title: "Update tailnet settings",
      readOnlyHint: false,
      // Can switch off httpsEnabled / networkFlowLoggingOn, shrink the admin session
      // timeout, and change who may join external tailnets.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      devicesApprovalOn: z.boolean().optional().describe("Whether device approval is required"),
      devicesAutoUpdatesOn: z.boolean().optional().describe("Whether auto-updates are enabled"),
      devicesKeyDurationDays: z
        .number()
        .int()
        .min(1)
        .max(180)
        .optional()
        .describe("Key expiry duration in days (whole days, 1-180)"),
      usersApprovalOn: z.boolean().optional().describe("Whether user approval is required"),
      usersRoleAllowedToJoinExternalTailnets: z
        .enum(["none", "admin", "member"])
        .optional()
        .describe("Which user roles can join external tailnets"),
      networkFlowLoggingOn: z.boolean().optional().describe("Whether network flow logging is enabled"),
      routeSelection: z
        .enum(ROUTE_SELECTIONS)
        .optional()
        .describe(
          "Route selection algorithm: 'active-passive-failover' (formerly \"Failover\"), 'regional-routing', 'regional-routing-failover' (regional routing with in-region failover) or 'magicroute'. Replaces the legacy regional-routing on/off switch.",
        ),
      postureIdentityCollectionOn: z.boolean().optional().describe("Whether posture identity collection is enabled"),
      httpsEnabled: z
        .boolean()
        .optional()
        .describe("Whether HTTPS certificates are enabled (for tailscale serve/funnel)"),
      aclsExternallyManagedOn: z.boolean().optional().describe("Whether ACLs are externally managed (e.g. via GitOps)"),
      aclsExternalLink: z
        .string()
        .optional()
        .describe("URL to the external ACL management system (shown in the admin console)"),
      adminConsoleSessionTimeoutMinutes: z
        .number()
        .int()
        .min(0)
        .max(43200)
        .optional()
        .describe("Admin console session timeout for members of this tailnet, in minutes (0-43200; 0 disables it)"),
      // Kept in the schema only so a caller still passing it gets an error
      // instead of a silent drop: the SDK parses input through this z.object,
      // which strips unknown keys, so removing the key outright would let the
      // call "succeed" without the change the caller asked for.
      regionalRoutingOn: z
        .unknown()
        .optional()
        .describe(
          "Removed: read-only upstream, superseded by routeSelection. Passing it is an error; use routeSelection: 'regional-routing' instead.",
        ),
    }),
    handler: async (input: {
      devicesApprovalOn?: boolean;
      devicesAutoUpdatesOn?: boolean;
      devicesKeyDurationDays?: number;
      usersApprovalOn?: boolean;
      usersRoleAllowedToJoinExternalTailnets?: "none" | "admin" | "member";
      networkFlowLoggingOn?: boolean;
      routeSelection?: (typeof ROUTE_SELECTIONS)[number];
      postureIdentityCollectionOn?: boolean;
      httpsEnabled?: boolean;
      aclsExternallyManagedOn?: boolean;
      aclsExternalLink?: string;
      adminConsoleSessionTimeoutMinutes?: number;
      regionalRoutingOn?: unknown;
    }) => {
      const { regionalRoutingOn, ...settings } = input;
      if (regionalRoutingOn !== undefined) {
        throw new Error(
          'regionalRoutingOn is no longer accepted: Tailscale\'s API documents it as read-only, superseded by routeSelection. Use routeSelection: "regional-routing" instead. Nothing was sent.',
        );
      }
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(settings)) {
        if (value !== undefined) body[key] = value;
      }
      if (Object.keys(body).length === 0) {
        throw new Error("No fields to update. Provide at least one setting to change.");
      }
      return apiPatch(`/tailnet/${tailnetSegment()}/settings`, body);
    },
  },
  {
    name: "tailscale_get_contacts",
    description: "Get the tailnet contact information (security, support, admin emails).",
    annotations: {
      title: "Get contacts",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      return apiGet(`/tailnet/${tailnetSegment()}/contacts`);
    },
  },
  {
    name: "tailscale_set_contacts",
    description:
      "Update tailnet contact information. Each provided contact type (account/support/security) is PATCHed in parallel; per-type errors are returned alongside the successes so a partial failure doesn't lose the work that succeeded. On partial failure the response is data: { applied, failed } -- inspect data.failed for per-type error details.",
    annotations: {
      title: "Set contacts",
      readOnlyHint: false,
      // Can replace the security contact that breach notices go to.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      account: z.object({ email: z.email() }).optional().describe("Account contact email"),
      support: z.object({ email: z.email() }).optional().describe("Support contact email"),
      security: z.object({ email: z.email() }).optional().describe("Security contact email"),
    }),
    handler: async (input: {
      account?: { email: string };
      support?: { email: string };
      security?: { email: string };
    }) => {
      const types = (["account", "support", "security"] as const).filter((t) => input[t] !== undefined);
      if (types.length === 0) {
        throw new Error("No fields to update. Provide at least one of: account, support, security.");
      }
      // Run the per-type PATCHes in parallel -- they touch independent endpoints.
      const results = await Promise.all(
        types.map(async (contactType) => {
          const res = await apiPatch(
            `/tailnet/${tailnetSegment()}/contacts/${encPath(contactType)}`,
            input[contactType] as { email: string },
          );
          return { contactType, res };
        }),
      );
      const applied: Record<string, unknown> = {};
      const failed: Record<string, { status: number; error: string }> = {};
      for (const { contactType, res } of results) {
        if (res.ok) applied[contactType] = res.data ?? { status: res.status };
        else failed[contactType] = { status: res.status, error: res.error || `HTTP ${res.status}` };
      }
      const hasFailed = Object.keys(failed).length > 0;
      const hasApplied = Object.keys(applied).length > 0;
      if (hasFailed && !hasApplied) {
        const first = Object.values(failed)[0];
        return { ok: false, status: first.status, error: `Contact update failed: ${JSON.stringify(failed)}` };
      }
      // Shape note: returns {applied, failed} on partial failure, or just
      // `applied` on full success -- deliberately differs from
      // set_devices_authorized's {authorized, succeeded, failed} in devices.ts.
      // `applied` is a Record<type, data> map so any per-type response body
      // the PATCH returns is kept. The spec documents the 200 with no body,
      // and apiRequest returns no `data` for a 204 or an empty body, so a
      // bodiless success records { status } instead -- otherwise
      // JSON.stringify would drop the key and the caller could not tell the
      // type was applied. Devices share a uniform per-call result, so a flat
      // ID list suffices there.
      if (hasFailed) {
        return { ok: true, status: 200, data: { applied, failed } };
      }
      return { ok: true, status: 200, data: applied };
    },
  },
  {
    name: "tailscale_resend_contact_verification",
    description: "Resend the verification email for a tailnet contact.",
    annotations: {
      title: "Resend contact verification",
      readOnlyHint: false,
      destructiveHint: false,
      // Each call sends a separate verification email.
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      contactType: z.enum(["account", "support", "security"]).describe("The contact type to resend verification for"),
    }),
    handler: async (input: { contactType: "account" | "support" | "security" }) => {
      return apiPost(`/tailnet/${tailnetSegment()}/contacts/${encPath(input.contactType)}/resend-verification-email`);
    },
  },
] as const;
