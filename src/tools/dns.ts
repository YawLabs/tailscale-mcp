import { z } from "zod";
import { apiGet, apiPatch, apiPost, apiPut, tailnetSegment } from "../api.js";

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
      "Set the unified DNS configuration for your tailnet in a single call. Replaces all DNS settings (nameservers, search paths, split DNS, MagicDNS preference). This is a replace-all endpoint: pass every top-level field you want to keep, because a field you omit may be cleared rather than left alone.\n\nThe request body uses the API's own field names: nameservers (array of {address, useWithExitNode?}), splitDNS (domain -> array of resolver objects), searchPaths (array of strings), preferences ({magicDNS, overrideLocalDNS}).",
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
    }) => {
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(input)) {
        if (value !== undefined) body[key] = value;
      }
      if (Object.keys(body).length === 0) {
        throw new Error(
          "No fields to update. Provide at least one of: nameservers, searchPaths, splitDNS, preferences.",
        );
      }
      return apiPost(`/tailnet/${tailnetSegment()}/dns/configuration`, body);
    },
  },
] as const;
