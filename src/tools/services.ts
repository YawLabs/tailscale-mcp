import { z } from "zod";
import { apiDelete, apiGet, apiPost, apiPut, DEVICE_ID_HINT, encPath, getTailnet, validateTags } from "../api.js";

// Tailscale Services live under the `vip-services` path for the collection and
// item CRUD (the Go client's ServicesResource and the Terraform provider's
// service resource both use it), while the per-device approval endpoints stay
// under `services`. Ports are `protocol:port` strings ("tcp:443"), tcp only,
// per both clients. Earlier revisions of this file used `/services` for CRUD
// and object-shaped ports; both were wrong.
const SERVICE_PORT_PATTERN = /^tcp:([1-9]\d{0,4})$/;

const servicePortSchema = z.string().refine((v) => {
  const m = SERVICE_PORT_PATTERN.exec(v);
  return m !== null && Number(m[1]) <= 65535;
}, 'Service ports are strings of the form "tcp:<port>" with port 1-65535 (tcp is the only supported protocol)');

export const serviceTools = [
  {
    name: "tailscale_list_services",
    description:
      "List all Tailscale Services in your tailnet. Services provide stable MagicDNS names and virtual IPs, decoupled from individual devices. The response is keyed `vipServices`.",
    annotations: {
      title: "List services",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      return apiGet(`/tailnet/${getTailnet()}/vip-services`);
    },
  },
  {
    name: "tailscale_get_service",
    description:
      "Get details for a specific Tailscale Service, including its MagicDNS name, virtual IP, and configuration.",
    annotations: {
      title: "Get service",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      serviceName: z.string().trim().min(1).describe("The service name"),
    }),
    handler: async (input: { serviceName: string }) => {
      return apiGet(`/tailnet/${getTailnet()}/vip-services/${encPath(input.serviceName)}`);
    },
  },
  {
    name: "tailscale_create_service",
    description:
      "Create a Tailscale Service. The API's PUT is create-or-update: calling this with the name of an existing service REPLACES its ports, tags and comment with the values given here. Read the service first if it may already exist. Ports are strings like 'tcp:443'; tcp is the only supported protocol.",
    annotations: {
      title: "Create service",
      readOnlyHint: false,
      // Create-or-update: an existing service of the same name is overwritten.
      destructiveHint: true,
      // Not idempotent in the strict sense: a second call with different
      // fields replaces what the first wrote.
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      serviceName: z.string().trim().min(1).describe("The service name (e.g. 'svc:web')"),
      ports: z.array(servicePortSchema).min(1).describe('Ports the service exposes, as strings like "tcp:443"'),
      comment: z.string().optional().describe("Optional comment describing the service"),
      tags: z.array(z.string()).optional().describe("ACL tags for the service"),
    }),
    handler: async (input: { serviceName: string; ports: string[]; comment?: string; tags?: string[] }) => {
      validateTags(input.tags);
      const body: Record<string, unknown> = { name: input.serviceName, ports: input.ports };
      if (input.comment !== undefined) body.comment = input.comment;
      if (input.tags !== undefined) body.tags = input.tags;
      return apiPut(`/tailnet/${getTailnet()}/vip-services/${encPath(input.serviceName)}`, body);
    },
  },
  {
    name: "tailscale_update_service",
    description:
      "Update a Tailscale Service's configuration. The API's PUT is create-or-update and replaces the service's ports, tags and comment with what is sent, so read the service first and pass every field you want kept. Ports are strings like 'tcp:443'; tcp is the only supported protocol.",
    annotations: {
      title: "Update service",
      readOnlyHint: false,
      // PUT is a replace: omitted ports, tags or comment are cleared.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      serviceName: z.string().trim().min(1).describe("The service name to update"),
      ports: z
        .array(servicePortSchema)
        .optional()
        .describe('Ports the service exposes, as strings like "tcp:443" (tcp only)'),
      comment: z.string().optional().describe("Comment describing the service"),
      tags: z.array(z.string()).optional().describe("ACL tags for the service"),
    }),
    handler: async (input: { serviceName: string; ports?: string[]; comment?: string; tags?: string[] }) => {
      validateTags(input.tags);
      const { serviceName, ...body } = input;
      const cleanBody: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(body)) {
        if (value !== undefined) cleanBody[key] = value;
      }
      if (Object.keys(cleanBody).length === 0) {
        throw new Error("No fields to update. Provide at least one of: ports, comment, tags.");
      }
      return apiPut(`/tailnet/${getTailnet()}/vip-services/${encPath(serviceName)}`, cleanBody);
    },
  },
  {
    name: "tailscale_delete_service",
    description:
      "Delete a Tailscale Service. This is irreversible -- the service's MagicDNS name and virtual IP will be released.",
    annotations: {
      title: "Delete service",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      // `.trim().min(1)`, not a bare string: a whitespace-only service name
      // encodes to "%20" and this irreversible delete returns a 404 that reads
      // like the service is already gone (rationale: tailnets.ts delete_tailnet).
      serviceName: z.string().trim().min(1).describe("The service name to delete"),
    }),
    handler: async (input: { serviceName: string }) => {
      return apiDelete(`/tailnet/${getTailnet()}/vip-services/${encPath(input.serviceName)}`);
    },
  },
  {
    name: "tailscale_list_service_hosts",
    description: "List devices hosting a specific Tailscale Service.",
    annotations: {
      title: "List service hosts",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      serviceName: z.string().trim().min(1).describe("The service name"),
    }),
    handler: async (input: { serviceName: string }) => {
      return apiGet(`/tailnet/${getTailnet()}/services/${encPath(input.serviceName)}/devices`);
    },
  },
  {
    name: "tailscale_get_service_device_approval",
    description: "Get the approval status of a specific device for a Tailscale Service.",
    annotations: {
      title: "Get service device approval",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      serviceName: z.string().trim().min(1).describe("The service name"),
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
    }),
    handler: async (input: { serviceName: string; deviceId: string }) => {
      return apiGet(
        `/tailnet/${getTailnet()}/services/${encPath(input.serviceName)}/device/${encPath(input.deviceId)}/approved`,
      );
    },
  },
  {
    name: "tailscale_set_service_device_approval",
    description: "Approve or reject a device to host a Tailscale Service.",
    annotations: {
      title: "Set service device approval",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      serviceName: z.string().trim().min(1).describe("The service name"),
      deviceId: z.string().trim().min(1).describe(`The device ID. ${DEVICE_ID_HINT}`),
      approved: z.boolean().describe("Whether to approve (true) or reject (false) the device"),
    }),
    handler: async (input: { serviceName: string; deviceId: string; approved: boolean }) => {
      return apiPost(
        `/tailnet/${getTailnet()}/services/${encPath(input.serviceName)}/device/${encPath(input.deviceId)}/approved`,
        { approved: input.approved },
      );
    },
  },
] as const;
