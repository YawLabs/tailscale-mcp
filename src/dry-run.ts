import type { ApiResponse } from "./api.js";

/**
 * Shared shape for `dryRun: true` on destructive tools.
 *
 * A dry run sends NO write request: it validates the inputs locally (and may
 * run a read-only lookup to report what would be affected) and returns the plan
 * under `data` with `dryRun: true` so a caller can tell a preview from a real
 * write. Callers omit the flag (or pass false) to apply the change.
 */
export function dryRunResponse(tool: string, details: Record<string, unknown>): ApiResponse {
  return {
    ok: true,
    status: 200,
    data: {
      dryRun: true,
      tool,
      ...details,
      note: "Dry run: no write request was sent. Re-run without dryRun: true to apply these changes.",
    },
  };
}
