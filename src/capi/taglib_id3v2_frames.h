#ifndef TAGLIB_ID3V2_FRAMES_H
#define TAGLIB_ID3V2_FRAMES_H

#include "core/taglib_core.h"
#include <mpack/mpack.h>

#ifdef __cplusplus

#include <mpeg/id3v2/frames/unknownframe.h>
#include <mpeg/id3v2/id3v2frame.h>
#include <mpeg/id3v2/id3v2framefactory.h>
#include <mpeg/id3v2/id3v2header.h>
#include <mpeg/id3v2/id3v2synchdata.h>
#include <tbytevector.h>

#include <string>

namespace TagLib { class File; }

/**
 * Build a frame from a raw body for \a id using TagLib's frame factory, so a
 * modeled ID becomes a real typed frame (typed getters and TagLib's ID3v1
 * duplicate pass see it) while an unmodeled ID stays an UnknownFrame.
 */
inline TagLib::ID3v2::Frame* create_id3v2_frame(
    const TagLib::ByteVector& id, const TagLib::ByteVector& body,
    const TagLib::ID3v2::Header* tag_header) {
    using namespace TagLib;
    const unsigned int version =
        tag_header != nullptr ? tag_header->majorVersion() : 4;
    const ByteVector size =
        version == 3 ? ByteVector::fromUInt(static_cast<unsigned int>(body.size()))
                     : ID3v2::SynchData::fromUInt(body.size());
    ByteVector full;
    full.append(id);
    full.append(size);
    full.append(ByteVector("\0\0", 2));
    full.append(body);
    ID3v2::Header fallback;
    ID3v2::Frame* frame = ID3v2::FrameFactory::instance()->createFrame(
        full, tag_header != nullptr ? tag_header : &fallback);
    if (frame != nullptr) return frame;
    return new ID3v2::UnknownFrame(full);
}

// Serialize raw ID3v2 frames to msgpack array [{id, data, flags}].
// id_filter: NULL or "" = all frames; else exact 4-char frame ID match.
// MP3 only: returns TL_ERROR_UNSUPPORTED_FORMAT for other formats.
tl_error_code read_id3v2_frames_to_msgpack(
    TagLib::File* file, const char* id_filter,
    uint8_t** out_buf, size_t* out_size);

// Save-path handler for the declarative "id3v2Frames" tagData key
// ({id: [bin, ...]}): per-ID replace with synthesized UnknownFrames.
//
tl_error_code apply_id3v2_frames_from_msgpack(
    TagLib::File* file, const uint8_t* data, size_t len);

#endif

#endif // TAGLIB_ID3V2_FRAMES_H
