import { del, get, PATTERNS, post, put } from "./_shared.mjs";

/**
 * P10 -- does createOAuthApp accept the wire key `redirectUris` the tool sends
 * (and that Tailscale's own KB documents), or only the spec's `redirectURIs`,
 * and are the URIs actually STORED?
 *
 * Two official sources disagree on the casing, which is why C9 cannot ship
 * blind. The failure mode that matters is not the 400: it is a 200 whose stored
 * redirect list comes back EMPTY, which is why every create is followed by a
 * GET of the created app rather than being judged on its status.
 *
 * The reviewer added a description field to the spec create (step 5) and a
 * non-mutating precheck (step 1):
 * PUT a bogus app id first, so a routed-but-absent 404 can be told apart from
 * an unrouted 404 on a feature that is simply not enabled here.
 */
export default {
  probeId: "P10-C9-oauth-app-casing",
  settles: ["C9"],
  question: "Is the wire key `redirectUris` or `redirectURIs`, and are the URIs stored at all?",
  safetyClass: "safe-reversible-write",
  requiresTargetKind: null,
  methods: ["GET", "POST", "PUT", "DELETE"],
  allowedRequests: [
    get(PATTERNS.oauthApps),
    post(PATTERNS.oauthApps),
    get(PATTERNS.oauthAppById),
    put(PATTERNS.oauthAppById),
    del(PATTERNS.oauthAppById),
  ],
  credentialNeeds:
    "OAuth `oauth_apps` scope (openapi.yaml:3814) or an API key; the create-tailnet `all` client is sufficient IF the alpha feature is on.",
  blastRadius:
    "Additive only: probe OAuth apps whose secrets are never persisted and which are useless without the secret plus a user's consent. Worst case after a crash is an inert leftover registration. Alpha feature; may simply be disabled on the target.",
  cleanup:
    "DELETE /tailnet/{T}/oauth-apps/{id} for each created id (and yaw-probe-does-not-exist, should the step-1 PUT have upserted it); GET /tailnet/{T}/oauth-apps must then list no yaw-probe-c9-* app.",
  outcomes: [
    {
      when: "CURRENT 200 and the URIs are stored",
      ship: "Casing is a non-issue (case-insensitive decoding). C9 stays P3 watch-only, no changelog claim; emitting `redirectURIs` becomes optional tidiness.",
    },
    {
      when: 'CURRENT 400 ("redirectURIs required"), or 200 with an EMPTY stored list',
      ship: "The tool never worked -> P0. Flip the wire key at keys.ts:306.",
    },
    { when: "SPEC 400 while CURRENT 200", ship: "The spec is wrong; leave the wire key alone." },
    {
      when: "RULES VARIANT 400",
      ship: "Tightening z.url() at keys.ts:285-288 is a friendlier-error nicety. A 200 means the documented rules are not enforced, so do not over-tighten locally.",
    },
    {
      when: "the step-1 precheck returns the SAME 404 body as a create",
      ship: "The endpoint is not routed on this target: the feature is off and every arm here is inconclusive, not a finding.",
    },
  ],
  steps() {
    return [
      {
        n: 1,
        arm: "precheck",
        method: "PUT",
        path: "/tailnet/{T}/oauth-apps/yaw-probe-does-not-exist",
        body: { name: "yaw-probe-c9-precheck" },
        // A 404, 405 or 400 lets the plan go on: each proves the PUT made
        // nothing, and a 405/400 is the "no update endpoint" answer step 8
        // expects -- steps 2-7 never PUT, so it must not cost them. Anything
        // else ends the plan, cleanup included, as P6's precheck does. A 2xx
        // would mean a PUT to an id that cannot exist UPSERTED an app, and
        // every later arm would be reading a server this plan does not
        // understand; a 403 (no oauth_apps scope, so every arm 403s too), a
        // transport failure or a 5xx answers nothing either.
        abortUnlessStatus: [404, 405, 400],
        // Only an upsert leaves anything to remove. Path-addressed, so it is
        // journalled whatever the status -- before the abort above can fire --
        // and a replay that 404s (the usual case) simply counts as done.
        undo: { method: "DELETE", path: "/tailnet/{T}/oauth-apps/yaw-probe-does-not-exist" },
        expect:
          "A 404. Its BODY is the point: a routed-but-absent 404 reads differently from an unrouted one, and that tells us whether a later 404 means the feature is off.",
        note: "Reviewer addition: non-mutating unless the PUT upserts, which the abort and the DELETE undo cover.",
      },
      {
        n: 2,
        arm: "observe",
        method: "GET",
        path: "/tailnet/{T}/oauth-apps",
        body: null,
        tool: { module: "tools/keys.js", name: "tailscale_list_oauth_apps", input: {} },
        registers: "ids",
        expect: "200 and the baseline list, or the 403/404 that makes this probe inconclusive.",
      },
      {
        n: 3,
        arm: "current",
        method: "POST",
        path: "/tailnet/{T}/oauth-apps",
        body: {
          name: "yaw-probe-c9-a",
          redirectUris: ["https://example.com/yaw-probe/callback"],
          scopes: ["auth_keys:create:once"],
        },
        tool: {
          module: "tools/keys.js",
          name: "tailscale_create_oauth_app",
          input: {
            name: "yaw-probe-c9-a",
            redirectUris: ["https://example.com/yaw-probe/callback"],
            scopes: ["auth_keys:create:once"],
          },
        },
        registers: "id",
        undo: { method: "DELETE", path: "/tailnet/{T}/oauth-apps/{id}" },
        expect: "keys.ts:304-310 sends the lowercase-i key. The client secret in the response is redacted.",
      },
      {
        n: 4,
        arm: "observe",
        method: "GET",
        path: "/tailnet/{T}/oauth-apps/{id}",
        body: null,
        tool: { module: "tools/keys.js", name: "tailscale_get_oauth_app", input: { appId: "{id}" } },
        expect: "Is the stored redirect list the one that was sent, or EMPTY? The empty case is the silent failure.",
      },
      {
        n: 5,
        arm: "spec",
        method: "POST",
        path: "/tailnet/{T}/oauth-apps",
        body: {
          name: "yaw-probe-c9-b",
          description: "yaw probe c9",
          redirectURIs: ["https://example.com/yaw-probe/callback"],
          scopes: ["auth_keys:create:once"],
        },
        registers: "id",
        // App B gets its own placeholder: step 7 registers `{id}` too, and its
        // EXPECTED outcome is a 400 that unbinds it -- so steps 8-9, which
        // update and read back app B, could never run on `{id}`, and on an
        // unexpected 200 they would have addressed app C instead.
        idKey: "B",
        undo: { method: "DELETE", path: "/tailnet/{T}/oauth-apps/{id}" },
        expect: "200 (openapi.yaml:3818-3837, `redirectURIs` required).",
        note: "Reviewer addition: carries `description`, which the tool does not model today -- PR26 adds it, and this says whether the API stores it.",
      },
      { n: 6, arm: "observe", method: "GET", path: "/tailnet/{T}/oauth-apps/{B}", body: null },
      {
        n: 7,
        arm: "spec",
        method: "POST",
        path: "/tailnet/{T}/oauth-apps",
        body: {
          name: "yaw-probe-c9-c",
          redirectURIs: ["http://example.com/cb"],
          scopes: ["auth_keys:create:once"],
        },
        registers: "id",
        undo: { method: "DELETE", path: "/tailnet/{T}/oauth-apps/{id}" },
        expect: "400 expected (non-https, non-localhost). Capture the message.",
      },
      {
        n: 8,
        arm: "spec",
        method: "PUT",
        path: "/tailnet/{T}/oauth-apps/{B}",
        body: { name: "yaw-probe-c9-b2", redirectURIs: ["https://example.com/yaw-probe/callback2"] },
        expect: "Does an update endpoint exist at all, and is it PUT? PR34 (tailscale_update_oauth_app) depends on it.",
        note: "A 404/405 here is an answer, not a failure: if this 404s or 405s, PR34 cannot be a read-modify-write and must be dropped or redesigned. Not `optional` -- PR34 needs this answer -- and it updates app B (step 5), never the app step 7 may or may not have made.",
      },
      { n: 9, arm: "observe", method: "GET", path: "/tailnet/{T}/oauth-apps/{B}", body: null },
      {
        n: 10,
        arm: "spec",
        method: "PUT",
        path: "/tailnet/{T}/oauth-apps/{B}",
        body: {
          name: "yaw-probe-c9-b3",
          description: "yaw probe c9 update",
          redirectUris: ["https://example.com/yaw-probe/callback3"],
          scopes: ["auth_keys:create:once"],
        },
        expect:
          "The PUT body tailscale_update_oauth_app actually sends: the request-side `redirectUris` (lowercase i) plus the merged name/description/scopes. Does the update accept the lowercase key, and are the new redirects stored? Step 11 reads them back. Raw arm, not a tool arm: the pinned dist predates the tool; once it ships, this can become a tool arm.",
        note: "Settles the update half of the casing question (create was steps 3/5): step 8 PUT `redirectURIs` is the spec spelling, this is the tool spelling.",
      },
      { n: 11, arm: "observe", method: "GET", path: "/tailnet/{T}/oauth-apps/{B}", body: null },
      {
        n: 12,
        arm: "cleanup",
        method: "DELETE",
        path: "/tailnet/{T}/oauth-apps/{id}",
        sweep: "journal",
        body: null,
        expect: "Every created id deleted; the list shows no yaw-probe-c9-* app.",
        note: 'A journal sweep. `{id}` alone would delete only the LAST app created, because every `registers: "id"` step overwrites it.',
      },
    ];
  },
};
