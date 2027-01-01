import type { ZodObject, ZodRawShape } from "zod";
import { z } from "zod";
import { PROFILES, parseGroupList } from "../filter.js";

/**
 * The one tool that is ALWAYS registered, whatever the filters say.
 *
 * Every other diagnostic this server produces about its own configuration goes to
 * stderr -- which the operator reads and the model never does. So an agent asked to
 * delete a device under `TAILSCALE_WRITE_GROUPS=dns` simply finds no such tool, and
 * cannot tell the three cases apart:
 *
 *   1. the tool does not exist in this server at all (wrong expectation)
 *   2. it exists, but its group was never loaded (TAILSCALE_TOOLS / _PROFILE)
 *   3. it exists and loaded, but writes are withheld there (WRITE_GROUPS / READONLY)
 *
 * Only (1) means "find another way". Treating (2) and (3) as (1) is what makes an
 * agent invent a workaround -- shelling out to curl, or editing the ACL to achieve
 * what a withheld device call would have done -- which is worse than the call the
 * operator withheld. This tool makes the distinction answerable in-band.
 *
 * Deliberately NOT part of buildToolGroups: that registry is the Tailscale API
 * surface, every count in the README and in release-metadata.test.ts derives from
 * it, and the README's "N admin-API tools" must keep being true. index.ts
 * registers this one alongside the filtered set, so no filter can reach it.
 */

/** The shape this tool needs from each registry entry. */
interface RegistryTool {
  name: string;
  annotations: { readOnlyHint?: boolean };
}

/**
 * Everything the catalog reasons about, resolved by the caller.
 *
 * `registeredNames` is the ground truth for availability -- what the server actually
 * served -- rather than a re-derivation of the filter logic. The config fields are
 * used ONLY to phrase the remedy. That split matters: a bug in this file can then
 * produce a wrong SUGGESTION but never a wrong ANSWER about what is available, and
 * the status can never drift from what filterTools decided.
 */
export interface CatalogState {
  /** Every group that could exist, including opt-ins that are currently off. */
  fullRegistry: Record<string, ReadonlyArray<RegistryTool>>;
  /** Names actually registered on this server. */
  registeredNames: ReadonlySet<string>;
  /** Raw env, read only to phrase remedies. */
  toolsEnv: string | undefined;
  profileEnv: string | undefined;
  writeGroupsEnv: string | undefined;
  readonlyMode: boolean;
  localCliEnabled: boolean;
  /**
   * Whether a `tailscale` binary exists on this machine (local-cli-runner's
   * localCliBinaryAvailable). Optional: absent/undefined means UNKNOWN and is
   * treated as available, so the remedy keeps its plain wording when the caller
   * has not probed.
   */
  localCliBinaryAvailable?: boolean;
  /**
   * filterTools' `toolsAllUnknown`: TAILSCALE_TOOLS named no known group, so it was
   * IGNORED and the profile (or no filter) applied. Passed through rather than
   * re-derived, so the remedy cannot blame a knob the filter never used.
   */
  toolsIgnored?: boolean;
  /**
   * filterTools' `appliedLoadFilter`: which load filter actually applied. Passed
   * through so the catalog cannot disagree with what filterTools decided. Optional
   * -- when absent, appliedLoadFilter() falls back to re-deriving the same rules
   * from the raw env fields above (kept for fixtures/callers that predate it).
   */
  appliedLoadFilter?: "tools" | "profile" | null;
  /**
   * filterTools' `loadFilterUnresolved`: the load filter knob was set but named no
   * known profile/group, so writes were withheld fail-closed while reads still load.
   * Optional: absent means "resolved" (the pre-existing behavior).
   */
  loadFilterUnresolved?: boolean;
  /** Raw TAILSCALE_READONLY, so the catalog echoes the value the operator typed. */
  readonlyEnv?: string;
}

type GroupStatus = "full" | "read-only" | "unavailable";

interface GroupReport {
  group: string;
  status: GroupStatus;
  tools: number;
  available: number;
  writes: number;
  writesAvailable: number;
  /**
   * Sorted names of this group's AVAILABLE tools -- the ones registered on this
   * server right now and callable as tools/call. A tool the group defines but the
   * server withheld is NOT here; it shows up in `withheldToolNames`. Empty for an
   * unavailable group. Names are the full registered tool names
   * (`tailscale_list_devices`) -- the same strings `explainTool` matches
   * against, and the ones callable as tools/call.
   */
  toolNames: string[];
  /**
   * Sorted names this group defines but did NOT register -- withheld by the load
   * filter, the write gate, readonly mode or the local-CLI opt-in. Present only
   * when non-empty and always disjoint from `toolNames` (a name is served or
   * withheld, never both), so an absent field means nothing in this group is
   * withheld. The union of the two is the group's `tools` count.
   */
  withheldToolNames?: string[];
  /** Absent when status is "full". */
  reason?: string;
  /** Absent when status is "full". The exact env change, not a gesture at one. */
  toEnable?: string;
}

/**
 * Which load filter actually applied, by filter.ts's rules: TAILSCALE_TOOLS when it
 * names a known group (it wins over the profile), otherwise a KNOWN profile whose
 * preset is non-empty. An all-unknown TOOLS value (`toolsIgnored`), a whitespace- or
 * comma-only one, an unknown profile and `full` all filter nothing. Used only to
 * phrase remedies and label `activeFilters`; availability still comes from
 * `registeredNames`.
 *
 * Prefers `state.appliedLoadFilter` (filterTools' own answer, passed by index.ts);
 * falls back to the raw-env re-derivation above only when that field is absent, so
 * callers that predate it keep working.
 */
function appliedLoadFilter(state: CatalogState): "tools" | "profile" | null {
  if (state.appliedLoadFilter !== undefined) return state.appliedLoadFilter;
  if (parseGroupList(state.toolsEnv) && !state.toolsIgnored) return "tools";
  const key = state.profileEnv?.trim().toLowerCase();
  if (key && Object.hasOwn(PROFILES, key) && (PROFILES[key] as readonly string[]).length > 0) return "profile";
  return null;
}

/** Does the applied load filter (if any) leave `group` out? */
function loadFilterExcludes(group: string, state: CatalogState): boolean {
  const applied = appliedLoadFilter(state);
  if (applied === "tools") return !(parseGroupList(state.toolsEnv) ?? []).includes(group);
  if (applied === "profile") {
    return !(PROFILES[state.profileEnv?.trim().toLowerCase() ?? ""] as readonly string[]).includes(group);
  }
  return false;
}

/** The load-filter half of a remedy, for whichever filter applied. */
function loadFilterRemedy(group: string, state: CatalogState): string {
  return appliedLoadFilter(state) === "tools"
    ? `add "${group}" to TAILSCALE_TOOLS`
    : "set TAILSCALE_PROFILE=full, or list the groups you want in TAILSCALE_TOOLS";
}

/** Why a group is not loaded at all, and what would load it. */
function explainNotLoaded(group: string, state: CatalogState): { reason: string; toEnable: string } {
  if (group === "local-cli" && !state.localCliEnabled) {
    // The opt-in alone is not always enough: TAILSCALE_TOOLS=devices or a preset
    // profile would still leave the group out once it registers, and the promise
    // here is the exact change, not the first of two rounds.
    const alsoFilter = loadFilterExcludes(group, state) ? `, and ${loadFilterRemedy(group, state)}` : "";
    // A machine with no tailscale binary registers nothing even with the opt-in
    // set, so an operator sent only to the env var would come back with the same
    // empty group. Say the install is missing when the caller actually probed
    // (undefined = unknown, treated as available).
    if (state.localCliBinaryAvailable === false) {
      return {
        reason:
          "the local-CLI group is opt-in and is not enabled in this process; the `tailscale` CLI was not found on this machine either",
        toEnable: `install Tailscale (tailscale CLI not found), then set TAILSCALE_LOCAL_CLI=1${alsoFilter}`,
      };
    }
    return {
      reason: "the local-CLI group is opt-in and is not enabled in this process",
      toEnable: `set TAILSCALE_LOCAL_CLI=1${alsoFilter}`,
    };
  }
  const applied = appliedLoadFilter(state);
  // Only when TAILSCALE_TOOLS actually filtered. An all-unknown value was ignored
  // (the profile applied instead), and telling the operator to add a group to it
  // would turn `devises` into `devises,acl` -- a partial typo that loads ONLY acl.
  // A whitespace- or comma-only value parses to "unset" and never filtered either.
  if (applied === "tools") {
    return {
      reason: `TAILSCALE_TOOLS is set to "${state.toolsEnv}", which does not include this group`,
      toEnable: loadFilterRemedy(group, state),
    };
  }
  // Only a profile that applied: an unknown name is ignored by filter.ts and
  // `full` filters nothing, so blaming either would name a knob with no effect.
  if (applied === "profile") {
    return {
      reason: `TAILSCALE_PROFILE="${state.profileEnv}" does not include this group`,
      toEnable: loadFilterRemedy(group, state),
    };
  }
  // No load filter excluded the group, yet nothing from it registered. A group
  // made ONLY of write tools ends up here when the write gate (TAILSCALE_READONLY
  // or TAILSCALE_WRITE_GROUPS) withheld every one of them -- the group loaded
  // and the gate emptied it -- so that is the real cause and its remedy is the
  // gate's, not a bug report.
  const groupTools = state.fullRegistry[group] ?? [];
  if (groupTools.length > 0 && groupTools.every((t) => t.annotations.readOnlyHint !== true)) {
    return explainWritesWithheld(group, state);
  }
  // Otherwise unreachable with today's registry (local-cli is the only
  // conditional group and is handled above), so say so rather than inventing a
  // remedy that would send the operator chasing a variable they never set.
  return {
    reason: "this group did not register, and no load filter is configured to explain why",
    toEnable:
      "no env change is known to enable it -- please report this at https://github.com/YawLabs/tailscale-mcp/issues",
  };
}

/** Why a loaded group's writes are withheld, and what would restore them. */
function explainWritesWithheld(group: string, state: CatalogState): { reason: string; toEnable: string } {
  // The unresolved load filter comes FIRST: filterTools forces the effective write
  // scope empty, so unsetting TAILSCALE_READONLY would not restore writes while the
  // load knob is still broken. Point the operator at the operative cause; readonly
  // is only the answer once the load filter resolved.
  if (state.loadFilterUnresolved) {
    const profileKey = state.profileEnv?.trim().toLowerCase() ?? "";
    const badProfile = !!profileKey && !Object.hasOwn(PROFILES, profileKey);
    const badTools = !!state.toolsIgnored;
    const offending = [badProfile ? "TAILSCALE_PROFILE" : null, badTools ? "TAILSCALE_TOOLS" : null].filter(Boolean);
    const knob = offending.length > 0 ? offending.join(" and ") : "the load filter";
    const fixes: string[] = [];
    if (badProfile) fixes.push(`set TAILSCALE_PROFILE to one of: ${Object.keys(PROFILES).join(", ")}`);
    if (badTools) fixes.push("set TAILSCALE_TOOLS to known group names (or unset it)");
    return {
      reason: `${knob} did not resolve to a known value, so writes are withheld until it is corrected`,
      toEnable: fixes.length > 0 ? fixes.join(", or ") : "correct the load filter environment variable",
    };
  }
  if (state.readonlyMode) {
    return {
      reason: "TAILSCALE_READONLY is enabled, so no group serves writes",
      toEnable: "unset TAILSCALE_READONLY",
    };
  }
  const granted = parseGroupList(state.writeGroupsEnv);
  // Readonly is off and the write gate is unset, so filter.ts serves every write:
  // unreachable today, like explainNotLoaded's last branch. Report it as a bug
  // rather than suggest TAILSCALE_WRITE_GROUPS -- setting it from unset to this
  // one group would make every OTHER loaded group read-only.
  if (!granted) {
    return {
      reason: "this group's writes did not register, and no write gate is configured to explain why",
      toEnable:
        "no env change is known to enable them -- please report this at https://github.com/YawLabs/tailscale-mcp/issues",
    };
  }
  // Unknown names grant nothing (filter.ts fails closed on them), so they are named
  // as the likely cause and left OUT of the suggested value rather than carried into it.
  const unknown = granted.filter((g) => !Object.hasOwn(state.fullRegistry, g));
  const known = granted.filter((g) => Object.hasOwn(state.fullRegistry, g));
  const unknownNote =
    unknown.length > 0
      ? `; ${unknown.map((g) => `"${g}"`).join(", ")} ${unknown.length > 1 ? "are not group names and grant" : "is not a group name and grants"} nothing`
      : "";
  return {
    reason: `TAILSCALE_WRITE_GROUPS is set to "${state.writeGroupsEnv?.trim()}", which does not grant writes here${unknownNote}`,
    toEnable: `add "${group}" to TAILSCALE_WRITE_GROUPS (e.g. "${[...known, group].join(",")}")`,
  };
}

/** Per-group availability, derived from what actually registered. */
export function buildGroupReports(state: CatalogState): GroupReport[] {
  const reports: GroupReport[] = [];
  for (const [group, tools] of Object.entries(state.fullRegistry)) {
    const available = tools.filter((t) => state.registeredNames.has(t.name));
    // `!== true`, matching the filter's own fail-closed predicate, so a tool with a
    // missing annotation is counted as a write here too. Counting it as a read would
    // make this tool report a write surface the server does not actually serve.
    const writes = tools.filter((t) => t.annotations.readOnlyHint !== true);
    const writesAvailable = writes.filter((t) => state.registeredNames.has(t.name));

    // Sorted names, so a report is stable across registry orderings. `withheld`
    // is the complement of `available` within the group, so it can never overlap
    // and is omitted entirely when empty (nothing withheld).
    const withheld = tools.filter((t) => !state.registeredNames.has(t.name));
    const base = {
      group,
      tools: tools.length,
      available: available.length,
      writes: writes.length,
      writesAvailable: writesAvailable.length,
      toolNames: available.map((t) => t.name).sort(),
      ...(withheld.length > 0 ? { withheldToolNames: withheld.map((t) => t.name).sort() } : {}),
    };

    if (available.length === 0) {
      reports.push({ ...base, status: "unavailable", ...explainNotLoaded(group, state) });
      continue;
    }
    // A group with no write tools at all is "full" once loaded -- reporting it as
    // read-only would imply a grant could add something, and no grant can.
    if (writes.length > 0 && writesAvailable.length === 0) {
      reports.push({ ...base, status: "read-only", ...explainWritesWithheld(group, state) });
      continue;
    }
    reports.push({ ...base, status: "full" });
  }
  return reports;
}

/** The catalog tool's own name; also the one tool outside fullRegistry. */
export const CATALOG_TOOL_NAME = "tailscale_tool_groups";

/** Diagnose one specific tool name. */
export function explainTool(toolName: string, state: CatalogState) {
  const query = toolName.trim();
  // The catalog itself lives outside fullRegistry (see the header note), so the
  // scan below would report it nonexistent. It is always registered, so answer
  // for it directly rather than letting the one tool that explains availability
  // deny its own.
  if (query === CATALOG_TOOL_NAME) {
    return {
      tool: query,
      available: true,
      group: "(catalog)",
      kind: "read" as const,
      reason: "this tool is registered and callable right now",
    };
  }
  for (const [group, tools] of Object.entries(state.fullRegistry)) {
    const tool = tools.find((t) => t.name === query);
    if (!tool) continue;

    const isWrite = tool.annotations.readOnlyHint !== true;
    if (state.registeredNames.has(query)) {
      return {
        tool: query,
        available: true,
        group,
        kind: isWrite ? ("write" as const) : ("read" as const),
        reason: "this tool is registered and callable right now",
      };
    }
    // Registered nothing from this group at all -> a load problem. Otherwise the
    // group loaded and this specific tool was dropped, which only the write gate
    // does. Distinguishing them is the whole point: they have different fixes.
    const groupHasAny = tools.some((t) => state.registeredNames.has(t.name));
    const explain = groupHasAny ? explainWritesWithheld(group, state) : explainNotLoaded(group, state);
    return {
      tool: query,
      available: false,
      group,
      kind: isWrite ? ("write" as const) : ("read" as const),
      ...explain,
    };
  }

  return {
    tool: query,
    available: false,
    // The case an agent most needs separated from the others: no configuration
    // change will produce this tool, so retrying or asking the operator is wasted.
    // Only here is "find another way" the right conclusion.
    reason:
      "no tool by that name exists in this server, under any configuration. Check the spelling, or call this tool with no arguments to see what is available.",
  };
}

/**
 * Mirrors server-wiring.ts's `Tool` shape, declared locally rather than imported:
 * server-wiring.ts imports every tools/* module, so importing it back here would be
 * a cycle. The handler uses METHOD SHORTHAND for the same reason `Tool` does -- it
 * gets bivariant parameter checking, so a narrowly-typed handler is assignable to
 * the `(input: unknown)` slot wrapToolHandler expects, with no cast at the call site.
 */
export type MetaTool = {
  name: string;
  description: string;
  annotations: {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  inputSchema: ZodObject<ZodRawShape>;
  handler(input: unknown): Promise<unknown>;
};

export function buildMetaTools(state: CatalogState): ReadonlyArray<MetaTool> {
  return [
    {
      name: CATALOG_TOOL_NAME,
      description:
        "Explain which of this server's tools are available and why. Call this FIRST when a Tailscale tool you expected is missing, instead of assuming the capability does not exist -- tools can be withheld by configuration, and the fix is usually one environment variable. " +
        "Pass `toolName` to ask about one specific tool (its full registered name, as tools/list shows it): the answer distinguishes 'no such tool exists' -- where you should find another approach -- from 'it exists but its group is not loaded' and 'it exists and loaded but writes are withheld there', both of which the operator can enable and neither of which you should work around. " +
        "With no arguments it lists every group with its availability and, where something is withheld, the exact environment change that would restore it. Each group report includes the names of its callable tools (`toolNames`, sorted) plus, when some are withheld, the names that are withheld (`withheldToolNames`), so 'what can I do with DNS?' is answerable in this one call without guessing or probing. Always available regardless of filters.",
      annotations: {
        title: "Explain available tools",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        // The only tool here that touches no network: it reports this process's own
        // configuration, so it cannot fail on credentials, scope or connectivity.
        openWorldHint: false,
      },
      inputSchema: z.object({
        toolName: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("A specific tool to ask about, e.g. 'tailscale_delete_device'. Omit to list every group."),
      }),
      handler: async (input: { toolName?: string }) => {
        if (input.toolName) {
          return { ok: true, data: explainTool(input.toolName, state) };
        }
        const groups = buildGroupReports(state);
        const withheld = groups.filter((g) => g.status !== "full");
        const totalTools = groups.reduce((n, g) => n + g.tools, 0);
        const totalAvailable = groups.reduce((n, g) => n + g.available, 0);
        // Each load knob is labelled with what filter.ts actually did with it, so
        // an ignored or overridden value is not listed as a live filter beside
        // "nothing is withheld". A whitespace- or comma-only TOOLS is unset.
        const applied = appliedLoadFilter(state);
        const profileKey = state.profileEnv?.trim().toLowerCase();
        const profileNote = !profileKey
          ? null
          : !Object.hasOwn(PROFILES, profileKey)
            ? " (ignored: not a known profile)"
            : applied === "tools" && (PROFILES[profileKey] as readonly string[]).length > 0
              ? " (overridden by TAILSCALE_TOOLS)"
              : "";
        const activeFilters = [
          profileNote !== null ? `TAILSCALE_PROFILE=${state.profileEnv?.trim()}${profileNote}` : null,
          parseGroupList(state.toolsEnv)
            ? `TAILSCALE_TOOLS=${state.toolsEnv}${state.toolsIgnored ? " (ignored: names no known group)" : ""}`
            : null,
          state.readonlyMode ? `TAILSCALE_READONLY=${state.readonlyEnv ?? "1"}` : null,
          state.writeGroupsEnv?.trim() ? `TAILSCALE_WRITE_GROUPS=${state.writeGroupsEnv.trim()}` : null,
          state.localCliEnabled ? "TAILSCALE_LOCAL_CLI=1" : null,
        ].filter(Boolean);

        return {
          ok: true,
          data: {
            summary:
              withheld.length === 0
                ? `All ${totalAvailable} tools are available; nothing is withheld by configuration.`
                : `${totalAvailable} of ${totalTools} tools are available. ${withheld.length} group(s) are limited by configuration -- see \`groups\` for the exact environment change for each.`,
            activeFilters: activeFilters.length > 0 ? activeFilters : ["none -- no filters are configured"],
            groups,
            // Addressed to the model, because it is the model that has to decide
            // what to do next when a tool is absent.
            guidance:
              "A tool listed as unavailable here EXISTS -- it is withheld by this server's configuration, not missing from the API. Do not work around it by using a different tool to achieve the same effect; report the `toEnable` value to the human instead, since only they can change it.",
          },
        };
      },
    },
  ];
}
