/**
 * @fileoverview Seams between the live handle and the existing read/write
 * boundary implementations.
 *
 * The live model reuses two pieces of the (former) snapshot boundary:
 *
 *  - the read projection, so a live read answers exactly what the file would
 *    report if it were reopened — including every format-specific fallback;
 *  - the per-channel write appliers, so a live write produces exactly the
 *    bytes the snapshot save produced for that channel.
 *
 * Neither is state: the projection is generated per call from the live object,
 * and each write map carries one operation's value.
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

/** Apply a non-MP4 PropertyMap (replace semantics), defined in taglib_write.cpp. */
void apply_property_map(TagLib::File* file, const TagLib::PropertyMap& map);

/**
 * Apply a MessagePack PropertyMap unconditionally — including an empty map,
 * which is a real "clear every field" write, not "nothing to do". Structured
 * channels are not touched.
 */
tl_error_code apply_live_property_map(TagLib::File* file,
                                      std::span<const uint8_t> data);

/**
 * Apply one live write map to an open file. The map carries only the keys the
 * operation names; absent channels are untouched. `rawFramesWritten` is
 * OR-ed with whether this write included a raw ID3v2 frame for an ID3v1-mapped
 * id (save must then skip TagLib's Duplicate pass).
 */
tl_error_code apply_live_write_map(TagLib::File* file, std::span<const uint8_t> data,
                                   bool* rawFramesWritten);

} // namespace taglib_wasm

#endif // TAGLIB_LIVE_BRIDGE_H
