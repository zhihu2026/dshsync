#!/bin/sh
# Build-time only. App/target machines run the committed universal binary and
# need no compiler. Record the artifact with verify-native.sh before packaging.
set -eu
cd "$(dirname "$0")"
SDK="$(xcrun --show-sdk-path)"
clang -O2 -Wall -Wextra \
  -arch arm64 -arch x86_64 \
  -isysroot "$SDK" \
  -mmacosx-version-min=12.0 \
  -o anchor-read anchor_read.c
chmod 0755 anchor-read
echo "built with $(clang --version | head -1)"
echo "sdk: $SDK"
lipo -info anchor-read
shasum -a 256 anchor_read.c
shasum -a 256 anchor-read
