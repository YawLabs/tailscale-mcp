import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// scripts/stage-release-asset.mjs. (update-manifests.mjs has its own file,
// src/update-manifests.test.ts, which holds all of its cases.) The compiled
// test lives in dist/, so the repo root is one level up.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type StageModule = {
  assetNameFor: (o: { binName: string; target: string }) => string;
  findBuiltBinary: (o: {
    root: string;
    binName: string;
    target: string;
    exists?: (p: string) => boolean;
  }) => string | null;
  KNOWN_TARGETS: string[];
  STAMP: string;
  validateTarget: (target: string, hostTarget: string) => string | null;
  staleEntries: (o: { entries: string[]; stampVersion: string | null; version: string }) => string[];
  versionFromOutput: (text: string) => string | null;
};

let stage: StageModule;

before(async () => {
  // A computed specifier keeps tsc from resolving the untyped .mjs; the script
  // guards its side effects behind an invoked-directly check.
  stage = (await import(pathToFileURL(join(repoRoot, "scripts", "stage-release-asset.mjs")).href)) as StageModule;
});

describe("stage-release-asset finds what the build script wrote", () => {
  it("names the asset after the target the manifests point at, with .exe only on Windows", () => {
    assert.equal(stage.assetNameFor({ binName: "tailscale-mcp", target: "linux-x64" }), "tailscale-mcp-linux-x64");
    assert.equal(
      stage.assetNameFor({ binName: "tailscale-mcp", target: "darwin-arm64" }),
      "tailscale-mcp-darwin-arm64",
    );
    assert.equal(stage.assetNameFor({ binName: "tailscale-mcp", target: "win32-x64" }), "tailscale-mcp-win32-x64.exe");
  });

  it("looks in bin/<target>/ -- the cross-build target, not the host -- and reports a missing build as null", () => {
    const built = join("/r", "bin", "linux-x64", "t");
    const found = stage.findBuiltBinary({ root: "/r", binName: "t", target: "linux-x64", exists: (p) => p === built });
    assert.equal(found, built);
    assert.equal(
      stage.findBuiltBinary({ root: "/r", binName: "t", target: "win32-x64", exists: (p) => p === built }),
      null,
    );
    assert.equal(
      stage.findBuiltBinary({ root: "/r", binName: "t", target: "win32-x64", exists: () => true }),
      join("/r", "bin", "win32-x64", "t.exe"),
    );
  });
});

describe("stage-release-asset refuses what it must not stage", () => {
  it("accepts the manifest targets and the host's own, and refuses anything that could leave dist-release/", () => {
    for (const target of stage.KNOWN_TARGETS) assert.equal(stage.validateTarget(target, "win32-arm64"), null, target);
    // A native build for a host outside the manifest list is still stageable.
    assert.equal(stage.validateTarget("linux-arm64", "linux-arm64"), null);
    for (const bad of ["linux-arm64", "../x", "..", "win32-x64/../..", "linux-x64/evil", ""]) {
      assert.match(String(stage.validateTarget(bad, "win32-arm64")), /unknown target/, bad);
    }
    // The host target itself must still be shaped <platform>-<arch>.
    assert.match(String(stage.validateTarget("../x", "../x")), /unknown target/);
  });

  it("clears dist-release/ staged for another or an unrecorded version, and keeps a same-version stage", () => {
    const entries = ["tailscale-mcp-win32-arm64.exe", "tailscale-mcp-win32-arm64.exe.sha256", stage.STAMP];
    // The stale Jun-11 shape: assets with no stamp at all.
    assert.deepEqual(stage.staleEntries({ entries: entries.slice(0, 2), stampVersion: null, version: "0.26.0" }), [
      "tailscale-mcp-win32-arm64.exe",
      "tailscale-mcp-win32-arm64.exe.sha256",
    ]);
    assert.deepEqual(stage.staleEntries({ entries, stampVersion: "0.25.1", version: "0.26.0" }), entries.slice(0, 2));
    // Staging a second target for the same version accumulates.
    assert.deepEqual(stage.staleEntries({ entries, stampVersion: "0.26.0", version: "0.26.0" }), []);
  });

  it("reads the version a native binary reports", () => {
    assert.equal(stage.versionFromOutput("0.25.1\n"), "0.25.1");
    assert.equal(stage.versionFromOutput("tailscale-mcp v0.25.1"), "0.25.1");
    assert.equal(stage.versionFromOutput("no version here"), null);
    assert.equal(stage.versionFromOutput("0.25.1-rc.1"), null);
  });
});
