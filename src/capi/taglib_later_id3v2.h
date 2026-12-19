/**
 * @fileoverview Finding the ID3v2 tags behind a file's first on open, and
 * writing them back on save (taglib-mfmy.36). What they mean, and how reads and
 * edits reach them, is taglib_id3v2_tags.h's to say.
 *
 * A save compares each later tag with its own bytes. Only the frames of a field
 * that differs are replaced there; everything else, frames TagLib cannot
 * represent included, keeps its bytes. How a tag's bytes divide into frames is
 * taglib_id3v2_layout.h's to say. MPEG, TrueAudio and FLAC files can have later
 * tags; create_file_for_format makes them as WithLaterId3v2Tags.
 */
#ifndef TAGLIB_LATER_ID3V2_H
#define TAGLIB_LATER_ID3V2_H

#include "taglib_id3v2_factory.h"
#include "taglib_id3v2_file.h"
#include "taglib_id3v2_layout.h"
#include "taglib_id3v2_tags.h"
#include "taglib_id3v23_text.h"

#include <id3v2header.h>
#include <id3v2tag.h>
#include <flacfile.h>
#include <tfile.h>
#include <tstring.h>

#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace taglib_wasm {

template <typename Format>
class WithLaterId3v2Tags final : public Id3v2File<Format>, public LaterId3v2Tags {
public:
    using Id3v2File<Format>::Id3v2File;
};

namespace later_id3v2_detail {

using namespace id3v2_layout;
using namespace id3v2_tags_detail;
using TagLib::ByteVector;

/** More tags than any tagger leaves; the rest are only kept. */
inline constexpr size_t kMaxTags = 16;
/** More frames than real tags hold; a hostile file pays no more than this. */
inline constexpr unsigned int kMaxFrames = 2000;

/** The frames in \a raw, counted without reading them, to just past the limit. */
inline unsigned int count_frames(const ByteVector& raw) {
    const auto body = tag_body(raw);
    if (!body) return 0;
    unsigned int count = 0;
    for (unsigned int at = 0; count <= kMaxFrames && !body->frames.ends(at);) {
        const auto end = frame_end(body->frames, at);
        if (!end) break;
        at = *end;
        ++count;
    }
    return count;
}

/** Read the tags behind the first. */
inline void read_tags(TagLib::File* file, const Tag* first,
                      LaterId3v2Tags& later) {
    using TagLib::ID3v2::Header;
    // A tag that was not read from the file has no size.
    if (first->header()->tagSize() == 0) return;
    if (const auto place = id3v2_tag_place(file, first)) {
        later.location = place->location;
    } else if (!is_tag_header(read_at(file, 0, Header::size()))) {
        // An empty first tag is never parsed, so its place is not noted. TagLib
        // accepts other bytes in front of an MPEG file's tag.
        later.location = file->find(Header::fileIdentifier());
        if (later.location < 0) return;
    }
    const Header own(read_at(file, later.location, Header::size()));
    // The live header states the first tag's size plus all those behind it.
    if (own.tagSize() >= first->header()->tagSize()) return;
    later.firstTagSize = own.tagSize();
    TagLib::offset_t at = later.location + own.completeTagSize();
    unsigned int frames = 0;
    for (;;) {
        const ByteVector head = read_at(file, at, Header::size());
        if (!is_tag_header(head)) break;
        const unsigned int size = Header(head).completeTagSize();
        const ByteVector raw = read_at(file, at, size);
        if (later.rest.isEmpty()) {
            unsigned int count = count_frames(raw);
            // TagLib reads past some frames the count stops at.
            if (count <= kMaxFrames && !plain_form(raw)) {
                count = LaterId3v2Tag(raw).tag()->frameList().size();
            }
            frames += count;
        }
        if (later.rest.isEmpty() && later.tags.size() < kMaxTags &&
            frames <= kMaxFrames) {
            later.tags.push_back(std::make_unique<LaterId3v2Tag>(raw));
        } else {
            later.rest.append(raw);
        }
        at += size;
    }
}

/**
 * The field \a frame is replaced with in a tag's bytes. The credits are one:
 * ID3v2.3 has a single frame for them, and TagLib moves entries between the two
 * of ID3v2.4.
 */
inline std::string stored_field(Frame* frame) {
    const std::string field = frame_field(frame);
    return field == "TMCL" ? "TIPL" : field;
}

/**
 * The field of the frame with these \a bytes in an ID3v2.\a version tag. The
 * frames of one tag share a \a factory, and with it the limit on inflating.
 */
inline std::string raw_field(const Id3v2FrameFactory& factory,
                             const ByteVector& bytes, unsigned int version) {
    const ByteVector id = bytes.mid(0, 4);
    // The rest of an ID3v2.3 date; TagLib joins TDAT and TIME to TYER.
    if (version == 3 && (id == "TDAT" || id == "TIME" || id == "TRDA")) {
        return std::string(kPropertyField) + "|DATE";
    }
    TagLib::ID3v2::Header header;
    header.setMajorVersion(version);
    const std::unique_ptr<Frame> frame(factory.createFrame(bytes, &header));
    if (frame == nullptr || !is_renderable(frame.get())) return {};
    return stored_field(frame.get());
}

/** \a frames as bytes of an ID3v2.\a version tag. */
inline ByteVector render_frames(const std::vector<Frame*>& frames,
                                TagLib::ID3v2::Version version) {
    Tag fresh;
    ByteVector bytes;
    for (Frame* frame : frames) {
        const ByteVector id = frame->frameID();
        // Not text, and left out of an ID3v2.3 tag by TagLib.
        const bool leftOut = version == TagLib::ID3v2::v3 &&
                             (id == "RVA2" || id == "EQU2" || id == "ASPI" ||
                              id == "SEEK" || id == "SIGN");
        if (leftOut) {
            const ByteVector v24 = frame_bytes(frame);
            bytes.append(id + ByteVector::fromUInt(v24.size() - 10) + v24.mid(8));
        } else if (Frame* clone = clone_frame(frame)) {
            fresh.addFrame(clone);
        }
    }
    if (fresh.isEmpty()) return bytes;
    if (version == TagLib::ID3v2::v3) keep_id3v23_text(&fresh);
    if (const auto plain = plain_form(fresh.render(version))) {
        for (const ByteVector& frame : plain->frames) bytes.append(frame);
    }
    return bytes;
}

/** The frames of \a tag that a render writes, by field. */
inline FramesByField written_fields(const Tag* tag) {
    FramesByField fields;
    for (Frame* frame : frames_of(tag)) {
        if (is_renderable(frame)) fields[stored_field(frame)].push_back(frame);
    }
    return fields;
}

inline bool same_bytes(const std::vector<Frame*>& a, const std::vector<Frame*>& b) {
    return std::equal(a.begin(), a.end(), b.begin(), b.end(),
                      [](Frame* x, Frame* y) {
                          return frame_bytes(x) == frame_bytes(y);
                      });
}

/**
 * What a save as ID3v2.\a version writes for \a tag: its own bytes when it was
 * not edited, and nothing when an edit emptied it. No value when the edit
 * cannot be written without losing what else a damaged tag holds, or changes a
 * frame that TagLib cannot write.
 */
inline std::optional<ByteVector> saved_bytes(const LaterId3v2Tag& tag,
                                             TagLib::ID3v2::Version version) {
    const LaterId3v2Tag stored(tag.raw);
    FramesByField before = written_fields(stored.tag());
    FramesByField after = written_fields(tag.tag());
    std::set<std::string> edited;
    for (const auto& [field, frames] : before) {
        const auto now = after.find(field);
        if (now == after.end() || !same_bytes(frames, now->second)) {
            edited.insert(field);
        }
    }
    for (const auto& [field, _] : after) {
        if (!before.contains(field)) edited.insert(field);
    }
    if (edited.empty()) return tag.raw;
    const auto plain = plain_form(tag.raw);
    if (!plain) return std::nullopt;
    if (plain->version == 2) {
        // Frames cannot be written as ID3v2.2: TagLib renders the whole tag.
        if (version == TagLib::ID3v2::v3) keep_id3v23_text(tag.tag());
        return tag.tag()->render(version);
    }
    const Id3v2FrameFactory factory;
    ByteVector frames;
    for (const ByteVector& frame : plain->frames) {
        if (!edited.contains(raw_field(factory, frame, plain->version))) {
            frames.append(frame);
        }
    }
    std::vector<Frame*> fresh;
    for (const std::string& field : edited) {
        for (Frame* frame : after[field]) {
            if (is_opaque(frame)) return std::nullopt;
            fresh.push_back(frame);
        }
    }
    frames.append(render_frames(
        fresh, plain->version == 3 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4));
    if (frames.isEmpty()) return ByteVector();
    const unsigned int used = TagLib::ID3v2::Header::size() + frames.size();
    return write_tag(plain->version, plain->flags, frames,
                     used < tag.raw.size() ? tag.raw.size() - used : 0);
}

/** \a file's later tags, or nullptr when it has none. */
inline LaterId3v2Tags* later_tags(TagLib::File* file) {
    auto* later = dynamic_cast<LaterId3v2Tags*>(file);
    const bool some = later != nullptr &&
                      (!later->tags.empty() || !later->rest.isEmpty());
    return some ? later : nullptr;
}

}  // namespace later_id3v2_detail

/** Read the ID3v2 tags behind the first one of a freshly opened \a file. */
inline void read_later_id3v2_tags(TagLib::File* file) {
    auto* later = dynamic_cast<LaterId3v2Tags*>(file);
    const auto* first = later == nullptr ? nullptr : file_id3v2_tag(file, false);
    if (first != nullptr) later_id3v2_detail::read_tags(file, first, *later);
}

/** FLAC: strip the ID3v1 tag, or every ID3v2 tag, at the next save. */
inline void strip_flac_id3_tags(TagLib::File* file, bool v1, bool v2) {
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(file);
    if (flac == nullptr) return;
    int mask = 0;
    if (v1) mask |= TagLib::FLAC::File::ID3v1;
    if (v2) mask |= TagLib::FLAC::File::ID3v2;
    if (mask != 0) flac->strip(mask);
    if (auto* later = dynamic_cast<LaterId3v2Tags*>(file); v2 && later != nullptr) {
        later->tags.clear();
        later->rest.clear();
    }
}

/**
 * The bytes a save as ID3v2.\a version writes behind \a file's first tag, "" for
 * none. No value when an edit needs a later tag rewritten that cannot be;
 * nothing may be written then.
 */
inline std::optional<TagLib::ByteVector> later_id3v2_bytes(
    TagLib::File* file, TagLib::ID3v2::Version version) {
    using namespace later_id3v2_detail;
    ByteVector bytes;
    const LaterId3v2Tags* later = later_tags(file);
    if (later == nullptr) return bytes;
    for (const auto& tag : later->tags) {
        const auto saved = saved_bytes(*tag, version);
        if (!saved) return std::nullopt;
        bytes.append(*saved);
    }
    bytes.append(later->rest);
    return bytes;
}

/**
 * Right before TagLib renders the first tag: its header states the size of the
 * later ones too, which TagLib would turn into padding.
 */
inline void exclude_later_id3v2_size(TagLib::File* file) {
    const LaterId3v2Tags* later = later_id3v2_detail::later_tags(file);
    auto* first = file_id3v2_tag(file, false);
    if (later != nullptr && first != nullptr) {
        first->header()->setTagSize(later->firstTagSize);
    }
}

/** After TagLib's save: write \a bytes, the later tags, behind the first. */
inline void append_later_id3v2_bytes(TagLib::File* file,
                                     const TagLib::ByteVector& bytes) {
    using TagLib::ID3v2::Header;
    const LaterId3v2Tags* later = later_id3v2_detail::later_tags(file);
    const auto* first = file_id3v2_tag(file, false);
    if (later == nullptr || first == nullptr) return;
    TagLib::offset_t at = later->location;
    if (!first->isEmpty()) {
        at += Header(read_at(file, at, Header::size())).completeTagSize();
    }
    file->insert(bytes, at, 0);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_LATER_ID3V2_H
