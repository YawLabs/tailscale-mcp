import { z } from "zod";
import { apiGet, apiPatch, apiPost, apiPut, tailnetSegment } from "../api.js";
import { dryRunResponse } from "../dry-run.js";

// The top-level fields of the API's unified DNS configuration object (the Go
// client's DNSConfiguration struct). Only these are carried over from a merge
// read into the write body.
const DNS_CONFIG_FIELDS = ["nameservers", "searchPaths", "splitDNS", "preferences"] as const;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Overlay the caller's supplied fields onto the current DNS configuration.
 *
 * `preferences` is an object of independent booleans, so it is merged key by
 * key: supplying `magicDNS` must not reset `overrideLocalDNS`. The other three
 * fields are collections (nameservers, searchPaths, splitDNS) and merging
 * collections is ambiguous -- a union of nameservers, or a deep-merge of a
 * splitDNS map, has no single obviously-right answer (does a supplied domain
 * list extend or replace the existing resolvers for that domain?) -- so a
 * supplied collection REPLACES the current one wholesale, and an omitted one is
 * kept as it was.
 */
function mergeDnsConfiguration(current: JsonRecord, supplied: JsonRecord): JsonRecord {
  const merged: JsonRecord = {};
  for (const field of DNS_CONFIG_FIELDS) {
    if (current[field] !== undefined) merged[field] = current[field];
  }
  for (const field of DNS_CONFIG_FIELDS) {
    const value = supplied[field];
    if (value === undefined) continue;
    if (field !== "preferences") {
      // Collection field: the supplied value replaces the current one wholesale.
      merged[field] = value;
      continue;
    }
    const currentPreferences = isRecord(current.preferences) ? current.preferences : {};
    const suppliedPreferences: JsonRecord = {};
    if (isRecord(value)) {
      for (const [prefKey, prefValue] of Object.entries(value)) {
        if (prefValue !== undefined) suppliedPreferences[prefKey] = prefValue;
      }
    }
    merged.preferences = { ...currentPreferences, ...suppliedPreferences };
  }
  return merged;
}

export const dnsTools = [
  {
    name: "tailscale_get_nameservers",
    description: "Get the DNS nameservers configured for your tailnet.",
    annotations: {
      title: "Get nameservers",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      return apiGet(`/tailnet/${tailnetSegment()}/dns/nameservers`);
    },
  },
  {
    name: "tailscale_set_nameservers",
    description:
      "Set the DNS nameservers for your tailnet. Replaces all existing nameservers. Removing every nameserver may also change MagicDNS: the API reference says it is switched off, while Tailscale's current MagicDNS docs say a nameserver is no longer required -- check `magicDNS` in the response.",
    annotations: {
      title: "Set nameservers",
      readOnlyHint: false,
      // Replace-all: `[]` clears tailnet DNS resolution rather than leaving the
      // current nameservers in place.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      dns: z.array(z.string()).describe("List of DNS server IP addresses (e.g. ['8.8.8.8', '1.1.1.1'])"),
    }),
    handler: async (input: { dns: string[] }) => {
      return apiPost(`/tailnet/${tailnetSegment()}/dns/nameservers`, { dns: input.dns });
    },
  },
  {
    name: "tailscale_get_search_paths",
    description: "Get the DNS search paths configured for your tailnet.",
    annotations: {
      title: "Get DNS search paths",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      return apiGet(`/tailnet/${tailnetSegment()}/dns/searchpaths`);
    },
  },
  {
    name: "tailscale_set_search_paths",
    description: "Set the DNS search paths for your tailnet. Replaces all existing search paths.",
    annotations: {
      title: "Set DNS search paths",
      readOnlyHint: false,
      // Replace-all: `[]` clears every configured search domain.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      searchPaths: z.array(z.string()).describe("List of DNS search domains (e.g. ['example.com', 'internal.corp'])"),
    }),
    handler: async (input: { searchPaths: string[] }) => {
      return apiPost(`/tailnet/${tailnetSegment()}/dns/searchpaths`, {
        searchPaths: input.searchPaths,
      });
    },
  },
  {
    name: "tailscale_get_split_dns",
    description: "Get the split DNS configuration for your tailnet.",
    annotations: {
      title: "Get split DNS",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      return apiGet(`/tailnet/${tailnetSegment()}/dns/split-dns`);
    },
  },
  {
    name: "tailscale_set_split_dns",
    description:
      "Set split DNS configuration. Maps domains to specific nameservers. Replaces the entire split DNS configuration: a domain you leave out is removed, and an empty object clears every domain. Per the API reference, setting a domain to null clears that domain's nameservers.",
    annotations: {
      title: "Set split DNS",
      readOnlyHint: false,
      // Replace-all (PUT): every domain absent from the map is dropped, so `{}`
      // clears the whole split DNS config. The PATCH sibling below merges instead.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      // `.nullable()` per the spec's SplitDns schema, which types each value as
      // an array OR null. Forwarded verbatim below, so null reaches the API as
      // JSON null rather than being pruned.
      splitDns: z
        .record(z.string(), z.array(z.string()).nullable())
        .describe(
          'Map of domain to nameserver list, or to null to clear that domain (e.g. { "corp.example.com": ["10.0.0.1"], "old.example.com": null })',
        ),
    }),
    handler: async (input: { splitDns: Record<string, string[] | null> }) => {
      return apiPut(`/tailnet/${tailnetSegment()}/dns/split-dns`, input.splitDns);
    },
  },
  {
    name: "tailscale_get_dns_preferences",
    description: "Get DNS preferences for your tailnet, including whether MagicDNS is enabled.",
    annotations: {
      title: "Get DNS preferences",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      return apiGet(`/tailnet/${tailnetSegment()}/dns/preferences`);
    },
  },
  {
    name: "tailscale_set_dns_preferences",
    description:
      "Set DNS preferences for your tailnet, such as enabling or disabling MagicDNS. The API reference says enabling can fail when the tailnet has no nameservers; if it does, add one with the set-nameservers tool first.",
    annotations: {
      title: "Set DNS preferences",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      magicDNS: z.boolean().describe("Whether to enable MagicDNS"),
    }),
    handler: async (input: { magicDNS: boolean }) => {
      return apiPost(`/tailnet/${tailnetSegment()}/dns/preferences`, {
        magicDNS: input.magicDNS,
      });
    },
  },
  {
    name: "tailscale_update_split_dns",
    description:
      "Partially update split DNS configuration. Merges the provided domains with the existing config -- only the specified domains are changed, others are untouched. To remove a domain, set it to null: that is the idiom the API reference documents. An empty array is also accepted and forwarded as-is -- it is what Tailscale's Terraform provider sends.",
    annotations: {
      title: "Update split DNS (partial)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      // Nullable for the same reason as the PUT sibling above: the spec's
      // SplitDns body types each value as an array OR null, and null is how it
      // documents clearing a domain.
      splitDns: z
        .record(z.string(), z.array(z.string()).nullable())
        .describe(
          'Map of domain to nameserver list to merge, or to null to remove that domain (e.g. { "new.example.com": ["10.0.0.3"], "old.example.com": null }). Only specified domains are changed.',
        ),
    }),
    handler: async (input: { splitDns: Record<string, string[] | null> }) => {
      return apiPatch(`/tailnet/${tailnetSegment()}/dns/split-dns`, input.splitDns);
    },
  },
  {
    name: "tailscale_get_dns_configuration",
    description:
      "Get the unified DNS configuration for your tailnet, including nameservers, search paths, split DNS, and MagicDNS preference in a single call.",
    annotations: {
      title: "Get DNS configuration (unified)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      return apiGet(`/tailnet/${tailnetSegment()}/dns/configuration`);
    },
  },
  {
    name: "tailscale_set_dns_configuration",
    description:
      "Set the unified DNS configuration for your tailnet in a single call. Replaces all DNS settings (nameservers, search paths, split DNS, MagicDNS preference). This is a replace-all endpoint: pass every top-level field you want to keep, because a field you omit may be cleared rather than left alone.\n\nThe request body uses the API's own field names: nameservers (array of {address, useWithExitNode?}), splitDNS (domain -> array of resolver objects), searchPaths (array of strings), preferences ({magicDNS, overrideLocalDNS}).\n\nRead-merge mode: pass merge: true to read the current configuration first and overlay only the fields you supply, so fields you omit are kept. In that mode `preferences` is merged key by key (supplying magicDNS leaves overrideLocalDNS alone), while nameservers, searchPaths and splitDNS are replaced wholesale by the value you supply -- merging collections is ambiguous, so a supplied collection becomes the complete new value and an omitted one is kept as-is. If the read fails, its error envelope is returned and nothing is written. Merge also FAILS CLOSED when the read succeeds but is unusable (an empty or unexpected body with none of nameservers, searchPaths, splitDNS, preferences): an ok:false error is returned and no POST is sent, rather than merging against an empty object and wiping the omitted fields.\n\nPass dryRun: true to preview: no write is sent, and the exact body that would be POSTed is returned under `body` (with the merged body computed when merge is true).",
    annotations: {
      title: "Set DNS configuration (unified)",
      readOnlyHint: false,
      // Replace-all across every DNS setting at once -- a superset of the wipe
      // the individual setters above can do. The merge mode narrows this to the
      // supplied fields, but the supplied ones still overwrite.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      nameservers: z
        .array(
          z.object({
            address: z.string().min(1).describe("Nameserver IP address"),
            useWithExitNode: z.boolean().optional().describe("Use this nameserver with exit nodes"),
          }),
        )
        .optional()
        .describe("Nameservers for the tailnet (array of {address, useWithExitNode?})"),
      searchPaths: z.array(z.string()).optional().describe("List of DNS search domains"),
      splitDNS: z
        .record(
          z.string(),
          z.array(
            z.object({
              address: z.string().min(1).describe("Nameserver IP address"),
              useWithExitNode: z.boolean().optional().describe("Use this nameserver with exit nodes"),
            }),
          ),
        )
        .optional()
        .describe("Map of domain to resolver objects for split DNS"),
      preferences: z
        .object({
          magicDNS: z.boolean().optional().describe("Whether to enable MagicDNS"),
          overrideLocalDNS: z.boolean().optional().describe("Whether to override local DNS"),
        })
        .optional()
        .describe("DNS preferences"),
      merge: z
        .boolean()
        .optional()
        .describe(
          "Read the current configuration first and overlay the fields supplied here onto it, so omitted fields are kept. `preferences` merges key by key; nameservers, searchPaths and splitDNS replace the current value wholesale when supplied. Default false (replace-all).",
        ),
      dryRun: z
        .boolean()
        .optional()
        .describe("Validate and report the body that would be POSTed without sending the write. Default false."),
    }),
    // Body shape from the official Go client's DNSConfiguration struct
    // (tailscale-client-go-v2 dns.go): nameservers, splitDNS, searchPaths,
    // preferences. The earlier revision sent dns/splitDns/magicDNS, which the
    // API does not define; this matches the GET response this tool's sibling
    // returns.
    handler: async (input: {
      nameservers?: { address: string; useWithExitNode?: boolean }[];
      searchPaths?: string[];
      splitDNS?: Record<string, { address: string; useWithExitNode?: boolean }[]>;
      preferences?: { magicDNS?: boolean; overrideLocalDNS?: boolean };
      merge?: boolean;
      dryRun?: boolean;
    }) => {
      const supplied: Record<string, unknown> = {};
      for (const field of DNS_CONFIG_FIELDS) {
        const value = input[field];
        if (value !== undefined) supplied[field] = value;
      }
      if (Object.keys(supplied).length === 0) {
        throw new Error(
          "No fields to update. Provide at least one of: nameservers, searchPaths, splitDNS, preferences.",
        );
      }
      const merge = input.merge === true;
      const path = `/tailnet/${tailnetSegment()}/dns/configuration`;
      let body: Record<string, unknown> = supplied;
      if (merge) {
        // The POST is a replace-all, so read first and overlay the supplied
        // fields onto the current configuration. A failed read returns its
        // envelope unchanged -- the same read-merge-PUT shape as
        // tailscale_update_service -- rather than risk a partial write.
        const current = await apiGet(path);
        if (!current.ok) return current;
        // Fail closed when the read is unusable. apiRequest returns ok:true with
        // no `data` for an empty 2xx body, and a non-object (array, scalar) is
        // equally unreadable; merging against {} would drop every omitted field
        // and the POST is a replace-all, so that silence would wipe them.
        // A real configuration always carries at least one of DNS_CONFIG_FIELDS.
        const currentData = current.data;
        if (!isRecord(currentData) || !DNS_CONFIG_FIELDS.some((field) => currentData[field] !== undefined)) {
          return {
            ok: false,
            status: current.status,
            error:
              "could not read the current DNS configuration to merge against (empty or unexpected response), so no update was sent",
          };
        }
        body = mergeDnsConfiguration(currentData, supplied);
      }
      if (input.dryRun === true) {
        return dryRunResponse("tailscale_set_dns_configuration", { merge, body });
      }
      return apiPost(path, body);
    },
  },
] as const;
