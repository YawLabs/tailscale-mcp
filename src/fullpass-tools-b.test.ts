import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { findTool, installToolTestHarness } from "./tool-test-harness.js";

describe("full-pass tools-b fixes", () => {
  installToolTestHarness();

  describe("tailscale_set_device_routes CIDR check", () => {
    it("rejects a zone-scoped IPv6 prefix that net.isIPv6 alone would accept", async () => {
      const { deviceTools } = await import("./tools/devices.js");
      const schema = findTool(deviceTools, "tailscale_set_device_routes").inputSchema;
      assert.equal(schema.safeParse({ deviceId: "n1", routes: ["fe80::1%eth0/64"] }).success, false);
      assert.equal(schema.safeParse({ deviceId: "n1", routes: ["fd7a:115c::/48", "10.0.0.0/24"] }).success, true);
    });
  });

  describe("tailscale_set_devices_authorized", () => {
    it("points at TAILSCALE_MAX_CONCURRENT for large batches, since POSTs are not retried", async () => {
      const { deviceTools } = await import("./tools/devices.js");
      const tool = findTool(deviceTools, "tailscale_set_devices_authorized");
      assert.match(tool.description, /TAILSCALE_MAX_CONCURRENT/);
      assert.match(tool.description, /429/);
    });

    it("caps deviceIds at 500 at the schema", async () => {
      // Each id is a separate write POST, so an unbounded list is a single call
      // fanning out to an unbounded number of device updates.
      const { deviceTools } = await import("./tools/devices.js");
      const schema = findTool(deviceTools, "tailscale_set_devices_authorized").inputSchema;
      const ids = (n: number) => Array.from({ length: n }, (_, i) => `n${i}`);
      assert.equal(schema.safeParse({ deviceIds: ids(500), authorized: true }).success, true);
      assert.equal(schema.safeParse({ deviceIds: ids(501), authorized: true }).success, false);
    });
  });

  describe("tailscale_update_tailnet_settings devicesKeyDurationDays", () => {
    it("accepts whole days 1-180 and rejects fractions, zero, negatives and >180", async () => {
      const { tailnetTools } = await import("./tools/tailnet.js");
      const schema = findTool(tailnetTools, "tailscale_update_tailnet_settings").inputSchema;
      for (const ok of [1, 90, 180]) {
        assert.equal(schema.safeParse({ devicesKeyDurationDays: ok }).success, true, `expected ${ok} to pass`);
      }
      for (const bad of [0, -1, 0.5, 181]) {
        assert.equal(schema.safeParse({ devicesKeyDurationDays: bad }).success, false, `expected ${bad} to fail`);
      }
    });
  });

  describe("tailscale_set_contacts bodiless success", () => {
    it("records { status } for a type whose PATCH answered 200 with no body, so the key survives JSON", async () => {
      const { tailnetTools } = await import("./tools/tailnet.js");
      globalThis.fetch = async () => new Response(null, { status: 200, headers: { "content-length": "0" } });
      const handler = findTool(tailnetTools, "tailscale_set_contacts").handler;
      const res = (await handler({ security: { email: "sec@example.com" } })) as { ok: boolean; data: unknown };
      assert.equal(res.ok, true);
      assert.deepEqual(JSON.parse(JSON.stringify(res.data)), { security: { status: 200 } });
    });
  });

  describe("audit RFC3339 validation", () => {
    it("rejects lowercase 't'/'z' and says the designators must be uppercase", async () => {
      const { auditTools } = await import("./tools/audit.js");
      const handler = findTool(auditTools, "tailscale_get_audit_log").handler;
      await assert.rejects(() => handler({ start: "2026-04-01t00:00:00z" }), {
        message: /^start must be a valid RFC3339 date-time with an uppercase 'T' and 'Z'/,
      });
    });
  });

  describe("user role constants", () => {
    it("drive the user and invite role enums, with owner excluded from invites", async () => {
      const { USER_ROLES, INVITABLE_ROLES, userTools } = await import("./tools/users.js");
      const { inviteTools } = await import("./tools/invites.js");
      assert.ok(!(INVITABLE_ROLES as readonly string[]).includes("owner"));
      assert.deepEqual(
        INVITABLE_ROLES.filter((r) => !(USER_ROLES as readonly string[]).includes(r)),
        [],
      );
      const list = findTool(userTools, "tailscale_list_users").inputSchema;
      const update = findTool(userTools, "tailscale_update_user_role").inputSchema;
      const invite = findTool(inviteTools, "tailscale_create_user_invite").inputSchema;
      for (const role of USER_ROLES) {
        assert.equal(list.safeParse({ role }).success, true);
        assert.equal(update.safeParse({ userId: "u1", role }).success, true);
      }
      for (const role of INVITABLE_ROLES) assert.equal(invite.safeParse({ role }).success, true);
      assert.equal(invite.safeParse({ role: "owner" }).success, false);
    });
  });

  describe("tool description punctuation", () => {
    it("uses the house '--' rather than a Unicode em dash", async () => {
      // Every tool module, not just this cluster's, including meta.ts, whose one
      // tool is built per process from catalog state rather than exported as a
      // static array; its description does not depend on that state.
      const { buildMetaTools } = await import("./tools/meta.js");
      const metaTools = buildMetaTools({
        fullRegistry: {},
        registeredNames: new Set(),
        toolsEnv: undefined,
        profileEnv: undefined,
        writeGroupsEnv: undefined,
        readonlyMode: false,
        localCliEnabled: false,
      });
      const mods = await Promise.all([
        Promise.resolve(metaTools),
        import("./tools/acl.js").then((m) => m.aclTools),
        import("./tools/audit.js").then((m) => m.auditTools),
        import("./tools/devices.js").then((m) => m.deviceTools),
        import("./tools/dns.js").then((m) => m.dnsTools),
        import("./tools/invites.js").then((m) => m.inviteTools),
        import("./tools/keys.js").then((m) => m.keyTools),
        import("./tools/local-cli.js").then((m) => m.localCliTools),
        import("./tools/log-streaming.js").then((m) => m.logStreamingTools),
        import("./tools/posture.js").then((m) => m.postureTools),
        import("./tools/services.js").then((m) => m.serviceTools),
        import("./tools/status.js").then((m) => m.statusTools),
        import("./tools/tailnet.js").then((m) => m.tailnetTools),
        import("./tools/tailnets.js").then((m) => m.tailnetsTools),
        import("./tools/users.js").then((m) => m.userTools),
        import("./tools/webhooks.js").then((m) => m.webhookTools),
      ]);
      // Parameter describes too: they reach the agent in the same tools/list
      // payload. Same walk as tools.test.ts's schemaDescriptions: a parameter
      // NAMED `description` is an object, so it is walked into, not collected.
      const schemaDescriptions = (node: unknown): string[] => {
        if (Array.isArray(node)) return node.flatMap(schemaDescriptions);
        if (node === null || typeof node !== "object") return [];
        return Object.entries(node).flatMap(([key, value]) =>
          key === "description" && typeof value === "string" ? [value] : schemaDescriptions(value),
        );
      };
      const offenders: string[] = [];
      let paramDescriptions = 0;
      for (const t of mods.flat() as Array<{ name: string; description: string; inputSchema: z.ZodType }>) {
        if (t.description.includes("—")) offenders.push(t.name);
        const params = schemaDescriptions(z.toJSONSchema(t.inputSchema, { io: "input", unrepresentable: "any" }));
        paramDescriptions += params.length;
        if (params.some((d) => d.includes("—"))) offenders.push(`${t.name} (parameter)`);
      }
      // Tripwire: a walk that silently stopped extracting would pass by finding nothing.
      assert.ok(paramDescriptions > 0, "expected parameter descriptions to sweep, found none");
      assert.deepEqual(offenders, []);
    });
  });

  describe("tailscale_list_services description", () => {
    it("no longer claims the API has no create endpoint", async () => {
      const { serviceTools } = await import("./tools/services.js");
      const desc = findTool(serviceTools, "tailscale_list_services").description;
      assert.doesNotMatch(desc, /no API endpoint to create/);
      const create = findTool(serviceTools, "tailscale_create_service").description;
      assert.match(create, /create-or-update/);
    });
  });
});
