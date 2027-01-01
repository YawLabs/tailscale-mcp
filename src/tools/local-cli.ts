// Tool definitions for the local tailscale CLI. The execFile runner and
// concurrency cap live in ../local-cli-runner.ts.
import * as net from "node:net";
import { z } from "zod";
import { runTailscaleCli } from "../local-cli-runner.js";

// Validate a ping target client-side: hostname, IP, or MagicDNS name. The
// CLI is invoked via execFile (array-form args, no shell) so the validation
// is defense-in-depth -- but a clear server-side error message beats a
// confusing CLI exit, and rejecting malformed labels (leading hyphen,
// consecutive dots, empty labels) at the schema layer surfaces user mistakes
// faster than waiting for tailscale CLI to complain. The handler repeats the
// check because tests and any schema-bypassing caller reach it directly, and
// the check is what keeps a "-c"-style target from being read as a CLI flag.
const HOSTNAME_LABEL = /^[a-zA-Z0-9]([a-zA-Z0-9_-]*[a-zA-Z0-9])?$/;

const PING_TARGET_RULE =
  "must be a hostname, IP, or MagicDNS name (letters, digits, dots, hyphens, underscores, or an IPv4/IPv6 literal; max 253 chars)";

function isValidPingTarget(s: string): boolean {
  if (s.length === 0 || s.length > 253) return false;
  if (net.isIP(s)) return true;
  // Per-label rules: 1-63 chars, alphanumeric at start and end, hyphens or
  // underscores allowed in the middle. RFC 1123 strict on hyphens; we allow
  // underscores in the middle because MagicDNS occasionally uses them, but
  // a label of just `_` is never valid.
  const labels = s.split(".");
  return labels.every((label) => label.length >= 1 && label.length <= 63 && HOSTNAME_LABEL.test(label));
}

// `tailscale ip` also takes a service name, which is spelled `svc:<name>` --
// the colon is exactly what isValidPingTarget rejects (it keeps a ping target
// from being read as a flag), so service names get their own shape check here.
// The part after `svc:` follows the same hostname rules as any other target.
function isValidIpTarget(s: string): boolean {
  if (s.startsWith("svc:")) return isValidPingTarget(s.slice(4));
  return isValidPingTarget(s);
}

/**
 * The extra advice tailscale_local_status appends to a failed run. Exported so
 * the queue-wait case (which otherwise costs a 31s wait to reach through the
 * handler) can be pinned directly.
 */
export function localStatusHint(result: { ok: boolean; kind?: string; error?: string }): string | null {
  if (result.ok) return null;
  if (result.kind === "output-limit") return " Retry with peers:false or activeOnly:true.";
  // A queue wait is NOT a slow status call -- it means four other spawns are
  // still running -- so the peer-map advice does not apply and is left off.
  if (result.kind === "queue-timeout") return null;
  if (result.kind === "timeout") return ". On a large tailnet this is usually the peer map -- retry with peers:false.";
  return null;
}

export const localCliTools = [
  {
    name: "tailscale_local_status",
    description:
      "Get this machine's view of its tailnet -- own connection state, peers it can see, DERP region, MagicDNS suffix, etc. Shells out to the local `tailscale` binary; distinct from the admin-API status tool, which queries the admin API for tailnet-wide info. Read a peer's path in decision order: direct when `CurAddr` is set, peer-relayed when `PeerRelay` is set, otherwise DERP via the region named in `Relay`. `Relay` is the peer's home DERP region and is populated either way, so a non-empty `Relay` on its own does not mean the traffic is relayed. The `Peer` map is what makes this response scale with the tailnet rather than with the request; `peers` and `activeOnly` narrow it. Requires the tailscale CLI installed locally and TAILSCALE_LOCAL_CLI=1.",
    annotations: {
      title: "Local tailscale status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      peers: z
        .boolean()
        .optional()
        .describe(
          "Set false to omit the `Peer` map (`--peers=false`), leaving this node's own state -- `Self`, `BackendState`, `Health`, `CurrentTailnet` and the rest of the top level. Omit it for the CLI's default, which includes peers.",
        ),
      activeOnly: z
        .boolean()
        .optional()
        .describe(
          "Set true to keep only peers with an active session (`--active`) -- upstream defines that as a packet sent to the peer in roughly the last two minutes. Omit it to get every peer.",
        ),
    }),
    handler: async (input: { peers?: boolean; activeOnly?: boolean } = {}) => {
      // Both flags apply in JSON mode: --peers=false swaps in the peerless
      // status call BEFORE the JSON branch, and --active deletes the inactive
      // peers inside it. --self is applied in text mode only, and --web /
      // --listen / --browser start a server, so none of those are exposed.
      // The `=` form is required -- Go's flag package does not read a separate
      // value for a boolean. The default parameter keeps a bare call (no input
      // object at all) producing the argv this tool has always sent.
      const args = ["status", "--json"];
      if (input.peers === false) args.push("--peers=false");
      if (input.activeOnly) args.push("--active");
      const result = await runTailscaleCli(args, { parseJson: true });
      // The runner's overflow message ends "narrow the query if the command
      // supports it". This one supports it, so name the inputs that do it
      // rather than leaving the caller to go find them. The timeout hint names
      // only peers:false because `--active` filters peers already in hand and
      // cannot make a slow call finish.
      const hint = localStatusHint(result);
      return hint ? { ...result, error: `${result.error}${hint}` } : result;
    },
  },
  {
    name: "tailscale_ping",
    description:
      "Probe latency to another tailnet node from this machine. Useful for connectivity debugging -- shows whether the path is direct or DERP-relayed, plus RTT. Returns the CLI's text output verbatim.",
    annotations: {
      title: "Tailscale ping",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      target: z
        .string()
        .refine(isValidPingTarget, { message: `Invalid ping target: ${PING_TARGET_RULE}.` })
        .describe(
          "Target hostname, IP, or MagicDNS name (e.g. 'my-laptop', '100.64.0.1', 'my-laptop.tail-scale.ts.net')",
        ),
      count: z
        .number()
        .int()
        .positive()
        .max(20)
        .optional()
        .describe(
          "Number of ping attempts (max 20). If omitted, no -c flag is passed and the tailscale CLI uses its built-in default (retries until a direct path is found, typically <10 attempts). Higher explicit counts give a more complete latency picture but block the tool call for longer.",
        ),
    }),
    handler: async (input: { target: string; count?: number }) => {
      if (!isValidPingTarget(input.target)) {
        throw new Error(`Invalid ping target ${JSON.stringify(input.target)}: ${PING_TARGET_RULE}.`);
      }
      const args = ["ping"];
      if (input.count !== undefined) args.push("-c", String(input.count));
      args.push(input.target);
      // A high explicit count advertises longer blocking, so scale the budget
      // past the 30s default instead of killing a legitimate ping mid-run.
      const timeoutMs = input.count !== undefined ? Math.min(120_000, 15_000 + input.count * 5_000) : undefined;
      return runTailscaleCli(args, timeoutMs !== undefined ? { timeoutMs } : {});
    },
  },
  {
    name: "tailscale_netcheck",
    description:
      "Run Tailscale's network connectivity diagnostics from this machine: NAT type, DERP region latency map, IPv4/IPv6 support, UPnP/PMP/PCP status. Equivalent to `tailscale netcheck --format=json`. Useful when an agent reports flaky connectivity and you want to know whether to point fingers at the NAT, the upstream, or DERP.",
    annotations: {
      title: "Tailscale netcheck",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => runTailscaleCli(["netcheck", "--format=json"], { parseJson: true }),
  },
  {
    name: "tailscale_local_version",
    description:
      "Get the version of the local `tailscale` binary. Different from the control plane / admin API version. Use this when filing a bug to report the client version actually in use.",
    annotations: {
      title: "Tailscale CLI version",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => runTailscaleCli(["version"]),
  },
  // The two tools below need a tailscale client >= 1.102.1 (both subcommands
  // landed in that release). On an older binary the CLI exits non-zero with
  // "unknown subcommand", which runTailscaleCli surfaces verbatim as the error
  // -- an accurate, self-explaining failure, so there is no version pre-check
  // here. Deliberately NOT passing --json: neither subcommand's flag support is
  // verified across versions, and an unsupported flag would turn a working text
  // response into a hard failure. Text output is the safe contract.
  {
    name: "tailscale_local_whoami",
    description:
      "Show which Tailscale user and device this machine is currently authenticated as. Useful for confirming an agent host is enrolled under the identity you expect before trusting its access. Requires tailscale >= 1.102.1; returns the CLI's text output verbatim.",
    annotations: {
      title: "Tailscale whoami",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => runTailscaleCli(["whoami"]),
  },
  {
    name: "tailscale_local_service_list",
    description:
      "List the Tailscale Services visible to THIS node. Complements the admin-side service tools (list, get, update and approval), which report what the tailnet has configured -- this reports what this machine can actually see and reach, which is the difference that matters when debugging a service that 'exists' but is unreachable. Requires tailscale >= 1.102.1; returns the CLI's text output verbatim.",
    annotations: {
      title: "Tailscale service list (local)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => runTailscaleCli(["service", "list"]),
  },
  {
    name: "tailscale_local_whois",
    description:
      "Identify the machine and user behind a Tailscale IP address (v4 or v6), as this node sees them. `tailscale whois --json <ip>`. Returns the parsed JSON.",
    annotations: {
      title: "Tailscale whois (local)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      ip: z
        .string()
        .trim()
        .refine((v) => net.isIP(v) !== 0, "Must be an IPv4 or IPv6 address")
        .describe("The Tailscale IP address to identify (e.g. '100.64.0.1')"),
    }),
    handler: async (input: { ip: string }) => {
      if (net.isIP(input.ip) === 0) {
        throw new Error(`Invalid IP address ${JSON.stringify(input.ip)}: must be an IPv4 or IPv6 address.`);
      }
      return runTailscaleCli(["whois", "--json", input.ip], { parseJson: true });
    },
  },
  {
    name: "tailscale_local_ip",
    description:
      "List this node's Tailscale IP addresses, or resolve a peer or service hostname to its addresses, via `tailscale ip`. Returns the CLI's text output (one address per line).",
    annotations: {
      title: "Tailscale ip (local)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      target: z
        .string()
        .optional()
        .refine(
          (v) => v === undefined || isValidIpTarget(v),
          "Must be a hostname, MagicDNS name, IP, or svc:<name> service name",
        )
        .describe(
          "Optional peer or service hostname (or svc:<name> service name) to resolve; omit for this node's own addresses",
        ),
      family: z.enum(["4", "6"]).optional().describe("Restrict to IPv4 ('4') or IPv6 ('6') addresses"),
    }),
    handler: async (input: { target?: string; family?: "4" | "6" }) => {
      const args = ["ip"];
      if (input.family === "4") args.push("-4");
      if (input.family === "6") args.push("-6");
      if (input.target !== undefined) {
        if (!isValidIpTarget(input.target)) {
          throw new Error(
            `Invalid target ${JSON.stringify(input.target)}: ${PING_TARGET_RULE}, or svc:<name> for a service.`,
          );
        }
        args.push(input.target);
      }
      return runTailscaleCli(args);
    },
  },
  {
    name: "tailscale_dns_status",
    description:
      "Report how DNS is resolving on this machine: whether MagicDNS is in use, the tailnet's MagicDNS suffix, split-DNS routes, and the OS resolver configuration. Equivalent to `tailscale dns status --json`.",
    annotations: {
      title: "Tailscale dns status (local)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => runTailscaleCli(["dns", "status", "--json"], { parseJson: true }),
  },
  {
    name: "tailscale_dns_query",
    description:
      "Resolve a DNS name through Tailscale's local resolver (`tailscale dns query --json <name> [type]`). Reports the answer, query type, and response code.",
    annotations: {
      title: "Tailscale dns query (local)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z
        .string()
        .trim()
        .min(1)
        .refine((v) => isValidPingTarget(v), "Must be a DNS name")
        .describe("The DNS name to query (e.g. 'my-laptop' or 'example.com')"),
      // The CLI's own accepted set: CAA and ANY are rejected with
      // "unknown DNS message type" (probed against 1.104.6), so they are not
      // offered here.
      type: z
        .enum(["A", "AAAA", "CNAME", "MX", "NS", "PTR", "SRV", "TXT", "SOA"])
        .optional()
        .describe("DNS record type (default A)"),
    }),
    handler: async (input: { name: string; type?: string }) => {
      if (!isValidPingTarget(input.name)) {
        throw new Error(`Invalid DNS name ${JSON.stringify(input.name)}: ${PING_TARGET_RULE}.`);
      }
      const args = ["dns", "query", "--json", input.name];
      if (input.type !== undefined) args.push(input.type);
      return runTailscaleCli(args, { parseJson: true });
    },
  },
  {
    name: "tailscale_lock_status",
    description:
      "Report whether Tailnet Lock is enabled for this node's tailnet and this node's tailnet-lock public key (`tailscale lock status --json`). Reads only: this does not change lock state.",
    annotations: {
      title: "Tailscale lock status (local)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => runTailscaleCli(["lock", "status", "--json"], { parseJson: true }),
  },
  {
    name: "tailscale_lock_log",
    description:
      "List recent tailnet-lock changes this node knows about (`tailscale lock log --json [--limit N]`), newest first. Reads only. On a node whose tailnet has Tailnet Lock disabled the CLI exits non-zero with 'Tailnet Lock is not enabled', which is surfaced verbatim.",
    annotations: {
      title: "Tailscale lock log (local)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      limit: z
        .number()
        .int()
        .positive()
        .max(500)
        .optional()
        .describe("Maximum number of updates to list (default 50 per the CLI)"),
    }),
    handler: async (input: { limit?: number }) => {
      const args = ["lock", "log", "--json"];
      if (input.limit !== undefined) args.push("--limit", String(input.limit));
      return runTailscaleCli(args, { parseJson: true });
    },
  },
  // Serve and funnel: status-only. Both subcommands have a mutating sibling
  // (`serve reset`, `serve --https=N <target>`, `funnel reset`, `funnel ...`),
  // which these tools deliberately do NOT expose -- an LLM-driven call must not
  // be able to publish a local port to the tailnet or the internet. Status is a
  // plain read.
  //
  // `--json` verified present on both, probed against client 1.104.6:
  // `tailscale serve status --help` and `tailscale funnel status --help` both
  // document `status [--json]`, and both invocations on a node with nothing
  // configured exit 0 printing `{}` -- so an empty object is a valid success,
  // not a "no configuration" error.
  {
    name: "tailscale_local_serve_status",
    description:
      "Report this node's Tailscale Serve configuration (`tailscale serve status --json`): which ports, handlers, paths, and local proxies are exposed within the tailnet. Reads only -- the mutating `serve` subcommands (reset, --https=N, set-config, ...) are not exposed. An empty object `{}` means nothing is currently served. Requires the tailscale CLI locally and TAILSCALE_LOCAL_CLI=1.",
    annotations: {
      title: "Tailscale serve status (local)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => runTailscaleCli(["serve", "status", "--json"], { parseJson: true }),
  },
  {
    name: "tailscale_local_funnel_status",
    description:
      "Report this node's Tailscale Funnel configuration (`tailscale funnel status --json`): which ports/handlers are exposed to the public internet, as opposed to tailnet-only serve. Reads only -- the mutating `funnel` subcommands (reset, --https=N, ...) are not exposed. An empty object `{}` means nothing is currently funneled. Requires the tailscale CLI locally and TAILSCALE_LOCAL_CLI=1.",
    annotations: {
      title: "Tailscale funnel status (local)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => runTailscaleCli(["funnel", "status", "--json"], { parseJson: true }),
  },
] as const;
