#!/bin/bash
# =============================================================================
# Release Script — Build, tag, publish to npm, create GitHub release
# =============================================================================
# Usage:
#   ./release.sh <new-version>    — full release from local machine
#   ./release.sh                  — CI mode (derives version from git tag)
#                                   dormant: no workflow in this repo calls it
#   ./release.sh --self-test      — run the pure-helper self-tests and exit
#
# If interrupted, re-run with the same version — each step is idempotent.
#
# Prerequisites:
#   - Node.js 22+ and npm installed
#   - npm automation token in ~/.npmrc (npmjs.com > Access Tokens > Generate >
#     Automation), or NODE_AUTH_TOKEN set. Verify with `npm whoami`.
#     Do NOT authenticate with `npm login --auth-type=web` -- it OVERWRITES the
#     automation token with a 2FA-bound web session and breaks scripted publishes.
#   - gh CLI authenticated (or GITHUB_TOKEN set)
#   - jq (the server.json version sync in step 3)
# =============================================================================

# -E (errtrace): without it the ERR trap is NOT inherited by shell functions,
# so a failure inside one (promote_changelog, npm_version_live's callers,
# mcp_bounded...) exited via set -e with no "failed at line" message at all.
# Commands guarded by if / || / && do not fire it, with or without -E. The
# BASH_SUBSHELL guard prints the message once, from the top-level shell: a
# failing $(...) or ( ... ) would otherwise report in the subshell and again
# in the parent.
set -Eeuo pipefail
trap '__rc=$?; if [ "$BASH_SUBSHELL" -eq 0 ]; then echo -e "\n\033[0;31m  ✗ Release failed at line $LINENO (exit code $__rc)\033[0m"; fi' ERR

# ---- Helpers ----
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

step() { echo -e "\n${CYAN}=== [$1/$TOTAL_STEPS] $2 ===${NC}"; }
info() { echo -e "${GREEN}  ✓ $1${NC}"; }
warn() { echo -e "${YELLOW}  ! $1${NC}"; }
fail() { echo -e "${RED}  ✗ $1${NC}"; exit 1; }

# --- CHANGELOG promotion (ported from ctxlint) ---------------------------
# These scripts never promoted the [Unreleased] heading, so documented work
# accumulated there and shipped versions went out undocumented -- the cause of
# seven backfilled entries across this fleet on 2026-08-23. The promotion then
# skipped any release with nothing under [Unreleased], and step 6 took the
# GitHub release notes from commit subjects regardless, so ten versions shipped
# on 2026-09-13 with no changelog entry and subject-list release notes.
#
# Every release now gets a `## [<version>]` entry, and step 6 sources the
# release notes from it:
#   * [Unreleased] has content -> it becomes the version section, and a fresh,
#     empty [Unreleased] heading is left above it for the next change.
#   * [Unreleased] is empty or absent -> a version section is generated from
#     the commit subjects since the previous tag. Raw subjects are less than a
#     hand-written entry, but a version with no entry at all reads as a mistake.
#   * The Keep-a-Changelog link references at the bottom, when the file has
#     them, are moved along: [Unreleased] compares from the new tag, and the
#     version gets its own compare link.

changelog_section() {
  [ -f CHANGELOG.md ] || return 0
  awk -v heading="$1" '
    index($0, "## [" heading "]") == 1 { capture=1; next }
    capture && /^## \[/ { exit }
    capture { print }
  ' CHANGELOG.md
}

# True when a section body carries any non-whitespace content.
changelog_nonempty() { [ -n "$(echo "$1" | tr -d '[:space:]')" ]; }

# Reuse whatever separator this file already puts between version and date.
# The fleet mixes an em-dash and "--"; promoting with a hardcoded one would
# introduce a third style into whichever repos do not use it.
changelog_dash() {
  local d
  d=$(sed -nE 's/^## \[[0-9][^]]*\][[:space:]]+([^[:space:]]+)[[:space:]]+[0-9]{4}-[0-9]{2}-[0-9]{2}.*/\1/p' CHANGELOG.md 2>/dev/null | head -1)
  if [ -n "$d" ]; then printf '%s' "$d"; else printf '%s' '--'; fi
}

# The tag this release is compared against: the newest STABLE vX.Y.Z tag
# reachable from HEAD other than this release's own (a re-run after tagging
# must not compare the version with itself). Same tag set as step 6's
# PREV_TAG (`git tag --merged HEAD`, stable tags only via stable_tags), so the
# CHANGELOG range and compare link never start from an rc tag or a tag off
# HEAD's history while the release-notes fallback skips it. Empty on a first
# release.
# One helper, tested by --self-test: three expectations at the self-test block
# pin its behavior, so the definition cannot drift between the two callers.
# src/fullpass-release.test.ts runs --self-test on every `npm test`, so the
# expectations gate a release (step 2) rather than waiting on a manual run.
changelog_prev_tag() {
  git tag --merged HEAD --sort=-v:refname 2>/dev/null | newest_stable_tag_except "$VERSION" || true
}

# The body of a generated entry: one bullet per commit subject since the
# previous tag, newest first, with version-bump commits dropped.
changelog_generated_body() {
  local prev=$1 range subjects
  if [ -n "$prev" ]; then range="${prev}..HEAD"; else range="HEAD"; fi
  subjects=$(git log --no-merges --format='%s' "$range" 2>/dev/null \
    | grep -vE '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed 's/^/- /' || true)
  [ -n "$subjects" ] || subjects="- Maintenance release; no changes since ${prev:-the previous release}."
  printf '### Changed\n%s\n' "$subjects"
}

# Print the changelog file $1 with a generated entry (heading $2, body $3)
# inserted below an empty [Unreleased] heading, else above the first version
# heading, else at the end of the file. The heading and body reach awk through
# the environment, not `awk -v`: -v processes escape sequences, so a commit
# subject carrying a backslash (a Windows path, a regex) was rewritten --
# `C:\new\temp` came out as `C:`, a newline, then `ew<TAB>emp`. ENVIRON is
# taken verbatim. Pinned by --self-test.
changelog_insert_entry() {
  CL_HEADING="$2" CL_BODY="$3" awk '
    BEGIN { heading = ENVIRON["CL_HEADING"]; body = ENVIRON["CL_BODY"] }
    !done && index($0, "## [Unreleased]") == 1 { print; print ""; print heading; print ""; print body; done=1; next }
    !done && /^## \[/ { print heading; print ""; print body; print ""; done=1 }
    { print }
    END { if (!done) { print ""; print heading; print ""; print body } }
  ' "$1"
}

# Keep-a-Changelog link references, when the file uses them: [Unreleased]
# compares from the new tag, and the version gets its own compare link (or a
# tag link on a first release). A version link that already exists is kept.
changelog_update_links() {
  local prev=$1 tmp
  grep -qE '^\[Unreleased\]: .*/compare/.*\.\.\.HEAD' CHANGELOG.md || return 0
  tmp=$(mktemp)
  awk -v ver="$VERSION" -v prev="$prev" -v have_link="$(grep -c "^\[${VERSION}\]: " CHANGELOG.md || true)" '
    !done && /^\[Unreleased\]: .*\/compare\/.*\.\.\.HEAD/ {
      url=$0; sub(/^\[Unreleased\]: /, "", url); sub(/\/compare\/.*$/, "", url)
      print "[Unreleased]: " url "/compare/v" ver "...HEAD"
      if (have_link == 0) {
        if (prev != "") print "[" ver "]: " url "/compare/" prev "...v" ver
        else print "[" ver "]: " url "/releases/tag/v" ver
      }
      done=1; next
    }
    { print }
  ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md link update failed"; }
  mv "$tmp" CHANGELOG.md
}

# Make sure `## [<version>] <dash> <today>` exists: promote [Unreleased] when it
# has content, otherwise generate the section from the commit subjects.
promote_changelog() {
  [ -f CHANGELOG.md ] || return 0
  local prev
  prev=$(changelog_prev_tag)
  if changelog_nonempty "$(changelog_section "$VERSION")"; then
    info "CHANGELOG.md already has an entry for v${VERSION}"
    changelog_update_links "$prev"
    return 0
  fi
  local today tmp dash heading body
  today=$(date +%F)
  dash=$(changelog_dash)
  heading="## [${VERSION}] ${dash} ${today}"
  tmp=$(mktemp)
  if changelog_nonempty "$(changelog_section "Unreleased")"; then
    # Rewrite only the FIRST [Unreleased] heading: a stray later mention (a link
    # reference, a quoted example) must not become a second, bogus heading.
    # The heading goes through ENVIRON, as in changelog_insert_entry, so that
    # neither helper hands awk -v a value it would rewrite.
    CL_HEADING="$heading" awk '
      BEGIN { repl = ENVIRON["CL_HEADING"] }
      !promoted && index($0, "## [Unreleased]") == 1 { print "## [Unreleased]"; print ""; print repl; promoted=1; next }
      { print }
    ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md promotion failed"; }
    info "CHANGELOG.md: promoted [Unreleased] -> [${VERSION}] ${dash} ${today}"
  else
    body=$(changelog_generated_body "$prev")
    warn "CHANGELOG.md has no [Unreleased] content -- writing [${VERSION}] from the commit subjects since ${prev:-the first commit}; edit it if they undersell the release"
    changelog_insert_entry CHANGELOG.md "$heading" "$body" > "$tmp" \
      || { rm -f "$tmp"; fail "CHANGELOG.md entry generation failed"; }
    info "CHANGELOG.md: added [${VERSION}] ${dash} ${today} from commit subjects"
  fi
  mv "$tmp" CHANGELOG.md
  changelog_update_links "$prev"
}

# Backstop for the promotion above: every release has an entry now, so a
# missing one means promote_changelog did not run or did not land, and the
# release notes in step 6 would silently fall back to commit subjects.
assert_changelog_promoted() {
  [ -f CHANGELOG.md ] || return 0
  changelog_nonempty "$(changelog_section "$VERSION")" && return 0
  fail "CHANGELOG.md has no '## [${VERSION}]' entry -- promote_changelog did not run or did not land."
}

# Release notes for step 6: the version's changelog section, trimmed of the
# blank lines around it; commit subjects only when there is no changelog.
release_notes() {
  local notes
  notes=$(changelog_section "$VERSION" | sed -e '/./,$!d' | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}')
  if changelog_nonempty "$notes"; then
    printf '%s\n' "$notes"
  elif [ -n "${1:-}" ] && [ "$1" != "v${VERSION}" ]; then
    git log --oneline "${1}..v${VERSION}" --no-decorate | sed 's/^[a-f0-9]* /- /'
  else
    printf 'Initial release\n'
  fi
}

# SKIP_LINT=1 escape hatch -- wraps `npm` so lint-related runs are no-ops.
# (npm only: this repo is npm-only and the script never calls pnpm.)
#
# THIS SHOULD NOW BE UNNECESSARY, and reaching for it is a signal something
# regressed. `npm run lint` routes through scripts/lint.mjs, which runs biome
# from a binary that works on this host: on Windows ARM64 it provisions the x64
# build of the SAME version package-lock.json installs -- 2.5.4 -- and runs
# that under emulation.
#
# The earlier text here blamed "the MINGW64-ARM64 npm-run-script wrapper that
# segfaults on exit-cleanup". That was wrong. `npm run` is fine on that host (a
# plain node script through the same wrapper exits 0); the SIGSEGV comes from
# the arm64 biome executable itself. Measured here on 2026-09-11 with the
# 2.5.4 build this repo's lockfile installs: `npm run lint` exited 139, and
# `node_modules/@biomejs/cli-win32-arm64/biome.exe` invoked directly, with no
# npm in the picture, exited 139 too.
#
# That is a per-version defect, not a permanent arm64 one: on the same host
# arm64 2.4.16 and 2.5.13 check a tree and report normally. The wrapper routes
# around the arm64 build regardless of version so that a later bump onto a bad
# build cannot turn this gate into a crash mid-release.
#
# There is still nothing downstream to catch what a skip misses: this repo has
# no .github/workflows and GitHub Actions is disabled on it, so the lint step
# in this script is the ONLY lint gate a release passes through.
#
# So: only set SKIP_LINT=1 if scripts/lint.mjs cannot produce a result at all,
# and treat that as a bug to fix rather than a step to routinely skip.
if [ "${SKIP_LINT:-}" = "1" ]; then
  npm() {
    if [ "$1" = "run" ] && [[ "$2" == lint* ]]; then
      warn "SKIP_LINT=1 -- noop 'npm run $2'"
      return 0
    fi
    command npm "$@"
  }
fi

TOTAL_STEPS=8

# ---- Pure helpers (testable via --self-test) ----

# Read a newline-separated tag list (sorted newest-first, as from
# `git tag --sort=-v:refname`) on stdin and emit the predecessor of v$1,
# considering stable X.Y.Z tags only -- rc/pre-release tags sort BEFORE their
# matching stable tag under -v:refname and would otherwise be picked as the
# predecessor. Contract: emits v$1 ITSELF when it is the oldest stable tag
# (the caller treats self as "initial release"), and nothing when v$1 is
# absent from the list.
compute_prev_tag() {
  stable_tags | grep -A1 "^v$1$" | tail -1
}

# The stable vX.Y.Z tags from a tag list on stdin, order preserved.
stable_tags() {
  grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$'
}

# Read a newest-first tag list on stdin and emit the first stable tag that is
# not v$1. Empty when there is none.
newest_stable_tag_except() {
  stable_tags | grep -vxF "v$1" | head -1
}

# Classify an npm publish log: OTP/WebAuthn-propagation class (retryable)
# vs everything else (fail fast).
is_otp_error() {
  grep -qE 'EOTP|EAUTH|one-time password|OTP' "$1"
}

# The test total from node --test output in a file, or empty when there is no
# summary. Two reporters, two spellings: TAP prints "# tests N" and spec prints
# "ℹ tests N". node used to pick TAP whenever stdout was not a TTY (and the tee
# below relied on that), but Node 26 defaults to spec even into a pipe, so
# both are read. The last match wins: the totals come at the end of the run.
test_count_from_log() {
  grep -E '^(#|ℹ) tests [0-9]+' "$1" | tail -1 | awk '{print $3}' || true
}

# True for the only GitHub token kind that can publish io.github.YawLabs/*:
# a classic personal access token (ghp_). The registry refuses other kinds at
# login with a 401 -- "This type of token is not accepted" -- including the
# gho_ OAuth token `gh auth token` returns after a browser `gh auth login`
# (v0.26.0's step 7 died on exactly that, after npm and the GitHub release
# had shipped). A fine-grained github_pat_ token logs in, but cannot be
# relied on to read org roles, and the interactive `mcp-publisher login
# github` device flow cannot read them at all: its session publishes only
# io.github.<user>/*, and an org namespace gets a 403. So the classic PAT
# with read:org it is. The registry started refusing gho_ on 2026-12-06
# (GHSA-gffq-g4jm-4rph, upstream 37538c7 "Tighten GitHub token validation");
# 0.25.1 had published with `gh auth token` on 2026-11-30.
#
# The WHOLE value must be ghp_ plus alphanumerics, not just start with ghp_:
# a `ghp_*` prefix match also passed a bare "ghp_" and a token carrying a
# trailing CR (an `export` line saved with CRLF endings in ~/.bash_profile),
# both of which the registry then refuses at step 7 -- after npm and the
# GitHub release have shipped, which is exactly what pre-flight exists to stop.
registry_token_accepted() {
  [[ "$1" =~ ^ghp_[A-Za-z0-9]+$ ]]
}

# The mcp-publisher release asset arch: amd64 or arm64. On Windows it comes
# from the environment, not `uname -m`: Git Bash is an x64 build, and under
# x64 emulation on an ARM64 machine it reports x86_64 -- and so do
# PROCESSOR_ARCHITECTURE (AMD64) and PROCESSOR_ARCHITEW6432 (unset), so
# PROCESSOR_IDENTIFIER ("ARMv8 (64-bit) ...") is read too. Args: os uname-m
# PROCESSOR_ARCHITEW6432 PROCESSOR_ARCHITECTURE PROCESSOR_IDENTIFIER.
mcp_publisher_arch() {
  if [ "$1" = "windows" ]; then
    case "${3:-}|${4:-}|${5:-}" in
      ARM64\|* | *\|ARM64\|* | *\|ARMv8* | *\|ARM64*) echo arm64; return ;;
    esac
  fi
  echo "$2" | sed 's/x86_64/amd64/;s/aarch64/arm64/'
}

# ---- Self-test mode (no release actions, exits before version resolution) ----
if [ "${1:-}" = "--self-test" ]; then
  echo "release.sh self-test"
  FAILS=0
  expect() { # label expected actual
    if [ "$2" = "$3" ]; then
      info "$1"
    else
      warn "$1 -- expected '$2', got '$3'"
      FAILS=$((FAILS + 1))
    fi
  }
  TAGS=$'v0.13.0-rc.1\nv0.13.0\nv0.12.8\nv0.12.7'
  expect "prev of 0.13.0 skips the rc tag" "v0.12.8" "$(printf '%s\n' "$TAGS" | compute_prev_tag 0.13.0 || true)"
  expect "prev of 0.12.8" "v0.12.7" "$(printf '%s\n' "$TAGS" | compute_prev_tag 0.12.8 || true)"
  expect "oldest tag yields itself (caller treats self as initial release)" "v0.12.7" "$(printf '%s\n' "$TAGS" | compute_prev_tag 0.12.7 || true)"
  expect "absent version yields empty" "" "$(printf '%s\n' "$TAGS" | compute_prev_tag 9.9.9 || true)"
  expect "changelog prev of untagged 0.13.1 is the newest stable tag" "v0.13.0" "$(printf '%s\n' "$TAGS" | newest_stable_tag_except 0.13.1 || true)"
  expect "changelog prev of tagged 0.13.0 skips itself and the rc tag" "v0.12.8" "$(printf '%s\n' "$TAGS" | newest_stable_tag_except 0.13.0 || true)"
  expect "changelog prev with only rc tags is empty" "" "$(printf '%s\n' 'v0.1.0-rc.1' | newest_stable_tag_except 0.1.0 || true)"
  OTP_LOG=$(mktemp)
  NON_OTP_LOG=$(mktemp)
  echo "npm ERR! code EOTP -- one-time password required" > "$OTP_LOG"
  echo "npm ERR! code E404 -- not found" > "$NON_OTP_LOG"
  R_OTP=$(is_otp_error "$OTP_LOG" && echo yes || echo no)
  R_NON=$(is_otp_error "$NON_OTP_LOG" && echo yes || echo no)
  rm -f "$OTP_LOG" "$NON_OTP_LOG"
  expect "EOTP log is OTP-class (retryable)" "yes" "$R_OTP"
  expect "E404 log is not OTP-class (fail fast)" "no" "$R_NON"
  TC_LOG=$(mktemp)
  printf '%s\n' '# Subtest: a' 'ok 1 - a' '1..1' '# tests 2161' '# suites 414' '# pass 2160' > "$TC_LOG"
  expect "TAP summary is counted" "2161" "$(test_count_from_log "$TC_LOG")"
  printf '%s\n' '✔ a (1ms)' 'ℹ tests 2173' 'ℹ suites 414' 'ℹ pass 2172' 'ℹ fail 0' > "$TC_LOG"
  expect "spec summary (Node 26 default into a pipe) is counted" "2173" "$(test_count_from_log "$TC_LOG")"
  printf '%s\n' 'ℹ tests 3' 'some later output' 'ℹ tests 2173' > "$TC_LOG"
  expect "the last summary wins" "2173" "$(test_count_from_log "$TC_LOG")"
  printf '%s\n' 'npm ERR! build failed' > "$TC_LOG"
  expect "no summary yields empty" "" "$(test_count_from_log "$TC_LOG")"
  rm -f "$TC_LOG"
  expect "registry accepts a classic ghp_ PAT" "yes" "$(registry_token_accepted ghp_abc && echo yes || echo no)"
  for TOK in gho_abc github_pat_abc ghs_abc ghu_abc ""; do
    expect "registry refuses a '${TOK%abc}' token" "no" "$(registry_token_accepted "$TOK" && echo yes || echo no)"
  done
  expect "registry refuses a bare 'ghp_' prefix" "no" "$(registry_token_accepted ghp_ && echo yes || echo no)"
  # Built OUTSIDE the $( ): Git for Windows bash drops a \r written inside a
  # command substitution's text (measured: $(f $'x\r') hands f 1 byte fewer),
  # which would quietly test the CR-free token instead. A variable carries it.
  CR_TOK=$'ghp_abc\r'
  expect "registry refuses a ghp_ token with a trailing CR (CRLF profile line)" "no" "$(registry_token_accepted "$CR_TOK" && echo yes || echo no)"
  expect "registry refuses a ghp_ token with surrounding whitespace" "no" "$(registry_token_accepted 'ghp_abc ' && echo yes || echo no)"
  expect "Git Bash under x64 emulation on ARM64 is arm64" "arm64" "$(mcp_publisher_arch windows x86_64 "" AMD64 'ARMv8 (64-bit) Family 8 Model 1')"
  expect "native ARM64 Windows is arm64" "arm64" "$(mcp_publisher_arch windows x86_64 "" ARM64 'ARMv8 (64-bit)')"
  expect "WOW64 on ARM64 is arm64" "arm64" "$(mcp_publisher_arch windows i686 ARM64 x86 'ARMv8 (64-bit)')"
  expect "x64 Windows is amd64" "amd64" "$(mcp_publisher_arch windows x86_64 "" AMD64 'Intel64 Family 6 Model 154')"
  expect "linux aarch64 is arm64" "arm64" "$(mcp_publisher_arch linux aarch64 "" "" "")"
  expect "darwin x86_64 is amd64" "amd64" "$(mcp_publisher_arch darwin x86_64 "" "" "")"
  CL_FIXTURE=$(mktemp)
  printf '%s\n' '# Changelog' '' '## [Unreleased]' '' '## [0.1.0] -- 2026-01-01' > "$CL_FIXTURE"
  CL_OUT=$(changelog_insert_entry "$CL_FIXTURE" "## [0.2.0] -- 2026-02-02" $'### Changed\n- fix C:\\new\\temp path and \\d regex')
  rm -f "$CL_FIXTURE"
  expect "generated entry keeps a commit subject's backslashes" "- fix C:\\new\\temp path and \\d regex" \
    "$(printf '%s\n' "$CL_OUT" | grep -F -- '- fix C:' || true)"
  expect "generated entry lands below the empty [Unreleased] heading" "## [0.2.0] -- 2026-02-02" \
    "$(printf '%s\n' "$CL_OUT" | sed -n '5p')"
  if [ "$FAILS" -eq 0 ]; then
    info "self-test passed"
    exit 0
  fi
  fail "self-test: $FAILS assertion(s) failed"
fi

# ---- Resolve version ----
VERSION="${1:-}"
# CI mode is dormant: this repo currently has no GitHub workflows at all
# (.github/ holds only CODEOWNERS). The IS_CI branches are kept so a future
# re-added tag workflow can reuse this script unchanged; until then every
# release is a workstation release -- which also means no npm provenance
# attestation (npm only attests from inside a supported CI environment).
#
# "Kept for a future re-added workflow" is not hypothetical -- it already
# happened once, and the history is easy to misread:
#   1f157c0  dropped the non-release workflows
#   1b18b85  dropped release.yml, folding the registry publish into this script
#   3754cf8  RE-ADDED release.yml for the scoop/homebrew binary pipeline
#   14ef069  removed release.yml + dependabot.yml again  <- current state
# An earlier version of this comment cited only 1b18b85, which was accurate
# when written and stale from 3754cf8 onward. Both SHAs are real; cite 14ef069
# for why there is no CI today. `git log --grep` finds only the most recent
# removal and makes the older SHA look bogus -- use
# `git log --diff-filter=D -- .github/workflows` instead.
IS_CI="${CI:-false}"

if [ -z "$VERSION" ]; then
  if [ "$IS_CI" = "true" ] && [ -n "${GITHUB_REF_NAME:-}" ]; then
    VERSION="${GITHUB_REF_NAME#v}"
    info "CI mode — version $VERSION from tag $GITHUB_REF_NAME"
  else
    echo "Usage: ./release.sh <version>"
    echo "  e.g. ./release.sh 0.3.0"
    exit 1
  fi
fi

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  fail "Invalid version format: $VERSION (expected X.Y.Z)"
fi

# ---- Pre-flight checks ----
echo -e "${CYAN}Pre-flight checks...${NC}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

command -v node >/dev/null || fail "node not installed"
command -v npm >/dev/null  || fail "npm not installed"
command -v gh >/dev/null   || fail "gh not installed (needed for step 6 release create)"
command -v jq >/dev/null   || fail "jq not installed (needed for the server.json version sync in step 3)"
gh auth status >/dev/null 2>&1 || fail "gh not authenticated. Workstation: 'gh auth login'. CI: GITHUB_TOKEN env var must be set."

# A release from anything but main pushes stale main (or nothing at all)
# while the tag, npm and the GitHub release all proceed -- origin/main ends
# up not containing the released commit, and --follow-tags silently skips a
# tag that is not reachable from the pushed ref. Detached HEAD also fails
# this check ("HEAD" != "main").
#
# Called HERE, in pre-flight, so a wrong branch stops the run before anything
# is written. It used to sit only in front of the push, after the bump commit
# and the tag: a run from a feature branch left both behind there, and the
# re-run from main then bumped main again, reused the stray tag ("already
# exists") and published npm from a commit the tag did not point at.
# Called again in step 4 because lint and the test suite run in between; the
# branch is read from git on every call, never carried over from this one.
assert_release_branch() {
  local RELEASE_BRANCH
  RELEASE_BRANCH=$(git rev-parse --abbrev-ref HEAD)
  if [ "$RELEASE_BRANCH" != "main" ] && [ "${TAILSCALE_MCP_RELEASE_ALLOW_NONMAIN:-}" != "1" ]; then
    fail "HEAD is on '$RELEASE_BRANCH', not main. Switch to main and re-run, or set TAILSCALE_MCP_RELEASE_ALLOW_NONMAIN=1 to override."
  fi
}

# HEAD must contain origin/main before anything is bumped, committed or
# tagged. Without this a local main that is behind (or diverged from) origin
# ran the whole lint + test pass, got its bump commit and tag made, and only
# then had `git push origin main` rejected as a non-fast-forward -- leaving a
# local bump commit and tag to unwind before the re-run. Fetched fresh on every
# call (same `origin` remote and transport the push below uses), never cached.
# Only on main: the TAILSCALE_MCP_RELEASE_ALLOW_NONMAIN path does not push main.
#
# The exception is a resume whose push already happened: v$VERSION exists
# locally and on origin, as the same tag object, naming HEAD. Nothing will be
# pushed then (step 4 skips the push), so origin/main moving on past the
# release commit is harmless -- and requiring HEAD to contain it made the
# resume impossible, since pulling moves HEAD off the tag and the tag-at-HEAD
# check in step 4 then refuses. That case only requires origin/main to
# contain HEAD, i.e. the release commit really landed on main.
# release_tag_pushed_at_head: the tag test above; reads git and origin on
# every call. Called only in conditions (set -e does not apply there).
release_tag_pushed_at_head() {
  git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null || return 1
  [ "$(git rev-parse "v${VERSION}^{commit}")" = "$(git rev-parse HEAD)" ] || return 1
  local origin_tag_sha
  origin_tag_sha=$(git ls-remote --tags origin "refs/tags/v${VERSION}" 2>/dev/null | awk '{print $1}' || true)
  [ -n "$origin_tag_sha" ] && [ "$origin_tag_sha" = "$(git rev-parse "refs/tags/v${VERSION}")" ]
}
assert_up_to_date_with_origin() {
  [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || return 0
  git fetch --quiet origin main \
    || fail "git fetch origin main failed -- cannot confirm HEAD contains origin/main. Fix remote access and re-run."
  if release_tag_pushed_at_head; then
    if ! git merge-base --is-ancestor HEAD origin/main; then
      fail "v${VERSION} is on origin at HEAD ($(git rev-parse --short HEAD)), but origin/main ($(git rev-parse --short origin/main)) does not contain that commit -- the release commit never landed on main. Resolve that before re-running."
    fi
    return 0
  fi
  if ! git merge-base --is-ancestor origin/main HEAD; then
    fail "HEAD does not contain origin/main ($(git rev-parse --short origin/main)) -- local main is behind or diverged. Pull/rebase first, then re-run."
  fi
}

# Workstation only, like the commit/tag/push it protects: CI mode never
# commits, tags or pushes, and a tag-triggered checkout is a detached HEAD.
if [ "$IS_CI" != "true" ]; then
  assert_release_branch
  assert_up_to_date_with_origin
fi

# ---- MCP Registry credential (step 7) ----
# Checked HERE, in pre-flight, so a credential the registry will refuse stops
# the run before anything ships -- v0.26.0 found out at step 7, after npm and
# the GitHub release were already out. Checked again at step 7, which re-reads
# MCP_REGISTRY_TOKEN rather than carrying this call's result over.
#
# The only route this script supports is MCP_REGISTRY_TOKEN set to a classic
# PAT (ghp_) with read:org, owned by a YawLabs org Owner (see
# registry_token_accepted for why nothing else works). There is deliberately
# no `gh auth token` fallback any more: gh's token is a gho_ OAuth token after
# a browser login, which the registry refuses.
# Sets MCP_REGISTRY_LOGIN_TOKEN; MCP_REGISTRY_TOKEN itself is never rewritten.
resolve_registry_auth() {
  MCP_REGISTRY_LOGIN_TOKEN="${MCP_REGISTRY_TOKEN:-}"
  local routes="Publishing io.github.YawLabs/* needs a classic personal access token (ghp_) with read:org, owned by a YawLabs org Owner, in MCP_REGISTRY_TOKEN (this script hands it to 'mcp-publisher login github' as MCP_GITHUB_TOKEN). The interactive 'mcp-publisher login github' cannot read org roles, and a gho_ token from 'gh auth token' is refused."
  if [ -z "$MCP_REGISTRY_LOGIN_TOKEN" ]; then
    # The usual cause is not a missing token but a shell that never read it:
    # an export in ~/.bash_profile reaches LOGIN shells only, so a release run
    # from a non-login or agent shell sees the variable unset.
    fail "MCP_REGISTRY_TOKEN is unset. If it is exported in ~/.bash_profile, that file is read by login shells only: run this from a fresh login shell (or 'source ~/.bash_profile' first). ${routes}"
  fi
  if ! registry_token_accepted "$MCP_REGISTRY_LOGIN_TOKEN"; then
    # Only a short lowercase prefix is ever printed -- never the token itself.
    if [[ "$MCP_REGISTRY_LOGIN_TOKEN" == ghp_* ]]; then
      fail "MCP_REGISTRY_TOKEN starts with ghp_ but is not a well-formed classic PAT: it is empty after the prefix or holds a character a PAT never has -- most often a trailing CR from an 'export' line saved with Windows (CRLF) line endings, or stray whitespace. Re-save the line with LF endings and open a fresh shell. ${routes}"
    fi
    local kind="an unrecognized"
    [[ "$MCP_REGISTRY_LOGIN_TOKEN" =~ ^([a-z]{2,4}|github_pat)_ ]] && kind="a ${BASH_REMATCH[1]}_"
    fail "MCP_REGISTRY_TOKEN is ${kind} token, not a classic PAT (ghp_). ${routes}"
  fi
}
if [ -f server.json ]; then
  resolve_registry_auth
  info "MCP Registry: MCP_REGISTRY_TOKEN is a classic PAT"
fi

# The npm package name -- fixed for the life of a release, so it is read once,
# here, before any step uses it. Every npm, npx and registry call below uses
# this rather than a literal: step 5's npm_version_live, the npm propagation
# gate, and the step 7 npx smoke test (which runs even when SKIP_NPM_WAIT=1).
PKG_NAME=$(node -p "require('./package.json').name")

CURRENT_VERSION=$(node -p "require('./package.json').version")

# --- oam floor preflight -------------------------------------------------
# The policy is that the launcher's floor (OAM_MIN in bin/tailscale-mcp.mjs) is
# the latest oam release and the server is verified on that one release. oam
# ships often enough that this goes stale between releases on its own, so ask
# before publishing rather than discovering it in a bug report.
#
# The DRIFT half of this check (does the whole repo agree on the floor?) needs no
# network and runs in the test suite instead (src/oam-floor.test.ts), so the
# test step already covers it.
#
# Exits non-zero when the floor is behind; TAILSCALE_MCP_ALLOW_STALE_OAM=1 is the
# deliberate way past it. A machine with no network is not a failure -- the
# check says so and continues.
if [ -f scripts/check-oam-floor.mjs ]; then
  echo ""
  node scripts/check-oam-floor.mjs || fail "oam floor check failed -- see above. Set TAILSCALE_MCP_ALLOW_STALE_OAM=1 to release on the old floor deliberately."
fi

# --- Yaw MCP floor preflight ---------------------------------------------
# The Yaw MCP floor: drift (YAW_MCP_MIN vs the README claim and the
# @yawlabs/mcp-compliance devDependency, which this repo does not have) fails
# the release, and the test step runs that half too (src/yaw-mcp-floor.test.ts).
# A newer @yawlabs/mcp on npm is only a WARNING -- nothing at runtime reads this
# floor -- so it prints and the release continues. Offline it says so and passes.
# Guarded by [ -f ] exactly like the oam check above, so both floor checks
# behave the same in a checkout that drops one of them.
if [ -f scripts/check-yaw-mcp-floor.mjs ]; then
  echo ""
  YAW_FLOOR_OUT=$(node scripts/check-yaw-mcp-floor.mjs 2>&1) || { echo "$YAW_FLOOR_OUT"; fail "Yaw MCP floor drift -- see above."; }
  echo "$YAW_FLOOR_OUT"
  if echo "$YAW_FLOOR_OUT" | grep -q "WARNING"; then
    warn "Yaw MCP floor is behind the latest @yawlabs/mcp -- continuing"
  else
    info "Yaw MCP floor has no drift"
  fi
fi

RESUMING=false

if [ "$CURRENT_VERSION" = "$VERSION" ]; then
  RESUMING=true
  info "Already at v${VERSION} — resuming"
  # A resume gets the clean check too, minus the four files this script writes
  # itself (a run that died before its commit leaves them dirty). Without it a
  # fix left uncommitted between a failed run and the re-run was published by
  # npm -- which packs the working tree -- under a tag that does not hold it.
  if [ "$IS_CI" != "true" ]; then
    if [ -n "$(git status --porcelain -- . ':(exclude)package.json' ':(exclude)package-lock.json' ':(exclude)server.json' ':(exclude)CHANGELOG.md')" ]; then
      fail "Working directory not clean beyond the files a previous run of v${VERSION} wrote. Commit or stash the rest first."
    fi
  fi
else
  if [ "$IS_CI" != "true" ]; then
    if [ -n "$(git status --porcelain)" ]; then
      fail "Working directory not clean. Commit or stash changes first."
    fi
  fi
  info "Current: v${CURRENT_VERSION} → v${VERSION}"
fi

if [ "$IS_CI" != "true" ] && [ "$RESUMING" != "true" ]; then
  echo ""
  echo -e "${YELLOW}About to release v${VERSION}. This will:${NC}"
  echo "  1. Lint"
  echo "  2. Build + Test"
  echo "  3. Bump version in package.json and server.json"
  echo "  4. Commit, tag, and push"
  echo "  5. Publish to npm"
  echo "  6. Create GitHub release"
  echo "  7. Publish to MCP Registry"
  echo "  8. Verify"
  echo ""
  if [ -t 0 ]; then
    read -p "Continue? (y/N) " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
      echo "Aborted."
      exit 0
    fi
  else
    info "Non-interactive shell -- proceeding without confirmation"
  fi
fi

# =============================================================================
# Step 1: Lint
# =============================================================================
step 1 "Lint"

npm run lint || fail "Lint failed"
info "Lint passed"

# =============================================================================
# Step 2: Build + Test
# =============================================================================
step 2 "Build + Test"

# `npm test` is `npm run build && node --test ...` -- the build is included,
# so don't run `npm run build` separately above (was a redundant back-to-back
# build, ~5-10s wasted per release).
#
# Pipe through tee to keep the output, then floor-check the reported total
# (test_count_from_log reads both the TAP and the spec spelling, since the
# reporter node picks for a pipe changed in Node 26). A glob or discovery
# regression that runs only a subset of test files still exits 0 -- the
# shrunken total is the only visible signal (the unquoted-glob form of the
# test script had exactly this failure mode under POSIX sh). Bump the floor
# when the suite grows: the suite stood at 2346 tests when this floor was set
# (the `tests N` summary line from `npm test`), so raise TEST_FLOOR only after
# the suite passes at a higher count.
TEST_FLOOR=2300
TEST_LOG=$(mktemp)
npm test 2>&1 | tee "$TEST_LOG" || { rm -f "$TEST_LOG"; fail "Tests failed"; }
TEST_COUNT=$(test_count_from_log "$TEST_LOG")
rm -f "$TEST_LOG"
if [ -z "$TEST_COUNT" ]; then
  fail "Could not find the test-count summary ('# tests N' or 'ℹ tests N') in test output -- runner output format changed?"
fi
# Guard before -lt: a non-numeric field (format drift the empty check above
# didn't catch) would die as a shell arithmetic error with a cryptic message.
case "$TEST_COUNT" in
  ''|*[!0-9]*) fail "test-count summary is not a number: '$TEST_COUNT' -- runner output format changed?" ;;
esac
if [ "$TEST_COUNT" -lt "$TEST_FLOOR" ]; then
  fail "Test runner discovered only $TEST_COUNT tests (floor: $TEST_FLOOR) -- test-discovery regression, not a real pass"
fi
info "All tests passed ($TEST_COUNT tests)"

# =============================================================================
# Step 3: Bump version
# =============================================================================
step 3 "Bump version to $VERSION"

# server.json must satisfy the MCP Registry's own field limits BEFORE anything
# is written: before the version bump dirties the tree, and long before the
# bump commit, the tag and npm publish. The registry checks these at the
# publish step, which runs after the irreversible npm publish, so a
# violation would leave the version live on npm with no registry entry until a
# re-run -- which is what postgres-mcp v0.18.0 hit: a 140-code-point
# description, refused with HTTP 422 "expected length <= 100" after npm and
# GitHub had shipped. The unit suite asserts the same fields on
# every `npm test`; this is the pre-publish gate. Limits from the 2025-12-11
# schema server.json declares; lengths are CODE POINTS, which is what JSON
# Schema maxLength counts.
if [ -f server.json ]; then
  REGISTRY_FIELD_ERRS=$(node -e '
const j = require("./server.json");
const pkg = require("./package.json");
const cp = (v) => (typeof v === "string" ? [...v].length : -1);
const errs = [];
const dLen = cp(j.description);
if (dLen < 1) errs.push("description is missing or empty (registry requires 1-100 code points)");
else if (dLen > 100) errs.push("description is " + dLen + " code points, registry cap is 100 -- trim " + (dLen - 100));
if (j.title !== undefined) {
  const tLen = cp(j.title);
  if (tLen < 1 || tLen > 100) errs.push("title is " + (tLen < 0 ? "not a string" : tLen + " code points") + "; the registry allows 1-100");
}
const nLen = cp(j.name);
if (nLen < 3 || nLen > 200) errs.push("name is " + nLen + " code points; the registry allows 3-200");
else if (!/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(j.name)) errs.push("name " + j.name + " does not match the registry pattern (namespace/server)");
if (pkg.mcpName !== undefined && j.name !== pkg.mcpName) errs.push("name is " + JSON.stringify(j.name) + ", but package.json mcpName is " + JSON.stringify(pkg.mcpName));
const p0 = (j.packages || [])[0] || {};
if (p0.registryType !== "npm") errs.push("packages[0].registryType is " + JSON.stringify(p0.registryType) + ", expected \"npm\"");
if (p0.identifier !== pkg.name) errs.push("packages[0].identifier is " + JSON.stringify(p0.identifier) + ", package.json name is " + JSON.stringify(pkg.name));
if (!p0.transport || p0.transport.type !== "stdio") errs.push("packages[0].transport.type must be \"stdio\"");
console.log(errs.join("; "));
') || fail "Could not read server.json to check the MCP Registry field limits -- is it valid JSON?"
  if [ -n "$REGISTRY_FIELD_ERRS" ]; then
    fail "server.json violates the MCP Registry schema: ${REGISTRY_FIELD_ERRS}. Fix it before releasing -- the registry publish would otherwise refuse it AFTER npm has published."
  fi
  info "server.json passes the MCP Registry field limits"
fi

# Re-read package.json at this step boundary instead of reusing the pre-flight
# read from before lint/tests: those steps (and anything else that ran in
# between) may have rewritten package.json, and the bump decision must rest on
# what the file says NOW, not on ~8 minutes-old state. Resume semantics are
# unchanged -- equal still means "bumped in a prior run, skip".
CURRENT_VERSION=$(node -p "require('./package.json').version")
if [ "$CURRENT_VERSION" = "$VERSION" ]; then
  info "Already at v${VERSION} — skipping"
else
  npm version "$VERSION" --no-git-tag-version
  info "Version bumped"
fi

# server.json is published to the MCP Registry in step 7 and must match the
# tag's version. This runs UNCONDITIONALLY (not inside the bump else above)
# so a resume run where package.json was bumped in a prior invocation still
# syncs server.json -- otherwise mcp-publisher tries to re-publish the
# previous version and gets 400 "cannot publish duplicate version".
# Idempotent: the inner if skips the write when server.json is already in
# sync, so a clean re-run produces no working-tree dirt.
# Both fields are compared: a server.json whose top-level .version was synced
# by hand but whose .packages[0].version was not is exactly what the registry
# would then publish pointing at the old npm version. The rewrite goes through
# mktemp so a jq failure leaves server.json untouched and no stray temp file
# in the tree (the resume clean check would otherwise trip on it).
if [ -f server.json ]; then
  SERVER_VERSIONS=$(jq -r '"\(.version)|\(.packages[0].version)"' server.json 2>/dev/null || echo "")
  if [ "$SERVER_VERSIONS" != "${VERSION}|${VERSION}" ]; then
    SERVER_TMP=$(mktemp)
    jq --arg v "$VERSION" '.version = $v | .packages[0].version = $v' server.json > "$SERVER_TMP" \
      || { rm -f "$SERVER_TMP"; fail "server.json version sync failed (jq) -- server.json left unchanged"; }
    mv "$SERVER_TMP" server.json
    info "server.json synced to $VERSION"
  fi
fi

# =============================================================================
# Step 4: Commit, tag, and push
# =============================================================================
# Promote the heading BEFORE the bump commit, so the rewrite is committed
# with the version bump rather than left dirty in the working tree.
promote_changelog
assert_changelog_promoted

step 4 "Commit, tag, and push"

if [ "$IS_CI" = "true" ]; then
  info "CI mode — skipping commit/tag/push (already tagged)"
else
  # Re-checked at this step boundary, before the commit and the tag: the
  # pre-flight check ran before lint and the test suite, and the push below
  # targets main unless the override is set.
  assert_release_branch
  # Re-fetched here too: origin/main can move during the lint + test minutes.
  assert_up_to_date_with_origin

  # CHANGELOG.md is in BOTH lists: promote_changelog above (and only above)
  # dirties it, so a changelog-only tree that the guard below did not see would
  # never be committed -- and the next run's clean check at the pre-flight step
  # would then fail on it.
  if [ -n "$(git status --porcelain package.json package-lock.json server.json CHANGELOG.md 2>/dev/null)" ]; then
    git add package.json package-lock.json server.json CHANGELOG.md
    git commit -m "v${VERSION}"
    info "Committed version bump"
  else
    info "Nothing to commit"
  fi

  if git tag -l "v${VERSION}" | grep -q "v${VERSION}"; then
    # A resume reuses the tag, so it must name the commit being released: a
    # commit made between a failed run and the re-run would otherwise go to npm
    # (step 5 packs HEAD's tree) while the tag and the GitHub release stay on
    # the older commit. The origin drift check below cannot see this -- origin
    # and local hold the same stale tag.
    TAG_COMMIT=$(git rev-parse "v${VERSION}^{commit}")
    HEAD_COMMIT=$(git rev-parse HEAD)
    if [ "$TAG_COMMIT" != "$HEAD_COMMIT" ]; then
      fail "Tag v${VERSION} already exists at ${TAG_COMMIT}, but HEAD is ${HEAD_COMMIT}. If the tag was never pushed, delete it (git tag -d v${VERSION}) and re-run; otherwise release HEAD as a new version."
    fi
    info "Tag v${VERSION} already exists (at HEAD)"
  else
    # Annotated (-a) so `git push --follow-tags` below picks it up;
    # lightweight tags are ignored by --follow-tags and would silently
    # fail to publish (release commit lands but tag-push is a no-op).
    git tag -a "v${VERSION}" -m "v${VERSION}"
    info "Tag v${VERSION} created"
  fi

  # --follow-tags pushes only annotated tags reachable from the pushed
  # commits, not every local tag. Avoids accidentally publishing dangling
  # experimental tags that happen to be lying around.
  # Tag-drift safety: refuse to push if origin already has a tag at this name
  # pointing to a different commit (rewound tag elsewhere, parallel release race).
  # Without this check, `git push --follow-tags` SILENTLY skips updating the
  # tag on origin (the tag exists, no fast-forward happens). The main push
  # reports success, but origin's tag stays at the old SHA -- and the later
  # `gh release create` step then creates a GitHub release linked to that
  # stale commit while npm carries the new one.
  ORIGIN_TAG_SHA=$(git ls-remote --tags origin "refs/tags/v${VERSION}" 2>/dev/null | awk '{print $1}')
  if [ -n "$ORIGIN_TAG_SHA" ]; then
    LOCAL_TAG_SHA=$(git rev-parse "v${VERSION}")
    if [ "$ORIGIN_TAG_SHA" != "$LOCAL_TAG_SHA" ]; then
      fail "Tag v${VERSION} exists on origin at $ORIGIN_TAG_SHA but local tag points to $LOCAL_TAG_SHA -- resolve the drift before re-running"
    fi
  fi

  PUSH_BRANCH=$(git rev-parse --abbrev-ref HEAD)
  # Re-read here, not carried over from assert_up_to_date_with_origin above:
  # a resume whose tag and commit are already on origin pushes nothing -- with
  # origin/main moved on past the release commit, `git push origin main` would
  # be refused as a non-fast-forward.
  if [ "$PUSH_BRANCH" = "main" ] && release_tag_pushed_at_head && git merge-base --is-ancestor HEAD origin/main; then
    info "v${VERSION} and its commit are already on origin -- nothing to push"
  elif [ "$PUSH_BRANCH" = "main" ]; then
    git push origin main --follow-tags
    info "Pushed to origin"
  else
    # Reached only with TAILSCALE_MCP_RELEASE_ALLOW_NONMAIN=1 (assert_release_branch
    # above). `main --follow-tags` would push main unchanged and skip the tag,
    # which is not reachable from main, while npm and the GitHub release went
    # ahead -- so push this branch (none on a detached HEAD) and the tag by name.
    warn "TAILSCALE_MCP_RELEASE_ALLOW_NONMAIN=1 -- pushing '${PUSH_BRANCH}' and v${VERSION}, not main"
    if [ "$PUSH_BRANCH" != "HEAD" ]; then
      git push origin "$PUSH_BRANCH"
    fi
    git push origin "refs/tags/v${VERSION}"
    info "Pushed to origin"
  fi
fi

# True when npm itself serves this package at ${VERSION}: a 200 from the
# per-version document, the exact URL the MCP Registry's validator fetches. NOT
# `npm view`: that reads the whole packument, which registry.npmjs.org serves
# from Cloudflare's edge for up to 300 s (Cache-Control: public, max-age=300;
# measured 2026-09-28 still HIT with no-cache request headers), so right after
# a publish it can keep saying the version is absent. The per-version document
# is served uncached (CF-Cache-Status DYNAMIC). The `_` query is
# belt-and-braces against that changing; npm ignores it. Probe-only: any
# failure reads as "not served". registry.npmjs.org is hardcoded on purpose:
# server.json declares registryType npm with no registryBaseUrl, so public npm
# is what the MCP Registry reads.
npm_version_live() {
  local code
  if command -v curl >/dev/null 2>&1; then
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 \
      -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
      "https://registry.npmjs.org/${PKG_NAME/\//%2F}/${VERSION}?_=$(date +%s)${RANDOM}" 2>/dev/null || true)
    [ "$code" = "200" ]
  else
    [ "$(npm view "${PKG_NAME}@${VERSION}" version --prefer-online 2>/dev/null || echo "")" = "$VERSION" ]
  fi
}

# =============================================================================
# Step 5: Publish to npm
# =============================================================================
step 5 "Publish to npm"
# Two publish paths, picked by environment. Path 1 is dormant -- there are no
# workflows here (see the CI-mode note above), so every release today is a
# workstation release taking path 2:
#   1. IS_CI=true                    -> WE are CI. Do the publish (NODE_AUTH_TOKEN
#                                       is set; --provenance for sigstore).
#   2. IS_CI=false                   -> Workstation IS the publisher. Try locally
#                                       with EOTP retry for fresh WebAuthn sessions.
if npm_version_live; then PUBLISHED_VERSION="$VERSION"; else PUBLISHED_VERSION=""; fi
if [ "$PUBLISHED_VERSION" = "$VERSION" ]; then
  info "v${VERSION} already published on npm — skipping"
elif [ "$IS_CI" = "true" ]; then
  npm publish --access public --provenance
  info "Published ${PKG_NAME}@${VERSION} to npm (with provenance)"
else
  # Workstation IS the publisher. Retry only on EOTP/EAUTH/OTP for fresh
  # WebAuthn sessions; take npm's E403 "cannot publish over" as already
  # published; fail fast on everything else.
  ATTEMPT=1
  MAX_ATTEMPTS=3
  NPM_ALREADY_THERE=false
  while true; do
    PUBLISH_LOG=$(mktemp)
    # pipefail-safe: the `if` consumes the pipeline's exit code, so npm
    # publish failures don't trip `set -e` here. If you ever refactor this
    # away from `if ... | tee` (e.g. to a redirect), re-test that EOTP
    # detection still works -- pipefail will mask npm publish's exit code.
    if npm publish --access public 2>&1 | tee "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      break
    fi
    # npm's own word that the version is already there: the E403 "You
    # cannot publish over the previously published versions". Reachable
    # when the skip check above missed a version npm holds -- its read
    # path lagging the write, or this host unable to read it -- which is
    # the state an immediate re-run after a failed later step starts from.
    # Treated as the skip it should have been, not as a token problem.
    if grep -q 'cannot publish over the previously published versions' "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      NPM_ALREADY_THERE=true
      break
    fi
    if ! is_otp_error "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      fail "npm publish failed (non-OTP error -- see output above).

  If the error was E401 or E404, the automation token in ~/.npmrc is dead.
  npm answers an UNAUTHORIZED PUT with 404, not 401, so 'could not be found
  or you do not have permission' here almost always means 'not authorized'
  -- the package is fine. Confirm which it is:

      npm whoami          # E401 => the token is dead

  Fix: mint a NEW automation token (npmjs.com -> Access Tokens -> Generate
  -> Automation), then write these two lines to ~/.npmrc:

      @yawlabs:registry=https://registry.npmjs.org/
      //registry.npmjs.org/:_authToken=npm_YOURTOKEN

  Do NOT run 'npm login --auth-type=web'. It OVERWRITES the automation token
  with a 2FA-bound web session; the next publish then EOTPs on a WebAuthn
  challenge, and any CI sharing that token starts failing too."
    fi
    rm -f "$PUBLISH_LOG"
    if [ $ATTEMPT -ge $MAX_ATTEMPTS ]; then
      fail "npm publish failed after $MAX_ATTEMPTS OTP-class attempts. WebAuthn session may not be propagating."
    fi
    warn "npm publish attempt $ATTEMPT EOTPed -- waiting 30s for WebAuthn session to propagate"
    ATTEMPT=$((ATTEMPT + 1))
    sleep 30
  done
  if [ "$NPM_ALREADY_THERE" = "true" ]; then
    warn "npm already holds ${PKG_NAME}@${VERSION} (its E403 said so) though the pre-publish read did not show it -- treating the publish as done"
  else
    info "Published ${PKG_NAME}@${VERSION} to npm (workstation)"
  fi
fi

# =============================================================================
# Step 6: Create GitHub release
# =============================================================================
step 6 "Create GitHub release"

# Predecessor via the compute_prev_tag helper (defined + self-tested near the
# top of this script): prefilters to strict X.Y.Z tags so a pre-release like
# v0.13.0-rc.1 can't be picked as the predecessor of a stable release. `|| true`
# keeps set -e happy on a first release, where the tag list has no match and
# the helper's grep exits non-zero. --merged HEAD, as in changelog_prev_tag:
# a stable tag on another branch (a hotfix line) is not this release's
# predecessor, and without the filter the fallback notes range could start
# from it while the CHANGELOG range did not.
PREV_TAG=$(git tag --merged HEAD --sort=-v:refname | compute_prev_tag "$VERSION" || true)
NOTES=$(release_notes "$PREV_TAG")

if gh release view "v${VERSION}" >/dev/null 2>&1; then
  # Release already exists. Nothing creates one on its own here: a bare tag
  # push leaves the tag under /tags with no release attached, and there is no
  # workflow left to build one (14ef069 -- see the CI-mode note above). So this
  # branch is reached two ways:
  #   1. A RESUMED RUN. An earlier invocation got past this step and then died
  #      later -- step 7's npx smoke test or the mcp-publisher login/publish are
  #      the usual spots -- and the operator re-ran the script per the
  #      "each step is idempotent" contract at the top.
  #   2. A HAND-MADE RELEASE. Someone ran `gh release create` or used the web
  #      UI's "Draft a new release" on the pushed tag.
  # Case 1 recomputes the identical body and takes the skip below. Case 2
  # usually carries an empty or hand-written body, which is why this EDITS the
  # notes on rather than skipping outright -- otherwise that release keeps its
  # empty body until someone manually `gh release edit`s it.
  # Idempotent: re-running with the same NOTES produces no diff.
  EXISTING_BODY=$(gh release view "v${VERSION}" --json body --jq '.body' 2>/dev/null || echo "")
  if [ "$EXISTING_BODY" = "$NOTES" ]; then
    info "GitHub release v${VERSION} already has the current notes -- skipping"
  else
    NOTES_FILE=$(mktemp)
    printf '%s\n' "$NOTES" > "$NOTES_FILE"
    gh release edit "v${VERSION}" --notes-file "$NOTES_FILE" >/dev/null
    rm -f "$NOTES_FILE"
    info "GitHub release v${VERSION} body updated (release already existed -- resumed run, or created by hand)"
  fi
else
  # --notes-file, not --notes: the body is a whole CHANGELOG section (42kB for
  # v0.21.0), and passing that as a command-line ARGUMENT exceeds the ~32kB
  # CreateProcess limit on Windows -- `gh: Argument list too long`, exit 126.
  # That killed step 6 on the v0.21.0 release and blocked steps 7-8 behind it,
  # after npm had already published. A file has no such limit on any platform.
  NOTES_FILE=$(mktemp)
  printf '%s\n' "$NOTES" > "$NOTES_FILE"
  gh release create "v${VERSION}" \
    --title "v${VERSION}" \
    --notes-file "$NOTES_FILE"
  rm -f "$NOTES_FILE"
  info "GitHub release created (notes from CHANGELOG.md [${VERSION}])"
fi

# --- npm propagation gate (part of step 7, deliberately not a step of its own) ---
#
# `npm publish` returns as soon as the registry ACCEPTS the tarball, but the
# version is not immediately readable from the CDN-backed read path. The MCP
# Registry validates by READING the package, so a registry publish that runs
# straight after `npm publish` can fail with "version 'X' was not found
# (status: 404)". ssh-mcp v0.15.3 failed exactly that way, and aws-mcp did on
# three consecutive releases (2.2.0, 2.2.1, 2.2.2). Each recovered only by
# waiting and re-running, i.e. the release cost two invocations and a human
# in the loop.
#
# Polling here makes one invocation enough (ported from aws-mcp's release.sh).
# Three deliberate choices:
#
#   * npm_version_live (curl), not `npm view`. `npm view` reads the whole
#     packument, which Cloudflare's edge caches for up to 5 min (npm's own view
#     already revalidates; the staleness is the CDN), so a poll through it can
#     keep reporting the pre-publish answer well after the version is live --
#     the loop would then outlast the condition it is waiting on.
#   * The EXACT path the MCP Registry fetches (plus npm_version_live's ignored
#     cache-busting query). Its npm validator requests
#     <base>/url.PathEscape(name)/<version>, and Go's PathEscape turns the scope
#     slash into %2F (`@yawlabs%2Fpkg`, the `@` left bare). A literal-slash URL
#     reaches the same origin but can be a different CDN cache entry, so success
#     there would be a proxy rather than evidence about the path that fails.
#   * WARN, never fail, on timeout. If propagation is genuinely stuck, letting
#     mcp-publisher run produces its own precise error naming the version and
#     status; a timeout message from this loop would replace that with something
#     strictly less informative. This gate can only make the release faster,
#     never worse than it was before it existed.
if [ "${SKIP_NPM_WAIT:-}" = "1" ]; then
  warn "SKIP_NPM_WAIT=1 -- not waiting for npm to serve v${VERSION}"
elif ! command -v curl >/dev/null 2>&1; then
  warn "curl not found -- skipping the npm propagation wait; step 7 may 404 on a fresh publish"
else
  # 600 s: the @yawlabs/fetch-mcp 0.8.2 release (2026-09-29) spent 295 s of
  # the 300 s this used to be waiting for npm to serve its new version.
  NPM_WAIT_TIMEOUT_S=${NPM_WAIT_TIMEOUT_S:-600}
  NPM_WAITED_S=0
  # 5s: this is a remote read on a minutes-scale wait, so a tighter spin buys
  # nothing. (Under MSYS every `sleep` forks a process -- ~0.1s each -- which is
  # noise at this interval but the reason not to poll sub-second.)
  while [ "$NPM_WAITED_S" -lt "$NPM_WAIT_TIMEOUT_S" ]; do
    if npm_version_live; then
      break
    fi
    sleep 5
    NPM_WAITED_S=$((NPM_WAITED_S + 5))
  done
  if [ "$NPM_WAITED_S" -ge "$NPM_WAIT_TIMEOUT_S" ]; then
    warn "npm still does not serve ${PKG_NAME}@${VERSION} after ${NPM_WAIT_TIMEOUT_S}s -- continuing anyway so the registry step can report the precise error"
  elif [ "$NPM_WAITED_S" -gt 0 ]; then
    info "npm is serving v${VERSION} (waited ${NPM_WAITED_S}s for propagation)"
  else
    info "npm is already serving v${VERSION}"
  fi
fi

# =============================================================================
# Step 7: Publish to the Official MCP Registry
# =============================================================================
# Downstream catalogs (Glama, PulseMCP, mcpservers.org) auto-source from the
# Official MCP Registry; publishing here is what makes the new version visible
# to them. server.json was already bumped in step 3 so the version matches the
# tag.
# mcp_bounded <command...>: run one mcp-publisher call -- a login or a publish
# -- with a time limit, so a registry that never answers cannot hang the
# release. mcp-publisher sends with a bare Go http.Client: Go's default
# transport gives up on a dial after 30 s and on a TLS handshake after 10 s,
# but waits for the answer with no limit at all. The limit here is
# MCP_PUBLISH_TIMEOUT_S seconds (default 90; 0 turns it off), then TERM, then
# KILL MCP_PUBLISH_KILL_AFTER_S seconds later (default 10; at least 1, since
# timeout(1) reads 0 as never), through coreutils timeout(1). --foreground
# keeps mcp-publisher in the terminal's process group, so Ctrl-C still reaches
# it. Git Bash and most glibc distributions ship GNU timeout, Ubuntu 26.04 LTS
# ships uutils' compatible one (its banner also says coreutils), and macOS
# gets it as gtimeout from Homebrew coreutils. BusyBox (Alpine) and Windows'
# own timeout.exe are different programs, which is why the version banner is
# checked. Without a coreutils timeout the call runs unbounded, and a warning
# says so. A call the limit stopped exits 124 -- or 137 when the KILL was
# needed, on newer coreutils such as GNU 9.4 (Git Bash's 8.32 exits 124 even
# then) -- prints a line on stderr saying so, and sets MCP_BOUNDED_STOPPED.
mcp_timeout_setup() {
  MCP_TIMEOUT_READY=1
  MCP_PUBLISH_TIMEOUT_S="${MCP_PUBLISH_TIMEOUT_S:-90}"
  case "$MCP_PUBLISH_TIMEOUT_S" in
    '' | *[!0-9]*)
      warn "MCP_PUBLISH_TIMEOUT_S='${MCP_PUBLISH_TIMEOUT_S}' is not whole seconds -- using 90" >&2
      MCP_PUBLISH_TIMEOUT_S=90
      ;;
  esac
  local kill_after="${MCP_PUBLISH_KILL_AFTER_S:-10}"
  case "$kill_after" in
    '' | *[!0-9]*) kill_after=0 ;;
  esac
  if [ "$kill_after" -eq 0 ]; then
    warn "MCP_PUBLISH_KILL_AFTER_S='${MCP_PUBLISH_KILL_AFTER_S}' is not whole seconds above 0 -- using 10" >&2
    kill_after=10
  fi
  MCP_PUBLISH_KILL_AFTER_S="$kill_after"
  MCP_TIMEOUT_BIN=""
  local t
  for t in timeout gtimeout; do
    command -v "$t" >/dev/null 2>&1 || continue
    case "$("$t" --version 2>/dev/null || true)" in
      *coreutils*)
        MCP_TIMEOUT_BIN="$t"
        break
        ;;
    esac
  done
  if [ -z "$MCP_TIMEOUT_BIN" ]; then
    warn "Neither timeout nor gtimeout on PATH is the coreutils one -- a registry that never answers would hang the MCP Registry step" >&2
  fi
}
mcp_bounded() {
  [ -n "${MCP_TIMEOUT_READY:-}" ] || mcp_timeout_setup
  MCP_BOUNDED_STOPPED=""
  if [ -z "$MCP_TIMEOUT_BIN" ]; then
    "$@"
    return
  fi
  local rc=0
  "$MCP_TIMEOUT_BIN" --foreground -k "$MCP_PUBLISH_KILL_AFTER_S" "$MCP_PUBLISH_TIMEOUT_S" "$@" || rc=$?
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    MCP_BOUNDED_STOPPED=1
    echo "mcp-publisher did not answer within ${MCP_PUBLISH_TIMEOUT_S}s -- stopped it" >&2
  fi
  return "$rc"
}
# mcp_login_fail <message>: fail on a login that did not go through, with
# <message> -- unless the time limit stopped it. That is the registry not
# answering, not a bad credential, and the failure says so instead.
mcp_login_fail() {
  if [ -n "${MCP_BOUNDED_STOPPED:-}" ]; then
    fail "The MCP Registry did not answer the mcp-publisher login within ${MCP_PUBLISH_TIMEOUT_S}s -- npm + GitHub release succeeded, but the MCP Registry step did not. Retry the step (re-run the script) once the registry answers."
  fi
  fail "$1"
}
# The first mcp_bounded call sets the limit up; a value inherited from the
# environment must not stand in for that.
MCP_TIMEOUT_READY=""

step 7 "Publish to MCP Registry"

if [ ! -f server.json ]; then
  info "No server.json -- not an MCP server, skipping registry publish"
else
  # Post-publish smoke test: a fresh install via npx should be able to
  # execute the binary and respond to --version.
  # Catches packaging regressions (missing bin shebang, bad "files" entry,
  # broken esbuild output) before they hit real users. Run from a temp dir so
  # npx doesn't resolve our own (unbuilt) local path via the checkout's
  # package.json `bin` entry.
  SMOKE_DIR=$(mktemp -d)
  (
    cd "$SMOKE_DIR"
    # The npm propagation gate above has normally already seen the version
    # served, so this budget only covers npx's own CDN path catching up:
    # 12 attempts 10s apart (~2 min of sleeps plus each npx run). When the
    # gate timed out or was skipped, a still-missing version fails here and
    # the re-run resumes from this step. Typical case completes first try.
    ATTEMPTS=12
    SLEEP_SECONDS=10
    SMOKE_OUTPUT=""
    SMOKE_ERR="$SMOKE_DIR/npx-stderr.log"
    STARTED_AT=$(date +%s)
    for i in $(seq 1 $ATTEMPTS); do
      # PKG_NAME (derived from package.json above, not hardcoded) so renaming
      # the package doesn't leave this smoke test probing the old name.
      # stderr goes to a file, overwritten each attempt, so a real failure
      # (crash, missing file in the tarball) is shown below rather than hidden
      # behind "waiting" lines.
      if SMOKE_OUTPUT=$(npx -y "${PKG_NAME}@${VERSION}" --version 2>"$SMOKE_ERR") && [ "$SMOKE_OUTPUT" = "$VERSION" ]; then
        echo "  npx output: $SMOKE_OUTPUT (after $(( $(date +%s) - STARTED_AT ))s)"
        break
      fi
      if [ "$i" -lt "$ATTEMPTS" ]; then
        echo "  Waiting for ${PKG_NAME}@${VERSION} to be installable via npx (attempt $i/$ATTEMPTS, ${SLEEP_SECONDS}s)..."
        sleep $SLEEP_SECONDS
      fi
    done
    if [ "$SMOKE_OUTPUT" != "$VERSION" ]; then
      echo "Expected $VERSION, got '$SMOKE_OUTPUT' after $ATTEMPTS attempts ($(( $(date +%s) - STARTED_AT ))s). stderr of the last attempt:" >&2
      cat "$SMOKE_ERR" >&2 2>/dev/null || true
      exit 1
    fi
  ) || { rm -rf "$SMOKE_DIR"; fail "Smoke test failed -- published package does not respond to --version with $VERSION"; }
  rm -rf "$SMOKE_DIR"
  info "Smoke test passed"

  # mcp-publisher is PINNED, not "latest": a pinned version is what the
  # registry-error matching below was checked against, and a pinned SHA-256 is
  # what makes the download verifiable. Bump MCP_PUBLISHER_VERSION and the
  # hashes together, deliberately. The hashes are copied from that release's
  # registry_<v>_checksums.txt (which upstream signs with cosign:
  # registry_<v>_checksums.txt.sigstore.json); embedding them here means a
  # tampered or swapped release asset fails the check instead of being trusted
  # because it came from the same place as its checksum. (Probed 2026-12-08:
  # the release has no GitHub artifact attestations -- `gh attestation verify`
  # 404s -- so the embedded hash is the provenance check.) Pinned at 1.8.23
  # on 2026-12-08: 1.8.9's interactive device-flow login hung during the
  # v0.26.0 release, and 1.8.23's completed.
  #
  # The binary is cached at a path naming the version AND the os/arch, so
  # bumping the pin, or a fixed arch detection, downloads the right build
  # instead of silently reusing whatever an older run cached. Beside it,
  # <binary>.sha256 records the tarball hash it was verified against and the
  # binary's own hash; a cached binary is reused only when that sidecar names
  # the pinned tarball hash and the binary still hashes the same. A binary
  # without a sidecar (hand-copied, or cached by an older script) is replaced
  # by a fresh, verified download.
  # MCP_PUBLISHER overrides the path entirely (operator's own binary, no
  # download, no hash check -- but the version check below still runs).
  MCP_PUBLISHER_VERSION=1.8.23
  OS_RAW=$(uname -s | tr '[:upper:]' '[:lower:]')
  case "$OS_RAW" in mingw*|msys*|cygwin*) OS=windows ;; *) OS="$OS_RAW" ;; esac
  ARCH=$(mcp_publisher_arch "$OS" "$(uname -m)" "${PROCESSOR_ARCHITEW6432:-}" "${PROCESSOR_ARCHITECTURE:-}" "${PROCESSOR_IDENTIFIER:-}")
  case "${OS}_${ARCH}" in
    darwin_amd64)  MP_SHA256=6f322f40c026617fa52d12fc759a180cb39a1b5faa4f6952d214985cb5dbb734 ;;
    darwin_arm64)  MP_SHA256=8de65360d7f6334132f71418459eed525932f57f664bfaf1b9923b9df35c3a00 ;;
    linux_amd64)   MP_SHA256=d338561760933e87af6dfce4673b0b9e76d2bb7b954f8d090a9285a77a2d449c ;;
    linux_arm64)   MP_SHA256=e51a5525015dafba9ec38a5a2efc624b9a224c0a5f6263332656b6e7ed53edf8 ;;
    windows_amd64) MP_SHA256=69addf31645af2fb8f2ca488efb5176237441f4b18e36f4fd55f9520a8980bcc ;;
    windows_arm64) MP_SHA256=fb9ca557dcdcf13936b50f1ad06049c728d26c0682d99ce1ffc186bdcb2bbdd6 ;;
    *) MP_SHA256="" ;;
  esac
  mp_sha256() { (sha256sum "$1" 2>/dev/null || shasum -a 256 "$1") | awk '{print $1}'; }
  if [ -n "${MCP_PUBLISHER:-}" ]; then
    MP="$MCP_PUBLISHER"
    [ -x "$MP" ] || fail "MCP_PUBLISHER=$MP is not an executable file"
  else
    [ -n "$MP_SHA256" ] || fail "No pinned mcp-publisher checksum for ${OS}/${ARCH} -- set MCP_PUBLISHER to a binary you trust"
    MP="$HOME/.local/bin/mcp-publisher-v${MCP_PUBLISHER_VERSION}-${OS}_${ARCH}"
    MP_SIDECAR="${MP}.sha256"
    if [ -x "$MP" ]; then
      if [ -f "$MP_SIDECAR" ] \
        && [ "$(sed -n 's/^tarball=//p' "$MP_SIDECAR")" = "$MP_SHA256" ] \
        && [ "$(sed -n 's/^binary=//p' "$MP_SIDECAR")" = "$(mp_sha256 "$MP")" ]; then
        info "mcp-publisher v${MCP_PUBLISHER_VERSION} (${OS}/${ARCH}) cached at $MP, hash-verified"
      else
        warn "cached $MP has no matching ${MP_SIDECAR##*/} -- replacing it with a fresh, verified download"
        rm -f "$MP" "$MP_SIDECAR"
      fi
    fi
    if ! [ -x "$MP" ]; then
      info "mcp-publisher v${MCP_PUBLISHER_VERSION} (${OS}/${ARCH}) not cached at $MP -- downloading"
      mkdir -p "$(dirname "$MP")"
      MP_TMP=$(mktemp -d)
      # --fail: an HTTP error must fail here, not save the error page as a tarball.
      curl -fsSL --retry 2 -o "$MP_TMP/mp.tar.gz" \
        "https://github.com/modelcontextprotocol/registry/releases/download/v${MCP_PUBLISHER_VERSION}/mcp-publisher_${OS}_${ARCH}.tar.gz" \
        || { rm -rf "$MP_TMP"; fail "Failed to download mcp-publisher v${MCP_PUBLISHER_VERSION} (${OS}/${ARCH})"; }
      MP_GOT_SHA=$(mp_sha256 "$MP_TMP/mp.tar.gz")
      if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then
        rm -rf "$MP_TMP"
        fail "mcp-publisher v${MCP_PUBLISHER_VERSION} tarball SHA-256 is ${MP_GOT_SHA:-unreadable}, expected ${MP_SHA256} -- refusing to install it"
      fi
      tar xzf "$MP_TMP/mp.tar.gz" -C "$MP_TMP" || { rm -rf "$MP_TMP"; fail "Failed to extract mcp-publisher tarball"; }
      if [ -f "$MP_TMP/mcp-publisher.exe" ]; then
        mv "$MP_TMP/mcp-publisher.exe" "$MP"
      else
        mv "$MP_TMP/mcp-publisher" "$MP"
      fi
      rm -rf "$MP_TMP"
      chmod +x "$MP" 2>/dev/null || true
      # Written only after the tarball hash matched, and last, so a run that
      # dies mid-install leaves no sidecar and the next run re-downloads.
      printf 'tarball=%s\nbinary=%s\n' "$MP_SHA256" "$(mp_sha256 "$MP")" > "$MP_SIDECAR"
    fi
  fi
  # Cached or fresh, the binary must run and report the pinned version: a
  # stale or hand-replaced file at the versioned path fails here rather than
  # publishing with a client the error matching below was not checked against.
  MP_VERSION_OUT=$("$MP" --version 2>&1) || fail "mcp-publisher at $MP does not execute (--version failed) -- remove it and retry"
  case "$MP_VERSION_OUT" in
    *"mcp-publisher ${MCP_PUBLISHER_VERSION} "*) ;;
    *)
      if [ -n "${MCP_PUBLISHER:-}" ]; then
        warn "MCP_PUBLISHER=$MP reports '${MP_VERSION_OUT}', not the pinned ${MCP_PUBLISHER_VERSION} -- using it as asked"
      else
        fail "mcp-publisher at $MP reports '${MP_VERSION_OUT}', not ${MCP_PUBLISHER_VERSION} -- remove it and retry"
      fi
      ;;
  esac

  # This is the only auth path. At login the registry reads the org
  # roles the GitHub token can see, and grants io.github.YawLabs/* only to a
  # YawLabs org Owner (read:org lets a classic PAT read them; so do repo,
  # user, write:org and admin:org). It enforces the grant only at publish: a
  # token that cannot read the roles still logs in, and the publish gets a 403.
  #
  # MCP_REGISTRY_TOKEN is checked again here, at the step boundary, by the
  # same resolve_registry_auth pre-flight ran: a classic PAT (ghp_) or a stop.
  # The token goes in through MCP_GITHUB_TOKEN, scoped to this one command,
  # not on the command line: `login github --help` (v1.8.23) lists only -token
  # and -registry, but cmd/publisher/auth/github-at.go (v1.3.6 onward, still
  # v1.8.23) reads os.Getenv("MCP_GITHUB_TOKEN") when -token is empty and then
  # skips the interactive device flow (whose session could not publish an org
  # namespace). An earlier revision passed -token, which put the PAT in the
  # process list for the second the login ran. It is never echoed or logged
  # here either (the login's stdout goes to /dev/null). The prefix assignment
  # reaches mcp-publisher through mcp_bounded (a function): bash exports it to
  # the commands the function runs, and -- not in POSIX mode -- drops it after.
  resolve_registry_auth
  MCP_GITHUB_TOKEN="$MCP_REGISTRY_LOGIN_TOKEN" mcp_bounded "$MP" login github >/dev/null \
    || mcp_login_fail "mcp-publisher login failed -- its output is above. A 401 there is the registry refusing the token exchange: MCP_REGISTRY_TOKEN is invalid, expired or revoked, though the registry answers 401 when GitHub's own API fails too. A 429, a 5xx or a connection error is the registry or the network. npm + GitHub release succeeded: retry the step (re-run the script) once the cause is fixed."
  # Up to four attempts, 30 s, 60 s, then 90 s apart, and ONLY for the
  # shape waiting cures. The npm gate above reads npm from THIS machine's
  # CDN edge, so it can go green while the MCP Registry's own read still
  # lags (ctxlint v0.27.0 needed the 3rd of 3 retries, ~150 s after the
  # publish). The live registry (v1.8.1; wording from registry PR #1411)
  # answers that lag with "exists, but version '<v>' was not found
  # (status: 404)", and a bad moment on npm's side with "... Likely
  # transient, retry later" (429, 5xx, an inconclusive 404) or "failed to
  # fetch package metadata from NPM" (no status at all). Every other
  # failure -- bad server.json, namespace not owned, auth -- fails the same
  # after any wait, so it stops on the first attempt,
  # the retried cases here and below aside. A duplicate version means an
  # earlier run, or an earlier attempt of this run, already registered it:
  # the state this step wants.
  # The registry's OWN transient answers are retried on the same clock too:
  # HTTP 429, 502, 503 or 504 on the publish call. Cutting @yawlabs/mcp 1.0.17
  # (2026-09-29) met a 504 from the registry's nginx gateway while its search
  # requests were timing out -- the registry was slow, not saying no. A retry
  # is safe even when the timed-out attempt landed: it then meets the
  # duplicate-version branch below.
  # An attempt that gets no answer at all is retried on the same clock:
  # mcp_bounded (above) stops one the registry never answers, and the client
  # reports a connection that drops before or while answering as "error
  # sending request" or "error reading response". The request may have landed
  # then, so a duplicate on the retry means it did. A connection the client
  # reports as never opened -- a dial, DNS, proxy or certificate error, a TLS
  # handshake that timed out, a proxy that refused the tunnel -- is retried as
  # well, but cannot have landed, and neither can an attempt the registry
  # refused with a 429. A handshake the far end cut off reads like any other
  # drop (EOF, a reset), and is treated as one.
  MCP_PUBLISH_LOG=$(mktemp)
  MCP_DONE=false
  MCP_ATTEMPT=1
  MCP_MAX_ATTEMPTS=4
  MCP_GATEWAY_RETRIED=false
  # Already set up by the first login above; repeated here as a no-op so the
  # checks after the pipeline never depend on that login having run: the
  # attempt below runs in a pipeline's subshell, which cannot set it for them.
  [ -n "${MCP_TIMEOUT_READY:-}" ] || mcp_timeout_setup
  while true; do
    # `|| MCP_PUBLISH_RC=$?` rather than `if`: the exit code is what tells an
    # attempt the limit stopped (124, or 137 where the KILL was needed) from
    # the rest, and under pipefail it is the publisher's, not tee's.
    MCP_PUBLISH_RC=0
    mcp_bounded "$MP" publish 2>&1 | tee "$MCP_PUBLISH_LOG" || MCP_PUBLISH_RC=$?
    if [ "$MCP_PUBLISH_RC" -eq 0 ]; then
      MCP_DONE=true
      break
    fi
    if grep -qiE 'duplicate version|already exists' "$MCP_PUBLISH_LOG"; then
      if [ "$MCP_GATEWAY_RETRIED" = "true" ]; then
        info "MCP Registry refused the retry of ${VERSION} as a duplicate: an attempt of this run that got no clear answer landed"
      else
        info "MCP Registry already has ${VERSION} -- nothing to publish"
      fi
      MCP_DONE=true
      break
    fi
    # The registry's own 429/502/503/504 on the publish call, if that is what
    # this attempt got: empty otherwise. `|| true` because no match is the
    # normal case, and the failing grep would then make the assignment fail,
    # which `set -e` turns into the end of the script.
    MCP_GATEWAY_STATUS=$(grep -oE 'server returned status (429|502|503|504)([^0-9]|$)' "$MCP_PUBLISH_LOG" | head -n 1 | grep -oE '[0-9]{3}' || true)
    # No answer at all, if that is what this attempt got: empty otherwise. A
    # proxy that refuses the tunnel leaves only the rest of its status line
    # right after the quoted URL: a reason phrase that starts with a capital
    # (Go's own errors there start lower case, or are EOF), nothing at all, or
    # "unknown status code" when the line stops at the code. Matching it right
    # after the URL keeps bytes a server echoes back inside Go's own quoted
    # error text from passing for one. A refusal of any other shape reads as a
    # drop, which changes only how a later duplicate is reported.
    MCP_NO_ANSWER=""
    MCP_MAY_HAVE_LANDED=false
    if [ -n "${MCP_TIMEOUT_BIN:-}" ] && { [ "$MCP_PUBLISH_RC" -eq 124 ] || [ "$MCP_PUBLISH_RC" -eq 137 ]; }; then
      MCP_NO_ANSWER="did not answer within ${MCP_PUBLISH_TIMEOUT_S}s"
      MCP_MAY_HAVE_LANDED=true
    elif grep -q 'error sending request' "$MCP_PUBLISH_LOG" \
      && grep -qE 'dial tcp|proxyconnect|tls:|x509:|TLS handshake timeout|error sending request: [A-Z][a-z]+ "[^"]*": ( *|unknown status code|[A-Z]([a-z]|[A-Z]+[ a-z(-]).*)$' "$MCP_PUBLISH_LOG"; then
      MCP_NO_ANSWER="could not be reached"
    elif grep -qE 'error sending request|error reading response' "$MCP_PUBLISH_LOG"; then
      MCP_NO_ANSWER="dropped the connection without an answer"
      MCP_MAY_HAVE_LANDED=true
    fi
    # The not-found shape counts only when the validator's own "version '<v>'"
    # names this version. A bare version match is not enough: the registry's
    # publisher after v1.8.1 prints "Publishing <name>@<v> to" before any
    # error, and the pinned MCP_PUBLISHER_VERSION above is past that, so a
    # missing-package 404 would then buy all the waits.
    if ! { { grep -qE 'not found \(status: *[0-9]+\)' "$MCP_PUBLISH_LOG" && grep -qF "version '${VERSION}'" "$MCP_PUBLISH_LOG"; } \
        || grep -qE 'Likely transient, retry later|failed to fetch package metadata from NPM' "$MCP_PUBLISH_LOG" \
        || [ -n "$MCP_GATEWAY_STATUS" ] \
        || [ -n "$MCP_NO_ANSWER" ]; }; then
      break
    fi
    if [ "$MCP_ATTEMPT" -ge "$MCP_MAX_ATTEMPTS" ]; then break; fi
    MCP_WAIT=$((MCP_ATTEMPT * 30))
    if [ -n "$MCP_GATEWAY_STATUS" ]; then
      # A 502-504 can come after the attempt landed; a 429 refused it.
      if [ "$MCP_GATEWAY_STATUS" != 429 ]; then MCP_GATEWAY_RETRIED=true; fi
      warn "MCP Registry answered HTTP ${MCP_GATEWAY_STATUS} itself -- busy or timing out, not a verdict -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    elif [ -n "$MCP_NO_ANSWER" ]; then
      if [ "$MCP_MAY_HAVE_LANDED" = true ]; then MCP_GATEWAY_RETRIED=true; fi
      warn "MCP Registry ${MCP_NO_ANSWER} -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    else
      warn "MCP Registry cannot see ${PKG_NAME}@${VERSION} on npm yet -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    fi
    sleep "$MCP_WAIT"
    # A fresh registry session before every retry: sessions last 5 minutes,
    # and an attempt that meets a timing-out gateway spends the gateway's own
    # timeout before its 504 arrives, so the waits plus four slow attempts can
    # outlast the session the login above issued -- and an expired session is
    # a 401 that fails the step. The PAT itself is static, so logging in with
    # it again is what refreshes the session.
    MCP_GITHUB_TOKEN="$MCP_REGISTRY_LOGIN_TOKEN" mcp_bounded "$MP" login github >/dev/null \
      || warn "mcp-publisher login refresh failed -- the next attempt may be refused as unauthorized"
    MCP_ATTEMPT=$((MCP_ATTEMPT + 1))
  done
  # The registry decides the namespace grant at login, from the org roles the
  # token can read, but enforces it only at publish: a token that cannot read
  # YawLabs org roles, or whose owner is not a YawLabs org Owner, logs in fine
  # and is refused here with a 403.
  MCP_REFUSED_NAMESPACE=false
  if grep -q 'server returned status 403' "$MCP_PUBLISH_LOG"; then MCP_REFUSED_NAMESPACE=true; fi
  # A 401 on publish is an expired or rejected registry session.
  MCP_UNAUTHORIZED=false
  if grep -qE 'status:? *401([^0-9]|$)' "$MCP_PUBLISH_LOG"; then MCP_UNAUTHORIZED=true; fi
  rm -f "$MCP_PUBLISH_LOG"
  if [ "$MCP_DONE" = "true" ]; then
    info "Published to MCP Registry"
  else
    if [ "$MCP_UNAUTHORIZED" = true ]; then
      warn "A 401 on publish: the registry session from the login above expired or was refused -- re-run the script to log in again."
    fi
    if [ "$MCP_REFUSED_NAMESPACE" = true ]; then
      warn "A 403 on publish is the registry refusing the io.github.YawLabs namespace. It grants that namespace only to a YawLabs org Owner whose token can read org roles: a classic PAT (ghp_) with the read:org scope (repo, user, write:org or admin:org also work). The interactive 'mcp-publisher login github' session cannot read org roles at all. The membership does not have to be public, whatever the registry's own message says."
    fi
    fail "mcp-publisher publish failed -- npm + GitHub release succeeded, but the MCP Registry did not. Retry the step (re-run the script) once the cause is identified."
  fi
fi

# =============================================================================
# Step 8: Verify
# =============================================================================
step 8 "Verify"

# A short poll, not the 600 s this used to allow: by here the npm propagation
# gate has waited for the version and step 7's npx smoke test has installed
# it, so npm is already known to serve it. The poll only rides out a CDN edge
# blip on this read; 12 tries 5s apart (~55 s of sleeps), and a miss only
# warns. (A repo without server.json skips step 7, but the gate still ran.)
NPM_VERSION=""
for i in $(seq 1 12); do
  if npm_version_live; then NPM_VERSION="$VERSION"; break; fi
  if [ "$i" -lt 12 ]; then sleep 5; fi
done
if [ "$NPM_VERSION" = "$VERSION" ]; then
  info "npm: ${PKG_NAME}@${NPM_VERSION}"
else
  warn "npm shows ${NPM_VERSION:-nothing} (expected $VERSION — may still be propagating)"
fi

PKG_VERSION=$(node -p "require('./package.json').version")
if [ "$PKG_VERSION" = "$VERSION" ]; then
  info "package.json: ${PKG_VERSION}"
else
  warn "package.json shows ${PKG_VERSION} (expected $VERSION)"
fi

if git tag -l "v${VERSION}" | grep -q "v${VERSION}"; then
  info "git tag: v${VERSION}"
else
  warn "git tag v${VERSION} not found"
fi

# Provenance attestation check -- npm attaches sigstore attestations only when
# `npm publish --provenance` runs inside a supported CI environment. That path
# is dormant here (no workflows since 14ef069), so this block never runs today
# and every shipped version is unattested by design; it is kept in step with
# the IS_CI branches so a future re-added tag workflow gets the check for free.
# Workstation releases publish without --provenance, so a missing attestation
# there is expected, not a regression.
if [ "$IS_CI" = "true" ]; then
  ATTEST=$(npm view "${PKG_NAME}@${VERSION}" dist.attestations.provenance.predicateType 2>/dev/null || echo "")
  if [ -n "$ATTEST" ]; then
    info "provenance attestation: $ATTEST"
  else
    warn "no provenance attestation found on v${VERSION} (expected in CI publish)"
  fi
fi

# =============================================================================
# Done
# =============================================================================
echo ""
echo -e "${GREEN}  v${VERSION} released successfully!${NC}"
echo ""
echo -e "  npm: https://www.npmjs.com/package/${PKG_NAME}"
# From package.json's repository (string or {url}), normalized to
# https://github.com/<owner>/<repo>, so a rename or fork does not print a
# link to the old repo. Read here, at the end, like every other value the
# summary reports.
REPO_URL=$(node -p "const r=require('./package.json').repository; String((r && (r.url || r)) || '').replace(/^git\+/, '').replace(/^git@github\.com:/, 'https://github.com/').replace(/^github:/, 'https://github.com/').replace(/\.git$/, '')")
if [ -n "$REPO_URL" ]; then
  echo -e "  git: ${REPO_URL}/releases/tag/v${VERSION}"
fi
echo ""
