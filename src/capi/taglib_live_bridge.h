/**
 * @fileoverview Seams between the live handle and the shared read/write
 * boundary helpers.
 *
 * The live model reuses two pieces of the existing boundary implementation:
 *
 *  - the read projection, so a live read answers exactly what the file would
 *    report if it were reopened — including every format-specific fallback;
 *  - the per-channel write appliers, so one live write applies only the
 *    operation's own value to its physical owner(s).
 *
 * Neither is state: the projection is generated per call from the live object,
 * and each write map carries one operation's value.
 */
#ifndef TAGLIB_LIVE_BRIDGE_H
#define TAGLIB_LIVE_BRIDGE_H

#include "core/taglib_core.h"
#include "taglib_id3v2_raw_ownership.h"

#include <cstddef>
#include <cstdint>
#include <span>
#include <string>

#include <tfile.h>
#include <tpropertymap.h>

namespace taglib_wasm {

class Id3v1MutationTracker;

/** Read projection of `file`, defined in taglib_read.cpp. */
tl_error_code encode_snapshot(TagLib::File* file, uint8_t** outBuf,
                              size_t* outSize);

/**
 * Apply a MessagePack PropertyMap DELTA: the map names the fields the caller
 * wrote, and each is applied to its physical owner while every other field —
 * including a same-named field of a secondary tag — stays unchanged. An empty
 * map writes nothing. Structured channels are not touched.
 *
 * `rawOwnership` (may be NULL) is the explicit pending raw-frame record: on
 * MPEG a typed property write or clear targeting an owned ID is skipped.
 * Frames parsed from disk as unknown are not owned.
 */
tl_error_code apply_live_property_map(
    TagLib::File* file, std::span<const uint8_t> data,
    const Id3v2RawOwnership* rawOwnership = nullptr,
    Id3v1MutationTracker* id3v1Tracker = nullptr);

/**
 * Apply one live write map to an open file. The map carries only the keys the
 * operation names; absent channels are untouched.
 *
 * `rawOwnership` (may be NULL) is updated by a raw `id3v2Frames` write/removal
 * and consulted by every typed/structured same-ID mutation in the map.
 */
tl_error_code apply_live_write_map(
    TagLib::File* file, std::span<const uint8_t> data,
    Id3v2RawOwnership* rawOwnership = nullptr,
    Id3v1MutationTracker* id3v1Tracker = nullptr);

} // namespace taglib_wasm

#endif // TAGLIB_LIVE_BRIDGE_H
