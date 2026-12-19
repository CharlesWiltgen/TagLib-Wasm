/**
 * @fileoverview Seams between the live handle and the shared read/write
 * boundary helpers.
 *
 * The live model reuses the read projection and the per-channel write
 * appliers. Neither is state: the projection is generated per call from the
 * live object, and each write map carries one operation's value.
 */
#ifndef TAGLIB_LIVE_BRIDGE_H
#define TAGLIB_LIVE_BRIDGE_H

#include "core/taglib_core.h"

#include <cstddef>
#include <cstdint>
#include <span>

#include <tfile.h>
#include <tpropertymap.h>

namespace taglib_wasm {

/** Read projection of `file`, defined in taglib_read.cpp. */
tl_error_code encode_snapshot(TagLib::File* file, uint8_t** outBuf,
                              size_t* outSize);

/**
 * Apply a MessagePack property patch to the file's live properties map, then
 * write the full map through TagLib::File::setProperties(). Empty lists remove
 * their keys.
 */
tl_error_code apply_live_property_map(
    TagLib::File* file, std::span<const uint8_t> data, bool* changed);

/**
 * Apply one live write map to an open file: structured channels, raw ID3v2
 * frames and exact MP4 atom edits. Properties use apply_live_property_map().
 */
tl_error_code apply_live_write_map(
    TagLib::File* file, std::span<const uint8_t> data);

} // namespace taglib_wasm

#endif // TAGLIB_LIVE_BRIDGE_H
