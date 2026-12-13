#ifndef TAGLIB_ID3V2_FRAMES_H
#define TAGLIB_ID3V2_FRAMES_H

#include "core/taglib_core.h"
#include <mpack/mpack.h>

#ifdef __cplusplus

#include <set>
#include <string>

namespace TagLib { class File; }

// Serialize raw ID3v2 frames to msgpack array [{id, data, flags}].
// id_filter: NULL or "" = all frames; else exact 4-char frame ID match.
// MP3 only: returns TL_ERROR_UNSUPPORTED_FORMAT for other formats.
tl_error_code read_id3v2_frames_to_msgpack(
    TagLib::File* file, const char* id_filter,
    uint8_t** out_buf, size_t* out_size);

// Save-path handler for the declarative "id3v2Frames" tagData key
// ({id: [bin, ...]}): per-ID replace with synthesized UnknownFrames.
//
// out_written / out_removed (each may be NULL) receive the ID3v1-mapped frame
// IDs this message applied — see ID3V1_MAPPED_FRAME_IDS in this file and its
// twin in build/taglib_embind.cpp. A non-empty body list inserts the id into
// out_written; an empty list (removal) inserts it into out_removed. The batch
// save path derives its "skip TagLib's Duplicate pass" flag from
// `!out_written.empty()`; the live handle keeps the two sets across calls so a
// removal retires its suppression exactly as Embind's per-ID set does.
tl_error_code apply_id3v2_frames_from_msgpack(
    TagLib::File* file, const uint8_t* data, size_t len,
    std::set<std::string>* out_written = nullptr,
    std::set<std::string>* out_removed = nullptr);

#endif

#endif // TAGLIB_ID3V2_FRAMES_H
