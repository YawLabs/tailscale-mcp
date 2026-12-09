import { z } from "zod";
import { apiGet, apiPatch, apiPost, apiPut, getTailnet } from "../api.js";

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
      return apiGet(`/tailnet/${getTailnet()}/dns/nameservers`);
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
      return apiPost(`/tailnet/${getTailnet()}/dns/nameservers`, { dns: input.dns });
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
      return apiGet(`/tailnet/${getTailnet()}/dns/searchpaths`);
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
      return apiPost(`/tailnet/${getTailnet()}/dns/searchpaths`, {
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
      return apiGet(`/tailnet/${getTailnet()}/dns/split-dns`);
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
      return apiPut(`/tailnet/${getTailnet()}/dns/split-dns`, input.splitDns);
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
      return apiGet(`/tailnet/${getTailnet()}/dns/preferences`);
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
      return apiPost(`/tailnet/${getTailnet()}/dns/preferences`, {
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
      return apiPatch(`/tailnet/${getTailnet()}/dns/split-dns`, input.splitDns);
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
      return apiGet(`/tailnet/${getTailnet()}/dns/configuration`);
    },
  },
  {
    name: "tailscale_set_dns_configuration",
    description:
      "Set the unified DNS configuration for your tailnet in a single call. Replaces all DNS settings (nameservers, search paths, split DNS, MagicDNS preference). This is a replace-all endpoint: pass every top-level field you want to keep, because a field you omit may be cleared rather than left alone.\n\nWARNING: the wire field names this tool sends (dns, splitDns, magicDNS) are NOT verified against the live API and may not be the names it defines. If the API ignores them, a successful call could write an EMPTY configuration and wipe the tailnet's DNS settings. Always read the result back with the get-DNS-configuration tool after calling this tool.",
    annotations: {
      title: "Set DNS configuration (unified)",
      readOnlyHint: false,
      // Replace-all across every DNS setting at once -- a superset of the wipe
      // the individual setters above can do.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      dns: z.array(z.string()).optional().describe("List of DNS server IP addresses"),
      searchPaths: z.array(z.string()).optional().describe("List of DNS search domains"),
      // `.nullable()` to match the PUT/PATCH split-dns siblings above: the
      // spec's SplitDns schema types each value as an array OR null.
      splitDns: z
        .record(z.string(), z.array(z.string()).nullable())
        .optional()
        .describe("Map of domain to nameserver list for split DNS, or to null to clear that domain"),
      magicDNS: z.boolean().optional().describe("Whether to enable MagicDNS"),
    }),
    // UNVERIFIED: whether an omitted top-level field is preserved or cleared by
    // the API on a partial body has never been probed live here. The description
    // warns the caller it MAY be cleared rather than promising a merge -- the
    // safe reading of a replace-all endpoint -- because claiming preservation we
    // have not observed is how a silent wipe gets shipped.
    //
    // UNVERIFIED (finding C2, probe P4c --
    // scripts/lib/probe-plans/p4c-dns-config-current-shape.mjs): the body keys
    // `dns` / `splitDns` / `magicDNS` may not be keys the API defines (only
    // `searchPaths` is confirmed). If the server decodes into its config struct
    // and the unknown keys bind to nothing, a 200 here writes an EMPTY config
    // over live DNS. The description tells the caller to read back with
    // tailscale_get_dns_configuration until P4c settles the wire names.
    handler: async (input: {
      dns?: string[];
      searchPaths?: string[];
      splitDns?: Record<string, string[] | null>;
      magicDNS?: boolean;
    }) => {
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(input)) {
        if (value !== undefined) body[key] = value;
      }
      if (Object.keys(body).length === 0) {
        throw new Error("No fields to update. Provide at least one of: dns, searchPaths, splitDns, magicDNS.");
      }
      return apiPost(`/tailnet/${getTailnet()}/dns/configuration`, body);
    },
  },
] as const;
