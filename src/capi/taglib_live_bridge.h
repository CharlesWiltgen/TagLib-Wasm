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
#include <set>
#include <span>
#include <string>

#include <tfile.h>
#include <tpropertymap.h>

namespace taglib_wasm {

/** Read projection of `file`, defined in taglib_read.cpp. */
tl_error_code encode_snapshot(TagLib::File* file, uint8_t** outBuf,
                              size_t* outSize);

/**
 * Apply a MessagePack PropertyMap DELTA: the map names the fields the caller
 * wrote, and each is applied to its physical owner while every other field —
 * including a same-named field of a secondary tag — stays unchanged. An empty
 * map writes nothing (the batch save path keeps its replace-style
 * `apply_propmap`). Structured channels are not touched.
 *
 * `writtenKeys` (may be NULL) receives the named keys upper-cased, so the
 * live handle can tell an explicit clear (a field it must treat as edited)
 * from a read-back echo.
 */
tl_error_code apply_live_property_map(TagLib::File* file,
                                      std::span<const uint8_t> data,
                                      std::set<std::string>* writtenKeys = nullptr);

/**
 * Apply one live write map to an open file. The map carries only the keys the
 * operation names; absent channels are untouched.
 *
 * `rawMappedIdsWritten` / `rawMappedIdsRemoved` (each may be NULL) receive the
 * ID3v1-mapped raw frame IDs this message wrote with content / removed, so the
 * live handle can keep its per-ID Duplicate-suppression set current across
 * calls. The batch save path passes NULL and derives its one-shot flag from the
 * returned written set instead.
 */
tl_error_code apply_live_write_map(TagLib::File* file,
                                   std::span<const uint8_t> data,
                                   std::set<std::string>* rawMappedIdsWritten,
                                   std::set<std::string>* rawMappedIdsRemoved,
                                   std::set<std::string>* writtenKeys = nullptr);

} // namespace taglib_wasm

#endif // TAGLIB_LIVE_BRIDGE_H
