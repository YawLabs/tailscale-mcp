import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// scripts/update-manifests.mjs writes package.json's description into a Ruby
// double-quoted string in the Homebrew formula. These tests pin the escaping
// that keeps that value a plain string (CodeQL js/incomplete-sanitization).
// The compiled test lives in dist/, so the repo root is one level up.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = join(repoRoot, "scripts", "update-manifests.mjs");

type Asset = { url: string; sha256: string };
type FormulaInput = {
  className: string;
  cmd: string;
  description: unknown;
  homepage: string;
  version: string;
  license: string | null;
  assets: { macArm64: Asset; macX64: Asset; linuxX64: Asset };
};
type ScriptModule = {
  rubyString: (value: unknown) => string;
  formulaDesc: (description: unknown) => string;
  renderFormula: (input: FormulaInput) => string;
  main: (opts: {
    argv: string[];
    fetchHashes: (ctx: { tag: string; repoSlug: string; cmd: string }) => Record<string, string>;
    git?: (dir: string, ...args: string[]) => void;
  }) => { scoopPath: string; formulaPath: string };
};

let mod: ScriptModule;

before(async () => {
  // A computed specifier keeps tsc from resolving the untyped .mjs, and
  // importing it must not run the release side effects (gh release download).
  mod = (await import(pathToFileURL(scriptPath).href)) as ScriptModule;
});

// Read the body of a Ruby double-quoted literal the way Ruby does, failing on
// anything that would end the string early or interpolate code.
function parseRubyDq(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\") {
      const next = body[++i];
      if (next === undefined) throw new Error("dangling backslash escapes the closing quote");
      out += next === "n" ? "\n" : next === "r" ? "\r" : next;
    } else if (c === '"') {
      throw new Error(`unescaped quote at ${i} ends the string early`);
    } else if (c === "#" && /[{@$]/.test(body[i + 1] ?? "")) {
      throw new Error(`unescaped interpolation at ${i}`);
    } else if (c === "\n" || c === "\r") {
      throw new Error(`raw line break at ${i}`);
    } else {
      out += c;
    }
  }
  return out;
}

const HOSTILE = 'evil \\" "quoted" #{system("rm -rf ~")} #@ivar #$global C# fine\nsecond line\r\n';

function formulaInput(description: unknown): FormulaInput {
  const asset = (name: string): Asset => ({ url: `https://example.test/${name}`, sha256: "a".repeat(64) });
  return {
    className: "TailscaleMcp",
    cmd: "tailscale-mcp",
    description,
    homepage: "https://yaw.sh/mcp-servers/tailscale-mcp/",
    version: "0.21.1",
    license: "MIT",
    assets: { macArm64: asset("mac-arm64"), macX64: asset("mac-x64"), linuxX64: asset("linux-x64") },
  };
}

describe("update-manifests rubyString", () => {
  const cases = [
    "Tailscale MCP server: admin-API tools for devices, ACLs, DNS, auth keys, users, and audit logs, plus a CLI to validate and deploy ACLs.",
    'He said "hi"',
    "trailing backslash \\",
    'backslash then quote \\"',
    "C:\\path\\to\\thing",
    '#{system("rm -rf ~")}',
    "#@ivar and #$global",
    "line one\nline two\r\n",
    "C# support, issue #12",
    "",
  ];

  for (const input of cases) {
    it(`round-trips ${JSON.stringify(input)}`, () => {
      assert.equal(parseRubyDq(mod.rubyString(input)), input);
    });
  }

  it("escapes the backslash before the quote", () => {
    // The old `.replace(/"/g, '\\"')` turned `\"` into `\\"`, which Ruby reads
    // as an escaped backslash followed by a closing quote.
    assert.equal(mod.rubyString('a\\"b'), 'a\\\\\\"b');
  });

  it("escapes # only where it starts interpolation", () => {
    // brew style flags `\#` that is not followed by {, @ or $ as redundant.
    assert.equal(mod.rubyString("C# support, issue #12"), "C# support, issue #12");
    assert.equal(mod.rubyString("#{x} #@y #$z"), "\\#{x} \\#@y \\#$z");
  });

  it("treats null and undefined as empty", () => {
    assert.equal(mod.rubyString(undefined), "");
    assert.equal(mod.rubyString(null), "");
  });
});

describe("update-manifests renderFormula", () => {
  it("passes the description through rubyString", () => {
    const formula = mod.renderFormula(formulaInput(HOSTILE));
    const descLines = formula.split("\n").filter((l) => l.startsWith("  desc "));
    assert.equal(descLines.length, 1, "the description must stay on one line");
    const m = /^ {2}desc "(.*)"$/.exec(descLines[0]);
    assert.ok(m, `unexpected desc line: ${descLines[0]}`);
    assert.equal(m[1], mod.rubyString(HOSTILE));
    assert.equal(parseRubyDq(m[1]), HOSTILE);
  });

  it("renders a proprietary license as :cannot_represent", () => {
    const formula = mod.renderFormula({ ...formulaInput("x"), license: null });
    assert.match(formula, /^ {2}license :cannot_represent$/m);
  });

  it("rejects a class name that is not a Ruby constant", () => {
    assert.throws(() => mod.renderFormula({ ...formulaInput("x"), className: "Foo; system('x')" }), /class name/);
  });
});

describe("update-manifests main", () => {
  it("writes the manifests for the real package.json with the network call stubbed", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")) as {
      description: string;
      version: string;
    };
    const out = mkdtempSync(join(tmpdir(), "tailscale-mcp-manifests-"));
    const log = console.log;
    console.log = () => {};
    try {
      const seen: string[] = [];
      const { scoopPath, formulaPath } = mod.main({
        argv: [
          "node",
          scriptPath,
          "--version",
          pkg.version,
          "--scoop-dir",
          join(out, "scoop"),
          "--homebrew-dir",
          join(out, "brew"),
        ],
        fetchHashes: ({ tag, repoSlug, cmd }) => {
          seen.push(`${repoSlug} ${tag}`);
          const hashes: Record<string, string> = {};
          for (const suffix of ["win32-x64.exe", "win32-arm64.exe", "darwin-arm64", "darwin-x64", "linux-x64"]) {
            hashes[`${cmd}-${suffix}`] = suffix.replace(/[^0-9a-f]/g, "0").padEnd(64, "f");
          }
          return hashes;
        },
      });
      assert.deepEqual(seen, [`YawLabs/tailscale-mcp v${pkg.version}`]);
      const formula = readFileSync(formulaPath, "utf-8");
      assert.match(formula, /^class TailscaleMcp < Formula$/m);
      assert.ok(formula.includes(`  desc "${mod.rubyString(mod.formulaDesc(pkg.description))}"\n`));
      assert.ok(formula.includes(`  version "${pkg.version}"\n`));
      assert.ok(formula.includes('  license "MIT"\n'));
      const scoop = JSON.parse(readFileSync(scoopPath, "utf-8")) as { description: string; version: string };
      assert.equal(scoop.description, pkg.description);
      assert.equal(scoop.version, pkg.version);
    } finally {
      console.log = log;
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("still pushes an unchanged manifest, so a commit whose push failed is not left local", (t) => {
    // A first --push run whose commit landed and whose push failed leaves the
    // rewritten file identical to HEAD. The re-run used to return before the
    // push and still print "pushed". Real throwaway repos, because the
    // unchanged check reads `git status` directly rather than through the seam.
    if (spawnSync("git", ["--version"]).status !== 0) {
      t.skip("git is not on PATH");
      return;
    }
    const out = mkdtempSync(join(tmpdir(), "tailscale-mcp-repush-"));
    const log = console.log;
    console.log = () => {};
    try {
      const scoop = join(out, "scoop");
      const brew = join(out, "brew");
      const argv = ["node", "x", "--version", "1.2.3", "--scoop-dir", scoop, "--homebrew-dir", brew, "--push"];
      const fetchHashes = ({ cmd }: { cmd: string }) => {
        const hashes: Record<string, string> = {};
        for (const suffix of ["win32-x64.exe", "win32-arm64.exe", "darwin-arm64", "darwin-x64", "linux-x64"]) {
          hashes[`${cmd}-${suffix}`] = "e".repeat(64);
        }
        return hashes;
      };
      // Throwaway fixture repos: identity and signing are pinned per command so
      // the user's global git config cannot make the fixture commit fail.
      const config = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false"];
      const fixtureGit = (dir: string, ...args: string[]) =>
        execFileSync("git", ["-C", dir, ...config, ...args], { stdio: "ignore" });
      for (const dir of [scoop, brew]) {
        mkdirSync(dir, { recursive: true });
        fixtureGit(dir, "init", "-q");
      }
      // Run 1 writes both manifests; then commit them for real, as a run whose
      // push failed would have left them.
      mod.main({ argv, fetchHashes, git: () => {} });
      fixtureGit(scoop, "add", "-A");
      fixtureGit(scoop, "commit", "-q", "-m", "run 1");
      fixtureGit(brew, "add", "-A");
      fixtureGit(brew, "commit", "-q", "-m", "run 1");
      // Run 2 rewrites identical bytes: no add or commit, but each repo is pushed.
      const calls: string[] = [];
      const record = (dir: string, ...args: string[]) => {
        calls.push(`${dir === scoop ? "scoop" : "brew"} ${args[0]}`);
      };
      mod.main({ argv, fetchHashes, git: record });
      assert.deepEqual(calls, ["scoop pull", "brew pull", "scoop push", "brew push"]);
    } finally {
      console.log = log;
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("update-manifests Homebrew desc", () => {
  it("fits brew audit: at most 80 characters, no trailing full stop", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")) as { description: string };
    const desc = mod.formulaDesc(pkg.description);
    assert.ok(desc.length > 0 && desc.length <= 80, `desc is ${desc.length} chars: ${desc}`);
    assert.ok(!desc.endsWith("."), desc);
  });

  it("keeps a short description whole and cuts a long one at a word", () => {
    assert.equal(mod.formulaDesc("Short summary."), "Short summary");
    const long = `${"word ".repeat(30)}end.`;
    const cut = mod.formulaDesc(long);
    assert.ok(cut.length <= 80);
    assert.ok(cut.endsWith("word"), cut);
  });
});

describe("update-manifests --push and the manifest checkouts", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of ["YAW_SCOOP_DIR", "YAW_HOMEBREW_DIR", "HOME", "USERPROFILE"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  function stubHashes({ cmd }: { cmd: string }): Record<string, string> {
    const hashes: Record<string, string> = {};
    for (const suffix of ["win32-x64.exe", "win32-arm64.exe", "darwin-arm64", "darwin-x64", "linux-x64"]) {
      hashes[`${cmd}-${suffix}`] = "f".repeat(64);
    }
    return hashes;
  }

  it("pulls each checkout BEFORE rewriting its tracked manifest", () => {
    const out = mkdtempSync(join(tmpdir(), "tailscale-mcp-push-"));
    const log = console.log;
    console.log = () => {};
    try {
      const calls: string[] = [];
      const { scoopPath, formulaPath } = mod.main({
        argv: ["node", "x", "--scoop-dir", join(out, "scoop"), "--homebrew-dir", join(out, "brew"), "--push"],
        fetchHashes: stubHashes,
        git: (dir, ...args) => {
          // Record whether the repo's manifest already existed when git ran: a
          // pull --rebase over a rewritten tracked file is what git refuses.
          const repo = dir.endsWith("scoop") ? "scoop" : "brew";
          const file =
            repo === "scoop"
              ? join(out, "scoop", "bucket", "tailscale-mcp.json")
              : join(out, "brew", "Formula", "tailscale-mcp.rb");
          calls.push(`${repo} ${args[0]} ${existsSync(file) ? "written" : "absent"}`);
        },
      });
      assert.ok(existsSync(scoopPath) && existsSync(formulaPath));
      assert.deepEqual(calls, [
        "scoop pull absent",
        "brew pull absent",
        "scoop add written",
        "scoop commit written",
        "scoop push written",
        "brew add written",
        "brew commit written",
        "brew push written",
      ]);
    } finally {
      console.log = log;
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("treats an empty YAW_SCOOP_DIR / YAW_HOMEBREW_DIR as unset instead of writing into the cwd", () => {
    const home = mkdtempSync(join(tmpdir(), "tailscale-mcp-home-"));
    const log = console.log;
    console.log = () => {};
    try {
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      process.env.YAW_SCOOP_DIR = "";
      process.env.YAW_HOMEBREW_DIR = "";
      const { scoopPath, formulaPath } = mod.main({ argv: ["node", "x"], fetchHashes: stubHashes });
      assert.ok(scoopPath.startsWith(join(home, "yaw", "scoop-yaw")), scoopPath);
      assert.ok(formulaPath.startsWith(join(home, "yaw", "homebrew-yaw")), formulaPath);
    } finally {
      console.log = log;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
