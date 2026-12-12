#!/usr/bin/env bash
# Build pinned TagLib natively and run the write-semantics characterization probes.
#
# These probes document the behavior of the pinned TagLib submodule
# (lib/taglib). They are NOT a product contract: update an expectation only
# when the submodule pin changes, and record why in
# tests/capi/README-write-semantics.md.
#
# The build recipe lives in tests/native-taglib.sh (shared with
# tests/run-write-delta.sh), which rebuilds only when the submodule commit
# changes (stamp file), so repeated runs reuse the installed static library.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROBE_SRC="$SCRIPT_DIR/capi/write-semantics.test.cpp"

# shellcheck source=tests/native-taglib.sh
source "$SCRIPT_DIR/native-taglib.sh"

native_taglib_ensure
native_taglib_compile "$PROBE_SRC" "$NATIVE_TAGLIB_BUILD_ROOT/write-semantics.test"

echo "==> Running write-semantics probes"
"$NATIVE_TAGLIB_BUILD_ROOT/write-semantics.test"
