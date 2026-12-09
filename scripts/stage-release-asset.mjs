#!/usr/bin/env node
// Stage a built standalone binary as a named release asset + sha256 sidecar.
//
// build-binary-oam.mjs emits bin/<target>/<cmd>[.exe], where <target> is
// TAILSCALE_MCP_BINARY_TARGET (default: the host). This renames that binary to
// the public asset name the Scoop/Homebrew manifests point at
// (<cmd>-<platform>-<arch>[.exe]) and writes a `<asset>.sha256` sidecar in
// sha256sum format (`<hex>  <asset>`) that Scoop's autoupdate `hash.url` reads.
//
// Pure stdlib; writes only to dist-release/. Run after the build script, with
// the same TAILSCALE_MCP_BINARY_TARGET for a cross-build:
//   node scripts/stage-release-asset.mjs
//
// dist-release/ is uploaded wholesale (`gh release upload v<version>
// dist-release/*`), so it must hold only this version's assets. A
// `.staged-version` stamp (a dotfile, so the upload glob skips it) records
// which version the staged files belong to; staging into a dist-release/ whose
// stamp is missing or names another version clears it first, so an old asset
// of another target cannot ride along with a new release. Staging several
// targets for the SAME version accumulates, as the per-target workflow needs.
// A native build is also run with --version and refused unless it reports
// package.json's version (a cross-built binary cannot run here).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./lib/floor-version.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The targets the Scoop/Homebrew manifests ship -- the cross-build targets
 * build-binary-oam.mjs knows an oam carrier for. A native build for another
 * host target is staged too; nothing else is accepted.
 */
export const KNOWN_TARGETS = ["win32-x64", "win32-arm64", "darwin-arm64", "darwin-x64", "linux-x64"];

/** The stamp file recording which version dist-release/ holds. */
export const STAMP = ".staged-version";

/**
 * null when `target` may be staged, else the reason it may not. The target
 * becomes a path segment under bin/ and dist-release/, so only a known target
 * (or the host's own, shaped <platform>-<arch>) passes -- a `..` or a slash
 * must never reach a path join.
 */
export function validateTarget(target, hostTarget) {
  if (KNOWN_TARGETS.includes(target)) return null;
  if (target === hostTarget && /^[a-z0-9]+-[a-z0-9]+$/.test(target)) return null;
  return `unknown target '${target}'. Known targets: ${KNOWN_TARGETS.join(", ")} (or this host's ${hostTarget}).`;
}

/**
 * The dist-release/ entries to delete before staging `version`: every one but
 * the stamp when the stamp is missing or names another version (they belong to
 * an earlier release), none when it names this version.
 */
export function staleEntries({ entries, stampVersion, version }) {
  if (stampVersion === version) return [];
  return entries.filter((name) => name !== STAMP);
}

/** X.Y.Z from a binary's --version output ("0.25.1", "tailscale-mcp v0.25.1"), else null. */
export function versionFromOutput(text) {
  const m = /(?:^|\s)v?(\d+\.\d+\.\d+)(?:\s|$)/.exec(String(text).trim());
  return m ? m[1] : null;
}

/** Public asset name for the binary built for `target` (bin/<target>/). */
export function assetNameFor({ binName, target }) {
  const ext = target.startsWith("win32-") ? ".exe" : "";
  return `${binName}-${target}${ext}`;
}

/** The path of the binary build-binary-oam.mjs wrote for `target`, or null when absent. */
export function findBuiltBinary({ root, binName, target, exists = existsSync }) {
  const ext = target.startsWith("win32-") ? ".exe" : "";
  const path = join(root, "bin", target, `${binName}${ext}`);
  return exists(path) ? path : null;
}

function main() {
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8"));
  // Binary name = first `bin` command -- keeps this generic across servers.
  const binName = Object.keys(pkg.bin ?? {})[0] ?? pkg.name.split("/").pop();
  const hostTarget = `${process.platform}-${process.arch}`;
  // An empty value counts as unset, as it does in build-binary-oam.mjs.
  const target = (process.env.TAILSCALE_MCP_BINARY_TARGET || hostTarget).toLowerCase();
  const badTarget = validateTarget(target, hostTarget);
  if (badTarget) {
    console.error(`stage-release-asset: ${badTarget}`);
    process.exit(1);
  }
  const built = findBuiltBinary({ root: repoRoot, binName, target });
  if (!built) {
    console.error(
      `stage-release-asset: no built binary for ${target}. Looked in bin/${target}/.\n` +
        "Run scripts/build-binary-oam.mjs first (same TAILSCALE_MCP_BINARY_TARGET).",
    );
    process.exit(1);
  }
  const assetName = assetNameFor({ binName, target });

  // A native binary can be run: it must report the version being released, or
  // a bin/<target>/ left over from an older build is staged under the new one.
  if (target === hostTarget) {
    let out = "";
    try {
      out = execFileSync(built, ["--version"], { encoding: "utf-8", timeout: 60_000 });
    } catch (err) {
      console.error(`stage-release-asset: ${built} --version failed: ${err.message}`);
      process.exit(1);
    }
    const reported = versionFromOutput(out);
    if (reported !== pkg.version) {
      console.error(
        `stage-release-asset: ${built} reports ${reported ?? JSON.stringify(out.trim())}, but package.json is ${pkg.version}.\n` +
          "Rebuild it (scripts/build-binary-oam.mjs) before staging.",
      );
      process.exit(1);
    }
  } else {
    console.warn(`stage-release-asset: ${target} is a cross-build -- its --version cannot be checked on this host.`);
  }

  const outDir = join(repoRoot, "dist-release");
  const outAsset = join(outDir, assetName);
  const outSha = `${outAsset}.sha256`;

  mkdirSync(outDir, { recursive: true });
  const stampPath = join(outDir, STAMP);
  const stampVersion = existsSync(stampPath) ? readFileSync(stampPath, "utf-8").trim() : null;
  for (const name of staleEntries({ entries: readdirSync(outDir), stampVersion, version: pkg.version })) {
    console.warn(
      `stage-release-asset: removing dist-release/${name} (staged for ${stampVersion ?? "an unrecorded version"})`,
    );
    rmSync(join(outDir, name), { recursive: true, force: true });
  }
  writeFileSync(stampPath, `${pkg.version}\n`);
  rmSync(outAsset, { force: true });
  copyFileSync(built, outAsset);
  // Preserve the executable bit on Unix (copyFileSync drops it) so the staged
  // asset is runnable for a smoke test and after download.
  if (process.platform !== "win32") chmodSync(outAsset, 0o755);

  const hex = createHash("sha256").update(readFileSync(outAsset)).digest("hex");
  // sha256sum format so `sha256sum -c` and Scoop's hash.url sidecar both parse it.
  writeFileSync(outSha, `${hex}  ${assetName}\n`);

  console.log(`binary: ${built}`);
  console.log(`asset:  ${outAsset}`);
  console.log(`sha256: ${hex}`);
  // Surfaced as a step output when run under GitHub Actions (GITHUB_OUTPUT).
  if (process.env.GITHUB_OUTPUT) {
    writeFileSync(process.env.GITHUB_OUTPUT, `asset=${assetName}\nsha256=${hex}\n`, { flag: "a" });
  }
}

// Run only when executed directly, so a test can import the helpers above.
// isMainModule (scripts/lib/floor-version.mjs, the one shared copy) compares
// real paths: through a junction or symlink, argv[1] and import.meta.url name
// the same file by different paths.
if (isMainModule(process.argv[1], import.meta.url)) main();
