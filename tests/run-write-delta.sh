#!/usr/bin/env bash
# Build pinned TagLib (when absent) and run the write-delta contract tests.
#
# These tests pin src/capi/taglib_write_delta.h: the format table, the
# clear-vs-write owner set, and the preflight contract. They run outside
# `pnpm exec vp test`, against the same native TagLib build as the
# write-semantics matrix.
#
# Build and run: bash tests/run-write-delta.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEST_SRC="$SCRIPT_DIR/capi/write-delta.test.cpp"

# shellcheck source=tests/native-taglib.sh
source "$SCRIPT_DIR/native-taglib.sh"

BIN="$NATIVE_TAGLIB_BUILD_ROOT/write-delta.test"

native_taglib_ensure
native_taglib_compile "$TEST_SRC" "$BIN"

echo "==> Running write-delta contract tests"
"$BIN"
