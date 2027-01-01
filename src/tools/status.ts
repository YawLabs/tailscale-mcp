import { z } from "zod";
import { type ApiResponse, apiGet, getAuthSummary, getTailnet, tailnetSegment } from "../api.js";

/**
 * Build the data-shape returned by both the `tailscale_status` tool and the
 * `tailnet-status` resource (server-wiring.ts). The two surfaces wrap the
 * result differently (ApiResponse envelope vs MCP resource shape) but the
 * inner composition is identical -- centralising it here keeps the `?? null`
 * and errors-bag rules in one place so they can't drift between the surfaces.
 *
 * `?? null` (not `?? 0`): the request succeeded but the body was missing a
 * `devices` array (204 / empty content-length / unexpected shape). Reporting
 * `0` in that case would be confidently wrong; null signals "unknown" so the
 * caller doesn't conflate it with an actually-empty tailnet.
 *
 * Lives in tools/status.ts (not server-wiring.ts) so the dependency direction
 * is "wiring depends on tools", matching the rest of the codebase.
 */
export function composeTailnetStatusData(
  devicesRes: ApiResponse<{ devices?: unknown[] }>,
  settingsRes: ApiResponse<Record<string, unknown>>,
  extras: Record<string, unknown> = {},
): Record<string, unknown> {
  // Strip reserved keys from extras up front: deviceCount / settings / errors
  // are the helper's contract, not the caller's. Without this, a caller passing
  // `errors: {...}` in extras would have it survive when both sub-fetches
  // succeed -- the conditional assignment below only runs when there ARE
  // errors, leaving the leaked extras.errors in place.
  const { deviceCount: _deviceCount, settings: _settings, errors: _errors, ...safeExtras } = extras;
  const data: Record<string, unknown> = {
    ...safeExtras,
    deviceCount: devicesRes.ok ? (devicesRes.data?.devices?.length ?? null) : null,
    settings: settingsRes.ok ? settingsRes.data : null,
  };
  const errors: Record<string, string> = {};
  if (!devicesRes.ok) errors.devices = devicesRes.error || `HTTP ${devicesRes.status}`;
  if (!settingsRes.ok) errors.settings = settingsRes.error || `HTTP ${settingsRes.status}`;
  if (Object.keys(errors).length > 0) data.errors = errors;
  return data;
}

/**
 * The two requests behind both status surfaces, in ONE place. The tool and the
 * `tailnet-status` resource used to each carry their own copy of this Promise.all,
 * so a change to the query (the `fields` value below, or the settings path) had to
 * be remembered twice.
 *
 * `fields=default`, not the `fields=id` both copies used to send: the OpenAPI spec
 * documents exactly two values, `all` and `default`, and `id` is neither. Only
 * `devices.length` is read here, so the documented limited set gives the same count
 * whether or not the API ever honoured `id` as a projection.
 */
export function fetchTailnetStatusInputs(): Promise<
  [ApiResponse<{ devices?: unknown[] }>, ApiResponse<Record<string, unknown>>]
> {
  return Promise.all([
    apiGet<{ devices?: unknown[] }>(`/tailnet/${tailnetSegment()}/devices?fields=default`),
    apiGet<Record<string, unknown>>(`/tailnet/${tailnetSegment()}/settings`),
  ]);
}

export const statusTools = [
  {
    name: "tailscale_status",
    description:
      "Check that the Tailscale API connection is working. Returns the configured tailnet identifier (TAILSCALE_TAILNET, or '-' when unset, meaning the credentials' own tailnet), device count, the credential mode in use (API key or OAuth, plus any OAuth scopes/API-only tailnet requested), and confirms authentication is valid. Most 403s are a missing OAuth scope, so compare the reported auth mode against the scopes your tailnet areas need. Use this to verify setup.",
    annotations: {
      title: "Check API status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      const [devicesRes, settingsRes] = await fetchTailnetStatusInputs();

      // If both calls fail, auth itself is likely broken -- fast-fail so the caller
      // sees the underlying error verbatim (401s include the Windows env-var hint).
      // The devices envelope carries the failure (status + error formatting); when
      // the settings fetch failed differently, append its error so a settings-only
      // root cause is not dropped -- composeTailnetStatusData below only carries
      // errors.settings when at least one call succeeded.
      if (!devicesRes.ok && !settingsRes.ok) {
        if (settingsRes.error === devicesRes.error && settingsRes.status === devicesRes.status) {
          return devicesRes;
        }
        return {
          ...devicesRes,
          error: `${devicesRes.error || `HTTP ${devicesRes.status}`} (the settings fetch also failed: ${settingsRes.error || `HTTP ${settingsRes.status}`})`,
        };
      }

      // BOTH reads must succeed to call authentication valid. One 200 only proves
      // SOME request authenticated; a devices 403/502 or a settings 403 is a
      // broken status call however healthy the other half looked.
      const data = composeTailnetStatusData(devicesRes, settingsRes, {
        connected: devicesRes.ok && settingsRes.ok,
        tailnet: getTailnet(),
        auth: getAuthSummary(),
      });

      return { ok: true, status: 200, data };
    },
  },
] as const;
