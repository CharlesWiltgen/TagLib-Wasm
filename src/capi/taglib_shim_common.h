/**
 * @fileoverview Shared declarations for the WASI C++ shim.
 *
 * Split out of taglib_shim.cpp (taglib-1zc.b6d): the PropertyMap field table,
 * its binary-search lookup, and the buffer-mode file factory are used by both
 * the read and write halves.
 */
#ifndef TAGLIB_SHIM_COMMON_H
#define TAGLIB_SHIM_COMMON_H

#include <array>
#include <cstddef>
#include <cstdint>
#include <string_view>

#include <tfile.h>
#include <tiostream.h>
#include <tpropertymap.h>

#include "core/taglib_core.h"

// The PropertyMap surface is the RAW text surface: every text property crosses
// the wire as the string TagLib holds, so "03", "3/12" and every boolean
// spelling survive intact (taglib-qpl). Numeric and boolean interpretation
// belongs to the typed surfaces and happens in JS. There is deliberately NO
// field type here.
struct FieldMapping {
    const char* prop;   // UPPERCASE TagLib property key (sorted for binary search)
    const char* camel;  // camelCase JS key
};

inline constexpr size_t FIELD_MAP_COUNT = 32;
extern const std::array<FieldMapping, FIELD_MAP_COUNT> FIELD_MAP;
inline constexpr size_t FIELD_MAP_SIZE = FIELD_MAP_COUNT;

/** Binary-search the sorted FIELD_MAP; nullptr when the key is not a modeled property. */
const FieldMapping* find_by_prop(std::string_view key);

/** Construct the TagLib file class for a detected format over a stream. */
TagLib::File* create_file_for_format(tl_format format, TagLib::IOStream* stream);

#endif // TAGLIB_SHIM_COMMON_H
