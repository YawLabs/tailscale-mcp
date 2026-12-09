# Live shape fixtures

**This directory is empty on purpose. Nothing in this repo has been observed
against a live tailnet yet.**

`scripts/live-probe.mjs` writes fixtures here, one directory per probe:

```
fixtures/live/<probeId>/<nn>-<arm>-<probe-slug>.json
```

Each file is one recorded HTTP exchange -- what actually crossed the wire, not
what a mock was told to pretend. They exist because a hand-built mock can only
ever confirm what its author already believed: several of this repo's mocked
pins encode a request shape the API may well reject, and a `{services: []}`
list mock encodes a key the spec does not use at all.

## What a fixture contains

| Field | What it is |
|---|---|
| `probeId`, `step`, `arm` | Which probe, which ordered step, and whether the request was the `current` shape, the `spec` shape, a `control`, an `observe` bracket, a `seed` or a `cleanup`. |
| `note` | The plan's `note` for the step, or its `expect` when it has no note: what the step was looking for, in words. |
| `provenance` | `capturedAt`, `harness`, `packageVersion`, `gitHead`, `targetKind`, `credentialKind`, `pinnedBuildVersion`, `openapiSha256`, `countsOnly`. Every one is re-read at write time. `pinnedBuildVersion` is the release the `current` arms ran against: the current release when the fixture was captured, unless `TS_PROBE_PINNED_VERSION` named another (see CONTRIBUTING.md, "Pinned build"). It moves with every release, so compare it before reading two fixtures' `current` arms as the same baseline. |
| `tool` | The tool name and input, when the request came from a shipped handler rather than from the harness. The input is the plan's (placeholders such as `{K}` unresolved), put through the same redaction as every other field. |
| `request` | The FINAL attempt's request: method, host, path (tailnet id replaced by `{tailnet}`), a small header allow-list, and the body. |
| `response` | The final attempt's response: status, a small header allow-list, the body, and `keySets`. `null` when the attempt never got one. |
| `transportError` | Why the final attempt got no response (a timeout, a reset), or `null` when it did. |
| `keySets` | A value-free map of json path to sorted key names, at every level. This is what the P4a/P4b round trip is decided on. |
| `envelope` | The `ApiResponse` the handler returned -- what an agent sees today, which is NOT the same as the wire. Counts-only projects it exactly as it projects `response`: the envelope is the same document one field further down. |
| `attempts` | Every attempt, because api.ts retries GET/PUT/DELETE up to four times. |
| `redactions` | The json paths under `envelope` whose values were replaced by key name. `request` and `response` bodies go through the same key list, but their paths are not listed. Empty under counts-only, where no value is kept to replace. |

## The redaction contract

Redaction is deny-by-default and happens before anything reaches disk, so a
crash between the response and the write cannot leave a secret in a half-written
file -- there is no unredacted copy to write.

* The `Authorization` header is dropped, never stored.
* The values of `key`, `secret`, `client_id`, `client_secret`, `access_token`,
  `token`, `inviteUrl`, `s3SecretAccessKey` and their siblings are replaced,
  with the TYPE preserved so the shape still documents itself.
* `tskey-...` is scrubbed anywhere in any string.
* Email addresses become `user@example.com`; `tailXXXX.ts.net` is normalised;
  the target tailnet id becomes `{tailnet}` and a forbidden tailnet name
  `{forbidden-tailnet}`, in any letter case. A control-plane id
  (`...CNTRL`) becomes `{cntrl-id-N}`, numbered consistently within one probe
  run so cross-step identity survives. The P7 webhook sinks
  (`TS_PROBE_SINK_A`/`_B`) become `{sinkA}`/`{sinkB}`, and `scrub-check` looks
  for them verbatim alongside the credentials. Object keys are scrubbed as well
  as values.
* Any read against a tailnet that is not attested as disposable is recorded
  **counts-only**: statuses, key sets, lengths and derived booleans. No audit
  entry, device record or search path from a real tailnet is ever written here.
  That is a property of the TARGET, not of the probe -- every probe gets it
  there, including the seven safe-reversible-write probes (P2, P3, P5, P6, P7,
  P8, P10) that `--allow-real-reversible` can permit on a real tailnet -- and it
  covers `response` and `envelope` alike. A
  probe may escalate to counts-only everywhere (P1, P9, P15, P17 do), never
  de-escalate. A raw body is kept only when nothing parsed; a token mint
  response parses, so its text is never stored.

`src/live-fixtures.test.ts` enforces the parts of that contract that can be
checked offline, and it runs in the ordinary `npm test`. `node
scripts/live-probe.mjs scrub-check` additionally compares the fixtures against
the literal probe credentials in the operator's own shell, which a committed
test cannot do.

## Reading a fixture

A fixture is evidence about ONE observation on ONE date against ONE tailnet.
The `targetKind` field matters: an API-only tailnet may behave differently from
an ordinary one, and several of the endpoints probed here are upstream alpha.
A pair of failures is not a finding -- it is the paired control saying the run
was inconclusive.

A step its plan marks `optional` is sent only by `run --with-optional`; without
the flag it is skipped and writes no fixture, so a missing optional step means
it was not asked for, not that it failed.
