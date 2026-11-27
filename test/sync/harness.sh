#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SIBLINGS="$(cd "$ROOT/.." && pwd)"
ROOT_TARGET="${HARNESS_DIR:-$(mktemp -d /tmp/dshsync-m6-harness.XXXXXX)}"
mkdir -p "$ROOT_TARGET"
HARNESS="$(mktemp -d "$ROOT_TARGET/run.XXXXXX")"

mkdir -p "$HARNESS/src" "$HARNESS/test"
trap 'rm -rf "$HARNESS"' EXIT
cp -R "$ROOT/src/sync" "$HARNESS/src/sync"
cp -R "$ROOT/test/sync" "$HARNESS/test/sync"

if [ -d "$ROOT/src/plan" ]; then
  cp -R "$ROOT/src/plan" "$HARNESS/src/plan"
else
  cp -R "$SIBLINGS/wt-3/src/plan" "$HARNESS/src/plan"
fi
if [ -d "$ROOT/src/vault" ]; then
  cp -R "$ROOT/src/vault" "$HARNESS/src/vault"
else
  cp -R "${M2_WORKTREE:-$SIBLINGS/wt-2}/src/vault" "$HARNESS/src/vault"
fi
if [ -d "$ROOT/src/desktop" ]; then
  cp -R "$ROOT/src/desktop" "$HARNESS/src/desktop"
elif [ -d "$SIBLINGS/wt-5/src/desktop" ]; then
  cp -R "${M5_WORKTREE:-$SIBLINGS/wt-5}/src/desktop" "$HARNESS/src/desktop"
fi
if [ -d "$ROOT/src/snapshot" ]; then
  cp -R "$ROOT/src/snapshot" "$HARNESS/src/snapshot"
else
  cp -R "${M4_WORKTREE:-$SIBLINGS/wt-4}/src/snapshot" "$HARNESS/src/snapshot"
fi


M4_SHA_EXPECTED="${M4_SHA:-dc69e177d88caceacdaaa0d1da76def468bebb29}"
M5_SHA_EXPECTED="${M5_SHA:-a663df64141655df79c6ee605fa0be171c3e376c}"
actual_m4="$(git -C "${M4_WORKTREE:-$SIBLINGS/wt-4}" rev-parse HEAD)"
actual_m5="$(git -C "${M5_WORKTREE:-$SIBLINGS/wt-5}" rev-parse HEAD)"
if [ "$actual_m4" != "$M4_SHA_EXPECTED" ]; then echo "M4 pin mismatch: expected $M4_SHA_EXPECTED got $actual_m4" >&2; exit 2; fi
if [ "$actual_m5" != "$M5_SHA_EXPECTED" ]; then echo "M5 pin mismatch: expected $M5_SHA_EXPECTED got $actual_m5" >&2; exit 2; fi
if [ ! -d "$HARNESS/src/snapshot" ] || [ ! -d "$HARNESS/src/desktop" ]; then echo "required M4/M5 modules missing" >&2; exit 2; fi

echo "harness: $HARNESS"
cd "$HARNESS"
node --test test/sync/*.test.mjs
