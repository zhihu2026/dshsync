#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SIBLINGS="$(cd "$ROOT/.." && pwd)"
ROOT_TARGET="${HARNESS_DIR:-$(mktemp -d /tmp/dshsync-m6-harness.XXXXXX)}"
HARNESS="$ROOT_TARGET/run-$(date +%s)-$$"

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


echo "harness: $HARNESS"
cd "$HARNESS"
node --test test/sync/*.test.mjs
