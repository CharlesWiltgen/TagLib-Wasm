#ifndef TAGLIB_ID3V2_FRAMES_H
#define TAGLIB_ID3V2_FRAMES_H

#include "taglib_id3v2_factory.h"

#include "core/taglib_core.h"
#include <mpack/mpack.h>

#ifdef __cplusplus

#include <dsdiff/dsdifffile.h>
#include <flac/flacfile.h>
#include <mpeg/id3v2/frames/chapterframe.h>
#include <mpeg/id3v2/frames/tableofcontentsframe.h>
#include <mpeg/id3v2/frames/unknownframe.h>
#include <mpeg/id3v2/id3v2frame.h>
#include <mpeg/id3v2/id3v2framefactory.h>
#include <mpeg/id3v2/id3v2header.h>
#include <mpeg/id3v2/id3v2synchdata.h>
#include <mpeg/id3v2/id3v2tag.h>
#include <mpeg/mpegfile.h>
#include <riff/wav/wavfile.h>
#include <tbytevector.h>
#include <tfile.h>
#include <trueaudio/trueaudiofile.h>

#include <cstdint>
#include <string>

namespace taglib_wasm {

/** Whether \a file's TagLib class carries an ID3v2 tag. */
inline bool file_carries_id3v2(TagLib::File& file) {
    return dynamic_cast<TagLib::MPEG::File*>(&file) != nullptr ||
           dynamic_cast<TagLib::FLAC::File*>(&file) != nullptr ||
           dynamic_cast<TagLib::RIFF::WAV::File*>(&file) != nullptr ||
           dynamic_cast<TagLib::TrueAudio::File*>(&file) != nullptr ||
           dynamic_cast<TagLib::DSDIFF::File*>(&file) != nullptr ||
           dynamic_cast<TagLib::ID3v2::Tag*>(file.tag()) != nullptr;
}

/**
 * Whether the ID3v2 tags of \a file hold its own pictures and ratings, where a
 * new one goes. A FLAC's ID3v2 tag stands beside its own: its picture blocks (RFC
 * 9639, 8.8) and its Vorbis comment.
 */
inline bool id3v2_is_own_tag(TagLib::File& file) {
    return file_carries_id3v2(file) &&
           dynamic_cast<TagLib::FLAC::File*>(&file) == nullptr;
}

/**
 * The live ID3v2 tag of \a file (MPEG, FLAC, WAV, TrueAudio, DSDIFF, and AIFF
 * and DSF, whose only tag is ID3v2), created when \a create and the format
 * allows it; nullptr when there is none. The live tag, not hasID3v2Tag():
 * a pending write lives on the in-memory tag before it is on disk.
 */
inline TagLib::ID3v2::Tag* file_id3v2_tag(TagLib::File& file, bool create) {
    if (auto* f = dynamic_cast<TagLib::MPEG::File*>(&file)) {
        return f->ID3v2Tag(create);
    }
    if (auto* f = dynamic_cast<TagLib::FLAC::File*>(&file)) {
        return f->ID3v2Tag(create);
    }
    if (auto* f = dynamic_cast<TagLib::RIFF::WAV::File*>(&file)) {
        return f->ID3v2Tag();
    }
    if (auto* f = dynamic_cast<TagLib::TrueAudio::File*>(&file)) {
        return f->ID3v2Tag(create);
    }
    if (auto* f = dynamic_cast<TagLib::DSDIFF::File*>(&file)) {
        return f->ID3v2Tag(create);
    }
    return dynamic_cast<TagLib::ID3v2::Tag*>(file.tag());
}

/**
 * The ID of the first frame, \a frame or one inside it, whose meaning a render
 * would change, or nothing. TagLib's renderer writes every flag as zero, so an
 * encrypted frame, one with a grouping byte, and a compressed one that cannot
 * be inflated (taglib_id3v2_factory.h) come back as other content. An ID3v2.2 frame
 * without a newer name cannot be written at all.
 */
inline TagLib::ByteVector opaque_id3v2_frame(const TagLib::ID3v2::Frame* frame) {
    const auto* header = frame != nullptr ? frame->header() : nullptr;
    if (header == nullptr) return {};
    if (header->encryption() || header->groupingIdentity() ||
        header->compression() || header->frameID().size() != 4) {
        return frame->frameID();
    }
    const TagLib::ID3v2::FrameList* inside = nullptr;
    if (const auto* chapter =
            dynamic_cast<const TagLib::ID3v2::ChapterFrame*>(frame)) {
        inside = &chapter->embeddedFrameList();
    } else if (const auto* contents =
                   dynamic_cast<const TagLib::ID3v2::TableOfContentsFrame*>(
                       frame)) {
        inside = &contents->embeddedFrameList();
    }
    if (inside == nullptr) return {};
    for (const auto* embedded : *inside) {
        if (const auto id = opaque_id3v2_frame(embedded); !id.isEmpty()) return id;
    }
    return {};
}

}  // namespace taglib_wasm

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
    if (id.size() != 4) return nullptr;
    ID3v2::Header clean;
    clean.setMajorVersion(4);
    ByteVector full;
    full.append(id);
    full.append(ID3v2::SynchData::fromUInt(body.size()));
    full.append(ByteVector("\0\0", 2));
    full.append(body);
    const taglib_wasm::Id3v2FrameFactory factory;
    return factory.createFrame(full, &clean);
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
// id_filter: NULL or "" = all frames; else exact frame ID match.
// Every format that carries ID3v2 (file_carries_id3v2); returns
// TL_ERROR_WRONG_FORMAT for the others.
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
