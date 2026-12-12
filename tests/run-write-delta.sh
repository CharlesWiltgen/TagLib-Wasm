#!/usr/bin/env bash
# Build pinned TagLib (when absent) and run the write-delta contract tests.
#
# These tests pin src/capi/taglib_write_delta.h (the format table, the
# clear-vs-write owner set, and the preflight contract) and
# src/capi/taglib_id3v2_delta.h (ID3v2 targeted mutation). They run outside
# `pnpm exec vp test`, against the same native TagLib build as the
# write-semantics matrix.
#
# Build and run: bash tests/run-write-delta.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEST_SRC="$SCRIPT_DIR/capi/write-delta.test.cpp"
ID3V2_TEST_SRC="$SCRIPT_DIR/capi/write-id3v2.test.cpp"

# shellcheck source=tests/native-taglib.sh
source "$SCRIPT_DIR/native-taglib.sh"

BIN="$NATIVE_TAGLIB_BUILD_ROOT/write-delta.test"
ID3V2_BIN="$NATIVE_TAGLIB_BUILD_ROOT/write-id3v2.test"

native_taglib_ensure
native_taglib_compile "$TEST_SRC" "$BIN"
native_taglib_compile "$ID3V2_TEST_SRC" "$ID3V2_BIN"

echo "==> Running write-delta contract tests"
"$BIN"

echo "==> Running ID3v2 targeted-mutation contract tests"
"$ID3V2_BIN"
