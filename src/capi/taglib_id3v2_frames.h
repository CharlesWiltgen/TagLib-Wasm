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

#include <cstdint>
#include <string>

namespace TagLib { class File; }

/**
 * Build a frame from a raw body for \a id using TagLib's frame factory, so a
 * modeled ID becomes a real typed frame (typed getters and TagLib's ID3v1
 * duplicate pass see it) while an unmodeled ID stays an UnknownFrame.
 *
 * The incoming body is synthesized as the v2.4 10-byte frame representation
 * (4-char ID, sync-safe size, zero flags) and parsed against a clean flag-free
 * v2.4 header. Passing the source tag's header instead made a v2.2 source
 * parse fail (3-char/6-byte layout) and a v2.4 tag-level unsynchronisation
 * flag decode an already-decoded body; TagLib's render() converts the frame to
 * the output save version on its own. Returns nullptr when the synthesized
 * frame cannot be parsed; callers reject the write before mutating the tag.
 */
inline TagLib::ID3v2::Frame* create_id3v2_frame(
    const TagLib::ByteVector& id, const TagLib::ByteVector& body) {
    using namespace TagLib;
    ID3v2::Header clean;
    clean.setMajorVersion(4);
    ByteVector full;
    full.append(id);
    full.append(ID3v2::SynchData::fromUInt(body.size()));
    full.append(ByteVector("\0\0", 2));
    full.append(body);
    return ID3v2::FrameFactory::instance()->createFrame(full, &clean);
}

/** Rendered ID3v2 frame field data plus the v2.3/v2.4 header flags. */
struct RenderedId3v2Frame {
    TagLib::ByteVector body;
    uint16_t flags = 0;
};

/**
 * Render one frame and extract its field data shared by both bindings.
 *
 * Frame::render() always emits a 10-byte v2.3/v2.4 header (4-char ID,
 * sync-safe size, flags) even when the frame's source header is v2.2 (6
 * bytes), where headerSize() still reports 6. The rendered field data length
 * is frame.size().
 */
inline RenderedId3v2Frame render_id3v2_frame(
    const TagLib::ID3v2::Frame& frame) {
    using namespace TagLib;
    RenderedId3v2Frame out;
    const ByteVector rendered = frame.render();
    out.body = rendered.size() >= frame.size()
                   ? rendered.mid(rendered.size() - frame.size())
                   : ByteVector();
    if (rendered.size() >= 10) {
        out.flags = static_cast<uint16_t>(
            (static_cast<unsigned char>(rendered[8]) << 8) |
            static_cast<unsigned char>(rendered[9]));
    }
    return out;
}

// Serialize raw ID3v2 frames to msgpack array [{id, data, flags}].
// id_filter: NULL or "" = all frames; else exact 4-char frame ID match.
// MP3 only: returns TL_ERROR_UNSUPPORTED_FORMAT for other formats.
tl_error_code read_id3v2_frames_to_msgpack(
    TagLib::File* file, const char* id_filter,
    uint8_t** out_buf, size_t* out_size);

// Save-path handler for the declarative "id3v2Frames" tagData key
// ({id: [bin, ...]}): per-ID replace with frames built by create_id3v2_frame
// (TagLib's FrameFactory: modeled IDs become real typed frames, unmodeled IDs
// stay unknown frames).
//
tl_error_code apply_id3v2_frames_from_msgpack(
    TagLib::File* file, const uint8_t* data, size_t len);

#endif

#endif // TAGLIB_ID3V2_FRAMES_H
