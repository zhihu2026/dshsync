#!/bin/sh
# Check the committed artifact consumers rely on: executable mode, universal
# slices, and source-to-artifact hashes recorded after the build.
set -eu
cd "$(dirname "$0")"
test -x anchor-read
lipo -info anchor-read | grep -q arm64
lipo -info anchor-read | grep -q x86_64
shasum -a 256 -c BUILD.sha256
