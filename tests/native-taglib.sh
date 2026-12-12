#!/usr/bin/env bash
# Shared native TagLib build for the C++ contract tests.
#
# Source this file from a runner (tests/run-write-semantics.sh,
# tests/run-write-delta.sh). It defines the build paths and two functions:
#
#   native_taglib_ensure   build + install pinned TagLib when missing or stale
#   native_taglib_compile  compile one or more .cpp files against the install tree
#
# The recipe (also recorded in tests/capi/README-write-semantics.md):
#   cmake -S lib/taglib -B build/taglib-native/taglib \
#     -DCMAKE_BUILD_TYPE=Release \
#     -DCMAKE_INSTALL_PREFIX=build/taglib-native/install \
#     -DBUILD_SHARED_LIBS=OFF -DWITH_ZLIB=OFF \
#     -DBUILD_TESTING=OFF -DBUILD_EXAMPLES=OFF -DBUILD_BINDINGS=OFF
#   cmake --build build/taglib-native/taglib --parallel
#   cmake --install build/taglib-native/taglib
#
# BUILD_BINDINGS=OFF is required on a machine without the bindings toolchain
# (TagLib defaults it to ON); BUILD_TESTING=OFF avoids CppUnit; WITH_ZLIB=OFF
# removes the only external library. The install tree is used because the
# headers include each other by bare name and need the generated
# taglib_config.h, which only the install step collects in one directory.
#
# The install tree is keyed on the submodule commit: an existing tree is
# reused, a pin bump wipes and rebuilds it. CI caches build/taglib-native on
# the same SHA.

NATIVE_TAGLIB_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NATIVE_TAGLIB_PROJECT_ROOT="$(dirname "$NATIVE_TAGLIB_SCRIPT_DIR")"
NATIVE_TAGLIB_SRC="$NATIVE_TAGLIB_PROJECT_ROOT/lib/taglib"
NATIVE_TAGLIB_BUILD_ROOT="$NATIVE_TAGLIB_PROJECT_ROOT/build/taglib-native"
NATIVE_TAGLIB_BUILD="$NATIVE_TAGLIB_BUILD_ROOT/taglib"
NATIVE_TAGLIB_INSTALL="$NATIVE_TAGLIB_BUILD_ROOT/install"
NATIVE_TAGLIB_STAMP="$NATIVE_TAGLIB_BUILD_ROOT/taglib-rev"

native_taglib_jobs() {
    if command -v nproc >/dev/null 2>&1; then
        nproc
    elif command -v sysctl >/dev/null 2>&1; then
        sysctl -n hw.ncpu
    else
        echo 2
    fi
}

native_taglib_cxx() {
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

native_taglib_ensure() {
    local rev
    rev="$(git -C "$NATIVE_TAGLIB_SRC" rev-parse HEAD)"
    if [ ! -f "$NATIVE_TAGLIB_INSTALL/lib/libtag.a" ] ||
        [ "$(cat "$NATIVE_TAGLIB_STAMP" 2>/dev/null)" != "$rev" ]; then
        echo "==> Building TagLib $rev into build/taglib-native/"
        rm -rf "$NATIVE_TAGLIB_BUILD_ROOT"
        mkdir -p "$NATIVE_TAGLIB_BUILD_ROOT"
        cmake -S "$NATIVE_TAGLIB_SRC" -B "$NATIVE_TAGLIB_BUILD" \
            -DCMAKE_BUILD_TYPE=Release \
            -DCMAKE_INSTALL_PREFIX="$NATIVE_TAGLIB_INSTALL" \
            -DBUILD_SHARED_LIBS=OFF \
            -DWITH_ZLIB=OFF \
            -DBUILD_TESTING=OFF \
            -DBUILD_EXAMPLES=OFF \
            -DBUILD_BINDINGS=OFF
        cmake --build "$NATIVE_TAGLIB_BUILD" --parallel "$(native_taglib_jobs)"
        cmake --install "$NATIVE_TAGLIB_BUILD"
        echo "$rev" > "$NATIVE_TAGLIB_STAMP"
    else
        echo "==> Reusing TagLib $rev already built in build/taglib-native/"
    fi
}

# native_taglib_compile <output binary> <source.cpp>...
native_taglib_compile() {
    local output="$1"
    local sources=("${@:2}")
    local cxx
    cxx="$(native_taglib_cxx)"
    echo "==> Compiling ${sources[*]} with $cxx"
    "$cxx" -std=c++17 -O2 -Wall -Wextra -Werror=return-type \
        -DTAGLIB_STATIC \
        -I"$NATIVE_TAGLIB_PROJECT_ROOT/src/capi" \
        -I"$NATIVE_TAGLIB_INSTALL/include/taglib" \
        "${sources[@]}" \
        "$NATIVE_TAGLIB_INSTALL/lib/libtag.a" \
        -o "$output"
}
