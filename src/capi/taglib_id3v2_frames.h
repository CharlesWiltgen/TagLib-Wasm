#ifndef TAGLIB_ID3V2_FRAMES_H
#define TAGLIB_ID3V2_FRAMES_H

#include "core/taglib_core.h"
#include <mpack/mpack.h>

#ifdef __cplusplus

#include <string>
#include <vector>

namespace TagLib { class File; }

// Serialize raw ID3v2 frames to msgpack array [{id, data, flags}].
// id_filter: NULL or "" = all frames; else exact 4-char frame ID match.
// MP3 only: returns TL_ERROR_UNSUPPORTED_FORMAT for other formats.
tl_error_code read_id3v2_frames_to_msgpack(
    TagLib::File* file, const char* id_filter,
    uint8_t** out_buf, size_t* out_size);

// Save-path handler for the declarative "id3v2Frames" tagData key
// ({id: [bin, ...]}): per-ID replace with synthesized UnknownFrames.
// out_needs_no_duplicate (may be NULL): set to true if any NON-EMPTY body
// list was applied to an ID3v1-mapped frame ID (see ID3V1_MAPPED_FRAME_IDS
// in this file and its twin in build/taglib_embind.cpp). The caller must skip
// the default Duplicate save mode when this comes back true (see
// taglib_write.cpp write_to_path/write_to_buffer).
// out_touched_mapped_ids (may be NULL): receives every ID3v1-mapped frame ID
// this save touched, REMOVALS INCLUDED. The caller suppresses the Duplicate
// pass's v1 -> v2 fill for those IDs, so a raw-removed frame is not recreated
// from ID3v1 while the v2 -> v1 sync still runs (write-intent Task 10).
tl_error_code apply_id3v2_frames_from_msgpack(
    TagLib::File* file, const uint8_t* data, size_t len,
    bool* out_needs_no_duplicate = nullptr,
    std::vector<std::string>* out_touched_mapped_ids = nullptr);

// Decode-only: the 4-char frame IDs a save's "id3v2Frames" map touches
// (replacements and removals alike). The write-intent delta preflight consumes
// this so a grouped-frame mutation is not validated against a physical frame
// the same save definitely replaces. Malformed input is TL_ERROR_PARSE_FAILED;
// an absent key or empty map leaves *out_ids empty.
tl_error_code read_id3v2_frame_ids_from_msgpack(
    const uint8_t* data, size_t len, std::vector<std::string>* out_ids);

#endif

#endif // TAGLIB_ID3V2_FRAMES_H
