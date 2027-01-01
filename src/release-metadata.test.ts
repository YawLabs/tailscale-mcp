import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { OAUTH_SCOPE_TABLE_HEADING } from "./api.js";
import { filterTools, PROFILES } from "./filter.js";
// Coupling worth knowing: buildToolGroups transitively imports every tool
// module (and zod through them), so a module-load error anywhere under
// src/tools/ fails THIS suite too, and the failure reads as a release-metadata
// problem. Accepted deliberately -- the README counts are only meaningful when
// checked against the live registry, and a hand-copied count here would be the
// exact drift these tests exist to catch. If this suite fails unexpectedly,
// check src/tools/*.ts loads first.
import { buildToolGroups, LARGE_RESULT_TOOLS } from "./server-wiring.js";

// Resolve via import.meta.url so the test works regardless of process.cwd() --
// `npm test` runs from the repo root today, but a future runner invoking
// dist/release-metadata.test.js directly would otherwise hit ENOENT silently.
// __dirname for the compiled test is dist/, so the repo root is one level up.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(repoRoot, rel), "utf-8")) as Record<string, unknown>;
}

describe("release metadata", () => {
  // server.json is what the Official MCP Registry reads at publish time. It
  // carries the version twice (top-level + packages[].version) and is bumped
  // separately from package.json by release.sh -- without this test, a manual
  // edit that updates one but not the other would ship a desynced registry
  // entry.
  it("server.json top-level version matches package.json", () => {
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    assert.equal(
      server.version,
      pkg.version,
      `server.json version (${String(server.version)}) must match package.json version (${String(pkg.version)})`,
    );
  });

  it("server.json packages[] version and npm identifier both match package.json", () => {
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    type PackageEntry = { version: string; identifier?: string; registryType?: string };
    const packages = server.packages as PackageEntry[] | undefined;
    assert.ok(Array.isArray(packages) && packages.length > 0, "server.json must declare at least one package");
    // Precondition for the identifier check below: if `registryType` is ever
    // renamed or dropped, the gate inside the loop silently stops running and
    // this test would keep passing while checking nothing.
    assert.ok(
      packages.some((entry) => entry.registryType === "npm"),
      "server.json must still declare an npm package entry",
    );
    for (const entry of packages) {
      assert.equal(
        entry.version,
        pkg.version,
        `server.json packages entry (${entry.identifier ?? "<unnamed>"}) version (${entry.version}) ` +
          `must match package.json version (${String(pkg.version)})`,
      );
      // `identifier` is the package the registry hands an installer, so drift
      // here points `npx` at something other than what this repo publishes --
      // and release.sh rewrites only `.version` and `.packages[0].version`, so
      // identifier is hand-maintained. Same two-file drift the version checks
      // guard, one field over. The registry does validate npm ownership at
      // publish time, so the realistic cost is not a bad install but a release
      // aborting AFTER npm publish and the tag push; catching it here is a
      // whole release cheaper.
      //
      // Gated on registryType because `identifier` equals the npm name only for
      // npm entries: this repo already ships standalone binaries and Scoop /
      // Homebrew manifests, so an oci or mcpb entry (whose identifier is an
      // image reference) would false-fail an ungated assertion.
      if (entry.registryType === "npm") {
        assert.ok(typeof pkg.name === "string" && pkg.name.length > 0, "package.json must declare a non-empty `name`");
        assert.ok(
          typeof entry.identifier === "string" && entry.identifier.length > 0,
          "server.json npm package entry must declare a non-empty `identifier`",
        );
        assert.equal(
          entry.identifier,
          pkg.name,
          `server.json npm identifier (${String(entry.identifier)}) must equal package.json name (${String(pkg.name)})`,
        );
      }
    }
  });

  it("mcpName in package.json matches server.json name", () => {
    // Catches a different drift mode: registry publish keys the package by
    // `name`, and the npm consumer looks at `mcpName`. They must agree or
    // discovery and install land on different identifiers.
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    // Precondition: both fields must actually be present. Without these the
    // equality below passes vacuously if BOTH happen to be undefined (e.g. a
    // refactor accidentally removes both fields), masking a real bug.
    assert.ok(
      typeof pkg.mcpName === "string" && pkg.mcpName.length > 0,
      "package.json must declare a non-empty `mcpName`",
    );
    assert.ok(typeof server.name === "string" && server.name.length > 0, "server.json must declare a non-empty `name`");
    assert.equal(pkg.mcpName, server.name, "package.json mcpName must equal server.json name");
  });
});

describe("bundled version define", () => {
  // cli.test.ts spawns dist/index.js and compares its --version output to
  // package.json, which pins the version the shipped bundle REPORTS. What that
  // cannot see is where the number came from: index.ts falls back to reading
  // package.json at runtime when `__VERSION__` is undefined, and the fallback
  // returns the same string -- so a build.mjs that lost its esbuild `define`
  // would still print the right version and leave that suite green, shipping a
  // bundle that resolves its version off a file the npx tarball happens to
  // carry. This is the check that fails on it.
  //
  // Reading dist/ is safe here for the reason the compiled-test-artifacts block
  // below relies on: `npm test` is `npm run build && node --test
  // "dist/**/*.test.js"`, so the bundle has already been written by the time
  // this compiled test -- its sibling in dist/ -- runs.
  it("dist/index.js inlines the package.json version and keeps no __VERSION__ token", () => {
    const version = readJson("package.json").version;
    assert.ok(typeof version === "string" && version.length > 0, "package.json must declare a non-empty `version`");
    const bundle = readFileSync(resolve(repoRoot, "dist/index.js"), "utf-8");

    // Drop the `define` from build.mjs and the token survives substitution,
    // leaving `typeof __VERSION__ !== "undefined"` in the bundle -- false at
    // runtime, so the fallback path, silently.
    assert.ok(
      !bundle.includes("__VERSION__"),
      "dist/index.js still carries a __VERSION__ token, so esbuild's `define` in build.mjs did not substitute it " +
        "and the shipped bundle resolves its version by reading package.json at runtime",
    );
    // And what it substituted is the right value: the literal reaches the
    // bundle only through that define.
    assert.ok(
      bundle.includes(JSON.stringify(version)),
      `dist/index.js does not contain ${JSON.stringify(version)} as a string literal, so the define did not ` +
        "substitute package.json's version",
    );
  });
});

describe("README tool counts", () => {
  // The startup banner derives its tool count from the live registry, so it can
  // never drift. The README's counts are hand-typed in many places and DID
  // drift: the local-cli banner example claimed 89 tools when enabling local-cli
  // actually yields 93. These assertions make the README a checked artifact.
  //
  // Deliberately aggregate-only: matching each <summary> heading to its module
  // would need a brittle prose-name -> export mapping. Summing them catches
  // per-group drift without one, because the total has to reconcile.
  const readme = readFileSync(resolve(repoRoot, "README.md"), "utf-8");

  const groupsWithoutLocalCli = buildToolGroups({});
  const groupsWithLocalCli = buildToolGroups({ TAILSCALE_LOCAL_CLI: "1" });
  const countOf = (groups: Record<string, ReadonlyArray<unknown>>, names?: readonly string[]): number =>
    (names ?? Object.keys(groups)).reduce((n, g) => n + (groups[g]?.length ?? 0), 0);

  const DEFAULT_TOTAL = countOf(groupsWithoutLocalCli);
  const TOTAL_WITH_LOCAL_CLI = countOf(groupsWithLocalCli);
  const LOCAL_CLI_TOTAL = TOTAL_WITH_LOCAL_CLI - DEFAULT_TOTAL;

  /** All capture-group-1 values for `re`, as numbers. Fails loudly if none match. */
  function allMatches(re: RegExp, label: string): number[] {
    const found = [...readme.matchAll(re)].map((m) => Number(m[1]));
    assert.ok(
      found.length > 0,
      `README pattern for ${label} matched nothing -- the doc was reworded, update this test`,
    );
    return found;
  }

  /**
   * Assert EVERY occurrence of `re` carries `expected`, not just the first.
   *
   * The single-value call sites below used to index `[0]` and drop the rest, so
   * a second, stale copy of a banner or a profile bullet was unchecked -- and
   * quickstart / config blocks are exactly the prose that gets duplicated. Not
   * `found.length === 1`: that would fail the suite the first time someone adds
   * a second CORRECT mention, which is a false failure on a valid README and
   * the kind of test-tax the aggregate-only note above declines. Asserting the
   * VALUE of every match catches the stale copy with no such downside.
   */
  function assertEveryMatch(re: RegExp, label: string, expected: number): void {
    const found = allMatches(re, label);
    for (const n of found) {
      assert.equal(
        n,
        expected,
        `README ${label}: found ${n}, registry says ${expected} (all matches: ${found.join(", ")})`,
      );
    }
  }

  /**
   * A group's writes, counted the way filterTools draws the line: anything whose
   * readOnlyHint is not exactly true. That is the definition TAILSCALE_READONLY and
   * TAILSCALE_WRITE_GROUPS both enforce, so it is the one the README's write
   * counts have to agree with.
   */
  const writeCountOf = (group: string): number =>
    (groupsWithoutLocalCli[group] ?? []).filter((t) => t.annotations.readOnlyHint !== true).length;
  const TOTAL_WRITES = Object.keys(groupsWithoutLocalCli).reduce((n, g) => n + writeCountOf(g), 0);

  /**
   * The README text under `heading`, up to the next heading of any level. Every
   * section read this way holds one table and no subsections. A reworded heading
   * fails here, rather than yielding an empty slice that a row comparison would
   * then report as every row missing.
   */
  function sectionUnder(heading: string): string {
    const start = readme.indexOf(heading);
    assert.ok(
      start >= 0,
      `README heading ${JSON.stringify(heading)} not found -- the doc was reworded, update this test`,
    );
    const body = readme.slice(start + heading.length);
    const end = body.search(/^#/m);
    return end < 0 ? body : body.slice(0, end);
  }

  it("the <summary> per-group counts sum to the full tool count including local-cli", () => {
    const perGroup = allMatches(/<summary>.*?\((\d+) tools?\b/g, "per-group <summary> headings");
    const sum = perGroup.reduce((a, b) => a + b, 0);
    assert.equal(
      sum,
      TOTAL_WITH_LOCAL_CLI,
      `README's per-group headings sum to ${sum} but the registry has ${TOTAL_WITH_LOCAL_CLI} tools ` +
        `(${DEFAULT_TOTAL} default + local-cli). Counts found: ${perGroup.join(", ")}`,
    );
  });

  it("the profile bullets match the PROFILES presets", () => {
    const minimal = countOf(groupsWithoutLocalCli, PROFILES.minimal);
    const core = countOf(groupsWithoutLocalCli, PROFILES.core);
    assertEveryMatch(/`minimal`\*\*\s*\((\d+) tools?\)/g, "minimal profile bullet", minimal);
    assertEveryMatch(/`core`\*\*\s*\((\d+) tools?\)/g, "core profile bullet", core);
    assertEveryMatch(/`full`\*\*\s*\((\d+) tools?, default\)/g, "full profile bullet", DEFAULT_TOTAL);
  });

  it("the 'N tools is a lot' lede matches the default tool count", () => {
    assertEveryMatch(/^(\d+) tools is a lot/gm, "the subsetting lede", DEFAULT_TOTAL);
  });

  it("the prose mentions of the default tool count all match the registry", () => {
    // The lede above is one of six hand-typed copies of the same number. These
    // are the other phrasings, in the tagline, the local-cli note, the Tools
    // heading and the oam section -- each one a place a reader forms an
    // expectation the banner then contradicts. They were unchecked because no
    // pattern matched them, not because anything guaranteed they agree.
    assertEveryMatch(/(\d+) admin-API tools/g, "the tagline tool count", DEFAULT_TOTAL);
    assertEveryMatch(/additive on top of the default (\d+)/g, "the local-cli additive note", DEFAULT_TOTAL);
    assertEveryMatch(/^## Tools \((\d+) \+ \d+ opt-in\)/gm, "the Tools section heading", DEFAULT_TOTAL);
    assertEveryMatch(
      /all (\d+) admin-API tools plus `tailscale_tool_groups`, all \d+ resources/g,
      "the oam verification note",
      DEFAULT_TOTAL,
    );
  });

  it("the prose mentions of the opt-in local-cli count all match the registry", () => {
    // The default half of each of these phrasings is checked above, but the
    // local-cli half sat inside an uncaptured `\d+` -- matched, so the pattern
    // still found the line, yet never compared to anything. That is the worst
    // of both: the regex looks like coverage and the number underneath it can
    // go stale with the suite green. Local-cli is additive, so its count is the
    // difference between the two registry totals, not a separate constant.
    assertEveryMatch(/^## Tools \(\d+ \+ (\d+) opt-in\)/gm, "the Tools heading opt-in count", LOCAL_CLI_TOTAL);
    assertEveryMatch(/(\d+) optional local-CLI diagnostics/g, "the tagline local-cli count", LOCAL_CLI_TOTAL);
    assertEveryMatch(/the (\d+) local CLI tools are additive/g, "the additive-note local-cli count", LOCAL_CLI_TOTAL);
    // The opt-in section's own lead-in. It spelled the count as a word, which no
    // digit pattern can see, so it is written as a digit now to be checkable.
    assertEveryMatch(/to add (\d+) read-only diagnostic tools/g, "the opt-in section count", LOCAL_CLI_TOTAL);
  });

  it("the opt-in Local CLI section's table lists exactly the local-cli group", () => {
    // The flat name union below cannot see this table: the collapsed Local CLI
    // block in the Tools reference already names every local-cli tool, which
    // satisfies the union whatever this section lists. It sits outside any
    // <details> block, so the per-block row check skips it too. It listed four of
    // six tools with the suite green. Sliced to the section so only its own rows
    // count.
    const rows = [
      ...sectionUnder("## Local CLI integration (opt-in)").matchAll(/^\|\s*`(tailscale_[a-z0-9_]+)`\s*\|/gm),
    ]
      .map((m) => m[1])
      .sort();
    const localCli = (groupsWithLocalCli["local-cli"] ?? []).map((t) => t.name).sort();
    assert.ok(localCli.length > 0, "TAILSCALE_LOCAL_CLI=1 must register the local-cli group");
    assert.deepEqual(rows, localCli, "the opt-in Local CLI table and the registry's local-cli group disagree");
  });

  it("the OAuth scope table has one row per tool group, under the heading the 403 hint names", () => {
    // Keyed by TAILSCALE_TOOLS group name, never by tool name, so none of the
    // tool-row checks in this suite count its rows and it needs its own pin: a
    // new group cannot ship without a scope row, and a row for a removed group
    // fails too. The heading is taken from api.ts, which quotes it in the OAuth
    // 403 hint, so renaming the section fails here instead of leaving that hint
    // pointing at nothing.
    const rows = [...sectionUnder(`### ${OAUTH_SCOPE_TABLE_HEADING}`).matchAll(/^\|\s*`([a-z-]+)`\s*\|/gm)]
      .map((m) => m[1])
      .sort();
    assert.deepEqual(
      rows,
      Object.keys(groupsWithLocalCli).sort(),
      "README's OAuth scope table and the registry's tool groups disagree",
    );
  });

  it("the local-cli banner example counts the local-cli tools", () => {
    // The exact drift this suite was added for: local-cli is ADDITIVE on top of
    // the default set, so its banner shows more tools, not the same number.
    assertEveryMatch(
      /ready \((\d+) tools \+ catalog, local-cli=on\)/g,
      "the local-cli banner example",
      TOTAL_WITH_LOCAL_CLI,
    );
    assert.notEqual(TOTAL_WITH_LOCAL_CLI, DEFAULT_TOTAL, "local-cli must not show the same count as the default set");
  });

  it("the minimal-profile banner example matches the minimal preset", () => {
    const expected = countOf(groupsWithoutLocalCli, PROFILES.minimal);
    assertEveryMatch(/ready \((\d+) tools \+ catalog, profile=minimal/g, "the minimal banner example", expected);
  });

  it("the TAILSCALE_TOOLS override banner example matches devices+acl", () => {
    // `ready (N tools + catalog, profile=core (overridden by TAILSCALE_TOOLS), groups=devices,acl)`
    const expected = countOf(groupsWithoutLocalCli, ["devices", "acl"]);
    assertEveryMatch(
      /ready \((\d+) tools \+ catalog, profile=core \(overridden/g,
      "the override banner example",
      expected,
    );
  });

  it("the write-scoping section's read and write counts match the registry", () => {
    // The TAILSCALE_WRITE_GROUPS section is the one place the README splits the
    // surface into reads and writes, and none of its numbers were checked, so a
    // new write tool would have left every one of them stale. The read count had
    // already drifted: it counted the opt-in local-cli tools, which the same
    // section's `write=devices,keys` banner example does not serve. The example
    // grant is `devices,keys`, so the split is taken for that grant.
    const reads = countOf(groupsWithoutLocalCli) - TOTAL_WRITES;
    const granted = writeCountOf("devices") + writeCountOf("keys");
    assertEveryMatch(/serves all (\d+) read tools/g, "the write-scoping read count", reads);
    assertEveryMatch(/plus the (\d+) writes in `devices` and `keys`/g, "the devices+keys write count", granted);
    assertEveryMatch(/withholds the other (\d+) writes/g, "the withheld write count", TOTAL_WRITES - granted);
    assertEveryMatch(/hand over all (\d+) writes/g, "the typo'd-grant write count", TOTAL_WRITES);
  });

  it("the write-grant banner example matches what filterTools serves for devices,keys", () => {
    // Taken from filterTools rather than added up from the counts above, so the
    // example has to agree with what the server actually registers for that
    // grant, not only with the README's own arithmetic.
    const served = filterTools(groupsWithoutLocalCli, { writeGroups: "devices,keys" }).tools.length;
    assertEveryMatch(/ready \((\d+) tools \+ catalog, write=devices,keys\)/g, "the write-grant banner example", served);
  });

  it("the writes-per-group table matches each group's write count", () => {
    // Every cell, as `group=count` pairs, so a wrong count, a missing group and a
    // group listed twice all show in one diff. Only groups with a write are
    // expected: the sentence under the table covers the ones without.
    const cells = [
      ...sectionUnder("### What a grant actually contains").matchAll(/\|\s*`([a-z][a-z-]*)`\s*\|\s*(\d+)\s*(?=\|)/g),
    ]
      .map((m) => `${m[1]}=${m[2]}`)
      .sort();
    const expected = Object.keys(groupsWithoutLocalCli)
      .filter((g) => writeCountOf(g) > 0)
      .map((g) => `${g}=${writeCountOf(g)}`)
      .sort();
    assert.deepEqual(cells, expected, "README's writes-per-group table disagrees with the registry's annotations");
  });

  it("the destructiveHint count matches the annotations", () => {
    // Quoted by the approval section as what FORCED_APPROVAL_TOOLS is narrower
    // than, so a stale number misstates how much narrower.
    const destructive = Object.values(groupsWithLocalCli)
      .flat()
      .filter((t) => t.annotations.destructiveHint === true).length;
    assertEveryMatch(/the (\d+) tools annotated `destructiveHint: true`/g, "the destructiveHint count", destructive);
  });

  it("the large-result sentence names exactly LARGE_RESULT_TOOLS", () => {
    // By name, not by count: this is the list an operator reads to learn which
    // responses stay inline, and it had both a stale count and a missing name
    // (tailscale_diff_acl_access). The sentence now carries no count at all.
    const sentence = readme.match(
      /Separately and always on,([^\n]*?)declare `_meta\["anthropic\/maxResultSizeChars"\]`/,
    );
    assert.ok(
      sentence,
      "README pattern for the large-result sentence matched nothing -- the doc was reworded, update this test",
    );
    const named = [...(sentence[1] ?? "").matchAll(/`(tailscale_[a-z0-9_]+)`/g)].map((m) => m[1]).sort();
    assert.deepEqual(
      named,
      [...LARGE_RESULT_TOOLS].sort(),
      "README's large-result sentence and LARGE_RESULT_TOOLS disagree",
    );
  });

  it("each <details> block's heading count matches the tool rows inside it", () => {
    // The sum check above reconciles equal-and-opposite drift: move a tool from
    // one group's heading to another's and the total still matches. Each block
    // carries its own tools one per table row, so checking a heading against
    // the rows BELOW it needs no prose-name -> export mapping -- it is pure
    // self-consistency inside the README, which is why it dodges the brittleness
    // the aggregate-only note above rejects. (The README's 16 blocks do not map
    // onto the registry's groups anyway: `invites` is split into Device and User
    // Invites, and `audit` is titled Logging.)
    const blocks = [...readme.matchAll(/<summary>.*?\((\d+) tools?\b[\s\S]*?<\/details>/g)];
    assert.ok(blocks.length > 10, `expected the README's tool <details> blocks, found ${blocks.length}`);
    for (const block of blocks) {
      const heading = block[0].slice(0, block[0].indexOf("</summary>"));
      const rows = [...block[0].matchAll(/^\|\s*`(tailscale_[a-z0-9_]+)`\s*\|/gm)];
      assert.equal(
        rows.length,
        Number(block[1]),
        `README block ${JSON.stringify(heading)} claims ${block[1]} tools but lists ${rows.length}`,
      );
    }
  });

  it("the README's tool tables name exactly the registry's tools", () => {
    // The counts above are all a rename survives: swap a name in the registry
    // and every number still reconciles, leaving the README telling operators
    // to call a tool that no longer exists. This is the check that catches it,
    // and it is group-agnostic on purpose -- a flat union on both sides, so the
    // README's headings can be reorganised freely.
    const documented = new Set([...readme.matchAll(/^\|\s*`(tailscale_[a-z0-9_]+)`\s*\|/gm)].map((m) => m[1]));
    const registered = new Set(
      Object.values(groupsWithLocalCli)
        .flat()
        .map((t) => t.name),
    );
    const undocumented = [...registered].filter((n) => !documented.has(n)).sort();
    const stale = [...documented].filter((n) => !registered.has(n)).sort();
    assert.deepEqual(undocumented, [], `registered but missing from the README tables: ${undocumented.join(", ")}`);
    assert.deepEqual(stale, [], `listed in the README but not registered (renamed or removed?): ${stale.join(", ")}`);
  });
});

describe("sandbox env allow-list", () => {
  // Regression guard. TAILSCALE_LOCAL_CLI was missing from this list, so under
  // TAILSCALE_MCP_SANDBOX=1 the variable was absent from process.env and the
  // local-CLI tool group silently never registered. oam denies a non-granted
  // env var by making it ABSENT rather than throwing, so the whole failure mode
  // is silent by construction -- exactly the kind that needs a test rather than
  // a careful reader.
  //
  // The original omission slipped through because the list was derived by
  // looking for `process.env.TAILSCALE_*`, and isLocalCliEnabled reads its var
  // off a passed-in `env` PARAMETER instead. This test greps for the NAME, not
  // the access pattern, so it has no such blind spot.
  const launcher = readFileSync(resolve(repoRoot, "bin/tailscale-mcp.mjs"), "utf-8");

  /**
   * Every non-test .ts under src/, RECURSIVELY.
   *
   * It used to walk a hardcoded ["src", "src/tools"], which tracked today's
   * layout rather than what ships: tsconfig compiles all of `src`, so a var read
   * from a future src/<anything-else>/*.ts is bundled and shipped but was
   * outside this guard's field of view. The `used.size > 5` tripwire below could
   * not have caught that either -- the two known directories already yield 16
   * names, so it never fires on a directory that simply is not scanned.
   */
  function srcFiles(dir = "src"): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(resolve(repoRoot, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) out.push(...srcFiles(rel));
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(rel);
    }
    return out;
  }

  function namesIn(text: string): Set<string> {
    return new Set(text.match(/TAILSCALE_[A-Z0-9_]+/g) ?? []);
  }

  it("grants every TAILSCALE_* variable the server source reads", () => {
    const arrayMatch = launcher.match(/const env = \[([\s\S]*?)\];/);
    assert.ok(arrayMatch, "could not locate the `const env = [...]` allow-list in bin/tailscale-mcp.mjs");
    const granted = namesIn(arrayMatch[1]);

    const used = new Set<string>();
    for (const rel of srcFiles()) {
      for (const name of namesIn(readFileSync(resolve(repoRoot, rel), "utf-8"))) used.add(name);
    }
    assert.ok(used.size > 5, `expected to find several env vars in src/, found ${used.size}`);

    const missing = [...used].filter((n) => !granted.has(n)).sort();
    assert.deepEqual(
      missing,
      [],
      `these env vars are read by src/ but not granted in the sandbox allow-list, so they will be ` +
        `silently absent under TAILSCALE_MCP_SANDBOX=1: ${missing.join(", ")}`,
    );
  });
});

describe("compiled test artifacts", () => {
  // `npm test` is `npm run build && node --test "dist/**/*.test.js"`, and that
  // glob runs whatever is sitting in dist/. tsc does not delete the output of a
  // source that went away, and `clean` is wired only into prepublishOnly -- so a
  // renamed or deleted src/*.test.ts leaves its compiled dist/*.test.js in the
  // glob indefinitely, still passing against an equally stale dist/*.js that no
  // longer has a source behind it. The failure mode is quiet and durable: the
  // suite reports green forever on a file nobody can find in src/, and no
  // per-file reading of the tests can reveal it, because the defect lives in the
  // gap between package.json's scripts and the glob.
  //
  // There are no orphans today, so this is a tripwire rather than a repair. It
  // is preferred over making `test` depend on `clean` because that would cost a
  // full tsc rebuild on every single run; this costs two directory walks.
  function walk(dir: string, suffix: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(resolve(repoRoot, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) out.push(...walk(rel, suffix));
      else if (entry.name.endsWith(suffix)) out.push(rel);
    }
    return out;
  }

  it("dist/**/*.test.js maps one-to-one onto src/**/*.test.ts", () => {
    const fromSrc = walk("src", ".test.ts").map((p) => p.replace(/^src\//, "").replace(/\.ts$/, ".js"));
    const inDist = walk("dist", ".test.js").map((p) => p.replace(/^dist\//, ""));
    assert.ok(fromSrc.length > 5, `expected several test sources under src/, found ${fromSrc.length}`);

    const orphaned = inDist.filter((p) => !fromSrc.includes(p));
    assert.deepEqual(
      orphaned,
      [],
      `these compiled tests have no source in src/ and are still being run by the test glob -- ` +
        `run \`npm run clean\` and rebuild: ${orphaned.join(", ")}`,
    );

    // The other direction is a different bug with the same symptom (a test that
    // is not really running): a source that failed to compile, or landed
    // outside tsconfig's rootDir.
    const missing = fromSrc.filter((p) => !inDist.includes(p));
    assert.deepEqual(
      missing,
      [],
      `these test sources produced no dist/ output, so the suite never runs them: ${missing.join(", ")}`,
    );
  });
});

describe("coverage diagnostic", () => {
  // `npm run test:coverage` uses Node's BUILT-IN --experimental-test-coverage.
  // No c8, no nyc, no added dependency -- this package ships with zero runtime
  // deps and the bundle exists to keep the tarball small; a coverage tool is not
  // worth a devDependency when the runtime already has one. The exclude flag
  // wants Node 22+, which is what `devEngines` already requires of contributors;
  // `engines` stays at 20.11 because that floor is about RUNNING the server, and
  // this script is a development diagnostic.
  //
  // Rows in that report read FALSE in two ways on this suite's exact shape, which is why
  // the script carries exclusions and no threshold:
  //
  //   1. `dist/index.js` reports around 34% line / 20% funcs with its uncovered
  //      lines running past 34,000. That row is not index.ts -- it is the esbuild
  //      bundle with zod and the MCP SDK inlined, instrumented through the child
  //      servers index.test.ts spawns. Excluded, because no number it reports
  //      would mean anything.
  //
  //   2. `dist/tools/posture.js` under-reports (~77% line / 25% funcs, listing
  //      all five handler bodies as uncovered) while running
  //      `node --experimental-test-coverage --test dist/handlers.test.js` alone
  //      reports the same file at 100. Cause: tools.test.ts cache-busts the
  //      module to re-evaluate it -- `import("./posture.js?staticenum=1")` and
  //      `import("./posture.js?enumcase=1")` -- which registers EXTRA script
  //      URLs for one file, and the reporter collapses the rows to the worst
  //      one. `dist/tools/webhooks.js` is loaded the same two ways
  //      (`?staticenum=1`, `?enumcase=1`) and is subject to the same
  //      under-report. Deterministic, not a race -- identical under
  //      --test-concurrency=1. Not excludable without losing the files
  //      entirely, so it is documented here instead.
  //
  // Hence: a diagnostic, deliberately not wired into `npm test` and deliberately
  // carrying no threshold flag. A gate set against those rows would either
  // sit below the real number to accommodate them, or fail the build over
  // phantom uncovered handlers.
  const pkg = readJson("package.json");
  const scripts = pkg.scripts as Record<string, string>;
  const devDeps = pkg.devDependencies as Record<string, string>;

  it("test:coverage uses the runtime's own coverage, with both false-reading rows excluded", () => {
    const coverage = scripts["test:coverage"];
    assert.ok(coverage, "package.json must declare a `test:coverage` script");
    assert.match(coverage, /--experimental-test-coverage/);
    assert.match(coverage, /--test-coverage-exclude=\S*\*\.test\.js/, "exclude the test files themselves");
    assert.match(coverage, /--test-coverage-exclude=\S*dist\/index\.js/, "exclude the esbuild bundle row");
    for (const dep of ["c8", "nyc"]) {
      assert.ok(!(dep in devDeps), `${dep} is not needed -- Node's built-in coverage is what test:coverage uses`);
    }
  });

  it("stays a diagnostic: not part of `npm test`, and not a threshold gate", () => {
    assert.ok(
      !scripts.test.includes("--experimental-test-coverage"),
      "coverage instrumentation slows every run; keep it out of the default test script",
    );
    assert.ok(
      !/--test-coverage-(lines|branches|functions)=/.test(scripts["test:coverage"]),
      "a threshold here would be measured against the two rows documented above -- see this describe's comment",
    );
  });
});

describe("README test-count claims", () => {
  // The README states its test count in three places and they had drifted into
  // disagreement: the tagline said 1100+ while two later sections still said
  // 700+, with the suite actually past 1900. A reader who spot-checks one line
  // and believes it has been misled by the other two, and the "here is what is
  // actually verifiable" section -- written to answer a reviewer who doubted
  // the project had tests at all -- was the most understated of the three.
  //
  // Nothing here can know the live suite size without running the suite, so
  // this asserts the weaker, cheap property that actually broke: every claim
  // states the SAME number. Raising the count then means raising it everywhere
  // at once, which is the discipline the drift defeated.
  const readme = readFileSync(resolve(repoRoot, "README.md"), "utf-8");

  it("states one test count, not three that disagree", () => {
    const claims = [...readme.matchAll(/(\d[\d,]*)\+ (?:unit )?tests\b/g)].map((m) => m[1].replace(/,/g, ""));
    assert.ok(
      claims.length >= 3,
      `expected a test-count claim in at least three README places, found ${claims.length} -- ` +
        "the doc was reworded, update this test",
    );
    assert.equal(new Set(claims).size, 1, `README test counts disagree: ${claims.join(", ")}`);
    // Floor check so the shared claim cannot quietly drop to a tiny number; 1500 is a conservative floor below the measured suite size (2300+ today).
    assert.ok(Number(claims[0]) >= 1500, `README test count ${claims[0]}+ is implausibly low (must be >= 1500)`);
  });
});

describe("release.sh MCP Registry calls", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  // mcp-publisher waits for the registry's answer with no limit of its own, so
  // release.sh runs each call to it -- every login and every publish attempt --
  // through mcp_bounded, its time limit. A call added or edited without it
  // would hang the release on a registry that never answers.
  it("runs every mcp-publisher login and publish through mcp_bounded", () => {
    const calls = releaseSh
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#") && /"\$MP" (login|publish)\b/.test(line));
    assert.ok(
      calls.filter((line) => line.includes('"$MP" login')).length >= 2,
      "release.sh: fewer than two mcp-publisher logins found -- has the call shape changed?",
    );
    assert.ok(
      calls.some((line) => line.includes('"$MP" publish')),
      "release.sh: no mcp-publisher publish found -- has the call shape changed?",
    );
    for (const line of calls) {
      assert.match(
        line,
        /mcp_bounded "\$MP" (login|publish)\b/,
        `release.sh runs mcp-publisher without its time limit: ${line.trim()}`,
      );
    }
  });

  // A first login the limit stopped is the registry not answering, not a bad
  // token: mcp_login_fail says so, where a bare fail would blame the token.
  it("fails a first login through mcp_login_fail", () => {
    assert.match(releaseSh, /^mcp_login_fail\(\) \{$/m);
    assert.match(releaseSh, /mcp_login_fail "mcp-publisher (OIDC )?login failed/);
    assert.doesNotMatch(releaseSh, /\bfail "mcp-publisher (OIDC )?login failed/);
    // The registry decides the namespace grant at login but refuses only at
    // publish, so a login failure that names a token scope blames something
    // that cannot cause it.
    assert.doesNotMatch(releaseSh, /mcp_login_fail "[^"]*read:org/);
  });

  // A proxy's refusal is matched right after the quoted URL, so a reason
  // phrase with a colon counts and a server's bytes echoed inside Go's quotes
  // do not; and a publish refused with a 403 gets its note, from a flag taken
  // before the publish log is removed.
  it("matches a proxy's refusal after the URL, and notes a 403 on publish", () => {
    assert.ok(releaseSh.includes('error sending request: [A-Z][a-z]+ "[^"]*": ('), "anchored proxy pattern");
    // Both publish-outcome flags are read from the log BEFORE it is removed.
    const removeAt = releaseSh.indexOf('rm -f "$MCP_PUBLISH_LOG"');
    for (const flag of ["MCP_REFUSED_NAMESPACE=true; fi", "MCP_UNAUTHORIZED=true; fi"]) {
      const at = releaseSh.indexOf(flag);
      assert.ok(at !== -1 && removeAt !== -1 && at < removeAt, `${flag} must be set before the publish log is removed`);
    }
    assert.ok(releaseSh.includes("A 403 on publish is the registry refusing the io.github.YawLabs namespace"));
  });

  // The first mcp_bounded call sets the limit up; a flag inherited from the
  // environment must not stand in for that.
  it("sets the time limit up itself, whatever the environment carries", () => {
    assert.match(releaseSh, /^MCP_TIMEOUT_READY=""$/m);
  });
});

describe("server.json against the MCP Registry's field limits", () => {
  // v0.18.0 of postgres-mcp hit this in production: the registry checks these
  // fields at publish, which runs AFTER npm publish, so a violation leaves the
  // version live on npm with no registry entry until a re-run. release.sh
  // checks the same fields before the version bump; this keeps `npm test`
  // honest about them too. Numbers from the 2025-12-11 schema server.json
  // declares; lengths are CODE POINTS, which is what JSON Schema maxLength
  // counts.
  const pkg = readJson("package.json");
  const server = readJson("server.json");
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  it("has a 1-100 code point description", () => {
    const length = typeof server.description === "string" ? [...server.description].length : -1;
    assert.ok(
      length >= 1 && length <= 100,
      `server.json description is ${length} code points; the registry allows 1-100`,
    );
  });

  it("has a 1-100 code point title when it declares one", () => {
    if (server.title === undefined) return;
    const length = typeof server.title === "string" ? [...server.title].length : -1;
    assert.ok(length >= 1 && length <= 100, `server.json title is ${length} code points; the registry allows 1-100`);
  });

  it("has a registry name in the namespace pattern, 3-200 code points", () => {
    const name = String(server.name);
    const length = [...name].length;
    assert.match(name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/, "name must be namespace/server");
    assert.ok(length >= 3 && length <= 200, `name is ${length} code points; the registry allows 3-200`);
    assert.equal(server.name, pkg.mcpName, "server.json name must equal package.json mcpName");
  });

  it("declares the npm package by its package.json name, over stdio", () => {
    const packages = server.packages as Array<{
      identifier?: string;
      registryType?: string;
      transport?: { type?: string };
    }>;
    assert.equal(packages[0]?.registryType, "npm");
    assert.equal(packages[0]?.identifier, pkg.name);
    assert.equal(packages[0]?.transport?.type, "stdio");
  });

  it("release.sh checks these limits before the version bump", () => {
    const guard = releaseSh.indexOf("REGISTRY_FIELD_ERRS=$(node -e");
    assert.ok(guard > 0, "release.sh: no MCP Registry field-limit guard found");
    const bumpAt = releaseSh.indexOf('npm version "$VERSION" --no-git-tag-version');
    assert.ok(bumpAt > 0, "release.sh: version bump not found");
    assert.ok(guard < bumpAt, "the field-limit guard must run before the version bump dirties the tree");
    assert.match(releaseSh, /dLen > 100/, "the guard must enforce the 100-code-point description cap");
    assert.match(releaseSh, /tLen > 100/, "the guard must enforce the 100-code-point title cap");
    assert.match(releaseSh, /registryType !== "npm"/, "the guard must check packages[0].registryType");
    assert.match(releaseSh, /server\.json violates the MCP Registry schema/, "the guard must fail the release");
  });
});
