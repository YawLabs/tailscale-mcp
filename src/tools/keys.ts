import { z } from "zod";
import {
  apiDelete,
  apiGet,
  apiPost,
  apiPut,
  encPath,
  tailnetSegment,
  validateAndSanitizeDescription,
  validateTags,
} from "../api.js";
import { dryRunResponse } from "../dry-run.js";

const MS_PER_DAY = 86_400_000;

type JsonRecord = Record<string, unknown>;

// True for a plain JSON object (not null, not an array). Same helper as
// dns.ts's read-merge, kept local because this package has no shared home for it.
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const keyTools = [
  {
    name: "tailscale_list_keys",
    description:
      "List keys in your tailnet: auth keys, API access tokens, OAuth clients and federated identities. Without 'all', what comes back depends on the credential this server runs on -- a user-owned API key sees only that user's keys (including the API access token the server itself is using, keyType 'api'); an OAuth-client token sees the tailnet's OAuth clients; a federated-identity token sees its federated identities. Set 'all' to true for the tailnet-wide list (needs the matching :read scopes; only 'all:read' and 'all' return every API access token).\n\nOptional client-side filters applied here, after the response arrives (the request itself is still just `?all=true` when 'all' is set): 'keyType' keeps only keys of that type; 'includeInvalid' (default false) drops keys flagged `invalid: true` or `revoked: true`; 'expiringWithinDays' keeps only keys whose `expires` timestamp falls within the next N days -- keys with no `expires` (they never expire) and keys already past `expires` are dropped, so this finds credentials about to lapse, not ones already dead. Supplying any one of the three turns filtering on, and the response then reports `keys` (filtered), `filtersApplied`, `totalBefore` and `totalAfter` alongside the original body. With no filter supplied the API body is returned unchanged.",
    annotations: {
      title: "List keys",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      all: z
        .boolean()
        .optional()
        .describe("When true, list keys tailnet-wide instead of the credential-dependent default set. Default: false"),
      keyType: z
        .enum(["auth", "client", "federated", "api"])
        .optional()
        .describe(
          "Client-side filter: keep only keys of this type ('auth', 'client', 'federated', or 'api' for personal API access tokens). The request still asks the API for every key.",
        ),
      includeInvalid: z
        .boolean()
        .optional()
        .describe(
          "Client-side filter: when true, keep keys flagged `invalid: true` or `revoked: true`. Default false once any filter is in use -- expired or revoked keys are dropped. Supplying this flag on its own turns filtering on.",
        ),
      expiringWithinDays: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Client-side filter: keep only keys whose `expires` timestamp falls between now and N days from now. Keys with no `expires` (they never expire) and keys already expired are dropped.",
        ),
    }),
    handler: async (input: {
      all?: boolean;
      keyType?: "auth" | "client" | "federated" | "api";
      includeInvalid?: boolean;
      expiringWithinDays?: number;
    }) => {
      const qs = input.all ? "?all=true" : "";
      const res = await apiGet(`/tailnet/${tailnetSegment()}/keys${qs}`);
      // Filtering is opt-in: with none of the three filters supplied the API
      // body is returned untouched, so an unfiltered call sees exactly what
      // Tailscale sent. A failed GET returns its envelope as-is too.
      const filtering =
        input.keyType !== undefined || input.includeInvalid !== undefined || input.expiringWithinDays !== undefined;
      if (!filtering || !res.ok) return res;
      const body = res.data;
      // Nothing recognizable to filter (no data, or no `keys` array): return
      // the response unchanged rather than inventing an empty filtered list.
      if (!isRecord(body) || !Array.isArray(body.keys)) return res;
      const keys = body.keys;
      const includeInvalid = input.includeInvalid ?? false;
      const now = Date.now();
      const cutoff = input.expiringWithinDays === undefined ? undefined : now + input.expiringWithinDays * MS_PER_DAY;
      const filtered = keys.filter((entry) => {
        const key: Record<string, unknown> = isRecord(entry) ? entry : {};
        if (input.keyType !== undefined && key.keyType !== input.keyType) return false;
        if (!includeInvalid && (key.invalid === true || key.revoked === true)) return false;
        if (cutoff !== undefined) {
          const expires = typeof key.expires === "string" ? Date.parse(key.expires) : Number.NaN;
          // No (parseable) expires means the key never expires: not "expiring
          // within N days". Past expires is already dead, not about to lapse.
          if (Number.isNaN(expires) || expires <= now || expires > cutoff) return false;
        }
        return true;
      });
      // Record what was actually applied, including the includeInvalid default,
      // so a caller can tell why keys disappeared.
      const filtersApplied: Record<string, unknown> = { includeInvalid };
      if (input.keyType !== undefined) filtersApplied.keyType = input.keyType;
      if (input.expiringWithinDays !== undefined) filtersApplied.expiringWithinDays = input.expiringWithinDays;
      return {
        ...res,
        data: {
          ...body,
          keys: filtered,
          filtersApplied,
          totalBefore: keys.length,
          totalAfter: filtered.length,
        },
      };
    },
  },
  {
    name: "tailscale_get_key",
    description:
      "Get details for a specific key (auth key, API access token, OAuth client, or federated identity). A revoked or expired key is still returned, with `invalid: true`.",
    annotations: {
      title: "Get key",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      keyId: z
        .string()
        .trim()
        .min(1)
        .describe("The key ID (auth key, API access token, OAuth client, or federated identity)"),
    }),
    handler: async (input: { keyId: string }) => {
      return apiGet(`/tailnet/${tailnetSegment()}/keys/${encPath(input.keyId)}`);
    },
  },
  {
    name: "tailscale_create_key",
    description:
      "Create a new key in your tailnet. Supports auth keys (for adding devices), OAuth clients (for programmatic API access), and federated identities (for OIDC-based CI/CD access). Returns the key value -- save it immediately, as it cannot be retrieved again.\n\nSECURITY: the response body contains a long-lived credential verbatim. MCP clients commonly persist tool responses to logs and conversation transcripts; treat this response as sensitive (do not commit it, avoid re-sharing it in unrelated chat history).\n\nPRIVILEGE: a client or federated key created with scope 'all' (or broad scopes such as 'policy_file', 'auth_keys', 'users') is tailnet-admin-equivalent and outlives this session. Request only the scopes the caller needs, and prefer short expiry where the API allows it.\n\nExamples:\n- Auth key: {keyType:'auth', reusable:true, tags:['tag:ci']}\n- OAuth client: {keyType:'client', scopes:['devices:core:read','dns:read']}\n- Federated (GitHub Actions): {keyType:'federated', scopes:['devices:core:read'], issuer:'https://token.actions.githubusercontent.com', subject:'repo:my-org/my-repo:*'}",
    annotations: {
      title: "Create key",
      readOnlyHint: false,
      // Mints a standing credential (scopes incl. "all") whose secret is never returned again.
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      keyType: z
        .enum(["auth", "client", "federated"])
        .optional()
        .describe(
          "Key type: 'auth' (default) for device auth keys, 'client' for OAuth clients, 'federated' for OIDC federation",
        ),
      description: z
        .string()
        .optional()
        .describe(
          "Description for this key. Sanitized before sending, not rejected: '/' and '_' become '-', any other character that is not a letter, digit, space or hyphen is removed, repeated spaces collapse, and the result is truncated to 50 chars. Empty or whitespace-only input is treated as omitted (no description is sent); input with visible characters that all get removed (e.g. '!!!') is an error.",
        ),
      // Auth key fields
      reusable: z
        .boolean()
        .optional()
        .describe("(auth only) Whether the key can be used more than once (default: false)"),
      ephemeral: z
        .boolean()
        .optional()
        .describe("(auth only) Whether devices using this key are ephemeral (default: false)"),
      preauthorized: z.boolean().optional().describe("(auth only) Whether devices are pre-authorized (default: false)"),
      // Seconds, so a fractional or non-positive value is nonsense to send.
      expirySeconds: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("(auth only) Key expiry in seconds (default: 90 days)"),
      // Shared fields
      tags: z
        .array(z.string())
        .optional()
        .describe(
          "ACL tags (must start with 'tag:'). Required for client/federated if scopes include 'devices:core' or 'auth_keys'",
        ),
      // Client + Federated fields
      scopes: z
        .array(z.string())
        .optional()
        .describe(
          "(client/federated) OAuth scopes to grant (e.g. ['devices:core:read', 'dns:read']). Use the current scope names listed at https://tailscale.com/kb/1623/trust-credentials#scopes; the pre-2024 names such as 'devices:read' and 'acl' are legacy.",
        ),
      // Federated-only fields
      issuer: z
        .string()
        .optional()
        .describe("(federated only) OIDC issuer URL (e.g. 'https://token.actions.githubusercontent.com')"),
      subject: z.string().optional().describe("(federated only) Expected subject claim, supports * wildcards"),
      audience: z.string().optional().describe("(federated only) Expected audience claim"),
      customClaimRules: z
        .record(z.string(), z.string())
        .optional()
        .describe("(federated only) Custom claim mapping rules"),
    }),
    handler: async (input: {
      keyType?: "auth" | "client" | "federated";
      description?: string;
      reusable?: boolean;
      ephemeral?: boolean;
      preauthorized?: boolean;
      expirySeconds?: number;
      tags?: string[];
      scopes?: string[];
      issuer?: string;
      subject?: string;
      audience?: string;
      customClaimRules?: Record<string, string>;
    }) => {
      validateTags(input.tags);

      const keyType = input.keyType ?? "auth";

      if (keyType !== "auth") {
        const authOnlyFields = ["reusable", "ephemeral", "preauthorized", "expirySeconds"] as const;
        const wrongFields = authOnlyFields.filter((f) => input[f] !== undefined);
        if (wrongFields.length > 0) {
          throw new Error(`${wrongFields.join(", ")} can only be used with keyType 'auth', not '${keyType}'`);
        }
      } else {
        // Symmetric guard: client/federated-only fields silently flowing into
        // an auth key used to be dropped on the floor (the auth branch below
        // never reads them), producing a key that didn't match the caller's
        // intent. Fail loudly so the caller either fixes keyType or drops the
        // irrelevant fields.
        const nonAuthFields = ["scopes", "issuer", "subject", "audience", "customClaimRules"] as const;
        const wrongFields = nonAuthFields.filter((f) => input[f] !== undefined);
        if (wrongFields.length > 0) {
          throw new Error(
            `${wrongFields.join(", ")} cannot be used with keyType 'auth'. Set keyType to 'client' or 'federated'.`,
          );
        }
      }

      const body: Record<string, unknown> = {};

      if (keyType !== "auth") body.keyType = keyType;
      // Empty/whitespace-only descriptions are silently treated as "no description"
      // and the field is omitted (the API may 400 on `""`). Non-empty input that
      // sanitizes to empty (e.g. "!!!") throws inside the helper so the caller
      // gets a specific error rather than the misleading "No fields to update".
      if (input.description !== undefined) {
        const sanitized = validateAndSanitizeDescription(input.description);
        if (sanitized !== undefined) body.description = sanitized;
      }

      if (keyType === "auth") {
        body.capabilities = {
          devices: {
            create: {
              reusable: input.reusable ?? false,
              ephemeral: input.ephemeral ?? false,
              preauthorized: input.preauthorized ?? false,
              tags: input.tags ?? [],
            },
          },
        };
        if (input.expirySeconds !== undefined) body.expirySeconds = input.expirySeconds;
      } else {
        if (!input.scopes || input.scopes.length === 0) {
          throw new Error(`scopes are required for keyType '${keyType}'`);
        }
        body.scopes = input.scopes;
        if (input.tags) body.tags = input.tags;

        if (keyType === "federated") {
          if (!input.issuer) throw new Error("issuer is required for federated keys");
          if (!input.subject) throw new Error("subject is required for federated keys");
          body.issuer = input.issuer;
          body.subject = input.subject;
          if (input.audience !== undefined) body.audience = input.audience;
          if (input.customClaimRules !== undefined) body.customClaimRules = input.customClaimRules;
        }
      }

      return apiPost(`/tailnet/${tailnetSegment()}/keys`, body);
    },
  },
  {
    name: "tailscale_delete_key",
    description:
      "Delete a key (auth key, API access token, OAuth client, or federated identity). This is irreversible. For auth keys, devices already authenticated are unaffected but no new devices can use it. For OAuth clients and federated identities, any integrations using them lose access immediately. API access tokens are deletable here too: if keyId is the token this server authenticates with -- it shows up in the key list under API-key auth -- the server revokes its own credential and every later call fails with 401 until it is reconfigured.",
    annotations: {
      title: "Delete key",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      // `.trim().min(1)`, as on tailscale_delete_oauth_app's appId below and for
      // the reason tailnets.ts spells out on tailscale_delete_tailnet: a bare
      // z.string() lets " " through as the literal segment "%20". On a read that
      // is a wasted round-trip; on this irreversible delete it returns a 404 that
      // reads like the key is already gone, with no retry to notice it with.
      // ("" would once have sent a DELETE on the keys collection path itself;
      // encPath now refuses it before any request, so the schema rejecting it
      // first only gives the clearer validation error.)
      keyId: z
        .string()
        .trim()
        .min(1)
        .describe("The key ID to delete (auth key, API access token, OAuth client, or federated identity)"),
      dryRun: z
        .boolean()
        .optional()
        .describe(
          "Validate the id and report the request that would be sent without issuing the DELETE. Default false.",
        ),
    }),
    handler: async (input: { keyId: string; dryRun?: boolean }) => {
      const path = `/tailnet/${tailnetSegment()}/keys/${encPath(input.keyId)}`;
      // encPath runs above, before the dry-run branch, so a dry run refuses the
      // same unusable ids the real DELETE would.
      if (input.dryRun === true) {
        return dryRunResponse("tailscale_delete_key", {
          keyId: input.keyId,
          action: "delete key",
          wouldSend: `DELETE ${path}`,
        });
      }
      return apiDelete(path);
    },
  },
  {
    name: "tailscale_update_key",
    description:
      "Update an existing key. Supported fields depend on the key type: all key types accept 'description'; OAuth clients and federated identities additionally accept 'scopes' and 'tags'; federated identities additionally accept 'issuer', 'subject', 'audience', and 'customClaimRules'. For auth keys, pass only 'description' -- the Tailscale API will reject other fields. Reads the key first to learn its keyType (the PUT body carries it), carries the key's current fields forward so an omitted field is preserved, and refuses federated-only fields on any other key type before sending.",
    annotations: {
      title: "Update key",
      readOnlyHint: false,
      // Can widen an existing OAuth client's scopes/tags.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      keyId: z.string().trim().min(1).describe("The key ID to update"),
      description: z
        .string()
        .optional()
        .describe(
          "Updated description. Sanitized before sending, not rejected: '/' and '_' become '-', any other character that is not a letter, digit, space or hyphen is removed, repeated spaces collapse, and the result is truncated to 50 chars. Empty or whitespace-only input is treated as omitted (the description is left unchanged); input with visible characters that all get removed (e.g. '!!!') is an error.",
        ),
      scopes: z.array(z.string()).optional().describe("(client/federated) Updated OAuth scopes"),
      tags: z.array(z.string()).optional().describe("Updated ACL tags (must start with 'tag:')"),
      issuer: z.string().optional().describe("(federated only) Updated OIDC issuer URL"),
      subject: z.string().optional().describe("(federated only) Updated subject claim pattern"),
      audience: z.string().optional().describe("(federated only) Updated audience claim"),
      customClaimRules: z
        .record(z.string(), z.string())
        .optional()
        .describe("(federated only) Updated custom claim rules"),
    }),
    handler: async (input: {
      keyId: string;
      description?: string;
      scopes?: string[];
      tags?: string[];
      issuer?: string;
      subject?: string;
      audience?: string;
      customClaimRules?: Record<string, string>;
    }) => {
      validateTags(input.tags);
      const body: Record<string, unknown> = {};
      if (input.description !== undefined) {
        const sanitized = validateAndSanitizeDescription(input.description);
        if (sanitized !== undefined) body.description = sanitized;
      }
      if (input.scopes !== undefined) body.scopes = input.scopes;
      if (input.tags !== undefined) body.tags = input.tags;
      if (input.issuer !== undefined) body.issuer = input.issuer;
      if (input.subject !== undefined) body.subject = input.subject;
      if (input.audience !== undefined) body.audience = input.audience;
      if (input.customClaimRules !== undefined) body.customClaimRules = input.customClaimRules;
      if (Object.keys(body).length === 0) {
        throw new Error("No fields to update. Provide at least one field (description, scopes, tags, etc.).");
      }
      // PUT keys/{id} needs `keyType` plus the key's configuration (the Go
      // client's SetOAuthClient / SetFederatedIdentity always send it); the
      // key type is not a schema input because it cannot change, so read
      // it from the key itself first. The GET also tells us whether the
      // caller's federated-only fields are valid for this key.
      const current = await apiGet(`/tailnet/${tailnetSegment()}/keys/${encPath(input.keyId)}`);
      if (!current.ok) {
        return {
          ok: false,
          status: current.status,
          error:
            `Could not read key ${input.keyId} to learn its keyType before updating: ${current.error || `HTTP ${current.status}`}. ` +
            "No update was sent.",
        };
      }
      const currentKey = current.data as Record<string, unknown> | undefined;
      const keyType = currentKey?.keyType;
      if (typeof keyType !== "string" || keyType === "") {
        return {
          ok: false,
          status: current.status,
          error: `GET key ${input.keyId} succeeded but returned no keyType; refusing to PUT without it. No update was sent.`,
        };
      }
      if (keyType !== "federated") {
        const fedOnly = ["issuer", "subject", "audience", "customClaimRules"] as const;
        const wrong = fedOnly.filter((f) => input[f] !== undefined);
        if (wrong.length > 0) {
          throw new Error(`${wrong.join(", ")} can only be used with a federated key, not a '${keyType}' key.`);
        }
      }
      // PUT is the Go client's SetOAuthClient / SetFederatedIdentity shape:
      // keyType plus the key's WHOLE configuration. A sparse body would clear
      // the fields it omits if the API replaces rather than merges, so carry
      // the current values forward and let the caller's fields override them.
      //
      // An auth key is the exception: the API takes only `description` for it
      // (its capabilities are not editable this way), so carrying scopes/tags
      // forward from the GET would send fields it rejects.
      const editable =
        keyType === "auth"
          ? (["description"] as const)
          : (["description", "scopes", "tags", "issuer", "subject", "audience", "customClaimRules"] as const);
      const putBody: Record<string, unknown> = { keyType };
      for (const field of editable) {
        const value = body[field] !== undefined ? body[field] : currentKey?.[field];
        if (value !== undefined) putBody[field] = value;
      }
      return apiPut(`/tailnet/${tailnetSegment()}/keys/${encPath(input.keyId)}`, putBody);
    },
  },
  // --- OAuth Apps (device provisioning) ---
  //
  // ALPHA upstream. Distinct from the OAuth *clients* handled by
  // tailscale_create_key above: an OAuth client is a machine credential you
  // hold, whereas an OAuth App is a three-legged authorization-code app that
  // lets a THIRD PARTY enroll one device into your tailnet after a user
  // consents. Tailscale's device-provisioning guide documents one scope,
  // `auth_keys:create:once`, which mints exactly one auth key per authorization
  // and returns no refresh token -- re-authorization is required per device by
  // design. The API reference's own example shows the bare `auth_keys:create`
  // instead, and the schema restricts neither, so the description names both
  // sources rather than picking one.
  {
    name: "tailscale_create_oauth_app",
    description:
      "Create an OAuth App for device provisioning (Tailscale alpha). Lets a third-party application enroll a device into your tailnet via the authorization-code flow, after a user consents. Returns the app's client secret -- save it immediately, it cannot be retrieved again.\n\nSECURITY: the response body contains a long-lived credential verbatim. MCP clients commonly persist tool responses to logs and conversation transcripts; treat this response as sensitive.\n\nUse scope 'auth_keys:create:once' (one auth key per authorization, no refresh token) -- the scope Tailscale's device-provisioning guide documents. The API reference's example shows 'auth_keys:create'; this tool does not restrict the value. Distinct from the create-key tool with keyType='client', which mints a machine-to-machine OAuth client instead.\n\nThe request body sends `redirectUris` (the name Tailscale's device-provisioning docs use); the response reports it as `redirectURIs`.",
    annotations: {
      title: "Create OAuth app",
      readOnlyHint: false,
      // Returns a client secret that cannot be retrieved again.
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().trim().min(1).describe("Human-readable name for the OAuth app, shown on the consent screen"),
      redirectUris: z
        .array(z.url())
        .min(1)
        .describe("Allowed redirect URIs for the authorization-code flow (e.g. ['https://example.com/callback'])"),
      scopes: z
        .array(z.string())
        .min(1)
        .describe(
          "Scopes to grant. Use 'auth_keys:create:once', the scope the device-provisioning guide documents; the API reference's example shows 'auth_keys:create'. Not restricted here.",
        ),
      allowedNodeAttributes: z
        .array(z.string())
        .optional()
        .describe("Optional node attributes the app may request when provisioning a device"),
    }),
    handler: async (input: {
      name: string;
      redirectUris: string[];
      scopes: string[];
      allowedNodeAttributes?: string[];
    }) => {
      const body: Record<string, unknown> = {
        name: input.name,
        redirectUris: input.redirectUris,
        scopes: input.scopes,
      };
      if (input.allowedNodeAttributes !== undefined) body.allowedNodeAttributes = input.allowedNodeAttributes;
      // `redirectUris` in the request, `redirectURIs` in the response -- per
      // Tailscale's device-provisioning docs (checked 2026-12).
      return apiPost(`/tailnet/${tailnetSegment()}/oauth-apps`, body);
    },
  },
  {
    name: "tailscale_get_oauth_app",
    description:
      "Get an OAuth App's configuration (name, redirect URIs, scopes) by its app ID. Use this to verify an app was registered as intended. The client secret is not returned -- it is only available at creation time.",
    annotations: {
      title: "Get OAuth app",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      appId: z.string().trim().min(1).describe("The OAuth app ID returned by tailscale_create_oauth_app"),
    }),
    handler: async (input: { appId: string }) => {
      return apiGet(`/tailnet/${tailnetSegment()}/oauth-apps/${encPath(input.appId)}`);
    },
  },
  {
    name: "tailscale_list_oauth_apps",
    description:
      "List the OAuth Apps registered in your tailnet (Tailscale alpha). Returns an `oauthApps` array describing each app (id, name, redirect URIs, scopes). Client secrets are NOT included -- a secret is only returned once, by the create-OAuth-app tool at creation time. This is how you recover the id of an app you did not record; pass that id to the delete-OAuth-app tool to revoke it.",
    annotations: {
      title: "List OAuth apps",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    // No limit/cursor: the live endpoint takes no parameters and returns the
    // whole collection. Advertising pagination the API ignores would let a
    // caller believe it had paged through the list when it had not.
    inputSchema: z.object({}),
    handler: async () => {
      return apiGet(`/tailnet/${tailnetSegment()}/oauth-apps`);
    },
  },
  {
    name: "tailscale_update_oauth_app",
    description:
      "Update an OAuth App's configuration (name, description, redirect URIs, scopes, allowed node attributes) by its app ID. Reads the current app first and overlays only the fields you supply onto it, then PUTs the merged whole back, so fields you omit are kept. If that read fails, its error envelope is returned and no update is sent; if the read succeeds but is unusable (no redirect URIs and no scopes in the response), it also refuses with an ok:false error and sends nothing, rather than PUTting a sparse body that clears the omitted fields. The request body sends `redirectUris` (the name Tailscale's device-provisioning docs use); the response reports it as `redirectURIs`, and the current value is read from whichever spelling the app carries. The client secret is not editable here and is not returned. Widening `scopes` or `allowedNodeAttributes` grants the app more than it had -- re-check what the third party should be able to provision.",
    annotations: {
      title: "Update OAuth app",
      readOnlyHint: false,
      // Can widen an existing app's scopes or allowed node attributes.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      appId: z.string().trim().min(1).describe("The OAuth app ID to update (see tailscale_list_oauth_apps)"),
      name: z.string().trim().min(1).optional().describe("Updated name for the OAuth app, shown on the consent screen"),
      description: z.string().optional().describe("Updated description for the OAuth app"),
      redirectUris: z
        .array(z.url())
        .min(1)
        .optional()
        .describe(
          "Updated allowed redirect URIs for the authorization-code flow (e.g. ['https://example.com/callback'])",
        ),
      scopes: z
        .array(z.string())
        .min(1)
        .optional()
        .describe(
          "Updated scopes to grant. Use 'auth_keys:create:once', the scope the device-provisioning guide documents; the API reference's example shows 'auth_keys:create'. Not restricted here.",
        ),
      allowedNodeAttributes: z
        .array(z.string())
        .optional()
        .describe("Updated node attributes the app may request when provisioning a device"),
    }),
    handler: async (input: {
      appId: string;
      name?: string;
      description?: string;
      redirectUris?: string[];
      scopes?: string[];
      allowedNodeAttributes?: string[];
    }) => {
      const supplied: Record<string, unknown> = {};
      if (input.name !== undefined) supplied.name = input.name;
      if (input.description !== undefined) supplied.description = input.description;
      if (input.redirectUris !== undefined) supplied.redirectUris = input.redirectUris;
      if (input.scopes !== undefined) supplied.scopes = input.scopes;
      if (input.allowedNodeAttributes !== undefined) supplied.allowedNodeAttributes = input.allowedNodeAttributes;
      if (Object.keys(supplied).length === 0) {
        throw new Error(
          "No fields to update. Provide at least one of: name, description, redirectUris, scopes, allowedNodeAttributes.",
        );
      }
      const path = `/tailnet/${tailnetSegment()}/oauth-apps/${encPath(input.appId)}`;
      // PUT replaces the app's configuration, so a sparse body would clear what
      // it omits. Read the current app first and overlay the caller's fields,
      // the same read-merge-PUT shape as tailscale_update_service. A failed read
      // returns its envelope with a note that nothing was sent rather than risk
      // a partial write.
      const current = await apiGet(path);
      if (!current.ok) {
        return {
          ok: false,
          status: current.status,
          error:
            `Could not read OAuth app ${input.appId} before updating: ${current.error || `HTTP ${current.status}`}. ` +
            "No update was sent.",
        };
      }
      // Fail closed on an unusable read. apiRequest returns ok:true with no
      // `data` for an empty 2xx body; merging against {} would PUT a sparse
      // body that clears every field the caller omitted. A genuine app always
      // carries name, a redirect-URI list (either spelling) and scopes.
      // "Usable" means an actual list: a present-but-null redirectURIs (which a
      // GET can return) is not a baseline to merge against -- `null ?? undefined`
      // would send a sparse PUT that clears the omitted fields.
      const currentData = current.data;
      if (
        !isRecord(currentData) ||
        (!Array.isArray(currentData.redirectURIs) &&
          !Array.isArray(currentData.redirectUris) &&
          !Array.isArray(currentData.scopes))
      ) {
        return {
          ok: false,
          status: current.status,
          error: `could not read OAuth app ${input.appId} to merge against (empty or unrecognised response; no redirect URIs or scopes present), so no update was sent`,
        };
      }
      const currentApp = currentData;
      const putBody: Record<string, unknown> = {};
      // `redirectUris` in the request, `redirectURIs` in the response -- per
      // Tailscale's device-provisioning docs (checked 2026-12), so read the
      // current value from either spelling and send the request-side one.
      const currentRedirects = currentApp.redirectURIs ?? currentApp.redirectUris;
      for (const field of ["name", "description", "scopes", "allowedNodeAttributes"] as const) {
        const value = supplied[field] !== undefined ? supplied[field] : currentApp[field];
        if (value !== undefined) putBody[field] = value;
      }
      const redirectUris = supplied.redirectUris !== undefined ? supplied.redirectUris : currentRedirects;
      if (redirectUris !== undefined) putBody.redirectUris = redirectUris;
      return apiPut(path, putBody);
    },
  },
  {
    name: "tailscale_delete_oauth_app",
    description:
      "Delete an OAuth App (Tailscale alpha). This is irreversible: the app's client secret stops working immediately and any integration using it loses its device-enrollment path, so no further device can be authorized through it. Devices already enrolled stay in the tailnet, exactly as they do when the auth key that added them is deleted. The list-OAuth-apps tool returns the id.",
    annotations: {
      title: "Delete OAuth app",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      // `.trim().min(1)`, matching tailscale_get_oauth_app's appId, for the
      // reason tailnets.ts spells out on tailscale_delete_tailnet: a bare
      // min(1) accepts " ", which encPath then sends as the literal segment
      // "%20". On an irreversible revoke that returns a 404 that reads like the
      // app is already gone. Trimming at the schema makes it a validation error
      // instead.
      appId: z.string().trim().min(1).describe("The OAuth app ID to delete (see tailscale_list_oauth_apps)"),
      dryRun: z
        .boolean()
        .optional()
        .describe(
          "Validate the id and report the request that would be sent without issuing the DELETE. Default false.",
        ),
    }),
    handler: async (input: { appId: string; dryRun?: boolean }) => {
      const path = `/tailnet/${tailnetSegment()}/oauth-apps/${encPath(input.appId)}`;
      // encPath runs above, before the dry-run branch, so a dry run refuses the
      // same unusable ids the real DELETE would.
      if (input.dryRun === true) {
        return dryRunResponse("tailscale_delete_oauth_app", {
          appId: input.appId,
          action: "delete oauth app",
          wouldSend: `DELETE ${path}`,
        });
      }
      return apiDelete(path);
    },
  },
] as const;
