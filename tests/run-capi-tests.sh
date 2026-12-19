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

# TagLib drift tests need a native TagLib build (build/taglib-native/install)
# and lib/taglib's test data. Without them they are skipped, not passed;
# taglib-mfmy.22 makes CI provide both.
NATIVE_DIR="$PROJECT_ROOT/build/taglib-native"
TAGLIB_DATA="$PROJECT_ROOT/lib/taglib/tests/data"
echo ""
if [ -f "$NATIVE_DIR/install/lib/libtag.a" ] && [ -d "$TAGLIB_DATA" ]; then
    echo "Compiling property fan-out drift test..."
    $COMPILER \
        "$SCRIPT_DIR/capi_property_fanout.test.cpp" \
        -I"$SRC_DIR" \
        -I"$PROJECT_ROOT/lib/mpack/src" \
        -I"$NATIVE_DIR/install/include/taglib" \
        -I"$PROJECT_ROOT/lib/taglib/taglib" \
        -I"$NATIVE_DIR/taglib" \
        "$NATIVE_DIR/install/lib/libtag.a" \
        -lz \
        -std=c++20 \
        -O1 \
        -o "$TEST_BUILD_DIR/capi_property_fanout_test"
    if "$TEST_BUILD_DIR/capi_property_fanout_test" "$TAGLIB_DATA"; then
        echo -e "${GREEN}✅ Property fan-out drift test passed${NC}"
    else
        echo -e "${RED}❌ Property fan-out drift test failed: TagLib's File::setProperties fan-out changed${NC}"
        exit 1
    fi
    echo "Compiling TagLib guard drift test..."
    $COMPILER \
        "$SCRIPT_DIR/capi_taglib_guards.test.cpp" \
        -I"$NATIVE_DIR/install/include/taglib" \
        -I"$PROJECT_ROOT/lib/taglib/taglib" \
        -I"$NATIVE_DIR/taglib" \
        "$NATIVE_DIR/install/lib/libtag.a" \
        -lz \
        -std=c++20 \
        -O1 \
        -o "$TEST_BUILD_DIR/capi_taglib_guards_test"
    if "$TEST_BUILD_DIR/capi_taglib_guards_test"; then
        echo -e "${GREEN}✅ TagLib guard drift test passed${NC}"
    else
        echo -e "${RED}❌ TagLib guard drift test failed: a guard's TagLib behavior changed; delete that guard${NC}"
        exit 1
    fi
else
    echo -e "${YELLOW}⚠️  Skipped TagLib drift tests: no native TagLib at $NATIVE_DIR/install${NC}"
fi

echo ""
echo -e "${GREEN}✅ All C++ unit tests passed!${NC}"
exit 0
