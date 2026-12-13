#!/bin/bash
# Phase 1: Build script for WASI SDK toolchain
# Compiles TagLib and C API for server/CLI environments

set -e

# Colors for output
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

echo "🔨 Building TagLib-Wasm with WASI SDK"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# Setup paths
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
SRC_DIR="$PROJECT_ROOT/src/capi"
TAGLIB_DIR="$PROJECT_ROOT/lib/taglib"
BUILD_DIR="$PROJECT_ROOT/build/wasi"
DIST_DIR="$PROJECT_ROOT/dist/wasi"

# Extract TagLib version from source header
TAGLIB_HEADER="$TAGLIB_DIR/taglib/toolkit/taglib.h"
TAGLIB_MAJOR=$(grep '#define TAGLIB_MAJOR_VERSION' "$TAGLIB_HEADER" | awk '{print $3}')
TAGLIB_MINOR=$(grep '#define TAGLIB_MINOR_VERSION' "$TAGLIB_HEADER" | awk '{print $3}')
TAGLIB_PATCH=$(grep '#define TAGLIB_PATCH_VERSION' "$TAGLIB_HEADER" | awk '{print $3}')
TAGLIB_VER="${TAGLIB_MAJOR}.${TAGLIB_MINOR}.${TAGLIB_PATCH}"
echo -e "${BLUE}TagLib version: ${TAGLIB_VER}${NC}"

# Source WASI environment
source "$SCRIPT_DIR/wasi-env.sh"

# Check for WASI SDK
if [ -z "$WASI_SDK_PATH" ] || [ ! -f "$WASI_SDK_PATH/bin/clang++" ]; then
    echo -e "${RED}❌ WASI SDK not found.${NC}"
    echo "Please run: ./build/setup-wasi-sdk.sh"
    exit 1
fi

echo "Found WASI SDK: $WASI_SDK_PATH"
"$WASI_SDK_PATH/bin/clang++" --version | head -1

# Create build directories
mkdir -p "$BUILD_DIR/taglib"
mkdir -p "$DIST_DIR"

# Step 0.5: Build zlib for WASI (needed for compressed ID3v2 frames)
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "📦 Step 0.5: Building zlib for WASI"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

ZLIB_VERSION="1.4"
# sha256 of zlib-${ZLIB_VERSION}.tar.gz — identical from zlib.net and the
# GitHub release mirror. The downloader validates the payload against it, so a
# mirror serving different bytes fails the build instead of shipping them.
ZLIB_SHA256="02dd159783677a749c04adbdd02b55b8a2bcc7e054f51b76b549199a916ad584"
ZLIB_BUILD_DIR="$BUILD_DIR/zlib"

if [ ! -f "$ZLIB_BUILD_DIR/libz.a" ]; then
    ZLIB_SRC_DIR="$BUILD_DIR/zlib-src"
    if [ ! -f "$ZLIB_SRC_DIR/CMakeLists.txt" ]; then
        rm -rf "$ZLIB_SRC_DIR"
        echo "Downloading zlib $ZLIB_VERSION..."
        # curl -f alone is not enough: a mirror can answer an HTML error page
        # with HTTP 200, which then dies in tar with "not in gzip format"
        # (taglib-71u1). Validate the payload is real gzip and retry both
        # mirrors before giving up.
        sha256_of() {
            if command -v sha256sum >/dev/null 2>&1; then
                sha256sum "$1" | awk '{print $1}'
            else
                shasum -a 256 "$1" | awk '{print $1}'
            fi
        }
        download_zlib() {
            local url="$1" out="$2" attempt got
            for attempt in 1 2 3; do
                if curl -sfL "$url" -o "$out" && gzip -t "$out" 2>/dev/null; then
                    got="$(sha256_of "$out")"
                    if [ "$got" = "$ZLIB_SHA256" ]; then
                        return 0
                    fi
                    echo "  (zlib checksum mismatch: got $got, expected $ZLIB_SHA256)"
                fi
                echo "  (zlib download attempt $attempt failed, retrying...)"
                sleep 2
            done
            return 1
        }
        download_zlib "https://zlib.net/zlib-${ZLIB_VERSION}.tar.gz" "$BUILD_DIR/zlib.tar.gz" \
            || download_zlib "https://github.com/madler/zlib/releases/download/v${ZLIB_VERSION}/zlib-${ZLIB_VERSION}.tar.gz" "$BUILD_DIR/zlib.tar.gz" \
            || { echo "❌ Failed to download zlib $ZLIB_VERSION from either mirror"; exit 1; }
        tar xzf "$BUILD_DIR/zlib.tar.gz" -C "$BUILD_DIR"
        mv "$BUILD_DIR/zlib-${ZLIB_VERSION}" "$ZLIB_SRC_DIR"
        rm -f "$BUILD_DIR/zlib.tar.gz"
    fi

    echo "Building zlib for wasm32-wasip1..."
    mkdir -p "$ZLIB_BUILD_DIR"

    # Compile core zlib sources directly (no configure/cmake needed).
    # gz* files excluded — they use lseek which WASI doesn't provide.
    # TagLib only needs inflate/deflate for compressed ID3v2 frames.
    ZLIB_SRCS="adler32 compress crc32 deflate infback inffast inflate inftrees trees uncompr zutil"
    for src in $ZLIB_SRCS; do
        "$WASI_SDK_PATH/bin/clang" \
            --target=wasm32-wasip1 \
            --sysroot="$WASI_SDK_PATH/share/wasi-sysroot" \
            -O3 -fwasm-exceptions \
            -I"$ZLIB_SRC_DIR" \
            -c -o "$ZLIB_BUILD_DIR/$src.o" "$ZLIB_SRC_DIR/$src.c"
    done
    "$WASI_SDK_PATH/bin/llvm-ar" rcs "$ZLIB_BUILD_DIR/libz.a" "$ZLIB_BUILD_DIR"/*.o
    cp "$ZLIB_SRC_DIR/zlib.h" "$ZLIB_SRC_DIR/zconf.h" "$ZLIB_BUILD_DIR/"

    echo -e "${GREEN}✅ zlib built successfully${NC}"
    ls -lh "$ZLIB_BUILD_DIR/libz.a"
else
    echo -e "${GREEN}✅ zlib already present${NC}"
fi

# Step 1: Build TagLib with WASI SDK
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "📚 Step 1: Building TagLib with WASI SDK"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

rm -rf "$BUILD_DIR/taglib"
mkdir -p "$BUILD_DIR/taglib"
cd "$BUILD_DIR/taglib"

# Clear stale cmake cache (CI cache may contain paths from a different SDK version)
rm -f CMakeCache.txt

# Configure TagLib with CMake for WASI
echo "Configuring TagLib with CMake for WASI..."

# Use WASI SDK compilers directly (more portable across SDK versions)
cmake "$PROJECT_ROOT/scripts/taglib-cxx20" \
    -DTAGLIB_SOURCE_DIR="$TAGLIB_DIR" \
    -DCMAKE_SYSTEM_NAME=WASI \
    -DCMAKE_SYSTEM_VERSION=1 \
    -DCMAKE_SYSTEM_PROCESSOR=wasm32 \
    -DCMAKE_C_COMPILER="$WASI_SDK_PATH/bin/clang" \
    -DCMAKE_CXX_COMPILER="$WASI_SDK_PATH/bin/clang++" \
    -DCMAKE_AR="$WASI_SDK_PATH/bin/llvm-ar" \
    -DCMAKE_RANLIB="$WASI_SDK_PATH/bin/llvm-ranlib" \
    -DCMAKE_C_COMPILER_TARGET=wasm32-wasip1 \
    -DCMAKE_CXX_COMPILER_TARGET=wasm32-wasip1 \
    -DCMAKE_SYSROOT="$WASI_SDK_PATH/share/wasi-sysroot" \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF \
    -DENABLE_STATIC=ON \
    -DWITH_MP4=ON \
    -DWITH_ASF=ON \
    -DBUILD_EXAMPLES=OFF \
    -DBUILD_TESTS=OFF \
    -DBUILD_BINDINGS=OFF \
    -DWITH_ZLIB=ON \
    -DZLIB_LIBRARY="$BUILD_DIR/zlib/libz.a" \
    -DZLIB_INCLUDE_DIR="$BUILD_DIR/zlib" \
    -DCMAKE_CXX_FLAGS="-O3 -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false" \
    -DCMAKE_C_FLAGS="-O3 -fwasm-exceptions"

# Build TagLib
echo "Building TagLib..."
make -j$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)

TAGLIB_LIB="$BUILD_DIR/taglib/taglib/taglib/libtag.a"
if [ ! -f "$TAGLIB_LIB" ]; then
    echo -e "${RED}❌ TagLib build failed${NC}"
    exit 1
fi

echo -e "${GREEN}✅ TagLib built successfully${NC}"
ls -lh "$TAGLIB_LIB"

# Step 1.5: Build mpack library (C MessagePack implementation)
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "📦 Step 1.5: Building mpack library (C MessagePack)"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

MPACK_DIR="$PROJECT_ROOT/lib/mpack"
MPACK_BUILD_DIR="$BUILD_DIR/mpack"

if [ ! -f "$MPACK_BUILD_DIR/libmpack.a" ]; then
    echo "Building mpack library..."
    mkdir -p "$MPACK_BUILD_DIR"
    cd "$MPACK_BUILD_DIR"
    
    # Compile mpack source files
    "$WASI_SDK_PATH/bin/clang" \
        "$MPACK_DIR/src/mpack/mpack-common.c" \
        "$MPACK_DIR/src/mpack/mpack-expect.c" \
        "$MPACK_DIR/src/mpack/mpack-node.c" \
        "$MPACK_DIR/src/mpack/mpack-platform.c" \
        "$MPACK_DIR/src/mpack/mpack-reader.c" \
        "$MPACK_DIR/src/mpack/mpack-writer.c" \
        --target=wasm32-wasip1 \
        --sysroot="$WASI_SDK_PATH/share/wasi-sysroot" \
        -I"$MPACK_DIR/src" \
        -O3 -fwasm-exceptions -c

    # Create static library
    "$WASI_SDK_PATH/bin/llvm-ar" rcs libmpack.a *.o
    
    echo -e "${GREEN}✅ mpack library built successfully${NC}"
    ls -lh "$MPACK_BUILD_DIR/libmpack.a"
else
    echo -e "${GREEN}✅ mpack library already present${NC}"
fi

# Step 2: Link final WASM module
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "🔗 Step 2: Linking final WASM module"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

cd "$PROJECT_ROOT"

# Compile and link the C API with TagLib and MessagePack
echo "Linking C API with TagLib and MessagePack..."

# Compile C API sources - Minimal version (no memory pooling for now)
CAPI_SOURCES=(
    "$SRC_DIR/taglib_boundary.c"           # Pure C boundary (no exceptions) - WASI exports
    "$SRC_DIR/taglib_shim_common.cpp"     # Shared PropertyMap field map + file factory
    "$SRC_DIR/taglib_read.cpp"            # Read half: TagLib -> MessagePack snapshot
    "$SRC_DIR/taglib_write.cpp"           # Write half: MessagePack -> TagLib save
    "$SRC_DIR/taglib_pictures.cpp"        # C++ picture encode/decode via complexProperties
    "$SRC_DIR/taglib_ratings.cpp"         # C++ rating encode/decode via format-specific APIs
    "$SRC_DIR/taglib_chapters.cpp"        # C++ chapter encode/decode via ID3v2 CHAP frames
    "$SRC_DIR/taglib_synchronized.cpp"    # C++ typed ID3v2 SYLT/ETCO frame encode/decode
    "$SRC_DIR/taglib_bwf.cpp"             # C++ BWF bext/iXML passthrough for WAV+FLAC
    "$SRC_DIR/taglib_id3_strip.cpp"       # C++ FLAC ID3v1/v2 strip detection + directive
    "$SRC_DIR/taglib_id3v2_frames.cpp"    # C++ raw ID3v2 frame read/apply (taglib-b67)
    "$SRC_DIR/taglib_audio_props.cpp"     # C++ extended audio properties via dynamic_cast
    "$SRC_DIR/taglib_live.cpp"            # Live handle: the parsed FileRef is the state
    "$SRC_DIR/taglib_live_wasi.cpp"       # tl_live_* export table over taglib_live
    "$SRC_DIR/formats/taglib_lame.cpp"    # C++ LAME extension parser - exception-free
    "$SRC_DIR/core/taglib_error.cpp"      # C++ with pure C internals - compiled with Wasm EH
)

# Compile C API sources with proper flags per file type
CAPI_OBJECTS=()
for src in "${CAPI_SOURCES[@]}"; do
    obj_name="$(basename "$src" .cpp).obj"
    if [[ "$src" == *.c ]]; then
        obj_name="$(basename "$src" .c).obj"
        echo "Compiling C file: $src"
        # Compile C files with -fwasm-exceptions for feature flag consistency
        "$WASI_SDK_PATH/bin/clang" "$src" \
            --target=wasm32-wasip1 \
            --sysroot="$WASI_SDK_PATH/share/wasi-sysroot" \
            -I"$SRC_DIR" -I"$MPACK_DIR/src" \
            -O3 -fwasm-exceptions -c -o "$BUILD_DIR/$obj_name"
    elif [[ "$(basename "$src")" == "taglib_shim_common.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_read.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_write.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_pictures.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_ratings.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_chapters.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_synchronized.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_bwf.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_id3_strip.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_id3v2_frames.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_audio_props.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_live.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_live_wasi.cpp" ]] || \
         [[ "$(basename "$src")" == "taglib_lame.cpp" ]]; then
        echo "Compiling C++ with TagLib headers + Wasm EH: $src"
        # Collect all TagLib subdirectories for include paths
        TAGLIB_INCLUDES=(-I"$SRC_DIR" -I"$TAGLIB_DIR" -I"$TAGLIB_DIR/taglib" -I"$TAGLIB_DIR/taglib/toolkit" -I"$BUILD_DIR/taglib" -I"$MPACK_DIR/src")
        while IFS= read -r d; do
            TAGLIB_INCLUDES+=(-I"$d")
        done < <(find "$TAGLIB_DIR/taglib" -type d)
        "$WASI_SDK_PATH/bin/clang++" "$src" \
            --target=wasm32-wasip1 \
            --sysroot="$WASI_SDK_PATH/share/wasi-sysroot" \
            "${TAGLIB_INCLUDES[@]}" \
            -O3 -std=c++20 -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false \
            -c -o "$BUILD_DIR/$obj_name"
    else
        echo "Compiling C++ support file with Wasm EH: $src"
        # C++ support files - use Wasm EH for std::string compatibility
        "$WASI_SDK_PATH/bin/clang++" "$src" \
            --target=wasm32-wasip1 \
            --sysroot="$WASI_SDK_PATH/share/wasi-sysroot" \
            -I"$SRC_DIR" \
            -I"$MPACK_DIR/src" \
            -DTAGLIB_VERSION=\"${TAGLIB_VER}\" \
            -O3 -std=c++20 -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false \
            -c -o "$BUILD_DIR/$obj_name"
    fi
    CAPI_OBJECTS+=("$BUILD_DIR/$obj_name")
done

# Note: the __cpp_exception tag is provided by WASI SDK 33's stock EH sysroot
# (share/wasi-sysroot/lib/wasm32-wasip1/eh/libunwind.a). Earlier SDKs lacked it,
# so we shipped a wasm_eh_tag.S shim; defining it now causes a duplicate-symbol
# link error, so the shim is intentionally not compiled/linked (taglib-sgh).

# Link everything together with Wasm EH support for TagLib
"$WASI_SDK_PATH/bin/clang++" "${CAPI_OBJECTS[@]}" \
    "$TAGLIB_LIB" \
    "$MPACK_BUILD_DIR/libmpack.a" \
    "$ZLIB_BUILD_DIR/libz.a" \
    --target=wasm32-wasip1 \
    --sysroot="$WASI_SDK_PATH/share/wasi-sysroot" \
    -mexec-model=reactor \
    -o "$DIST_DIR/taglib-wasi.wasm" \
    -Wl,--export=tl_read_tags \
    -Wl,--export=tl_read_tags_ex \
    -Wl,--export=tl_read_id3v2_frames \
    -Wl,--export=tl_write_tags \
    -Wl,--export=tl_live_open_buffer \
    -Wl,--export=tl_live_open_path \
    -Wl,--export=tl_live_is_valid \
    -Wl,--export=tl_live_is_mp4 \
    -Wl,--export=tl_live_dispose \
    -Wl,--export=tl_live_handle_count \
    -Wl,--export=tl_live_get_scalar \
    -Wl,--export=tl_live_set_scalar \
    -Wl,--export=tl_live_set_property \
    -Wl,--export=tl_live_get_state \
    -Wl,--export=tl_live_apply_write \
    -Wl,--export=tl_live_set_properties \
    -Wl,--export=tl_live_set_lyrics \
    -Wl,--export=tl_live_get_id3v2_frames \
    -Wl,--export=tl_live_strip_id3 \
    -Wl,--export=tl_live_save \
    -Wl,--export=tl_live_save_detached \
    -Wl,--export=tl_live_detach \
    -Wl,--export=tl_live_open_window \
    -Wl,--export=tl_live_get_window \
    -Wl,--export=tl_live_get_buffer \
    -Wl,--export=tl_live_get_audio_properties \
    -Wl,--export=tl_free \
    -Wl,--export=tl_malloc \
    -Wl,--export=tl_version \
    -Wl,--export=tl_get_last_error \
    -Wl,--export=tl_get_last_error_code \
    -Wl,--export=tl_clear_error \
    -Wl,--export=tl_api_version \
    -Wl,--export=tl_has_capability \
    -Wl,--export=tl_detect_format \
    -Wl,--export=tl_format_name \
    -Wl,--export=malloc \
    -Wl,--export=free \
    -Wl,--export=__heap_base \
    -Wl,--export=__data_end \
    -Wl,--initial-memory=16777216 \
    -Wl,--max-memory=2147483648 \
    -O3 \
    -std=c++20 \
    -fwasm-exceptions \
    -lunwind

# Check results
if [ ! -f "$DIST_DIR/taglib-wasi.wasm" ]; then
    echo -e "${RED}❌ WASM module build failed${NC}"
    exit 1
fi

# Step 3: Optimize with wasm-opt
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "⚡ Step 3: Optimizing WASM modules"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

if command -v wasm-opt &> /dev/null; then
    echo "Optimizing with wasm-opt..."
    wasm-opt -Oz \
        --enable-bulk-memory \
        --enable-exception-handling \
        "$DIST_DIR/taglib-wasi.wasm" \
        -o "$DIST_DIR/taglib-wasi.wasm"
    echo -e "${GREEN}✅ Optimization complete${NC}"
else
    echo -e "${YELLOW}⚠️  wasm-opt not found, skipping optimization${NC}"
    echo "Install with: npm install -g wasm-opt"
fi

# Step 4: Strip debug info
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "🔪 Step 4: Stripping debug information"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# wasm-strip (wasm-tools) has no npm package and its version is unpinned
# everywhere, so the shipped WASI binary cannot rely on it. wasm-opt
# (binaryen, pinned in CI and setup-dev-env.sh; independent of emsdk's
# vendored Binaryen because the WASI build never invokes emcc) covers both
# steps: binaryen's --strip-debug removes debug info including the name
# section, matching wasm-strip's observable effect with one pinned tool.
if command -v wasm-opt &> /dev/null; then
    echo "Stripping debug info with wasm-opt..."
    wasm-opt --strip-debug \
        "$DIST_DIR/taglib-wasi.wasm" \
        -o "$DIST_DIR/taglib-wasi.wasm"
    echo -e "${GREEN}✅ Debug info stripped${NC}"
else
    echo -e "${YELLOW}⚠️  wasm-opt not found, skipping${NC}"
    echo "Install with: npm install -g binaryen@132.0.0"
fi

# Generate metadata file
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "📝 Step 5: Generating metadata"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

cat > "$DIST_DIR/taglib-wasi.json" << EOF
{
  "name": "taglib-wasi",
  "version": "${TAGLIB_VER}",
  "target": "wasm32-wasip1",
  "exports": [
    "tl_read_tags",
    "tl_read_tags_ex",
    "tl_read_id3v2_frames",
    "tl_write_tags",
    "tl_live_open_buffer",
    "tl_live_open_path",
    "tl_live_is_valid",
    "tl_live_is_mp4",
    "tl_live_dispose",
    "tl_live_handle_count",
    "tl_live_get_scalar",
    "tl_live_set_scalar",
    "tl_live_set_property",
    "tl_live_get_state",
    "tl_live_apply_write",
    "tl_live_set_properties",
    "tl_live_set_lyrics",
    "tl_live_get_id3v2_frames",
    "tl_live_strip_id3",
    "tl_live_save",
    "tl_live_save_detached",
    "tl_live_detach",
    "tl_live_open_window",
    "tl_live_get_window",
    "tl_live_get_buffer",
    "tl_live_get_audio_properties",
    "tl_free",
    "tl_malloc",
    "tl_version",
    "tl_get_last_error",
    "tl_get_last_error_code",
    "tl_clear_error",
    "tl_api_version",
    "tl_has_capability",
    "tl_detect_format",
    "tl_format_name",
    "malloc",
    "free"
  ],
  "memory": {
    "initial": 16777216,
    "maximum": 2147483648
  },
  "features": {
    "filesystem": true,
    "bulk_memory": true,
    "exception_handling": true,
    "threads": false
  },
  "optimized_for": ["Node.js", "Cloudflare Workers"]
}
EOF

# Summary
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "✅ Build Summary"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

WASM_SIZE=$(ls -lh "$DIST_DIR/taglib-wasi.wasm" | awk '{print $5}')

echo -e "${GREEN}✅ WASI SDK build successful${NC}"
echo ""
echo "Output files:"
echo "  📦 WASM: $DIST_DIR/taglib-wasi.wasm ($WASM_SIZE)"
echo "  📝 Meta: $DIST_DIR/taglib-wasi.json"
echo ""
echo "Target environments: Node.js (WASI), Cloudflare Workers"
echo "Optimizations: Size-optimized (-Oz), stripped"

# Copy WASI binary to build/ for distribution
cp "$DIST_DIR/taglib-wasi.wasm" "$PROJECT_ROOT/build/taglib-wasi.wasm"
echo ""
echo "Published copy: build/taglib-wasi.wasm"
