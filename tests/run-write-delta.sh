#!/usr/bin/env bash
# Build pinned TagLib (when absent) and run the write-delta contract tests.
#
# These tests pin src/capi/taglib_write_delta.h (the format table, the
# clear-vs-write owner set, and the preflight contract),
# src/capi/taglib_id3v2_delta.h (ID3v2 targeted mutation),
# src/capi/taglib_ape_delta.h (APE targeted mutation),
# src/capi/taglib_info_delta.h (RIFF INFO targeted mutation),
# src/capi/taglib_delta_dispatch.cpp (the native dispatcher and FLAC
# no-Xiph-block reconciliation) and src/capi/taglib_intpair.h (the track/disc
# pair normalization). They run outside `pnpm exec vp test`, against the same
# native TagLib build as the write-semantics matrix.
#
# Build and run: bash tests/run-write-delta.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEST_SRC="$SCRIPT_DIR/capi/write-delta.test.cpp"
ID3V2_TEST_SRC="$SCRIPT_DIR/capi/write-id3v2.test.cpp"
APE_TEST_SRC="$SCRIPT_DIR/capi/write-ape.test.cpp"
INFO_TEST_SRC="$SCRIPT_DIR/capi/write-info.test.cpp"
DISPATCH_TEST_SRC="$SCRIPT_DIR/capi/write-dispatch.test.cpp"
INTPAIR_TEST_SRC="$SCRIPT_DIR/capi/write-intpair.test.cpp"
DISPATCH_SRC="$SCRIPT_DIR/../src/capi/taglib_delta_dispatch.cpp"

# shellcheck source=tests/native-taglib.sh
source "$SCRIPT_DIR/native-taglib.sh"

BIN="$NATIVE_TAGLIB_BUILD_ROOT/write-delta.test"
ID3V2_BIN="$NATIVE_TAGLIB_BUILD_ROOT/write-id3v2.test"
APE_BIN="$NATIVE_TAGLIB_BUILD_ROOT/write-ape.test"
INFO_BIN="$NATIVE_TAGLIB_BUILD_ROOT/write-info.test"
DISPATCH_BIN="$NATIVE_TAGLIB_BUILD_ROOT/write-dispatch.test"
INTPAIR_BIN="$NATIVE_TAGLIB_BUILD_ROOT/write-intpair.test"

native_taglib_ensure

# The table test calls preflight_delta(), which lives in the dispatcher.
native_taglib_compile "$BIN" "$TEST_SRC" "$DISPATCH_SRC"
native_taglib_compile "$ID3V2_BIN" "$ID3V2_TEST_SRC"
native_taglib_compile "$APE_BIN" "$APE_TEST_SRC"
native_taglib_compile "$INFO_BIN" "$INFO_TEST_SRC"
native_taglib_compile "$DISPATCH_BIN" "$DISPATCH_TEST_SRC" "$DISPATCH_SRC"
native_taglib_compile "$INTPAIR_BIN" "$INTPAIR_TEST_SRC"

echo "==> Running write-delta contract tests"
"$BIN"

echo "==> Running ID3v2 targeted-mutation contract tests"
"$ID3V2_BIN"

echo "==> Running APE targeted-mutation contract tests"
"$APE_BIN"

echo "==> Running RIFF INFO targeted-mutation contract tests"
"$INFO_BIN"

echo "==> Running native dispatcher contract tests"
"$DISPATCH_BIN"

echo "==> Running int-pair normalization contract tests"
"$INTPAIR_BIN"
