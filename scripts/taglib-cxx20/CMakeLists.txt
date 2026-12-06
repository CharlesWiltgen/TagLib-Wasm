# C++20 build wrapper for TagLib.
#
# TagLib's own CMakeLists hardcodes CMAKE_CXX_STANDARD 17, which overrides a
# command-line -DCMAKE_CXX_STANDARD and makes -std flags in CMAKE_CXX_FLAGS lose
# to CMake's appended -std=gnu++17. This wrapper adds TagLib as a subdirectory,
# then raises the standard on its targets after they exist. The TagLib submodule
# stays pristine (no fork, no build-time patching).
#
# The build scripts pass their usual TagLib options; they are cache variables
# visible to the subdirectory. TAGLIB_SOURCE_DIR must point at lib/taglib.

cmake_minimum_required(VERSION 3.10...3.31)
project(taglib_wasm_build LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(TAGLIB_SOURCE_DIR "" CACHE PATH "TagLib source directory")
if(NOT TAGLIB_SOURCE_DIR)
  message(FATAL_ERROR "TAGLIB_SOURCE_DIR is required (e.g. lib/taglib)")
endif()

add_subdirectory("${TAGLIB_SOURCE_DIR}" taglib)

# Target properties win over the directory-scope CMAKE_CXX_STANDARD 17 that
# TagLib sets. tag_c is conditional in TagLib's tree.
set_property(TARGET tag PROPERTY CXX_STANDARD 20)
set_property(TARGET tag PROPERTY CXX_STANDARD_REQUIRED ON)
if(TARGET tag_c)
  set_property(TARGET tag_c PROPERTY CXX_STANDARD 20)
  set_property(TARGET tag_c PROPERTY CXX_STANDARD_REQUIRED ON)
endif()
