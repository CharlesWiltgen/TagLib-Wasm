#!/usr/bin/env bash
# Build pinned TagLib natively and run the write-semantics characterization probes.
#
# These probes document the behavior of the pinned TagLib submodule
# (lib/taglib). They are NOT a product contract: update an expectation only
# when the submodule pin changes, and record why in
# tests/capi/README-write-semantics.md.
#
# Build recipe (recorded here because it is the only place it is written down):
#   cmake -S lib/taglib -B build/taglib-native/taglib \
#     -DCMAKE_BUILD_TYPE=Release \
#     -DCMAKE_INSTALL_PREFIX=build/taglib-native/install \
#     -DBUILD_SHARED_LIBS=OFF -DWITH_ZLIB=OFF \
#     -DBUILD_TESTING=OFF -DBUILD_EXAMPLES=OFF -DBUILD_BINDINGS=OFF
#   cmake --build build/taglib-native/taglib --parallel
#   cmake --install build/taglib-native/taglib
#   <CXX> -std=c++17 tests/capi/write-semantics.test.cpp \
#     -Ibuild/taglib-native/install/include/taglib \
#     build/taglib-native/install/lib/libtag.a
#
# The installed static library is rebuilt only when the submodule commit
# changes (stamp file), so repeated runs reuse it.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
TAGLIB_SRC="$PROJECT_ROOT/lib/taglib"
BUILD_ROOT="$PROJECT_ROOT/build/taglib-native"
TAGLIB_BUILD="$BUILD_ROOT/taglib"
INSTALL_DIR="$BUILD_ROOT/install"
STAMP="$BUILD_ROOT/taglib-rev"
BIN="$BUILD_ROOT/write-semantics.test"
PROBE_SRC="$SCRIPT_DIR/capi/write-semantics.test.cpp"

submodule_rev() {
    git -C "$TAGLIB_SRC" rev-parse HEAD
}

jobs() {
    if command -v nproc >/dev/null 2>&1; then
        nproc
    elif command -v sysctl >/dev/null 2>&1; then
        sysctl -n hw.ncpu
    else
        echo 2
    fi
}

pick_compiler() {
    if [ -n "${CXX:-}" ]; then
        echo "$CXX"
    elif command -v clang++ >/dev/null 2>&1; then
        command -v clang++
    elif command -v g++ >/dev/null 2>&1; then
        command -v g++
    else
        echo "error: no C++ compiler found (set CXX or install clang++/g++)" >&2
        exit 1
    fi
}

REV="$(submodule_rev)"
if [ ! -f "$INSTALL_DIR/lib/libtag.a" ] || [ "$(cat "$STAMP" 2>/dev/null)" != "$REV" ]; then
    echo "==> Building TagLib $REV into build/taglib-native/"
    rm -rf "$BUILD_ROOT"
    mkdir -p "$BUILD_ROOT"
    cmake -S "$TAGLIB_SRC" -B "$TAGLIB_BUILD" \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_INSTALL_PREFIX="$INSTALL_DIR" \
        -DBUILD_SHARED_LIBS=OFF \
        -DWITH_ZLIB=OFF \
        -DBUILD_TESTING=OFF \
        -DBUILD_EXAMPLES=OFF \
        -DBUILD_BINDINGS=OFF
    cmake --build "$TAGLIB_BUILD" --parallel "$(jobs)"
    cmake --install "$TAGLIB_BUILD"
    echo "$REV" > "$STAMP"
else
    echo "==> Reusing TagLib $REV already built in build/taglib-native/"
fi

CXX_BIN="$(pick_compiler)"
echo "==> Compiling $PROBE_SRC with $CXX_BIN"
"$CXX_BIN" -std=c++17 -O2 -Wall -Wextra -Werror=return-type \
    -DTAGLIB_STATIC \
    -I"$INSTALL_DIR/include/taglib" \
    "$PROBE_SRC" \
    "$INSTALL_DIR/lib/libtag.a" \
    -o "$BIN"

echo "==> Running write-semantics probes"
"$BIN"
