#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SIBLINGS="$(cd "$ROOT/.." && pwd)"
HARNESS="${HARNESS_DIR:-$(mktemp -d /tmp/dshsync-m6-harness.XXXXXX)}"

rm -rf "$HARNESS"
mkdir -p "$HARNESS/src" "$HARNESS/test"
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
if [ -d "$ROOT/src/snapshot" ]; then
  cp -R "$ROOT/src/snapshot" "$HARNESS/src/snapshot"
else
  cp -R "${M4_WORKTREE:-$SIBLINGS/wt-4}/src/snapshot" "$HARNESS/src/snapshot"
fi


echo "harness: $HARNESS"
cd "$HARNESS"
node --test test/sync/*.test.mjs
