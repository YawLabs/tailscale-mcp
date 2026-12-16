import { z } from "zod";
import { apiDelete, apiGet, apiPost, apiPut, encPath, tailnetSegment } from "../api.js";

export const logStreamingTools = [
  {
    name: "tailscale_list_log_stream_configs",
    description:
      "List all log streaming configurations for your tailnet. Fetches both 'configuration' (audit) and 'network' (flow) log stream configs. Log streaming sends logs to external destinations like Axiom, Datadog, Splunk, Elasticsearch, or S3.",
    annotations: {
      title: "List log stream configs",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({}),
    handler: async () => {
      const [configuration, network] = await Promise.all([
        apiGet(`/tailnet/${tailnetSegment()}/logging/configuration/stream`),
        apiGet(`/tailnet/${tailnetSegment()}/logging/network/stream`),
      ]);
      // The spec documents a 404 on this GET as "log streaming has not been
      // configured" (or the log type is unsupported, or the caller cannot view
      // it), so a 404 arm reads as null rather than as a failure -- the common
      // unconfigured tailnet is not an error for a list tool. The message stays
      // in `errors` because the 404 is ambiguous with "no access".
      const describeFailure = (r: { status: number; error?: string }) =>
        r.status === 404
          ? "HTTP 404: not configured (Tailscale also answers 404 when this log type is unsupported or the caller cannot view it)"
          : r.error || `HTTP ${r.status}`;
      const errors: Record<string, string> = {};
      if (!configuration.ok) errors.configuration = describeFailure(configuration);
      if (!network.ok) errors.network = describeFailure(network);
      const hardFail = (r: { ok: boolean; status: number }) => !r.ok && r.status !== 404;
      if (hardFail(configuration) && hardFail(network)) {
        return {
          ok: false,
          status: configuration.status || network.status || 500,
          error: `Both log streams failed: ${JSON.stringify(errors)}`,
        };
      }
      const data: Record<string, unknown> = {
        configuration: configuration.ok ? configuration.data : null,
        network: network.ok ? network.data : null,
      };
      if (Object.keys(errors).length > 0) data.errors = errors;
      return { ok: true, status: 200, data };
    },
  },
  {
    name: "tailscale_get_log_stream_config",
    description: "Get the log streaming configuration for a specific log type.",
    annotations: {
      title: "Get log stream config",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      logType: z
        .enum(["configuration", "network"])
        .describe("The log type: 'configuration' for audit logs, 'network' for network flow logs"),
    }),
    handler: async (input: { logType: "configuration" | "network" }) => {
      return apiGet(`/tailnet/${tailnetSegment()}/logging/${encPath(input.logType)}/stream`);
    },
  },
  {
    name: "tailscale_set_log_stream_config",
    description:
      "Set the log streaming configuration for a specific log type. Configures where logs are sent (e.g. Axiom, CrowdStrike, Datadog, Splunk, Elasticsearch, S3, Google Cloud Storage).\n\n" +
      "Per-destination required fields:\n" +
      "- splunk / elastic / panther / cribl / crowdstrike / datadog / axiom: url + token (user optional; leave it unset for crowdstrike)\n" +
      "- s3: s3Bucket + s3Region + s3AuthenticationType, plus either (s3AccessKeyId + s3SecretAccessKey) for 'accesskey' auth or s3RoleArn for 'rolearn' auth. Create the AWS external ID first (the AWS-external-ID tool) when using 'rolearn'.\n" +
      "- gcs: gcsBucket + gcsCredentials (encoded JSON for workload identity); gcsKeyPrefix and gcsScopes are optional.",
    annotations: {
      title: "Set log stream config",
      readOnlyHint: false,
      // Overwrites the existing stream config for this log type: the previous
      // destination and its credentials are gone once this succeeds.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      logType: z
        .enum(["configuration", "network"])
        .describe("The log type: 'configuration' for audit logs, 'network' for network flow logs"),
      destinationType: z
        .enum(["splunk", "elastic", "panther", "cribl", "crowdstrike", "datadog", "axiom", "s3", "gcs"])
        .describe("The log streaming destination type"),
      url: z
        .string()
        .optional()
        .describe("Destination URL (required for URL-based destinations; for s3, an optional S3-compatible endpoint)"),
      token: z
        .string()
        .optional()
        .describe(
          "Authentication token or API key for the destination. SENSITIVE: passed straight to Tailscale and not echoed back, but MCP clients may log the input value you supply.",
        ),
      user: z.string().optional().describe("Username for the destination (if required)"),
      uploadPeriodMinutes: z
        .number()
        .int()
        .positive()
        .max(1440)
        .optional()
        .describe("Minutes to wait between uploads (1-1440). Optional."),
      compressionFormat: z
        .enum(["zstd", "gzip", "none"])
        .optional()
        .describe("Compression algorithm for log uploads. Defaults to 'none'."),
      s3Bucket: z.string().optional().describe("(s3 only) S3 bucket name. Required when destinationType is 's3'."),
      s3Region: z
        .string()
        .optional()
        .describe("(s3 only) AWS region of the S3 bucket. Required when destinationType is 's3'."),
      s3KeyPrefix: z
        .string()
        .optional()
        .describe("(s3 only) Optional prefix prepended to the auto-generated S3 object key."),
      s3AuthenticationType: z
        .enum(["accesskey", "rolearn"])
        .optional()
        .describe(
          "(s3 only) Authentication mode. Required when destinationType is 's3'. Tailscale recommends 'rolearn'.",
        ),
      s3AccessKeyId: z
        .string()
        .optional()
        .describe("(s3 only) AWS access key id. Required when s3AuthenticationType is 'accesskey'."),
      s3SecretAccessKey: z
        .string()
        .optional()
        .describe(
          "(s3 only) AWS secret access key. Required when s3AuthenticationType is 'accesskey'. SENSITIVE: see the token field's note about MCP client logging.",
        ),
      s3RoleArn: z
        .string()
        .optional()
        .describe(
          "(s3 only) IAM role ARN that Tailscale will assume. Required when s3AuthenticationType is 'rolearn'.",
        ),
      gcsBucket: z.string().optional().describe("(gcs only) GCS bucket name. Required when destinationType is 'gcs'."),
      gcsCredentials: z
        .string()
        .optional()
        .describe(
          "(gcs only) Encoded JSON credentials used for workload identity in GCS. Required when destinationType is 'gcs'. SENSITIVE: see the token field's note about MCP client logging.",
        ),
      gcsKeyPrefix: z
        .string()
        .optional()
        .describe("(gcs only) Optional prefix prepended to the auto-generated GCS object key."),
      gcsScopes: z
        .array(z.string())
        .optional()
        .describe("(gcs only) Optional GCS scopes needed to write to the bucket."),
    }),
    handler: async (input: {
      logType: "configuration" | "network";
      destinationType: "splunk" | "elastic" | "panther" | "cribl" | "crowdstrike" | "datadog" | "axiom" | "s3" | "gcs";
      url?: string;
      token?: string;
      user?: string;
      uploadPeriodMinutes?: number;
      compressionFormat?: "zstd" | "gzip" | "none";
      s3Bucket?: string;
      s3Region?: string;
      s3KeyPrefix?: string;
      s3AuthenticationType?: "accesskey" | "rolearn";
      s3AccessKeyId?: string;
      s3SecretAccessKey?: string;
      s3RoleArn?: string;
      gcsBucket?: string;
      gcsCredentials?: string;
      gcsKeyPrefix?: string;
      gcsScopes?: string[];
    }) => {
      // Cross-field validation: Tailscale's API returns terse 400s on missing
      // per-destination fields. Pre-checking gives the agent an actionable error.
      if (input.destinationType === "gcs") {
        // gcs fields are all optional in the Terraform provider, so the only
        // hard requirements are the ones actually needed to write: the bucket
        // and the workload-identity credentials. gcsKeyPrefix and gcsScopes
        // pass through when given.
        const missing: string[] = [];
        if (!input.gcsBucket) missing.push("gcsBucket");
        if (!input.gcsCredentials) missing.push("gcsCredentials");
        const s3Fields = [
          "s3Bucket",
          "s3Region",
          "s3KeyPrefix",
          "s3AuthenticationType",
          "s3AccessKeyId",
          "s3SecretAccessKey",
          "s3RoleArn",
        ] as const;
        const wrongS3 = s3Fields.filter((f) => input[f] !== undefined);
        if (wrongS3.length > 0) {
          throw new Error(
            `${wrongS3.join(", ")} can only be used with destinationType 's3', not '${input.destinationType}'.`,
          );
        }
        if (missing.length > 0) {
          throw new Error(`destinationType 'gcs' requires: ${missing.join(", ")}.`);
        }
      } else if (input.destinationType === "s3") {
        const missing: string[] = [];
        if (!input.s3Bucket) missing.push("s3Bucket");
        if (!input.s3Region) missing.push("s3Region");
        if (!input.s3AuthenticationType) missing.push("s3AuthenticationType");
        // Each auth mode's credentials are rejected under the other mode, the
        // same kind of guard as s3-only fields on a non-s3 destination below.
        // url is not guarded here: the spec allows it on s3 (left empty, the
        // official Amazon S3 endpoint is used).
        let wrongAuthFields: string[] = [];
        if (input.s3AuthenticationType === "accesskey") {
          if (!input.s3AccessKeyId) missing.push("s3AccessKeyId");
          if (!input.s3SecretAccessKey) missing.push("s3SecretAccessKey");
          if (input.s3RoleArn !== undefined) wrongAuthFields = ["s3RoleArn"];
        } else if (input.s3AuthenticationType === "rolearn") {
          if (!input.s3RoleArn) missing.push("s3RoleArn");
          wrongAuthFields = (["s3AccessKeyId", "s3SecretAccessKey"] as const).filter((f) => input[f] !== undefined);
        }
        if (wrongAuthFields.length > 0) {
          throw new Error(
            `${wrongAuthFields.join(", ")} cannot be used with s3AuthenticationType '${input.s3AuthenticationType}'.`,
          );
        }
        if (missing.length > 0) {
          throw new Error(
            `destinationType 's3' requires: ${missing.join(", ")}. For 'rolearn' auth, call tailscale_create_aws_external_id first to get the external ID for your IAM role trust policy.`,
          );
        }
      } else {
        // s3-only fields silently flowing into a non-s3 destination would be
        // passed through to the API and rejected with a terse 400. Reject up
        // front so the caller either fixes destinationType or drops the
        // irrelevant fields.
        const s3Only = [
          "s3Bucket",
          "s3Region",
          "s3KeyPrefix",
          "s3AuthenticationType",
          "s3AccessKeyId",
          "s3SecretAccessKey",
          "s3RoleArn",
        ] as const;
        // gcs-only fields flowing into any other destination are rejected the
        // same way s3-only ones are.
        const gcsOnly = ["gcsBucket", "gcsCredentials", "gcsKeyPrefix", "gcsScopes"] as const;
        const wrongFields = [...s3Only, ...gcsOnly].filter((f) => input[f] !== undefined);
        if (wrongFields.length > 0) {
          const target = wrongFields.every((f) => (s3Only as readonly string[]).includes(f))
            ? "s3"
            : wrongFields.every((f) => (gcsOnly as readonly string[]).includes(f))
              ? "gcs"
              : "s3 or gcs";
          throw new Error(
            `${wrongFields.join(", ")} can only be used with destinationType '${target}', not '${input.destinationType}'.`,
          );
        }
        // splunk / elastic / panther / cribl / crowdstrike / datadog / axiom all need
        // url + token. crowdstrike is CrowdStrike Next-gen SIEM through its HEC
        // connector (url ends in /services/collector).
        const missing: string[] = [];
        if (!input.url) missing.push("url");
        if (!input.token) missing.push("token");
        if (missing.length > 0) {
          throw new Error(`destinationType '${input.destinationType}' requires: ${missing.join(", ")}.`);
        }
      }

      const { logType, ...body } = input;
      const cleanBody: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(body)) {
        if (value !== undefined) cleanBody[key] = value;
      }
      return apiPut(`/tailnet/${tailnetSegment()}/logging/${encPath(logType)}/stream`, cleanBody);
    },
  },
  {
    name: "tailscale_delete_log_stream_config",
    description: "Delete a log streaming configuration. Logs will stop being sent to the configured destination.",
    annotations: {
      title: "Delete log stream config",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      logType: z
        .enum(["configuration", "network"])
        .describe("The log type to stop streaming: 'configuration' or 'network'"),
    }),
    handler: async (input: { logType: "configuration" | "network" }) => {
      return apiDelete(`/tailnet/${tailnetSegment()}/logging/${encPath(input.logType)}/stream`);
    },
  },
  {
    name: "tailscale_get_log_stream_status",
    description:
      "Get the status of log streaming for a specific log type. Shows whether logs are being delivered successfully.",
    annotations: {
      title: "Get log stream status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      logType: z
        .enum(["configuration", "network"])
        .describe("The log type: 'configuration' for audit logs, 'network' for network flow logs"),
    }),
    handler: async (input: { logType: "configuration" | "network" }) => {
      return apiGet(`/tailnet/${tailnetSegment()}/logging/${encPath(input.logType)}/stream/status`);
    },
  },
  {
    name: "tailscale_create_aws_external_id",
    description:
      "Create or get the AWS external ID Tailscale presents when assuming your IAM role for S3 log streaming. Put it in the role trust policy's sts:ExternalId condition, then check it with the AWS trust-policy validation tool.",
    annotations: {
      title: "Create AWS external ID",
      readOnlyHint: false,
      destructiveHint: false,
      // Not idempotent: a static hint has to hold for every accepted input, and
      // reusable:false mints a distinct ID by design. Even reusable:true mints
      // a new one once the previous ID has been linked to an AWS account.
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      reusable: z
        .boolean()
        .optional()
        .describe(
          "Default true: Tailscale returns the SAME external ID on repeat calls until that ID has been linked to an AWS account, so asking again does not invalidate the ID already pasted into an IAM trust policy. Set false to force a fresh ID (what Tailscale's Terraform provider does, one ID per resource).",
        ),
    }),
    // The flag was previously never sent at all, so the server applied whatever
    // default it applies to an absent body -- undocumented either way. It now
    // goes on the wire explicitly, as the Go client always does. The default
    // lives here rather than in a Zod `.default()` because the tests call the
    // handlers directly, bypassing the schema, so a schema default would be
    // invisible to every body assertion (in production the SDK does parse the
    // input, so a `.default()` would apply there). `??` rather than `||`
    // because false is a meaningful value.
    handler: async (input?: { reusable?: boolean }) => {
      return apiPost(`/tailnet/${tailnetSegment()}/aws-external-id`, { reusable: input?.reusable ?? true });
    },
  },
  {
    name: "tailscale_validate_aws_trust_policy",
    description:
      "Validate that an AWS IAM role trust policy is correctly configured with the Tailscale external ID. Use this after setting up the IAM role for S3 log streaming.",
    annotations: {
      title: "Validate AWS trust policy",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      // `.trim().min(1)`: it is a URL path segment (aws-external-id/{id}/...),
      // like every other id here (rationale: tailnets.ts delete_tailnet).
      externalId: z.string().trim().min(1).describe("The AWS external ID to validate"),
      roleArn: z.string().trim().min(1).describe("The AWS IAM role ARN to validate against"),
    }),
    handler: async (input: { externalId: string; roleArn: string }) => {
      return apiPost(
        `/tailnet/${tailnetSegment()}/aws-external-id/${encPath(input.externalId)}/validate-aws-trust-policy`,
        { roleArn: input.roleArn },
      );
    },
  },
] as const;
