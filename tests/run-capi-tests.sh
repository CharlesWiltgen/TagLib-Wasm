#!/bin/bash
# Build and run C++ unit tests for TagLib-Wasm C API

set -e

# Colors for output
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

echo -e "${BLUE}🧪 Building and running C++ unit tests for TagLib-Wasm C API${NC}"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# Setup paths
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
TEST_BUILD_DIR="$PROJECT_ROOT/build/tests"
SRC_DIR="$PROJECT_ROOT/src/capi"

# Create test build directory
mkdir -p "$TEST_BUILD_DIR"

echo -e "${YELLOW}📦 Step 1: Compiling C++ unit tests${NC}"

# Check for compiler
if command -v g++ &> /dev/null; then
    COMPILER="g++"
elif command -v clang++ &> /dev/null; then
    COMPILER="clang++"
else
    echo -e "${RED}❌ No C++ compiler found (g++ or clang++)${NC}"
    exit 1
fi

echo "Using compiler: $COMPILER"

echo "Compiling LAME parser unit tests..."
$COMPILER \
    "$SCRIPT_DIR/capi_lame_parser.test.cpp" \
    "$SRC_DIR/formats/taglib_lame.cpp" \
    -I"$SRC_DIR" \
    -I"$SRC_DIR/formats" \
    -std=c++20 \
    -O2 \
    -Wall \
    -Wextra \
    -Werror=return-type \
    -o "$TEST_BUILD_DIR/capi_lame_parser_test"

if [ ! -f "$TEST_BUILD_DIR/capi_lame_parser_test" ]; then
    echo -e "${RED}❌ Failed to compile LAME parser tests${NC}"
    exit 1
fi

echo -e "${GREEN}✅ C++ unit tests compiled successfully${NC}"

echo ""
echo -e "${YELLOW}🏃 Step 2: Running unit tests${NC}"
echo ""

if "$TEST_BUILD_DIR/capi_lame_parser_test"; then
    echo -e "${GREEN}✅ LAME parser tests passed${NC}"
else
    echo ""
    echo -e "${RED}❌ LAME parser tests failed!${NC}"
    exit 1
fi

# The drift tests ask TagLib itself, so they are linked against a native build of
# lib/taglib. It is brought up to date on every run: a build kept from an older
# revision would test a TagLib that does not ship.
TAGLIB_DIR="$PROJECT_ROOT/lib/taglib"
TAGLIB_BUILD="$TEST_BUILD_DIR/taglib"
TAGLIB_LOG="$TEST_BUILD_DIR/taglib.log"
echo ""
echo -e "${YELLOW}📚 Step 3: Building TagLib for the drift tests${NC}"
if ! {
    cmake -S "$PROJECT_ROOT/scripts/taglib-cxx20" -B "$TAGLIB_BUILD/build" \
        -DTAGLIB_SOURCE_DIR="$TAGLIB_DIR" \
        -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_SHARED_LIBS=OFF \
        -DBUILD_TESTING=OFF \
        -DWITH_ZLIB=ON \
        -DCMAKE_INSTALL_LIBDIR=lib \
        -DCMAKE_INSTALL_PREFIX="$TAGLIB_BUILD/install" &&
        cmake --build "$TAGLIB_BUILD/build" --parallel 4 &&
        cmake --install "$TAGLIB_BUILD/build"
} > "$TAGLIB_LOG" 2>&1; then
    tail -30 "$TAGLIB_LOG"
    echo -e "${RED}❌ TagLib did not build (log: $TAGLIB_LOG)${NC}"
    exit 1
fi
echo -e "${GREEN}✅ TagLib $(git -C "$TAGLIB_DIR" describe --tags --always)${NC}"

# run_taglib_test <name> <what a failure means>
run_taglib_test() {
    echo "Compiling $1..."
    $COMPILER \
        "$SCRIPT_DIR/$1.test.cpp" \
        -I"$SRC_DIR" \
        -I"$PROJECT_ROOT/lib/mpack/src" \
        -isystem "$TAGLIB_BUILD/install/include/taglib" \
        -isystem "$TAGLIB_DIR/taglib" \
        -isystem "$TAGLIB_BUILD/build/taglib" \
        "$TAGLIB_BUILD/install/lib/libtag.a" \
        -lz \
        -std=c++20 \
        -O1 \
        -Wall \
        -Wextra \
        -o "$TEST_BUILD_DIR/$1"
    if ! "$TEST_BUILD_DIR/$1" "$TAGLIB_DIR/tests/data"; then
        echo -e "${RED}❌ $1 failed: $2${NC}"
        exit 1
    fi
    echo -e "${GREEN}✅ $1 passed${NC}"
}
run_taglib_test capi_property_fanout "TagLib's File::setProperties fan-out changed"
run_taglib_test capi_taglib_guards "a guard's TagLib behavior changed; delete that guard"
run_taglib_test capi_overlay_stream "it does not hold what VectorStream holds"
run_taglib_test capi_id3v2_size "a tag larger than its size field can state is written"
run_taglib_test capi_matroska_reads "a live recording is read once for each block"

echo ""
echo -e "${GREEN}✅ All C++ unit tests passed!${NC}"
