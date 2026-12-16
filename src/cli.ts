/**
 * CLI subcommands for tailscale-mcp.
 * These run instead of the MCP server when a subcommand is passed.
 */

import { readFileSync } from "node:fs";
import { apiGet, apiPost, formatApiErrorData, tailnetSegment } from "./api.js";
import { envFlagOn } from "./env-flag.js";
import { filterTools, parseGroupList } from "./filter.js";

/**
 * What a 2xx body from POST /acl/validate means.
 *
 * A warnings-only body (openapi.yaml's validateSCIMGroupsNotSynced example) is
 * a failure like any other: upstream's gitops-pusher and the official Go
 * client both fail on a warning, and this CLI keeps that default. If an
 * opt-in override ever lands, the warnings-vs-failure distinction belongs here
 * -- and must stay narrow: the spec types `data` items as a bare `object`, so
 * an entry can report a real failure under a key this code has never seen.
 */
interface ValidationResult {
  valid: boolean;
  /** The API's own diagnostic. Absent only when `valid` is true. */
  message?: string;
  /** The rendered `data` array, when the body carried a non-empty one. */
  details?: string;
}

/**
 * Interpret a 2xx response body from POST /acl/validate.
 *
 * Tailscale returns HTTP 200 with `{}` (or an empty body) when the policy is
 * VALID, and a JSON object carrying a `message` -- e.g.
 * `{"message":"line 5, column 1: invalid literal: ..."}` -- when validation or
 * an ACL test fails. A failing `tests` block or a SCIM warning also attaches a
 * `data` array naming the user and the assertion (openapi.yaml, the
 * testsOrValidationFailed and validateSCIMGroupsNotSynced examples); it is
 * rendered into `details` by the same helper api.ts uses for error bodies.
 *
 * NOTE: an earlier version treated ANY non-empty body as a failure. That
 * rejected the `{}` success body and would have aborted every valid deploy with
 * "ACL validation failed: {}". The success contract is "empty or `{}`", not
 * "empty only" -- confirmed against Tailscale's documented validate behavior.
 */
function parseValidationError(rawBody: string | undefined): ValidationResult {
  const trimmed = rawBody?.trim();
  if (!trimmed) return { valid: true }; // empty body => valid
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Not JSON. validate's contract is JSON, so an unparseable non-empty body is
    // unexpected -- surface it verbatim rather than silently deploying.
    return { valid: false, message: trimmed };
  }
  // The expected shape is a plain JSON object: `{}` means valid; a `message` /
  // `error` field means invalid. Anything else -- array, string, number, null --
  // is an unexpected diagnostic, so fail closed and surface it rather than
  // deploying. (Note `typeof [] === "object"`, so arrays must be excluded
  // explicitly -- otherwise a JSON array would fall through as a fieldless
  // "object" and be mistaken for the `{}` success body.)
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false, message: trimmed };
  }
  const obj = parsed as Record<string, unknown>;
  const message =
    typeof obj.message === "string" && obj.message.length > 0
      ? obj.message
      : typeof obj.error === "string" && obj.error.length > 0
        ? obj.error
        : undefined;
  // `{}` (the success body), or an object with no error field, => valid. The
  // message is still what decides it, so a body carrying only `data` deploys --
  // matching the official Go client (policyfile.go returns nil when Message is
  // empty). No primary source shows the API emitting that shape; tightening it
  // is a behaviour change, held for the release that adds an override flag.
  if (message === undefined) return { valid: true };
  const details = formatApiErrorData(obj.data);
  return {
    valid: false,
    message,
    ...(details ? { details } : {}),
  };
}

/**
 * A CLI failure whose diagnostic has already been written to stderr by the
 * code that detected it (read failure, validation failure, deploy failure).
 *
 * Thrown instead of calling process.exit so an importing caller can catch it
 * -- an exit inside the exported functions made them uncomposable and killed
 * the host process from a library call. index.ts's runner treats this as
 * "reported": it exits 1 without printing a `Fatal:` wrapper, so the spawned
 * CLI's stderr and exit code stay byte-identical to the process.exit version.
 * Anything else reaching that catch (auth config, unexpected throws) still
 * gets the `Fatal:` line.
 *
 * No failure site sets process.exitCode: that would leak a non-zero exit into
 * an importing caller that caught the throw. index.ts's catch calls
 * process.exit(1) itself, so the CLI path loses nothing. Exported so that
 * catch can use instanceof rather than matching on the name.
 */
export class CliFailure extends Error {
  constructor() {
    super("CLI failure reported on stderr");
    this.name = "CliFailure";
  }
}

function readPolicyFile(filePath: string): string {
  try {
    const text = readFileSync(filePath, "utf-8");
    // Strip a leading U+FEFF. Every PowerShell redirect writes one --
    // `Out-File`, `Set-Content -Encoding utf8` and plain `>` all emit EF BB BF
    // on 5.1 -- as do several Windows editors, so a policy file produced on
    // Windows carries it more often than not. The byte goes on the wire ahead
    // of the first `{`, and the API's diagnostic for the rejection does not
    // name it, which leaves a policy that looks correct in every editor
    // failing for a reason nothing on screen shows. Nothing else changes: a
    // BOM-free file is returned as read, and the bytes after the BOM are still
    // sent verbatim, comments and trailing commas included.
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch (err) {
    // ERR_ACCESS_DENIED is the permission model refusing the read, not the
    // filesystem: the launcher's opt-in sandbox denies all file access and
    // applies to these subcommands too. Name the cause, since the sandbox's
    // switch is not visible from inside the sandbox. (The variable is named in
    // the README rather than here: release-metadata.test.ts treats every
    // env-var name in src/ as one the sandbox must grant.)
    const denied = (err as NodeJS.ErrnoException)?.code === "ERR_ACCESS_DENIED";
    const hint = denied
      ? " -- file access is denied by the tailscale-mcp permission sandbox; run this command with the sandbox off (README: Sandboxing)"
      : "";
    console.error(`Failed to read ${filePath}: ${err instanceof Error ? err.message : err}${hint}`);
    throw new CliFailure();
  }
}

/** POST the policy to /acl/validate; throws CliFailure (exit 1) on failure. */
async function validatePolicy(policy: string): Promise<void> {
  const validateRes = await apiPost(`/tailnet/${tailnetSegment()}/acl/validate`, undefined, {
    rawBody: policy,
    contentType: "application/hujson",
    acceptRaw: true,
    accept: "application/hujson",
  });
  if (!validateRes.ok) {
    // `||` with an `HTTP <status>` floor here and at every failure line below:
    // an empty-body failure (a bodiless 502 from a proxy) carries error:"",
    // which would otherwise print a diagnostic that names nothing.
    console.error(`ACL validation failed: ${validateRes.error || `HTTP ${validateRes.status}`}`);
    throw new CliFailure();
  }
  const validation = parseValidationError(validateRes.rawBody);
  if (!validation.valid) {
    // One write, not two: CI log viewers interleave stderr lines from
    // concurrent steps, and the per-user detail is unreadable detached from
    // the message it explains.
    console.error(`ACL validation failed: ${validation.message}${validation.details ? `\n${validation.details}` : ""}`);
    throw new CliFailure();
  }
}

export async function validateAcl(filePath: string): Promise<void> {
  const policy = readPolicyFile(filePath);
  await validatePolicy(policy);
  console.log("ACL policy is valid");
}

export async function deployAcl(filePath: string): Promise<void> {
  // This path bypasses index.ts's server-side registration, so it checks the
  // same TAILSCALE_READONLY / TAILSCALE_WRITE_GROUPS / load-filter knobs the
  // filtered server would: a deploy is an ACL write, refused unless the ACL
  // group is granted and registered.
  if (envFlagOn(process.env.TAILSCALE_READONLY)) {
    console.error("Refusing to deploy: TAILSCALE_READONLY is set. validate-acl still works.");
    throw new CliFailure();
  }
  const writeGroups = parseGroupList(process.env.TAILSCALE_WRITE_GROUPS);
  if (writeGroups && !writeGroups.includes("acl")) {
    console.error(
      `Refusing to deploy: TAILSCALE_WRITE_GROUPS=${JSON.stringify(writeGroups.join(","))} does not include "acl". validate-acl still works.`,
    );
    throw new CliFailure();
  }
  // Resolve the load filter with filterTools' own logic over a one-group registry
  // standing in for the acl group, so the gate cannot drift from the server side:
  // the ACL write tool is missing when TAILSCALE_PROFILE / TAILSCALE_TOOLS exclude
  // acl or when the load knob is unresolved (filterTools withholds every write).
  const loadFilter = filterTools(
    { acl: [{ name: "tailscale_update_acl", annotations: { readOnlyHint: false } }] },
    {
      tools: process.env.TAILSCALE_TOOLS,
      readonly: undefined,
      profile: process.env.TAILSCALE_PROFILE,
      writeGroups: undefined,
    },
  );
  if (!loadFilter.tools.some((t) => t.name === "tailscale_update_acl")) {
    // Name the load knob(s) actually responsible: a typo'd PROFILE (when no
    // valid TOOLS overrode it), an all-unknown TOOLS, or whichever filter applied
    // and excluded acl. Same precedence filterTools uses.
    const causes: string[] = [];
    if (loadFilter.appliedLoadFilter === "tools") causes.push("TAILSCALE_TOOLS");
    else if (loadFilter.appliedLoadFilter === "profile") causes.push("TAILSCALE_PROFILE");
    if (loadFilter.toolsAllUnknown) causes.push("TAILSCALE_TOOLS");
    if (loadFilter.unknownProfile && loadFilter.appliedLoadFilter !== "tools") causes.push("TAILSCALE_PROFILE");
    const named = [...new Set(causes)].join(" and ") || "TAILSCALE_PROFILE/TAILSCALE_TOOLS";
    console.error(
      `Refusing to deploy: ${named} does not load the "acl" group or did not resolve. validate-acl still works.`,
    );
    throw new CliFailure();
  }
  const policy = readPolicyFile(filePath);

  // Validate first, then fetch the ETag. The order is load-bearing twice over:
  // an invalid policy never burns the GET, and the If-Match guard's concurrent-
  // edit window (measured from the fetch below to the deploy) stays as short as
  // it can be. src/cli.test.ts's happy path pins the exact sequence POST /acl/validate,
  // GET /acl, POST /acl (method and full URL), so the order cannot silently invert.
  await validatePolicy(policy);

  // Fetch current ETag
  const getRes = await apiGet(`/tailnet/${tailnetSegment()}/acl`, { acceptRaw: true, accept: "application/hujson" });
  if (!getRes.ok || !getRes.etag) {
    console.error(
      `Failed to get current ACL: ${getRes.ok ? "no ETag returned" : getRes.error || `HTTP ${getRes.status}`}`,
    );
    throw new CliFailure();
  }

  // Deploy with ETag
  const deployRes = await apiPost(`/tailnet/${tailnetSegment()}/acl`, undefined, {
    rawBody: policy,
    contentType: "application/hujson",
    ifMatch: getRes.etag,
    acceptRaw: true,
    accept: "application/hujson",
  });
  if (!deployRes.ok) {
    if (deployRes.status === 412) {
      // If-Match rejected: someone (or something) changed the ACL between our
      // ETag fetch and this deploy. Deliberately no auto-retry -- refetching
      // and retrying would overwrite the concurrent edit, which is exactly
      // what the guard exists to prevent.
      console.error(
        "ACL deploy failed: the tailnet ACL changed between the ETag fetch and the deploy (concurrent edit). " +
          `Re-run to retry against the current version. (${deployRes.error || `HTTP ${deployRes.status}`})`,
      );
    } else {
      console.error(`ACL deploy failed: ${deployRes.error || `HTTP ${deployRes.status}`}`);
    }
    throw new CliFailure();
  }

  console.log("ACL deployed successfully");
}
