/**
 * Offline checks for the full-pass fixes to release.sh and the live probe
 * harness (scripts/live-probe.mjs). Nothing here sends a request: every
 * harness call is a dry run or a refusal, behind a fetch stub that throws.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function loadHarness() {
  return import(pathToFileURL(resolve(repoRoot, "scripts", "live-probe.mjs")).href);
}

// Every temp dir a test makes without its own try/finally is recorded here
// and removed once the file's tests finish, so a run leaves nothing in tmpdir.
const tempDirs: string[] = [];
function trackedTempDir(prefix: string): string {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function probeEnv(extra: Record<string, string> = {}): Record<string, string> {
  const dir = trackedTempDir("yaw-fullpass-state-");
  return {
    TS_PROBE_FORBIDDEN_TAILNETS: "real.example.com,tailnet-real",
    LOCALAPPDATA: dir,
    XDG_STATE_HOME: dir,
    ...extra,
  };
}

async function withNoNetwork<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("an offline test attempted a network call");
  }) as unknown as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

describe("live-probe full-pass fixes", () => {
  it("parseArgs splits an option at the first '=' only", async () => {
    const { parseArgs } = await loadHarness();
    const args = parseArgs(["list", "--state-dir=C:/x=y/state", "--allow-real-reversible=P7=a"]);
    assert.equal(args.flags["state-dir"], "C:/x=y/state");
    assert.deepEqual(args.allowRealReversible, ["P7=a"]);
    assert.equal(parseArgs(["run", "--execute"]).flags.execute, true);
  });

  it("collectIds finds a webhook's endpointId; createdIds ignores nested foreign ids", async () => {
    const { collectIds, createdIds } = await loadHarness();
    assert.deepEqual(collectIds({ endpointId: "w1", endpointUrl: "https://x" }, []), ["w1"]);
    const response = { id: "app1", owner: { id: "user9" }, device: { deviceId: "d1" } };
    assert.deepEqual(collectIds(response, []).sort(), ["app1", "d1", "user9"]);
    assert.deepEqual(createdIds(response), ["app1"]);
    assert.deepEqual(createdIds({ endpointId: "w1" }), ["w1"]);
    // Invite creates return an array: one created id per element, and a
    // device invite's own deviceId is a reference, not something created.
    assert.deepEqual(
      createdIds([
        { id: "i1", deviceId: "d1" },
        { id: "i2", deviceId: "d1" },
      ]),
      ["i1", "i2"],
    );
    assert.deepEqual(createdIds({ searchPaths: [] }), []);
    assert.deepEqual(createdIds(null), []);
  });

  it("scrub-check looks for the P15 downscope client secret", async () => {
    const { main } = await loadHarness();
    const tmp = mkdtempSync(resolve(tmpdir(), "yaw-fullpass-scrub-"));
    try {
      const planted = "tskey-client-DOWNSCOPE-PLANTED-NOT-REAL";
      mkdirSync(join(tmp, "P15"), { recursive: true });
      writeFileSync(join(tmp, "P15", "01-leak.json"), JSON.stringify({ response: { body: { secret: planted } } }));
      const lines: string[] = [];
      const code = await main(["scrub-check"], {
        env: probeEnv({ TS_PROBE_FIXTURE_ROOT: tmp, TS_PROBE_DOWNSCOPE_CLIENT_SECRET: planted }),
        log: (l: string) => lines.push(l),
      });
      const output = lines.join("\n");
      assert.equal(code, 1, output);
      assert.match(output, /TS_PROBE_DOWNSCOPE_CLIENT_SECRET/);
      assert.ok(!output.includes(planted), "scrub-check printed the secret it found");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("provision --execute refuses an empty forbidden list before sending", async () => {
    const { main } = await loadHarness();
    await withNoNetwork(() =>
      assert.rejects(
        () =>
          main(["provision", "--execute"], {
            env: { LOCALAPPDATA: trackedTempDir("yaw-fullpass-st-") },
            log: () => {},
          }),
        /TS_PROBE_FORBIDDEN_TAILNETS is empty/,
      ),
    );
  });

  it("the dry-run interlock report names the pinned version TS_PROBE_PINNED_VERSION asks for", async () => {
    const { main } = await loadHarness();
    const lines: string[] = [];
    const code = await withNoNetwork(() =>
      main(["run", "--all"], {
        env: probeEnv({ TS_PROBE_PINNED_VERSION: "0.21.2" }),
        log: (l: string) => lines.push(l),
      }),
    );
    assert.equal(code, 0);
    const output = lines.join("\n");
    assert.match(output, /pinned build \(v0\.21\.2\):/);
    assert.ok(!output.includes("pinned v0.20.2 build"), "the label still hardcodes the default version");
  });

  it("cleanup --ack-manual closes manual-sweep entries without sending", async () => {
    const { main, readState } = await loadHarness();
    const stateDir = mkdtempSync(resolve(tmpdir(), "yaw-fullpass-ack-"));
    try {
      const statePath = join(stateDir, "probe-state.json");
      const manual = {
        kind: "undo",
        probeId: "P7-C4-webhook-patch",
        step: 2,
        done: false,
        needsManualSweep: true,
        undo: { id: null, method: "DELETE", path: "/webhooks/{id}", body: null },
      };
      const replayable = {
        kind: "undo",
        probeId: "P8-C5-key-put",
        step: 2,
        done: false,
        needsManualSweep: false,
        undo: { id: "k1", method: "DELETE", path: "/tailnet/{T}/keys/k1", body: null },
      };
      writeFileSync(statePath, JSON.stringify({ targets: {}, journal: [manual, replayable] }));
      const lines: string[] = [];
      const code = await withNoNetwork(() =>
        main(["cleanup", "--ack-manual", `--state-dir=${stateDir}`], {
          env: probeEnv({ TS_PROBE_TAILNET_ID: "probe-1" }),
          log: (l: string) => lines.push(l),
        }),
      );
      assert.equal(code, 0, lines.join("\n"));
      const state = readState(statePath);
      assert.equal(state.journal[0].done, true);
      assert.equal(typeof state.journal[0].manualSweepAckedAt, "string");
      // The replayable undo is untouched: acknowledging is for manual entries only.
      assert.equal(state.journal[1].done, false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("release.sh full-pass fixes", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  it("the step 4 commit gate counts a CHANGELOG.md-only change as something to commit", () => {
    assert.match(releaseSh, /git status --porcelain package\.json package-lock\.json server\.json CHANGELOG\.md/);
  });

  it("pre-flight checks for jq, which the server.json sync needs", () => {
    assert.match(releaseSh, /^command -v jq >\/dev\/null +\|\| fail /m);
  });

  it("no printf format string spans a line break", () => {
    assert.doesNotMatch(releaseSh, /printf '[^'\n]*\n[^']*'/);
  });

  it("the npm package name is read from package.json, not hardcoded", () => {
    assert.match(releaseSh, /^PKG_NAME=\$\(node -p "require\('\.\/package\.json'\)\.name"\)$/m);
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf-8")) as { name: string };
    assert.ok(!releaseSh.includes(`${pkg.name}@`), "release.sh still hardcodes <name>@<version>");
    assert.ok(!releaseSh.includes(pkg.name.replace("/", "%2F")), "release.sh still hardcodes the escaped name");
  });

  it("the CHANGELOG predecessor uses the same stable-only tag filter as compute_prev_tag", () => {
    assert.doesNotMatch(releaseSh, /git describe --tags/);
    assert.match(releaseSh, /changelog_prev_tag\(\) \{\n[^\n]*newest_stable_tag_except/);
    assert.match(releaseSh, /compute_prev_tag\(\) \{\n {2}stable_tags \|/);
  });

  it("a HEAD that is not main is refused in pre-flight, with an explicit override", () => {
    // Without this guard a release from a non-main checkout pushes stale main
    // while the tag, npm and the GitHub release all proceed.
    assert.match(releaseSh, /RELEASE_BRANCH=\$\(git rev-parse --abbrev-ref HEAD\)/);
    assert.match(releaseSh, /"\$RELEASE_BRANCH" != "main"/);
    assert.match(releaseSh, /TAILSCALE_MCP_RELEASE_ALLOW_NONMAIN:-/);
    // The guard runs before anything is written. In front of the push only, it
    // fired after the bump commit and the tag already existed on the wrong
    // branch, and the re-run from main then published with a stray tag.
    const at = (needle: string, from = 0) => {
      const index = releaseSh.indexOf(needle, from);
      assert.ok(index >= 0, `release.sh no longer contains: ${needle}`);
      return index;
    };
    // Workstation only: CI mode never commits, tags or pushes.
    const preflight = at(
      'if [ "$IS_CI" != "true" ]; then\n  assert_release_branch\n  assert_up_to_date_with_origin\nfi\n',
    );
    assert.ok(at("assert_release_branch() {") < preflight, "the guard is called before it is defined");
    for (const write of [
      'step 1 "Lint"',
      'npm version "$VERSION" --no-git-tag-version',
      'server.json > "$SERVER_TMP"',
      "\npromote_changelog\n",
      'git commit -m "v',
      'git tag -a "v',
    ]) {
      assert.ok(preflight < at(write), `the pre-flight branch guard runs after: ${write.trim()}`);
    }
    // Lint and the test suite run between pre-flight and step 4, so the branch
    // is read again there -- still ahead of the commit, the tag and the push.
    const recheck = at("\n  assert_release_branch\n", at('step 4 "Commit, tag, and push"'));
    assert.ok(recheck < at('git commit -m "v'), "the step 4 re-check runs after the commit");
    assert.ok(recheck < at('git tag -a "v'), "the step 4 re-check runs after the tag");
    assert.ok(recheck < at("git push origin main --follow-tags"), "the step 4 re-check runs after the push");
  });

  it("under the non-main override the push names the current branch and the tag", () => {
    // `git push origin main --follow-tags` from another branch pushed main
    // unchanged and skipped the tag (not reachable from main), while npm and
    // the GitHub release went ahead.
    const mainPush = /elif \[ "\$PUSH_BRANCH" = "main" \]; then\n {4}git push origin main --follow-tags\n/;
    assert.match(releaseSh, mainPush);
    assert.match(releaseSh, /git push origin "\$PUSH_BRANCH"/);
    assert.match(releaseSh, /git push origin "refs\/tags\/v\$\{VERSION\}"/);
  });

  it("a resume refuses a stray working-tree change and a tag that is not at HEAD", () => {
    // npm packs the working tree, so either one shipped code the tag does not hold.
    const start = releaseSh.indexOf("  RESUMING=true\n");
    assert.ok(start >= 0, "release.sh no longer sets RESUMING=true");
    const resume = releaseSh.slice(start, releaseSh.indexOf("\nelse\n", start));
    assert.match(resume, /git status --porcelain -- \. ':\(exclude\)package\.json'/);
    assert.match(resume, /\n {6}fail "Working directory not clean/);
    assert.match(releaseSh, /TAG_COMMIT=\$\(git rev-parse "v\$\{VERSION\}\^\{commit\}"\)/);
    assert.match(releaseSh, /if \[ "\$TAG_COMMIT" != "\$HEAD_COMMIT" \]; then\n {6}fail /);
  });

  it("the generated CHANGELOG entry reaches awk through ENVIRON, never awk -v", () => {
    // awk -v rewrites backslash escapes, so `C:\new` in a commit subject became
    // `C:` and a newline. The --self-test case below pins the behaviour.
    // changelog_section's `awk -v heading="$1"` carries only a version string.
    assert.doesNotMatch(releaseSh, /-v (?:body|repl)=/);
    assert.match(releaseSh, /CL_HEADING="\$2" CL_BODY="\$3" awk '/);
  });

  it("PKG_NAME is derived exactly once, and there is no dead pnpm wrapper", () => {
    assert.equal(releaseSh.match(/^PKG_NAME=/gm)?.length, 1);
    assert.doesNotMatch(releaseSh, /pnpm\(\)/);
  });

  it("release.sh --self-test passes", (t) => {
    // The helper expectations in the self-test block ran only when someone typed
    // the flag; running them here makes them gate a release (step 2 runs this
    // suite). Skipped when no working bash is on PATH -- on Windows that can be
    // the WSL launcher with no distribution, which fails the probe below.
    const probe = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8", timeout: 30_000 });
    if (probe.error || probe.status !== 0 || probe.stdout.trim() !== "ok") {
      t.skip("no working bash on PATH");
      return;
    }
    // 240 s: every subshell is a fork, which Cygwin/MSYS bash makes slow -- this
    // took ~55 s on a loaded Windows host -- and the suite allows 300 s a test.
    const r = spawnSync("bash", ["release.sh", "--self-test"], { cwd: repoRoot, encoding: "utf8", timeout: 240_000 });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    assert.equal(r.status, 0, out);
    assert.match(out, /self-test passed/);
  });

  it("mcp-publisher is pinned, downloaded with --fail, hash-checked and version-checked", () => {
    // It used to come from releases/latest with `curl -sL` (an HTTP error page
    // saved as the tarball), was checked only by running it, and was cached
    // forever at an unversioned path, so "latest" was whatever the first run got.
    assert.match(releaseSh, /^ {2}MCP_PUBLISHER_VERSION=\d+\.\d+\.\d+$/m);
    assert.doesNotMatch(releaseSh, /releases\/latest\/download/);
    assert.match(releaseSh, /curl -fsSL [^\n]*"\$MP_TMP\/mp\.tar\.gz"/);
    assert.match(releaseSh, /releases\/download\/v\$\{MCP_PUBLISHER_VERSION\}\//);
    assert.match(releaseSh, /mcp-publisher-v\$\{MCP_PUBLISHER_VERSION\}/);
    for (const target of [
      "darwin_amd64",
      "darwin_arm64",
      "linux_amd64",
      "linux_arm64",
      "windows_amd64",
      "windows_arm64",
    ]) {
      assert.match(releaseSh, new RegExp(`^ {4}${target}\\) +MP_SHA256=[0-9a-f]{64} ;;$`, "m"), target);
    }
    assert.match(releaseSh, /if \[ "\$MP_GOT_SHA" != "\$MP_SHA256" \]; then/);
    // A cached binary is version-checked too, not only a fresh download.
    assert.match(releaseSh, /\*"mcp-publisher \$\{MCP_PUBLISHER_VERSION\} "\*\) ;;/);
  });

  it("a cached mcp-publisher is reused only with a sidecar naming the pinned hash, at an os/arch path", () => {
    // The cache used to be trusted on its version banner alone, and its path
    // named no arch, so an amd64 build cached on an ARM64 host stayed in use.
    assert.match(
      releaseSh,
      /MP="\$HOME\/\.local\/bin\/mcp-publisher-v\$\{MCP_PUBLISHER_VERSION\}-\$\{OS\}_\$\{ARCH\}"/,
    );
    assert.match(releaseSh, /MP_SIDECAR="\$\{MP\}\.sha256"/);
    assert.match(releaseSh, /\[ "\$\(sed -n 's\/\^tarball=\/\/p' "\$MP_SIDECAR"\)" = "\$MP_SHA256" \]/);
    assert.match(releaseSh, /\[ "\$\(sed -n 's\/\^binary=\/\/p' "\$MP_SIDECAR"\)" = "\$\(mp_sha256 "\$MP"\)" \]/);
    assert.match(
      releaseSh,
      /printf 'tarball=%s\\nbinary=%s\\n' "\$MP_SHA256" "\$\(mp_sha256 "\$MP"\)" > "\$MP_SIDECAR"/,
    );
    // The sidecar is written only after the tarball hash check.
    assert.ok(
      releaseSh.indexOf('if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then') < releaseSh.indexOf('> "$MP_SIDECAR"'),
      "the sidecar is written before the hash check",
    );
    // Windows arch comes from the environment: x64 Git Bash on ARM64 says x86_64.
    assert.doesNotMatch(releaseSh, /^ {2}ARCH=\$\(uname -m/m);
    assert.match(releaseSh, /ARCH=\$\(mcp_publisher_arch "\$OS" "\$\(uname -m\)" "\$\{PROCESSOR_ARCHITEW6432:-\}"/);
  });

  it("the MCP Registry token must be a classic PAT, checked in pre-flight and again at step 7", () => {
    // v0.26.0: `gh auth token` gave a gho_ token, the registry answered 401
    // "This type of token is not accepted" -- after npm and the GitHub release.
    // The interactive device-flow login cannot publish an org namespace (403),
    // so a classic PAT in MCP_REGISTRY_TOKEN is the one supported route.
    const preflight = releaseSh.indexOf("if [ -f server.json ]; then\n  resolve_registry_auth\n");
    assert.ok(preflight >= 0, "pre-flight no longer resolves the registry credential");
    assert.ok(releaseSh.indexOf("resolve_registry_auth() {") < preflight, "called before it is defined");
    assert.ok(preflight < releaseSh.indexOf('step 1 "Lint"'), "resolved after step 1");
    assert.match(releaseSh, /if ! registry_token_accepted "\$MCP_REGISTRY_LOGIN_TOKEN"; then/);
    // The WHOLE value is matched, not just its prefix: a `ghp_*` glob passed a
    // bare "ghp_" and a CRLF-saved token's trailing CR, both refused at step 7.
    assert.match(releaseSh, /^ {2}\[\[ "\$1" =~ \^ghp_\[A-Za-z0-9\]\+\$ \]\]$/m);
    assert.doesNotMatch(releaseSh, /ghp_\*\) return 0/);
    // Re-resolved at step 7 (house rule: re-read at each step boundary).
    const step7 = releaseSh.indexOf('step 7 "Publish to MCP Registry"');
    assert.ok(releaseSh.indexOf("\n  resolve_registry_auth\n", step7) > step7, "step 7 does not re-resolve");
    // No gh-token fallback and no cached-login path: both yield a refused credential.
    assert.doesNotMatch(releaseSh, /=\$\(gh auth token/);
    assert.doesNotMatch(releaseSh, /MCP_REGISTRY_USE_CACHED_LOGIN/);
    assert.doesNotMatch(releaseSh, /MCP_REGISTRY_TOKEN:=/);
    assert.doesNotMatch(releaseSh, /^\s*MCP_REGISTRY_TOKEN=/m);
    // Every login, first and on retry, uses the checked token -- handed over in
    // MCP_GITHUB_TOKEN (mcp-publisher reads it when -token is empty), never on
    // the command line, where it would show in the process list.
    const logins = [...releaseSh.matchAll(/^[^\n]*"\$MP" login github[^\n]*/gm)].map((m) => m[0]);
    assert.equal(logins.length, 2);
    for (const login of logins) {
      assert.match(
        login,
        /^\s*MCP_GITHUB_TOKEN="\$MCP_REGISTRY_LOGIN_TOKEN" mcp_bounded "\$MP" login github >\/dev\/null \\$/,
      );
      assert.doesNotMatch(login, /-token/);
    }
  });

  it("a resume whose tag is already on origin at HEAD needs only origin/main to contain HEAD, and skips the push", () => {
    // origin/main moving past the release commit made the old check fail, and
    // pulling moved HEAD off the tag, so the resume could not run at all.
    const fn = releaseSh.slice(releaseSh.indexOf("assert_up_to_date_with_origin() {"));
    const body = fn.slice(0, fn.indexOf("\n}\n"));
    assert.match(
      body,
      /if release_tag_pushed_at_head; then\n {4}if ! git merge-base --is-ancestor HEAD origin\/main; then/,
    );
    assert.ok(
      body.indexOf("release_tag_pushed_at_head") < body.indexOf("git merge-base --is-ancestor origin/main HEAD"),
    );
    assert.match(releaseSh, /git ls-remote --tags origin "refs\/tags\/v\$\{VERSION\}"/);
    assert.match(
      releaseSh,
      /if \[ "\$PUSH_BRANCH" = "main" \] && release_tag_pushed_at_head && git merge-base --is-ancestor HEAD origin\/main; then\n {4}info "[^"]*nothing to push"/,
    );
  });

  it("server.json sync compares both version fields and writes through mktemp", () => {
    assert.match(releaseSh, /jq -r '"\\\(\.version\)\|\\\(\.packages\[0\]\.version\)"' server\.json/);
    assert.match(releaseSh, /if \[ "\$SERVER_VERSIONS" != "\$\{VERSION\}\|\$\{VERSION\}" \]; then/);
    assert.match(releaseSh, /SERVER_TMP=\$\(mktemp\)/);
    assert.doesNotMatch(releaseSh, /server\.tmp/);
  });

  it("HEAD must contain a freshly fetched origin/main in pre-flight and again before the bump commit", () => {
    assert.match(releaseSh, /git fetch --quiet origin main/);
    assert.match(releaseSh, /git merge-base --is-ancestor origin\/main HEAD/);
    const step4 = releaseSh.indexOf('step 4 "Commit, tag, and push"');
    const recheck = releaseSh.indexOf("\n  assert_up_to_date_with_origin\n", step4);
    assert.ok(recheck > step4 && recheck < releaseSh.indexOf('git commit -m "v', step4));
  });

  it("errtrace is on, step 6 reads only tags merged into HEAD, and the summary link comes from package.json", () => {
    assert.match(releaseSh, /^set -Eeuo pipefail$/m);
    assert.match(releaseSh, /PREV_TAG=\$\(git tag --merged HEAD --sort=-v:refname \| compute_prev_tag/);
    assert.doesNotMatch(releaseSh, /github\.com\/YawLabs\/tailscale-mcp/);
    assert.match(releaseSh, /REPO_URL=\$\(node -p "const r=require\('\.\/package\.json'\)\.repository/);
  });

  it("the npx smoke test keeps the last attempt's stderr and does not sleep after the final attempt", () => {
    assert.doesNotMatch(releaseSh, /--version 2>\/dev\/null\)/);
    assert.match(releaseSh, /--version 2>"\$SMOKE_ERR"\)/);
    assert.match(releaseSh, /cat "\$SMOKE_ERR" >&2/);
    assert.match(releaseSh, /\|\| \{ rm -rf "\$SMOKE_DIR"; fail "Smoke test failed/);
  });
});
