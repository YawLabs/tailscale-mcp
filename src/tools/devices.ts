import * as net from "node:net";
import { z } from "zod";
import {
  type ApiResponse,
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  DEVICE_ID_HINT,
  encPath,
  getTailnet,
  tailnetSegment,
  validateTags,
} from "../api.js";
import { dryRunResponse } from "../dry-run.js";
import { assertRFC3339 } from "./audit.js";

// Upper bound on the device count in a bulk write. Each entry fans out to its
// own API request, so an unbounded list is an unbounded request burst.
const MAX_BATCH_DEVICES = 500;

// Validate that a string parses as `<ipv4>/<0-32>` or `<ipv6>/<0-128>`. The
// Tailscale API is the authoritative validator for tailnet-specific rules
// (e.g. "is this route advertised by the device"); this helper just rejects
// obvious typos client-side. The previous loose regex accepted nonsense like
// "1.2.3/8" or "100/8" -- using Node's `net.isIPv4` / `net.isIPv6` matches
// the comment's stated intent of "must look like an IPv4 quad-dotted or an
// IPv6 colon-form" and bounds-checks the prefix per family.
function isCidr(s: string): boolean {
  const slash = s.indexOf("/");
  if (slash < 0) return false;
  const addr = s.slice(0, slash);
  const prefix = s.slice(slash + 1);
  // Strict prefix: only ASCII digits. Number() coerces several non-numeric
  // forms to 0 -- "" (trailing-slash typo), " " (trailing whitespace), "+0"
  // (leading sign), "0.0" (decimal) all become 0 and would silently validate
  // as a /0 default-route advertisement. Number.isInteger accepts 0 in every
  // case, so the integer check below doesn't catch these. Anchored \d+ does.
  if (!/^\d+$/.test(prefix)) return false;
  const prefixN = Number(prefix);
  if (net.isIPv4(addr)) return prefixN <= 32;
  // net.isIPv6 also accepts a zone id ("fe80::1%eth0"), which is meaningless
  // in a route prefix -- so in this one respect it is looser than a CIDR, and
  // the '%' is rejected here.
  if (net.isIPv6(addr)) return !addr.includes("%") && prefixN <= 128;
  return false;
}

// Shared by tailscale_list_devices and tailscale_get_device, which reference the
// same `fields` query parameter in the spec. It spells out the default set
// because the whole point of the parameter is that omitting it returns LESS than
// everything -- the previous list-tool description said the opposite ("Omit for
// all fields"), so an agent asking for a routes or posture audit got a response
// with no routes and no posture identity in it and no way to tell.
const DEVICE_FIELDS_DESC =
  "Which device fields to return. Tailscale documents exactly two values. 'default' (also what you get when this is omitted) is the limited set: addresses, id, nodeId, user, name, hostname, clientVersion, updateAvailable, os, created, connectedToControl, lastSeen, keyExpiryDisabled, expires, authorized, isExternal, machineKey, nodeKey, blocksIncomingConnections, tailnetLockKey, tailnetLockError, tags, isEphemeral. 'all' adds advertisedRoutes, enabledRoutes, clientConnectivity (endpoints, DERP latency), sshEnabled, distro, multipleConnections and postureIdentity (serial numbers and, where a posture integration collects them, hardware/MAC addresses). Omitting it does NOT return everything.";

// Appended to both device-read tool descriptions. Tailscale stopped sending
// lastSeen for connected devices on 2025-10-08, so its absence now means two
// opposite things depending on connectedToControl.
const DEVICE_LAST_SEEN_NOTE =
  " 'lastSeen' is omitted while a device is connected (connectedToControl: true) and for devices that have never been online -- on a connected device a missing lastSeen means online now, not never seen.";

// One device row from GET /tailnet/{t}/devices. Only the fields the read-side
// filters and projection touch are typed; the index signature keeps every other
// API field on the row so an unprojected device is passed through untouched.
type DeviceRecord = {
  name?: string;
  hostname?: string;
  addresses?: string[];
  os?: string;
  tags?: string[];
  authorized?: boolean;
  connectedToControl?: boolean;
  lastSeen?: string;
  expires?: string;
  keyExpiryDisabled?: boolean;
  [key: string]: unknown;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const FIND_DEVICES_DEFAULT_LIMIT = 100;
const FIND_DEVICES_MAX_LIMIT = 500;

// A device row is expected to be a JSON object. The API can return a null or
// primitive entry in a malformed response; every client-side helper below
// guards on this rather than throwing a TypeError out of a read-only tool.
function isRecord(value: unknown): value is DeviceRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Shared client-side query predicate for list_devices and find_devices:
// case-insensitive substring against name, hostname, or any address. Every
// haystack is lower-cased per call rather than precomputed because the device
// list is fetched fresh per call and only one query runs against it. A
// non-object row never matches.
function deviceMatchesQuery(device: unknown, query: string): boolean {
  if (!isRecord(device)) return false;
  const needle = query.toLowerCase();
  const addresses = Array.isArray(device.addresses) ? device.addresses : [];
  const haystacks: unknown[] = [device.name, device.hostname, ...addresses];
  return haystacks.some((value) => typeof value === "string" && value.toLowerCase().includes(needle));
}

// Project a device to the named fields. A requested field the device does not
// carry is omitted rather than emitted as null (the API already omits absent
// optional fields); a select of [] is treated as "no projection". A non-object
// row is returned untouched rather than throwing.
function projectDevice<T>(device: T, select: readonly string[] | undefined): T {
  if (!select || select.length === 0) return device;
  if (!isRecord(device)) return device;
  const slim: DeviceRecord = {};
  for (const field of select) {
    if (Object.hasOwn(device, field) && device[field] !== undefined) slim[field] = device[field];
  }
  return slim as T;
}

// Which requested select fields no matched row carries. Reported back to the
// caller so a typo'd field name does not silently vanish from every row.
function unmatchedSelectFields(rows: readonly unknown[], select: readonly string[] | undefined): string[] {
  if (!select || select.length === 0) return [];
  return [...new Set(select)].filter(
    (field) => !rows.some((row) => isRecord(row) && Object.hasOwn(row, field) && row[field] !== undefined),
  );
}

// Stale boundary: a device is stale when now - lastSeen >= staleDays days
// (inclusive). Two deliberate choices around the missing-lastSeen trap
// (DEVICE_LAST_SEEN_NOTE):
//   - connectedToControl === true: online right now, NEVER stale, even though
//     lastSeen is absent.
//   - neither connected nor lastSeen: per the note this means the device has
//     never been online, so it has not been seen for at least N days and DOES
//     count as stale (a newly enrolled device that has not connected yet also
//     matches). An unparseable lastSeen is not treated as stale -- a malformed
//     timestamp is not evidence of absence.
function deviceIsStale(device: DeviceRecord, staleDays: number, now: number): boolean {
  if (device.connectedToControl === true) return false;
  const lastSeen = device.lastSeen;
  if (lastSeen === undefined || lastSeen === null) return true;
  // An empty or whitespace-only string is the API's other way of saying "no
  // timestamp"; it is never-seen, not an unparseable timestamp.
  const text = typeof lastSeen === "string" ? lastSeen : String(lastSeen);
  if (text.trim() === "") return true;
  const seen = Date.parse(text);
  if (Number.isNaN(seen)) return false;
  return now - seen >= staleDays * DAY_MS;
}

// Expiry boundary: matches when the device has an `expires` timestamp and
// expires - now <= expiringWithinDays days (inclusive), with
// keyExpiryDisabled === true excluded (a disabled key never expires). An
// already-overdue expiry (expires in the past) is also <= N days and IS
// included -- those are the most urgent rows. A device with no `expires` or an
// unparseable one cannot be shown to expire in the window, so it does not match.
function deviceExpiresWithin(device: DeviceRecord, expiringWithinDays: number, now: number): boolean {
  if (device.keyExpiryDisabled === true) return false;
  if (typeof device.expires !== "string") return false;
  const expires = Date.parse(device.expires);
  if (Number.isNaN(expires)) return false;
  return expires - now <= expiringWithinDays * DAY_MS;
}

// Every deviceId / attributeKey below is `.trim().min(1)`, not a bare string:
// both become URL path segments, and a whitespace-only value would encode to
// "%20" and address a device named " " (a 404 that reads like "already gone"
// on the destructive tools). Rationale in full: tailnets.ts delete_tailnet.
export const deviceTools = [
  {
    name: "tailscale_list_devices",
    description: `List all devices in your tailnet with their status, IP addresses, OS, and last seen time.${DEVICE_LAST_SEEN_NOTE}`,
    annotations: {
      title: "List devices",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      // Deliberately a free string, unlike get_device's enum: the undocumented
      // comma-list form has shipped since the first commit and no live call
      // has settled what the server does with it (probe P12,
      // scripts/lib/probe-plans/p12-devices-fields-projection.mjs). Narrowing
      // it to the enum on a reading of the docs alone would be a breaking
      // change, so both descriptions name the difference instead.
      fields: z
        .string()
        .optional()
        .describe(
          `${DEVICE_FIELDS_DESC} Any other value is forwarded unvalidated; Tailscale documents none. Unlike tailscale_get_device, which accepts only 'all' or 'default', this tool does not restrict the value.`,
        ),
      filters: z
        .record(z.string(), z.union([z.string(), z.array(z.string()).min(1)]))
        .optional()
        .describe(
          "Server-side filters on top-level device properties, exact match only (e.g. { isEphemeral: 'true', os: 'linux' }). All filters are ANDed. Pass an array to repeat a key: { tags: ['tag:prod', 'tag:subnetrouter'] } sends tags=..&tags=.. and matches devices whose tags contain BOTH. Properties that are complex objects (e.g. clientConnectivity) cannot be filtered; repeating a key on a non-list property is undocumented upstream.",
        ),
      query: z
        .string()
        .optional()
        .describe(
          "Client-side filter: case-insensitive substring matched against each device's name, hostname, or any entry in addresses. Applied after the GET; combined with filters by AND. Requires the response to carry devices.",
        ),
      select: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Client-side projection: return only these device fields on each row (e.g. ['id', 'nodeId', 'name', 'os']). Omit for the full device objects. Any requested field that no returned row carries is listed in `unmatchedSelectFields` (omitted when every field matched).",
        ),
    }),
    handler: async (input: {
      fields?: string;
      filters?: Record<string, string | string[]>;
      query?: string;
      select?: string[];
    }) => {
      const params = new URLSearchParams();
      if (input.fields) params.set("fields", input.fields);
      if (input.filters) {
        for (const [key, value] of Object.entries(input.filters)) {
          // Reject `fields` as a filter key: the top-level `fields` parameter
          // is what selects which device columns come back. Filter values are
          // appended, so a filters.fields entry no longer overwrites it -- it
          // sends a second fields= and leaves the server to pick one, which is
          // ambiguous rather than silent but still not what the caller asked
          // for. Surface the conflict either way.
          if (key === "fields") {
            throw new Error(
              "filters.fields is not allowed -- use the top-level 'fields' parameter to select which device fields to return.",
            );
          }
          // append, not set: the API expresses multi-value AND by repeating a
          // key (the spec's own example is tags=tag:prod&tags=tag:subnetrouter),
          // and `set` would have kept only the last value.
          for (const one of Array.isArray(value) ? value : [value]) params.append(key, one);
        }
      }
      const qs = params.toString();
      const res = await apiGet<{ devices?: DeviceRecord[] } & Record<string, unknown>>(
        `/tailnet/${tailnetSegment()}/devices${qs ? `?${qs}` : ""}`,
      );
      // Byte-identical pass-through when neither client-side option is set:
      // the envelope (and any rawBody/data the server sent) goes back untouched.
      if (input.query === undefined && input.select === undefined) return res;
      if (!res.ok || !res.data || !Array.isArray(res.data.devices)) return res;
      const query = input.query;
      let devices = res.data.devices;
      if (query !== undefined) devices = devices.filter((d) => deviceMatchesQuery(d, query));
      const unmatched = unmatchedSelectFields(devices, input.select);
      devices = devices.map((d) => projectDevice(d, input.select));
      return {
        ...res,
        data: { ...res.data, devices, ...(unmatched.length > 0 ? { unmatchedSelectFields: unmatched } : {}) },
      };
    },
  },
  {
    name: "tailscale_find_devices",
    description: `Find devices in your tailnet using client-side predicates the API cannot express (substring search, OS, tag, authorization, staleness, key expiry, key-expiry-disabled), read from a single GET with fields=all so routes and expiry fields are present. All given filters are ANDed; results are capped at \`limit\` (default ${FIND_DEVICES_DEFAULT_LIMIT}, max ${FIND_DEVICES_MAX_LIMIT}) with \`matched\`, \`returned\` and \`truncated\` reported, and \`select\` projects each row to a slim field list.${DEVICE_LAST_SEEN_NOTE} For staleDays that means a connected device (connectedToControl: true) is online now and never stale; a device with neither connectedToControl nor lastSeen is treated as never-seen and counts as stale. expiringWithinDays matches devices whose key expires within N days inclusive (already-overdue expiries included), skipping keyExpiryDisabled devices.`,
    annotations: {
      title: "Find devices",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      query: z
        .string()
        .optional()
        .describe("Case-insensitive substring matched against name, hostname, or any address in addresses."),
      os: z.string().optional().describe("Exact OS match, case-insensitive (e.g. 'linux', 'macOS')."),
      tag: z.string().optional().describe("Match devices carrying this tag in tags (e.g. 'tag:server'). Exact match."),
      authorized: z.boolean().optional().describe("Match devices by their authorized flag."),
      staleDays: z
        .number()
        .positive()
        .optional()
        .describe(
          "Match devices not seen for at least this many days (>= N days since lastSeen). Devices connected to control (connectedToControl: true) are online now and never stale; devices with neither connectedToControl nor lastSeen are treated as never seen and match.",
        ),
      expiringWithinDays: z
        .number()
        .positive()
        .optional()
        .describe(
          "Match devices whose key expires within this many days (expires - now <= N days, inclusive; already-overdue expiries count). Devices with keyExpiryDisabled: true or no expires field are excluded.",
        ),
      keyExpiryDisabled: z.boolean().optional().describe("Match devices by their keyExpiryDisabled flag."),
      select: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Project each returned device to these fields (e.g. ['id', 'nodeId', 'name', 'os']). Omit for full records. Any requested field that no matched device carries is listed in `unmatchedSelectFields` (omitted when every field matched).",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(FIND_DEVICES_MAX_LIMIT)
        .optional()
        .describe(
          `Maximum devices to return (default ${FIND_DEVICES_DEFAULT_LIMIT}, max ${FIND_DEVICES_MAX_LIMIT}). The total matched count is always reported.`,
        ),
    }),
    handler: async (input: {
      query?: string;
      os?: string;
      tag?: string;
      authorized?: boolean;
      staleDays?: number;
      expiringWithinDays?: number;
      keyExpiryDisabled?: boolean;
      select?: string[];
      limit?: number;
    }) => {
      // fields=all so route/expiry/posture columns are present; a default-set
      // GET omits fields the filters above inspect.
      const res = await apiGet<{ devices?: DeviceRecord[] }>(`/tailnet/${tailnetSegment()}/devices?fields=all`);
      if (!res.ok) return res;
      // A 2xx without a devices array is not an empty tailnet -- return the
      // envelope unchanged, as list_devices does, rather than reporting zero
      // devices.
      if (!res.data || !Array.isArray(res.data.devices)) return res;
      const all = res.data.devices;
      const now = Date.now();
      const isSet = <T>(v: T | undefined): v is T => v !== undefined;
      const matched = all.filter((device) => {
        if (isSet(input.query) && !deviceMatchesQuery(device, input.query)) return false;
        // A non-object row cannot satisfy any predicate -- skip it rather than
        // let the field reads below throw.
        if (!isRecord(device)) return false;
        if (isSet(input.os)) {
          if (typeof device.os !== "string" || device.os.toLowerCase() !== input.os.toLowerCase()) return false;
        }
        if (isSet(input.tag)) {
          const tags = Array.isArray(device.tags) ? device.tags : [];
          if (!tags.includes(input.tag)) return false;
        }
        if (isSet(input.authorized) && device.authorized !== input.authorized) return false;
        if (isSet(input.staleDays) && !deviceIsStale(device, input.staleDays, now)) return false;
        if (isSet(input.expiringWithinDays) && !deviceExpiresWithin(device, input.expiringWithinDays, now))
          return false;
        if (isSet(input.keyExpiryDisabled) && device.keyExpiryDisabled !== input.keyExpiryDisabled) return false;
        return true;
      });
      const limit = input.limit ?? FIND_DEVICES_DEFAULT_LIMIT;
      const returned = Math.min(matched.length, limit);
      const page = matched.slice(0, returned);
      const unmatched = unmatchedSelectFields(page, input.select);
      const devices = page.map((d) => projectDevice(d, input.select));
      // Echo the applied filters only -- an undefined filter is omitted rather
      // than shown as null, so the caller sees exactly what narrowed the list.
      const filters: Record<string, unknown> = {};
      if (isSet(input.query)) filters.query = input.query;
      if (isSet(input.os)) filters.os = input.os;
      if (isSet(input.tag)) filters.tag = input.tag;
      if (isSet(input.authorized)) filters.authorized = input.authorized;
      if (isSet(input.staleDays)) filters.staleDays = input.staleDays;
      if (isSet(input.expiringWithinDays)) filters.expiringWithinDays = input.expiringWithinDays;
      if (isSet(input.keyExpiryDisabled)) filters.keyExpiryDisabled = input.keyExpiryDisabled;
      return {
        ok: true,
        status: 200,
        data: {
          tailnet: getTailnet(),
          totalDevices: all.length,
          matched: matched.length,
          returned,
          truncated: matched.length > returned,
          filters,
          devices,
          ...(unmatched.length > 0 ? { unmatchedSelectFields: unmatched } : {}),
        },
      };
    },
  },
  {
    name: "tailscale_get_device",
    description: `Get detailed information about a specific device by its ID. Returns the default field subset unless fields: 'all'.${DEVICE_LAST_SEEN_NOTE}`,
    annotations: {
      title: "Get device",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
      fields: z
        .enum(["all", "default"])
        .optional()
        .describe(
          `${DEVICE_FIELDS_DESC} Only 'all' and 'default' are accepted here; tailscale_list_devices forwards other values unvalidated.`,
        ),
    }),
    handler: async (input: { deviceId: string; fields?: "all" | "default" }) => {
      // Omitted stays omitted: no query string at all rather than a default of
      // 'all'. Flipping it would start returning serial numbers, endpoints and
      // MAC addresses to every caller who asked for none of them.
      const params = new URLSearchParams();
      if (input.fields) params.set("fields", input.fields);
      const qs = params.toString();
      return apiGet(`/device/${encPath(input.deviceId)}${qs ? `?${qs}` : ""}`);
    },
  },
  {
    name: "tailscale_authorize_device",
    description: "Authorize a device that is pending authorization.",
    annotations: {
      title: "Authorize device",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID to authorize. ${DEVICE_ID_HINT}`),
    }),
    handler: async (input: { deviceId: string }) => {
      return apiPost(`/device/${encPath(input.deviceId)}/authorized`, { authorized: true });
    },
  },
  {
    name: "tailscale_deauthorize_device",
    description:
      "Deauthorize a device, immediately removing its access to the tailnet. The device will need to be re-authorized to reconnect. Pass dryRun: true to preview without changing anything.",
    annotations: {
      title: "Deauthorize device",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID to deauthorize. ${DEVICE_ID_HINT}`),
      dryRun: z
        .boolean()
        .optional()
        .describe("Report what would be sent without deauthorizing the device. Default false."),
    }),
    handler: async (input: { deviceId: string; dryRun?: boolean }) => {
      // encPath runs before the dry-run branch so a dry run refuses the same
      // unusable ids the real POST would.
      const id = encPath(input.deviceId);
      if (input.dryRun === true) {
        return dryRunResponse("tailscale_deauthorize_device", { deviceId: input.deviceId, action: "deauthorize" });
      }
      return apiPost(`/device/${id}/authorized`, { authorized: false });
    },
  },
  {
    name: "tailscale_delete_device",
    description:
      "Permanently remove a device from the tailnet. This is irreversible -- the device must re-authenticate to rejoin. Pass dryRun: true to preview without deleting.",
    annotations: {
      title: "Delete device",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      // `.trim().min(1)`, not a bare string: a whitespace-only device id encodes
      // to "%20" and this irreversible delete returns a 404 that reads like the
      // device is already gone (rationale: tailnets.ts delete_tailnet).
      deviceId: z.string().trim().min(1).describe(`The device ID to delete. ${DEVICE_ID_HINT}`),
      dryRun: z.boolean().optional().describe("Report what would be sent without deleting the device. Default false."),
    }),
    handler: async (input: { deviceId: string; dryRun?: boolean }) => {
      const id = encPath(input.deviceId);
      if (input.dryRun === true) {
        return dryRunResponse("tailscale_delete_device", { deviceId: input.deviceId, action: "delete" });
      }
      return apiDelete(`/device/${id}`);
    },
  },
  {
    name: "tailscale_rename_device",
    description: "Set the name of a device in the tailnet, or reset it to its OS hostname.",
    annotations: {
      title: "Rename device",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID to rename. ${DEVICE_ID_HINT}`),
      name: z
        .string()
        .describe(
          "New device name: the FQDN (e.g. 'nodename.your-tailnet.ts.net') or just the base name (e.g. 'nodename'). Pass an empty string to reset the name to one generated from the OS hostname (per Tailscale's API spec).",
        ),
    }),
    handler: async (input: { deviceId: string; name: string }) => {
      return apiPost(`/device/${encPath(input.deviceId)}/name`, { name: input.name });
    },
  },
  {
    name: "tailscale_expire_device",
    description: "Expire a device's key, forcing it to re-authenticate.",
    annotations: {
      title: "Expire device key",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID to expire. ${DEVICE_ID_HINT}`),
    }),
    handler: async (input: { deviceId: string }) => {
      return apiPost(`/device/${encPath(input.deviceId)}/expire`);
    },
  },
  {
    name: "tailscale_get_device_routes",
    description: "Get the subnet routes a device advertises and which are enabled.",
    annotations: {
      title: "Get device routes",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
    }),
    handler: async (input: { deviceId: string }) => {
      return apiGet(`/device/${encPath(input.deviceId)}/routes`);
    },
  },
  {
    name: "tailscale_set_device_routes",
    description:
      "Set the enabled subnet routes for a device. Two modes. Replace-all: pass `routes` as the full list of routes to enable. Incremental: pass `add` and/or `remove` instead (never together with `routes`) -- the current enabled routes are read from GET /device/{id}/routes, the adds are applied then the removes, and the resulting full list is POSTed back. Cannot combine `routes` with `add`/`remove`.",
    annotations: {
      title: "Set device routes",
      readOnlyHint: false,
      // Replace-all: the routes array is the new enabled set, so `[]` silently
      // withdraws every subnet the device currently routes.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
      routes: z
        .array(z.string().refine(isCidr, { message: "must be a CIDR (e.g. '10.0.0.0/24' or 'fd7a:115c::/48')" }))
        .optional()
        .describe(
          "Full list of CIDR routes to enable (e.g. ['10.0.0.0/24', '192.168.1.0/24']). Replaces existing enabled routes. Cannot be combined with add/remove.",
        ),
      add: z
        .array(z.string().refine(isCidr, { message: "must be a CIDR (e.g. '10.0.0.0/24' or 'fd7a:115c::/48')" }))
        .optional()
        .describe(
          "CIDR routes to ADD to the device's currently enabled routes, read first via GET /device/{id}/routes. Applied before remove. Cannot be combined with routes.",
        ),
      remove: z
        .array(z.string().refine(isCidr, { message: "must be a CIDR (e.g. '10.0.0.0/24' or 'fd7a:115c::/48')" }))
        .optional()
        .describe(
          "CIDR routes to REMOVE from the device's currently enabled routes, read first via GET /device/{id}/routes. Applied after add. Cannot be combined with routes.",
        ),
    }),
    handler: async (input: { deviceId: string; routes?: string[]; add?: string[]; remove?: string[] }) => {
      const hasAddRemove = input.add !== undefined || input.remove !== undefined;
      if (input.routes !== undefined && hasAddRemove) {
        throw new Error(
          "Cannot combine 'routes' (replace-all) with 'add'/'remove'. Pass either the full 'routes' list, or 'add' and/or 'remove' to modify the current routes.",
        );
      }
      if (input.routes === undefined && !hasAddRemove) {
        throw new Error("Provide either 'routes' (full replacement) or 'add'/'remove' (incremental).");
      }
      // Replace-all path: unchanged from before add/remove existed.
      if (input.routes !== undefined) {
        return apiPost(`/device/${encPath(input.deviceId)}/routes`, { routes: input.routes });
      }
      const id = encPath(input.deviceId);
      const current = await apiGet<{ enabledRoutes?: string[] }>(`/device/${id}/routes`);
      if (!current.ok) return current;
      // Fail closed: without a readable enabledRoutes array there is no safe
      // baseline to merge against, and posting the adds alone would wipe every
      // route the device currently has enabled. A genuinely empty list is `[]`.
      if (!current.data || !Array.isArray(current.data.enabledRoutes)) {
        return {
          ok: false,
          status: current.status,
          error:
            "could not read the device's enabled routes to merge against (response had no enabledRoutes array), so no update was sent",
        };
      }
      const enabled = current.data.enabledRoutes;
      // Adds first, then removes, then dedupe -- so a CIDR present in both add
      // and remove ends up removed, which is the only order that lets a caller
      // "replace" a route in a single call.
      const next = new Set<string>(enabled);
      for (const cidr of input.add ?? []) next.add(cidr);
      for (const cidr of input.remove ?? []) next.delete(cidr);
      return apiPost(`/device/${id}/routes`, { routes: [...next] });
    },
  },
  {
    name: "tailscale_get_device_posture_attributes",
    description: "Get all posture attributes for a device, including custom and system-managed attributes.",
    annotations: {
      title: "Get device posture attributes",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
    }),
    handler: async (input: { deviceId: string }) => {
      return apiGet(`/device/${encPath(input.deviceId)}/attributes`);
    },
  },
  {
    name: "tailscale_set_device_posture_attribute",
    description:
      "Set a custom posture attribute on a device. Creates or updates the attribute. Attribute keys must start with 'custom:'. Useful for compliance tracking, JIT access, and custom security policies.",
    annotations: {
      title: "Set device posture attribute",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
      // The length and charset rules below are Tailscale's, and Tailscale is
      // the one that enforces them -- only the 'custom:' prefix is checked
      // client-side, because that one is a namespace choice an agent gets
      // wrong by accident. A local regex for the rest would be one more thing
      // to drift out of step with the API's own error.
      attributeKey: z
        .string()
        .trim()
        .min(1)
        .describe(
          "The attribute key (must start with 'custom:', e.g. 'custom:lastAuditDate'). Max 128 characters including the prefix; letters, numbers, underscores and colons only. Keys are case-sensitive but are checked for uniqueness case-insensitively, so 'custom:MyAttribute' and 'custom:myattribute' cannot both exist in one tailnet.",
        ),
      value: z
        .union([z.string(), z.number(), z.boolean()])
        .describe(
          "The attribute value: a string (max 50 characters, letters, numbers, underscores and periods only), an integer number (JSON-safe, up to 2^53-1), or a boolean. The type is fixed by the first value written for a key -- every device's value for that key must then be the same type.",
        ),
      expiry: z
        .string()
        .optional()
        .describe(
          "Optional expiry time in RFC3339 format (e.g. '2026-12-01T00:00:00Z'). Attribute is automatically removed after expiry.",
        ),
      comment: z
        .string()
        .max(200)
        .optional()
        .describe("Optional comment added to the audit log explaining why the attribute is being set (max 200 chars)"),
    }),
    handler: async (input: {
      deviceId: string;
      attributeKey: string;
      value: string | number | boolean;
      expiry?: string;
      comment?: string;
    }) => {
      if (!input.attributeKey.startsWith("custom:")) {
        throw new Error(`attributeKey must start with 'custom:' prefix, got: '${input.attributeKey}'`);
      }
      // Same RFC3339 check the audit/flow-log tools use, so a malformed expiry
      // fails locally with the rule spelled out instead of as an API 400.
      if (input.expiry !== undefined) assertRFC3339(input.expiry, "expiry");
      const body: Record<string, unknown> = { value: input.value };
      if (input.expiry !== undefined) body.expiry = input.expiry;
      if (input.comment !== undefined) body.comment = input.comment;
      return apiPost(`/device/${encPath(input.deviceId)}/attributes/${encPath(input.attributeKey)}`, body);
    },
  },
  {
    name: "tailscale_delete_device_posture_attribute",
    description: "Delete a custom posture attribute from a device. This is irreversible.",
    annotations: {
      title: "Delete device posture attribute",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
      attributeKey: z.string().trim().min(1).describe("The attribute key to delete (e.g. 'custom:lastAuditDate')"),
    }),
    handler: async (input: { deviceId: string; attributeKey: string }) => {
      if (!input.attributeKey.startsWith("custom:")) {
        throw new Error(`attributeKey must start with 'custom:' prefix, got: '${input.attributeKey}'`);
      }
      return apiDelete(`/device/${encPath(input.deviceId)}/attributes/${encPath(input.attributeKey)}`);
    },
  },
  {
    name: "tailscale_set_device_tags",
    description:
      "Set ACL tags on a device. Two modes. Replace-all: pass `tags` as the full list of tags to apply. Incremental: pass `add` and/or `remove` instead (never together with `tags`) -- the current tags are read from GET /device/{id} (the default field set includes tags), the adds are applied then the removes, and the resulting full list is POSTed back. Cannot combine `tags` with `add`/`remove`.",
    annotations: {
      title: "Set device tags",
      readOnlyHint: false,
      // Replace-all: `[]` strips every ACL tag, which can drop the device out of
      // the policy rules that grant it access.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
      tags: z
        .array(z.string())
        .optional()
        .describe(
          "Full list of ACL tags (e.g. ['tag:server', 'tag:production']). Replaces all existing tags. Each must start with 'tag:'. Cannot be combined with add/remove.",
        ),
      add: z
        .array(z.string())
        .optional()
        .describe(
          "ACL tags to ADD to the device's current tags, read first via GET /device/{id}. Applied before remove. Each must start with 'tag:'. Cannot be combined with tags.",
        ),
      remove: z
        .array(z.string())
        .optional()
        .describe(
          "ACL tags to REMOVE from the device's current tags, read first via GET /device/{id}. Applied after add. Each must start with 'tag:'. Cannot be combined with tags.",
        ),
    }),
    handler: async (input: { deviceId: string; tags?: string[]; add?: string[]; remove?: string[] }) => {
      const hasAddRemove = input.add !== undefined || input.remove !== undefined;
      if (input.tags !== undefined && hasAddRemove) {
        throw new Error(
          "Cannot combine 'tags' (replace-all) with 'add'/'remove'. Pass either the full 'tags' list, or 'add' and/or 'remove' to modify the current tags.",
        );
      }
      if (input.tags === undefined && !hasAddRemove) {
        throw new Error("Provide either 'tags' (full replacement) or 'add'/'remove' (incremental).");
      }
      // Validate incremental tags by the same rule the replace-all path uses
      // before touching the wire, so a bad tag fails locally either way.
      if (hasAddRemove) {
        validateTags(input.add);
        validateTags(input.remove);
      }
      if (input.tags !== undefined) {
        validateTags(input.tags);
        return apiPost(`/device/${encPath(input.deviceId)}/tags`, { tags: input.tags });
      }
      const id = encPath(input.deviceId);
      const current = await apiGet<{ tags?: string[] | null }>(`/device/${id}`);
      if (!current.ok) return current;
      // The API expresses an untagged device either as `tags: []` or as
      // `tags: null`. A body with no readable tags field at all is not an
      // untagged device -- fail closed rather than POST a list that would strip
      // the tags the device actually has.
      const rawTags = current.data?.tags;
      if (rawTags !== null && !Array.isArray(rawTags)) {
        return {
          ok: false,
          status: current.status,
          error:
            "could not read the device's tags to merge against (response had no tags array), so no update was sent",
        };
      }
      const existing = rawTags ?? [];
      // Adds first, then removes, then dedupe -- same order as routes, so a tag
      // in both add and remove ends up removed.
      const next = new Set<string>(existing);
      for (const tag of input.add ?? []) next.add(tag);
      for (const tag of input.remove ?? []) next.delete(tag);
      return apiPost(`/device/${id}/tags`, { tags: [...next] });
    },
  },
  {
    name: "tailscale_set_device_ip",
    description: "Set the Tailscale IPv4 address for a device.",
    annotations: {
      title: "Set device IP",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
      ipv4: z.ipv4().describe("The new Tailscale IPv4 address for the device (e.g. '100.64.0.1')"),
    }),
    handler: async (input: { deviceId: string; ipv4: string }) => {
      return apiPost(`/device/${encPath(input.deviceId)}/ip`, { ipv4: input.ipv4 });
    },
  },
  {
    name: "tailscale_update_device_key",
    description:
      "Update a device's key settings, such as disabling key expiry. Useful for servers that should never need to re-authenticate.",
    annotations: {
      title: "Update device key",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
      keyExpiryDisabled: z.boolean().describe("Whether to disable key expiry for this device"),
    }),
    handler: async (input: { deviceId: string; keyExpiryDisabled: boolean }) => {
      return apiPost(`/device/${encPath(input.deviceId)}/key`, {
        keyExpiryDisabled: input.keyExpiryDisabled,
      });
    },
  },
  {
    name: "tailscale_set_devices_authorized",
    description:
      "Authorize or deauthorize multiple devices in one call. Each device's POST runs in parallel; per-device errors are returned alongside the successes so a partial failure doesn't lose the work that succeeded. On partial failure the call still returns success (ok) with data: { authorized, succeeded, failed } -- inspect data.failed for the per-device errors. Status 0 there means no HTTP response: with local: true the id was rejected locally and nothing was sent; without it the request got no response (network error, timeout, request budget exhausted) and the change may or may not have applied -- read the device back before retrying. If EVERY device fails the call returns an error whose status is 400 when every id was rejected locally, else the first real HTTP status among the failures, else 0 when no request got a response. POSTs are never retried, so on a large batch a rate-limited device lands in data.failed with status 429: re-call with just those ids, or set TAILSCALE_MAX_CONCURRENT to cap requests in flight. Pass dryRun: true to report the deduplicated ids and the fan-out that would run without sending any POST. Common use: authorize a batch of newly-enrolled CI hosts, or deauthorize a group of devices flagged by a security review.",
    annotations: {
      title: "Set devices authorized (bulk)",
      readOnlyHint: false,
      // Deauthorize is destructive; authorize is not. Mark destructive so MCP
      // clients gate the bulk call the safer way.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      deviceIds: z
        .array(z.string().trim().min(1))
        .min(1)
        .max(MAX_BATCH_DEVICES)
        .describe(
          `Device IDs to update (nodeIds preferred; legacy numeric ids also work; at most ${MAX_BATCH_DEVICES} per call)`,
        ),
      authorized: z.boolean().describe("true to authorize, false to deauthorize"),
      dryRun: z
        .boolean()
        .optional()
        .describe("Report what would be sent without authorizing or deauthorizing anything. Default false."),
    }),
    handler: async (input: { deviceIds: string[]; authorized: boolean; dryRun?: boolean }) => {
      const unique = [...new Set(input.deviceIds)];
      if (input.dryRun === true) {
        // encPath is resolved per id BEFORE the dry-run report, exactly as the
        // real path resolves it per id, so a dry run names the ids that would
        // be refused locally (status 0, local: true) and counts only the ids
        // that would actually be POSTed. Never touches the wire.
        const planned: string[] = [];
        const wouldFailLocally: Array<{ deviceId: string; error: string }> = [];
        for (const deviceId of unique) {
          try {
            encPath(deviceId);
            planned.push(deviceId);
          } catch (err) {
            wouldFailLocally.push({ deviceId, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return dryRunResponse("tailscale_set_devices_authorized", {
          authorized: input.authorized,
          deviceIds: unique,
          count: unique.length,
          wouldSend: `${planned.length} POST /device/<id>/authorized`,
          ...(wouldFailLocally.length > 0 ? { wouldFailLocally } : {}),
        });
      }
      // Fan-out is bounded only by the schema's MAX_BATCH_DEVICES (and by
      // TAILSCALE_MAX_CONCURRENT for the in-flight count), unlike the
      // serialized loop in acl.ts's tailscale_diff_acl_access: that one is a
      // read-only diagnostic that should not be what trips rate limiting, while
      // this write is the caller's whole intent. POST is not in api.ts's
      // RETRYABLE_METHODS, so a 429 is not backed off -- it lands per device in
      // `failed`, and TAILSCALE_MAX_CONCURRENT is the cap for big batches.
      //
      // encPath is resolved per id BEFORE its POST and caught here, so an id it
      // refuses ("." or "..", which min(1) lets through) lands in `failed` like
      // any other per-device error (status 0: nothing was sent for it) instead
      // of rejecting the whole call after the other ids' POSTs were already
      // dispatched -- which would lose their results, the thing this tool's
      // partial-failure contract exists to keep.
      const results = await Promise.all(
        unique.map(async (deviceId) => {
          let path: string;
          try {
            path = `/device/${encPath(deviceId)}/authorized`;
          } catch (err) {
            const res: ApiResponse = {
              ok: false,
              status: 0,
              error: err instanceof Error ? err.message : String(err),
            };
            return { deviceId, res, local: true };
          }
          const res = await apiPost(path, { authorized: input.authorized });
          return { deviceId, res, local: false };
        }),
      );
      const succeeded: string[] = [];
      const failed: Record<string, { status: number; error: string; local?: true }> = {};
      for (const { deviceId, res, local } of results) {
        if (res.ok) succeeded.push(deviceId);
        else {
          failed[deviceId] = { status: res.status, error: res.error || `HTTP ${res.status}` };
          // Status 0 has two sources: an id refused here (nothing was sent)
          // and an apiPost that got no response (transport failure, timeout,
          // budget bail -- the POST may or may not have applied). `local`
          // tells them apart.
          if (local) failed[deviceId].local = true;
        }
      }
      const failedCount = Object.keys(failed).length;
      if (failedCount === unique.length) {
        // 400 only when EVERY failure is a local refusal: the input was
        // invalid and nothing was sent. Otherwise the first real HTTP status
        // among the failures; when no failure got a response at all, 0 --
        // the same "no response received" status apiRequest itself returns,
        // since inventing a gateway status would claim a reply that never came.
        const failures = Object.values(failed);
        const status = failures.every((f) => f.local) ? 400 : (failures.find((f) => f.status !== 0)?.status ?? 0);
        return {
          ok: false,
          status,
          error: `All ${failedCount} device updates failed: ${JSON.stringify(failed)}`,
        };
      }
      // Shape note: returns {authorized, succeeded, failed} -- deliberately
      // differs from set_contacts's {applied, failed} in tailnet.ts. Here every
      // device gets the IDENTICAL authorize/deauthorize action so the response
      // body per device is uninformative; we surface a flat ID list under
      // `succeeded`. set_contacts, in contrast, returns distinct per-type
      // response data, so it uses a Record<type, data> map under `applied`.
      // Don't "normalize" these without losing information.
      return { ok: true, status: 200, data: { authorized: input.authorized, succeeded, failed } };
    },
  },
  {
    name: "tailscale_batch_update_posture_attributes",
    description:
      "Batch update custom posture attributes across multiple devices. Each attribute key must start with 'custom:'. Uses JSON Merge Patch semantics -- pass null as the attribute config to delete. Pass dryRun: true to run the same local validations and report the device ids, attribute keys, and delete/set counts without sending the PATCH.",
    annotations: {
      title: "Batch update posture attributes",
      readOnlyHint: false,
      // A null config deletes that attribute, across as many devices as the
      // call names, and a static hint has to hold for every accepted input --
      // the rule set_devices_authorized above follows. The single-attribute
      // delete is destructive, so its bulk form cannot be the unprompted one.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      nodes: z
        .record(
          z.string(),
          z.record(
            z.string(),
            z.union([
              z.object({
                value: z.union([z.string(), z.number(), z.boolean()]),
                expiry: z.string().optional(),
              }),
              z.null(),
            ]),
          ),
        )
        .describe(
          'Map of device ID to attribute config map (e.g. { "nPM2KNuedB21DEVEL": { "custom:compliant": { "value": "true" } }, "nPpz3VEKzX11DEVEL": { "custom:compliant": { "value": false, "expiry": "2026-12-01T00:00:00Z" } } }). Keys are device IDs, nodeIds preferred. Pass null as the config to delete an attribute.',
        ),
      comment: z
        .string()
        .max(200)
        .optional()
        .describe("Optional comment added to the audit log explaining why attributes are being set (max 200 chars)"),
      dryRun: z
        .boolean()
        .optional()
        .describe("Validate and report what would be sent without sending the PATCH. Default false."),
    }),
    handler: async (input: {
      nodes: Record<string, Record<string, { value: string | number | boolean; expiry?: string } | null>>;
      comment?: string;
      dryRun?: boolean;
    }) => {
      const invalidKeys: string[] = [];
      for (const attrs of Object.values(input.nodes)) {
        for (const key of Object.keys(attrs)) {
          if (!key.startsWith("custom:")) invalidKeys.push(key);
        }
      }
      if (invalidKeys.length > 0) {
        throw new Error(
          `All attribute keys must start with 'custom:' prefix. Invalid keys: ${[...new Set(invalidKeys)].join(", ")}`,
        );
      }
      // Validate every expiry before sending anything: one bad value would
      // otherwise fail the whole bulk PATCH at the API with a terse 400.
      for (const [deviceId, attrs] of Object.entries(input.nodes)) {
        for (const [key, config] of Object.entries(attrs)) {
          if (config?.expiry !== undefined) assertRFC3339(config.expiry, `expiry for ${deviceId} ${key}`);
        }
      }
      if (input.dryRun === true) {
        // After both local validations, so a dry run still rejects a bad key or
        // a malformed expiry -- and sends no PATCH.
        const entries = Object.entries(input.nodes);
        const attributeKeys = new Set<string>();
        let deletes = 0;
        let sets = 0;
        for (const [, attrs] of entries) {
          for (const [key, config] of Object.entries(attrs)) {
            attributeKeys.add(key);
            if (config === null) deletes++;
            else sets++;
          }
        }
        return dryRunResponse("tailscale_batch_update_posture_attributes", {
          deviceIds: entries.map(([deviceId]) => deviceId),
          attributeKeys: [...attributeKeys],
          deletes,
          sets,
        });
      }
      const body: Record<string, unknown> = { nodes: input.nodes };
      if (input.comment !== undefined) body.comment = input.comment;
      return apiPatch(`/tailnet/${tailnetSegment()}/device-attributes`, body);
    },
  },
] as const;
