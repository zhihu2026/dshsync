#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SIBLINGS="$(cd "$ROOT/.." && pwd)"
ROOT_TARGET="${HARNESS_DIR:-$(mktemp -d /tmp/dshsync-m6-harness.XXXXXX)}"
mkdir -p "$ROOT_TARGET"
HARNESS="$(mktemp -d "$ROOT_TARGET/run.XXXXXX")"

mkdir -p "$HARNESS/src" "$HARNESS/test"
M4_REPO="${M4_WORKTREE:-$SIBLINGS/wt-4}"
M5_REPO="${M5_WORKTREE:-$ROOT}"
# The M4 capture is the fallback for a checkout that carries no snapshot
# module. A checkout that has one uses it, so the isolated suite always
# exercises the exact capture under review: the omissions it states are the
# identity the sync layer matches against.
M4_SHA_EXPECTED="${M4_SHA:-33d717e}"
# The pin that issues the ordinary committed proof. The matrix in
# test/sync/m25-m13-integration.harness.mjs requires that proof, so a
# regression in the Desktop side fails the suite instead of silently turning
# every ordinary scenario into a pending one.
#
# The pin also carries the Desktop side of the follower's exact registry
# install: the dedicated stage parent is created before the first staging
# copy, and a parent that cannot hold the copy fails in a typed way, so
# test/sync/m36-follower-stage-root.harness.mjs exercises the fixed
# transaction rather than the older one.
#
# The pin is M13 as merged into main, taken from this repository: the merged
# commit carries src/desktop and test/desktop/helpers.mjs, so the harness no
# longer depends on a disposable M13 worktree being present. M5_WORKTREE and
# M5_SHA still override it for diagnosis against another candidate.
M5_SHA_EXPECTED="${M5_SHA:-03c6fb5a5bb7f79b4f1d9bc0a2be184c15ddc833}"
M10_SHA_EXPECTED="${M10_SHA:-f727960}"
if ! git -C "$M5_REPO" cat-file -e "$M5_SHA_EXPECTED^{commit}" 2>/dev/null; then echo "M5 pinned commit unavailable: $M5_SHA_EXPECTED" >&2; exit 2; fi
if ! git -C "$ROOT" cat-file -e "$M10_SHA_EXPECTED^{commit}" 2>/dev/null; then echo "M10 pinned commit unavailable: $M10_SHA_EXPECTED" >&2; exit 2; fi
trap 'rm -rf "$HARNESS"' EXIT
cp -R "$ROOT/src/sync" "$HARNESS/src/sync"
cp -R "$ROOT/test/sync" "$HARNESS/test/sync"

if [ -d "$ROOT/src/plan" ]; then
  cp -R "$ROOT/src/plan" "$HARNESS/src/plan"
else
  cp -R "$SIBLINGS/wt-3/src/plan" "$HARNESS/src/plan"
fi
git -C "$ROOT" archive "$M10_SHA_EXPECTED" src/vault test/vault | tar -x -C "$HARNESS"
M4_REPO="${M4_WORKTREE:-$SIBLINGS/wt-4}"
M5_REPO="${M5_WORKTREE:-$ROOT}"
archive_pinned_snapshot() {
  if ! git -C "$M4_REPO" cat-file -e "$M4_SHA_EXPECTED^{commit}" 2>/dev/null; then
    echo "M4 pinned commit unavailable: $M4_SHA_EXPECTED" >&2
    exit 2
  fi
  git -C "$M4_REPO" archive "$M4_SHA_EXPECTED" src/snapshot | tar -x -C "$HARNESS"
}
# An explicit M4_SHA is a diagnostic override and always wins; otherwise the
# branch capture under review is used when the checkout has one.
if [ -n "${M4_SHA:-}" ]; then
  archive_pinned_snapshot
elif [ -d "$ROOT/src/snapshot" ]; then
  cp -R "$ROOT/src/snapshot" "$HARNESS/src/snapshot"
else
  archive_pinned_snapshot
fi
git -C "$M5_REPO" archive "$M5_SHA_EXPECTED" src/desktop test/desktop/helpers.mjs | tar -x -C "$HARNESS"
# Exercise the candidate writer protocol against the pinned Desktop baseline.
# Explicit M5 overrides remain a way to test a different writer unchanged.
if [ -z "${M5_SHA:-}" ] && [ -z "${M5_WORKTREE:-}" ]; then
  cp "$ROOT/src/desktop/transaction.mjs" "$ROOT/src/desktop/journal.mjs" "$HARNESS/src/desktop/"
fi
git -C "$ROOT" show 03c6fb5a5bb7f79b4f1d9bc0a2be184c15ddc833:src/sync/engine.mjs > "$HARNESS/src/sync/engine-legacy.mjs"
export DSHSYNC_M16_LEGACY_ENGINE="$HARNESS/src/sync/engine-legacy.mjs"


echo "harness: $HARNESS"
cd "$HARNESS"
node --test test/sync/*.test.mjs test/sync/reviewer-c-probes.harness.mjs test/sync/review-m4-m5-effects.harness.mjs test/sync/m12-receipt.harness.mjs test/sync/m13-preflight.harness.mjs test/sync/m14-recovery.harness.mjs test/sync/m15-scope.harness.mjs test/sync/m16-recovery.harness.mjs test/sync/m17-identity.harness.mjs test/sync/reviewer-l-ordinary.mjs test/sync/m18-passphrase-bytes.harness.mjs test/sync/m19-recovery-proofs.harness.mjs test/sync/m20-recovery-gates.harness.mjs test/sync/m21-ancestry-and-activation.harness.mjs test/sync/m22-attempt-identity.harness.mjs test/sync/m23-ownership-states.harness.mjs test/sync/m24-local-digest-proof.harness.mjs test/sync/m25-m13-integration.harness.mjs test/sync/m27-prebound-fallback.harness.mjs test/sync/m28-raw-before-and-proof-types.harness.mjs test/sync/m30-recovery-guards.harness.mjs test/sync/m31-settlement-boundary.harness.mjs test/sync/m32-completion-evidence.harness.mjs test/sync/m33-publish-identity.harness.mjs test/sync/m34-publish-evidence.harness.mjs test/sync/m35-unknown-outcome.harness.mjs test/sync/m36-follower-stage-root.harness.mjs test/sync/m37-first-pull-replay.harness.mjs
