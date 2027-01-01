import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildToolGroups } from "../server-wiring.js";
import { buildGroupReports, buildMetaTools, type CatalogState, explainTool } from "./meta.js";

/**
 * The catalog exists to make three cases distinguishable in-band, so most of what
 * matters here is that they do not collapse into each other. Every diagnostic this
 * server prints about its own configuration goes to stderr, which the model never
 * sees -- "no such tool" and "withheld by config" are the same observation to an
 * agent without this, and only one of them means "find another way".
 */

const registry: Record<string, ReadonlyArray<{ name: string; annotations: { readOnlyHint?: boolean } }>> = {
  devices: [
    { name: "list_devices", annotations: { readOnlyHint: true } },
    { name: "delete_device", annotations: { readOnlyHint: false } },
  ],
  dns: [
    { name: "get_dns", annotations: { readOnlyHint: true } },
    { name: "set_dns", annotations: { readOnlyHint: false } },
  ],
  audit: [{ name: "get_audit", annotations: { readOnlyHint: true } }],
  "local-cli": [{ name: "local_status", annotations: { readOnlyHint: true } }],
};

function state(over: Partial<CatalogState> = {}): CatalogState {
  return {
    fullRegistry: registry,
    registeredNames: new Set(["list_devices", "delete_device", "get_dns", "set_dns", "get_audit"]),
    toolsEnv: undefined,
    profileEnv: undefined,
    writeGroupsEnv: undefined,
    readonlyMode: false,
    localCliEnabled: false,
    ...over,
  };
}

describe("explainTool", () => {
  it("separates a nonexistent tool from a withheld one", () => {
    // THE distinction the whole tool exists for. Only this case means the agent
    // should stop asking and find another approach.
    const missing = explainTool("tailscale_reboot_device", state());
    assert.equal(missing.available, false);
    assert.equal("group" in missing, false, "a nonexistent tool belongs to no group");
    assert.match(missing.reason, /no tool by that name exists/);
    assert.equal("toEnable" in missing, false, "no env change can produce it");
  });

  it("reports an available tool as callable", () => {
    const r = explainTool("delete_device", state());
    assert.equal(r.available, true);
    assert.equal((r as { group: string }).group, "devices");
    assert.equal((r as { kind: string }).kind, "write");
  });

  it("blames the write gate when the group loaded but the tool did not", () => {
    const r = explainTool("delete_device", {
      ...state({ writeGroupsEnv: "dns" }),
      registeredNames: new Set(["list_devices", "get_dns", "set_dns", "get_audit"]),
    });
    assert.equal(r.available, false);
    assert.equal((r as { group: string }).group, "devices");
    assert.match((r as { reason: string }).reason, /TAILSCALE_WRITE_GROUPS is set to "dns"/);
    // The remedy must be pasteable, not a gesture: it carries the CURRENT value so
    // the operator does not have to reconstruct it.
    assert.equal((r as { toEnable: string }).toEnable, 'add "devices" to TAILSCALE_WRITE_GROUPS (e.g. "dns,devices")');
  });

  it("blames the load filter when nothing from the group registered", () => {
    const r = explainTool("delete_device", {
      ...state({ toolsEnv: "dns" }),
      registeredNames: new Set(["get_dns", "set_dns"]),
    });
    assert.match((r as { reason: string }).reason, /TAILSCALE_TOOLS is set to "dns"/);
    assert.equal((r as { toEnable: string }).toEnable, 'add "devices" to TAILSCALE_TOOLS');
  });

  it("blames readonly ahead of the write gate, since readonly wins", () => {
    // Both are "writes are withheld", but only one is the operative cause -- naming
    // the write gate here would send the operator to change a variable that would
    // still leave writes off.
    const r = explainTool("delete_device", {
      ...state({ readonlyMode: true, writeGroupsEnv: "devices" }),
      registeredNames: new Set(["list_devices", "get_dns", "get_audit"]),
    });
    assert.match((r as { reason: string }).reason, /TAILSCALE_READONLY is enabled/);
    assert.equal((r as { toEnable: string }).toEnable, "unset TAILSCALE_READONLY");
  });

  it("blames the unresolved load filter ahead of readonly when both are set", () => {
    // Unsetting TAILSCALE_READONLY would NOT restore writes while the load knob is
    // unresolved (filterTools forces the write scope empty), so the catalog must
    // send the operator to the load knob -- the operative cause -- not to readonly.
    const r = explainTool("delete_device", {
      ...state({ readonlyMode: true, profileEnv: "minmal", loadFilterUnresolved: true }),
      registeredNames: new Set(["list_devices", "get_dns", "get_audit"]),
    }) as unknown as { reason: string; toEnable: string };
    assert.match(r.reason, /TAILSCALE_PROFILE did not resolve to a known value, so writes are withheld/);
    assert.doesNotMatch(r.reason, /TAILSCALE_READONLY/);
    assert.match(r.toEnable, /TAILSCALE_PROFILE/);
    assert.doesNotMatch(r.toEnable, /unset TAILSCALE_READONLY/);
    // An all-unknown TAILSCALE_TOOLS names that knob instead of the profile.
    const tools = explainTool("delete_device", {
      ...state({ readonlyMode: true, toolsEnv: "devises", toolsIgnored: true, loadFilterUnresolved: true }),
      registeredNames: new Set(["list_devices", "get_dns", "get_audit"]),
    }) as unknown as { reason: string };
    assert.match(tools.reason, /TAILSCALE_TOOLS did not resolve/);
    assert.doesNotMatch(tools.reason, /TAILSCALE_READONLY/);
  });

  it("names the opt-in for a group that is off rather than a load filter", () => {
    const r = explainTool("local_status", state());
    assert.match((r as { reason: string }).reason, /opt-in and is not enabled/);
    assert.equal((r as { toEnable: string }).toEnable, "set TAILSCALE_LOCAL_CLI=1");
  });

  it("names the missing binary when the local-cli remedy cannot work without one", () => {
    // The opt-in alone registers nothing on a machine with no tailscale CLI, so
    // an operator sent only to TAILSCALE_LOCAL_CLI=1 comes back with the same
    // empty group. The probe is optional; `false` is the only value that adds
    // the install step (undefined/true keep the plain wording above).
    const r = explainTool("local_status", state({ localCliBinaryAvailable: false })) as unknown as {
      reason: string;
      toEnable: string;
    };
    assert.match(r.reason, /not enabled/);
    assert.match(r.reason, /tailscale.*not found on this machine/);
    assert.equal(r.toEnable, "install Tailscale (tailscale CLI not found), then set TAILSCALE_LOCAL_CLI=1");
    // The load-filter step still rides along when it is also needed.
    const both = explainTool(
      "local_status",
      state({ localCliBinaryAvailable: false, toolsEnv: "devices" }),
    ) as unknown as { toEnable: string };
    assert.equal(
      both.toEnable,
      'install Tailscale (tailscale CLI not found), then set TAILSCALE_LOCAL_CLI=1, and add "local-cli" to TAILSCALE_TOOLS',
    );
    // An unknown or positive probe leaves the existing wording alone.
    for (const localCliBinaryAvailable of [undefined, true]) {
      assert.equal(
        (explainTool("local_status", state({ localCliBinaryAvailable })) as unknown as { toEnable: string }).toEnable,
        "set TAILSCALE_LOCAL_CLI=1",
      );
    }
  });

  it("adds the load-filter step when TAILSCALE_TOOLS would still exclude the opted-in group", () => {
    // The opt-in alone would register local-cli and TAILSCALE_TOOLS=devices
    // would then drop it: the promised "exact change" has to carry both steps.
    const r = explainTool("local_status", state({ toolsEnv: "devices" }));
    assert.match((r as { reason: string }).reason, /opt-in and is not enabled/);
    assert.equal(
      (r as { toEnable: string }).toEnable,
      'set TAILSCALE_LOCAL_CLI=1, and add "local-cli" to TAILSCALE_TOOLS',
    );
    // A TOOLS value that already names the group needs no second step.
    const named = explainTool("local_status", state({ toolsEnv: "devices,local-cli" }));
    assert.equal((named as { toEnable: string }).toEnable, "set TAILSCALE_LOCAL_CLI=1");
  });

  it("does not blame a profile filter.ts ignored or one that filters nothing", () => {
    // An unknown profile is ignored and `full` loads everything, so neither can
    // be why a group is missing.
    for (const profileEnv of ["cor", "full"]) {
      const r = explainTool("delete_device", { ...state({ profileEnv }), registeredNames: new Set(["get_dns"]) });
      assert.doesNotMatch((r as { reason: string }).reason, /TAILSCALE_PROFILE/, profileEnv);
    }
  });

  it("reports an unexplained missing write as a bug, not a WRITE_GROUPS remedy", () => {
    // Readonly off and no write gate: filter.ts serves every write, so this is
    // unreachable today. Suggesting TAILSCALE_WRITE_GROUPS=devices from unset
    // would make every other group read-only.
    const r = explainTool("delete_device", {
      ...state(),
      registeredNames: new Set(["list_devices", "get_dns", "set_dns", "get_audit"]),
    });
    assert.doesNotMatch((r as { toEnable: string }).toEnable, /TAILSCALE_WRITE_GROUPS/);
    assert.match((r as { toEnable: string }).toEnable, /please report this/);
  });

  it("trims a padded tool name rather than reporting it nonexistent", () => {
    const r = explainTool("  delete_device  ", state());
    assert.equal(r.available, true);
  });

  it("blames the unresolved load filter for withheld writes, not the write gate or a bug", () => {
    // filterTools withholds every write fail-closed when the load knob did not
    // resolve. That is the operative cause even with TAILSCALE_WRITE_GROUPS unset
    // (which would otherwise read as the unreachable bug-report branch).
    const r = explainTool("delete_device", {
      ...state({ profileEnv: "minmal", loadFilterUnresolved: true }),
      registeredNames: new Set(["list_devices", "get_dns", "set_dns", "get_audit"]),
    }) as unknown as { reason: string; toEnable: string };
    assert.match(r.reason, /TAILSCALE_PROFILE/);
    assert.match(r.reason, /did not resolve to a known value, so writes are withheld/);
    assert.match(r.toEnable, /TAILSCALE_PROFILE to one of: minimal, core, full/);
    assert.doesNotMatch(r.toEnable, /please report this/, "this is a config problem, not a bug");
    // Same cause wins over a configured write gate, which was overridden by the
    // unresolved load filter rather than being the operative knob.
    const granted = explainTool("delete_device", {
      ...state({ profileEnv: "minmal", loadFilterUnresolved: true, writeGroupsEnv: "dns" }),
      registeredNames: new Set(["list_devices", "get_dns", "set_dns", "get_audit"]),
    }) as unknown as { reason: string };
    assert.match(granted.reason, /did not resolve/);
    assert.doesNotMatch(granted.reason, /TAILSCALE_WRITE_GROUPS is set/);
    // An all-unknown TAILSCALE_TOOLS names that knob instead.
    const tools = explainTool("delete_device", {
      ...state({ toolsEnv: "devises", toolsIgnored: true, loadFilterUnresolved: true }),
      registeredNames: new Set(["list_devices", "get_dns", "set_dns", "get_audit"]),
    }) as unknown as { reason: string };
    assert.match(tools.reason, /TAILSCALE_TOOLS did not resolve/);
  });

  it("falls back to a generic remedy when loadFilterUnresolved carries no knob env", () => {
    // A caller can construct CatalogState with loadFilterUnresolved set but neither
    // profileEnv nor toolsIgnored populated; the remedy must not invent a knob name.
    const r = explainTool("delete_device", {
      ...state({ loadFilterUnresolved: true }),
      registeredNames: new Set(["list_devices", "get_dns", "set_dns", "get_audit"]),
    }) as unknown as { reason: string; toEnable: string };
    assert.match(r.reason, /did not resolve to a known value, so writes are withheld/);
    assert.equal(r.toEnable, "correct the load filter environment variable");
  });

  it("prefers filterTools' appliedLoadFilter over re-deriving it from raw env", () => {
    // Passed through by index.ts, so the catalog's answer cannot drift from what
    // filterTools decided -- even when the raw env would derive something else.
    const noDevices = new Set(["get_dns", "set_dns", "get_audit"]);
    const passed = explainTool("delete_device", {
      ...state({ toolsEnv: "devices", appliedLoadFilter: null }),
      registeredNames: noDevices,
    }) as unknown as { reason: string };
    assert.doesNotMatch(passed.reason, /TAILSCALE_TOOLS is set to/, "appliedLoadFilter=null means it did not filter");
    // Absent field falls back to the raw-env derivation, so old fixtures keep working.
    const derived = explainTool("delete_device", {
      ...state({ toolsEnv: "devices" }),
      registeredNames: noDevices,
    }) as unknown as { reason: string };
    assert.match(derived.reason, /TAILSCALE_TOOLS is set to "devices"/);
  });

  it("answers for the catalog tool itself, which is registered outside the registry", () => {
    // tailscale_tool_groups is not a member of fullRegistry, so the scan below
    // used to fall through to "no tool by that name exists" -- the catalog
    // denying its own existence. It is always registered, so it reports as such.
    const r = explainTool("tailscale_tool_groups", state()) as unknown as {
      tool: string;
      available: boolean;
      group: string;
      kind: string;
      reason: string;
    };
    assert.equal(r.available, true);
    assert.equal(r.group, "(catalog)");
    assert.equal(r.kind, "read");
    assert.match(r.reason, /registered and callable/);
    assert.ok(!/no tool by that name exists/.test(r.reason));
  });
});

// Remedy wording for the cases where the operator's env names something the
// filters then ignore or reject: the advice must point at the knob that is
// actually doing the filtering, and must never suggest a typo back to them.
describe("explainTool remedies for ignored or typo'd env", () => {
  // dns is outside PROFILES.minimal, so with get_dns unregistered the profile
  // is what withheld it.
  const dnsWithheld = new Set(["list_devices", "delete_device", "get_audit"]);
  const deleteWithheld = new Set(["list_devices", "get_dns", "get_audit"]);

  it("blames the profile, not an ignored all-unknown TAILSCALE_TOOLS", () => {
    const r = explainTool(
      "get_dns",
      state({ toolsEnv: "devises", toolsIgnored: true, profileEnv: "minimal", registeredNames: dnsWithheld }),
    ) as unknown as { reason: string; toEnable: string };
    assert.match(r.reason, /TAILSCALE_PROFILE="minimal"/);
    assert.ok(!/TAILSCALE_TOOLS/.test(r.reason), r.reason);
    assert.ok(!/add "dns" to TAILSCALE_TOOLS/.test(r.toEnable), r.toEnable);
  });

  it("does not blame a whitespace-only TAILSCALE_TOOLS, which parses as unset", () => {
    const r = explainTool(
      "get_dns",
      state({ toolsEnv: "  ", profileEnv: "minimal", registeredNames: dnsWithheld }),
    ) as unknown as { reason: string };
    assert.match(r.reason, /TAILSCALE_PROFILE="minimal"/);
  });

  it("still blames TAILSCALE_TOOLS when it actually filtered", () => {
    const r = explainTool("get_dns", state({ toolsEnv: "audit,devices", registeredNames: dnsWithheld })) as unknown as {
      toEnable: string;
    };
    assert.equal(r.toEnable, 'add "dns" to TAILSCALE_TOOLS');
  });

  it("names a typo'd write grant and leaves it out of the suggested value", () => {
    const r = explainTool(
      "delete_device",
      state({ writeGroupsEnv: "devises", registeredNames: deleteWithheld }),
    ) as unknown as { reason: string; toEnable: string };
    assert.match(r.reason, /"devises" is not a group name and grants nothing/);
    assert.equal(r.toEnable, 'add "devices" to TAILSCALE_WRITE_GROUPS (e.g. "devices")');
  });

  it("keeps the valid names of a partially typo'd grant in the suggestion", () => {
    const r = explainTool(
      "delete_device",
      state({ writeGroupsEnv: "dns,devises", registeredNames: deleteWithheld }),
    ) as unknown as { toEnable: string };
    assert.equal(r.toEnable, 'add "devices" to TAILSCALE_WRITE_GROUPS (e.g. "dns,devices")');
  });

  it("echoes TAILSCALE_READONLY as the operator set it, and marks an ignored TAILSCALE_TOOLS", async () => {
    const [tool] = buildMetaTools(
      state({ readonlyMode: true, readonlyEnv: "true", toolsEnv: "devises", toolsIgnored: true }),
    );
    const out = (await tool.handler({})) as { data: { activeFilters: string[] } };
    assert.ok(out.data.activeFilters.includes("TAILSCALE_READONLY=true"), JSON.stringify(out.data.activeFilters));
    assert.ok(
      out.data.activeFilters.includes("TAILSCALE_TOOLS=devises (ignored: names no known group)"),
      JSON.stringify(out.data.activeFilters),
    );
  });
});

describe("buildGroupReports", () => {
  it("marks a fully-served group full and adds no remedy", () => {
    const devices = buildGroupReports(state()).find((g) => g.group === "devices");
    assert.equal(devices?.status, "full");
    assert.equal(devices?.toEnable, undefined, "nothing to enable");
    assert.equal(devices?.writesAvailable, 1);
  });

  it("marks a loaded group whose writes are withheld read-only", () => {
    const reports = buildGroupReports({
      ...state({ writeGroupsEnv: "dns" }),
      registeredNames: new Set(["list_devices", "get_dns", "set_dns", "get_audit"]),
    });
    const devices = reports.find((g) => g.group === "devices");
    assert.equal(devices?.status, "read-only");
    assert.equal(devices?.available, 1, "the read still serves");
    assert.equal(devices?.writesAvailable, 0);
    assert.match(devices?.toEnable ?? "", /add "devices" to TAILSCALE_WRITE_GROUPS/);
  });

  it("calls a write-free group full, not read-only", () => {
    // `audit` has no write tools, so no grant could ever add one. Reporting it as
    // read-only would imply an env change exists that does nothing.
    const audit = buildGroupReports(state()).find((g) => g.group === "audit");
    assert.equal(audit?.status, "full");
    assert.equal(audit?.writes, 0);
    assert.equal(audit?.toEnable, undefined);
  });

  it("marks an unregistered group unavailable with its own cause", () => {
    const localCli = buildGroupReports(state()).find((g) => g.group === "local-cli");
    assert.equal(localCli?.status, "unavailable");
    assert.equal(localCli?.available, 0);
    assert.equal(localCli?.toEnable, "set TAILSCALE_LOCAL_CLI=1");
  });

  it("counts a tool with a missing readOnlyHint as a write, matching the filter", () => {
    // filter.ts withholds on `readOnlyHint !== true`. If this file counted an
    // un-annotated tool as a read, the catalog would advertise a write surface the
    // server does not serve.
    const odd = { devices: [{ name: "no_hint", annotations: {} }] };
    const r = buildGroupReports(state({ fullRegistry: odd, registeredNames: new Set() }));
    assert.equal(r[0]?.writes, 1, "un-annotated counts as a write here too");
  });

  it("lists available tool names per group, matching registeredNames", () => {
    // The catalog doubles as an index: every name in `toolNames` must be one the
    // server actually serves, and every registered registry tool must appear in
    // its group's `toolNames`. Nothing withheld appears here.
    const registeredNames = new Set(["list_devices", "get_dns", "get_audit"]);
    const reports = buildGroupReports(state({ registeredNames }));
    const devices = reports.find((g) => g.group === "devices");
    assert.deepEqual(devices?.toolNames, ["list_devices"]);
    assert.deepEqual(devices?.withheldToolNames, ["delete_device"]);
    const audit = reports.find((g) => g.group === "audit");
    assert.deepEqual(audit?.toolNames, ["get_audit"]);
    assert.equal("withheldToolNames" in (audit ?? {}), false, "nothing withheld in a full group");
    // Sorted and complete across the whole registry: the union of toolNames is
    // exactly registeredNames (restricted to registry members).
    const registryNames = new Set(
      Object.values(registry)
        .flat()
        .map((t) => t.name),
    );
    const listed = reports.flatMap((r) => r.toolNames).sort();
    assert.deepEqual(
      listed,
      [...registeredNames].filter((n) => registryNames.has(n)).sort(),
      "toolNames partitions registeredNames exactly",
    );
  });

  it("omits withheldToolNames for an unavailable group, keeping toolNames empty", () => {
    // Every tool in local-cli is withheld (opt-in off). toolNames is empty, and
    // withheldToolNames still names what enabling the opt-in would add.
    const localCli = buildGroupReports(state()).find((g) => g.group === "local-cli");
    assert.deepEqual(localCli?.toolNames, []);
    assert.deepEqual(localCli?.withheldToolNames, ["local_status"]);
  });
});

describe("the catalog tool over the real registry", () => {
  const full = buildToolGroups({ TAILSCALE_LOCAL_CLI: "1" });

  it("is read-only and touches no network", async () => {
    const [tool] = buildMetaTools(state());
    assert.equal(tool?.annotations.readOnlyHint, true);
    assert.equal(tool?.annotations.destructiveHint, false);
    // The only tool in this server that reports its own process rather than calling
    // the API, so it cannot fail on credentials, scope or connectivity.
    assert.equal(tool?.annotations.openWorldHint, false);
    // The annotation is a claim; prove it. Any fetch throws and is counted, so a
    // handler that reached for the API would fail here rather than pass offline.
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = async () => {
      fetches++;
      throw new Error("the catalog tool must not touch the network");
    };
    try {
      await tool?.handler({});
      await tool?.handler({ toolName: "delete_device" });
      await tool?.handler({ toolName: "tailscale_no_such_tool" });
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(fetches, 0);
  });

  it("is not a member of the Tailscale API registry", () => {
    // Admitting it to buildToolGroups would make the README's "N admin-API tools"
    // false and shift every count derived from that registry.
    const names = Object.values(full)
      .flat()
      .map((t) => t.name);
    assert.ok(!names.includes("tailscale_tool_groups"), "the catalog is registered beside the registry, not inside it");
  });

  it("accounts for every registered tool with no unexplained gaps", async () => {
    // A whole-registry sweep: with no filters, every group must be `full` and the
    // per-group totals must sum to the registry. A group silently missing from the
    // report would be invisible to an agent exactly like the tool it is meant to
    // explain.
    const registeredNames = new Set(
      Object.values(full)
        .flat()
        .map((t) => t.name),
    );
    const reports = buildGroupReports(state({ fullRegistry: full, registeredNames, localCliEnabled: true }));
    assert.deepEqual(reports.map((r) => r.group).sort(), Object.keys(full).sort(), "every group is reported");
    assert.deepEqual(
      reports.filter((r) => r.status !== "full").map((r) => r.group),
      [],
      "nothing is withheld when nothing is configured",
    );
    assert.equal(
      reports.reduce((n, r) => n + r.tools, 0),
      registeredNames.size,
      "the reported totals sum to the registry",
    );
  });

  it("answers about a real withheld tool with a pasteable remedy", async () => {
    const registeredNames = new Set(
      Object.entries(full)
        .flatMap(([g, tools]) => tools.filter((t) => t.annotations.readOnlyHint === true || g === "dns"))
        .map((t) => t.name),
    );
    const [tool] = buildMetaTools(state({ fullRegistry: full, registeredNames, writeGroupsEnv: "dns" }));
    const res = (await tool?.handler({ toolName: "tailscale_update_acl" })) as {
      ok: boolean;
      data: { available: boolean; group: string; toEnable: string };
    };
    assert.equal(res.data.available, false);
    assert.equal(res.data.group, "acl");
    assert.match(res.data.toEnable, /add "acl" to TAILSCALE_WRITE_GROUPS/);
  });

  it("tells the agent not to work around a withheld tool", async () => {
    const [tool] = buildMetaTools(state());
    const res = (await tool?.handler({})) as { data: { guidance: string; activeFilters: string[] } };
    // The behavioural instruction is the point: an agent that treats "withheld" as
    // "impossible" is the failure this tool exists to prevent.
    assert.match(res.data.guidance, /Do not work around it/);
    assert.match(res.data.guidance, /report the `toEnable` value to the human/);
  });

  it("says plainly when nothing is filtered", async () => {
    const registeredNames = new Set(
      Object.values(full)
        .flat()
        .map((t) => t.name),
    );
    const [tool] = buildMetaTools(state({ fullRegistry: full, registeredNames, localCliEnabled: true }));
    const res = (await tool?.handler({})) as { data: { summary: string; activeFilters: string[] } };
    assert.match(res.data.summary, /nothing is withheld by configuration/);
    assert.deepEqual(res.data.activeFilters, ["TAILSCALE_LOCAL_CLI=1"]);
  });

  it("labels load knobs filter.ts ignored or overrode instead of listing them as live", async () => {
    const filtersFor = async (over: Partial<CatalogState>) => {
      const [tool] = buildMetaTools(state(over));
      assert.ok(tool, "buildMetaTools returned no tool");
      return ((await tool.handler({})) as { data: { activeFilters: string[] } }).data.activeFilters;
    };
    assert.deepEqual(await filtersFor({ profileEnv: "cor" }), ["TAILSCALE_PROFILE=cor (ignored: not a known profile)"]);
    assert.deepEqual(await filtersFor({ profileEnv: "minimal", toolsEnv: "dns" }), [
      "TAILSCALE_PROFILE=minimal (overridden by TAILSCALE_TOOLS)",
      "TAILSCALE_TOOLS=dns",
    ]);
    // A whitespace-only TOOLS parses as unset in filter.ts, so it is no filter.
    assert.deepEqual(await filtersFor({ toolsEnv: " " }), ["none -- no filters are configured"]);
    // A profile that applied keeps its plain label.
    assert.deepEqual(await filtersFor({ profileEnv: "minimal" }), ["TAILSCALE_PROFILE=minimal"]);
  });
});
