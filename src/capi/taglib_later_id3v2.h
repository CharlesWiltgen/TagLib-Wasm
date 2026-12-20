/**
 * @fileoverview Writing ID3v2 tags back on save, and finding those behind a
 * file's first on open (taglib-mfmy.36). What several tags mean, and how reads
 * and edits reach them, is taglib_id3v2_tags.h's to say.
 *
 * THE TAGLIB BEHAVIOR. TagLib writes a tag anew from the frames it has read. It
 * writes every flag of a frame as zero, so an encrypted or grouped frame turns
 * into other content, unpacks a compressed one, and drops what it did not read.
 *
 * Here a save compares each tag with its own bytes. Only the frames of a field
 * that differs are replaced; everything else, frames TagLib cannot represent
 * included, keeps its bytes (saved_frames). TagLib still places the first tag, in
 * every container: hold_id3v2_frames() gives it one frame of the same size, and
 * settle_id3v2_frames() writes what it stands for. How a tag's bytes divide into
 * frames is taglib_id3v2_layout.h's to say. MPEG, TrueAudio and FLAC files can have
 * later tags; create_file_for_format makes them as WithLaterId3v2Tags.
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
#include <mpeg/id3v2/frames/unknownframe.h>
#include <tfile.h>
#include <tstring.h>

#include <map>
#include <memory>
#include <optional>
#include <queue>
#include <set>
#include <string>
#include <utility>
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
 * of ID3v2.4. The day and time of an ID3v2.3 tag are part of its date.
 */
inline std::string stored_field(Frame* frame) {
    const std::string field = frame_field(frame);
    if (field == "TDAT" || field == "TIME") return std::string(kPropertyField) + "|DATE";
    return field == "TMCL" ? "TIPL" : field;
}

/** The field of the frame with these \a bytes in the tag with this \a header. */
inline std::string raw_field(const Id3v2FrameFactory& factory, const ByteVector& bytes,
                             const TagLib::ID3v2::Header* header) {
    const std::unique_ptr<Frame> frame(factory.createFrame(bytes, header));
    return frame == nullptr ? std::string() : stored_field(frame.get());
}

/** \a frames as bytes of an ID3v2.\a version tag. */
inline ByteVector render_frames(const std::vector<Frame*>& frames,
                                TagLib::ID3v2::Version version) {
    Tag fresh;
    ByteVector bytes;
    for (Frame* frame : frames) {
        // As TagLib's own render. A copy does not have the mark.
        if (!is_renderable(frame)) continue;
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

/** The frames of \a tag, by the field each is replaced with. */
inline FramesByField written_fields(const Tag* tag) {
    FramesByField fields;
    for (Frame* frame : frames_of(tag)) fields[stored_field(frame)].push_back(frame);
    return fields;
}

inline bool same_bytes(const std::vector<Frame*>& a, const std::vector<Frame*>& b) {
    return std::equal(a.begin(), a.end(), b.begin(), b.end(),
                      [](Frame* x, Frame* y) {
                          return frame_bytes(x) == frame_bytes(y);
                      });
}

/** The fields whose frames differ between \a stored and \a tag. */
inline std::set<std::string> edited_fields(const Tag* stored, const Tag* tag) {
    const FramesByField before = written_fields(stored);
    const FramesByField after = written_fields(tag);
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
    return edited;
}

/**
 * The frames of \a tag, whose stored form is \a plain: those of the \a edited
 * fields as they are now, and all others as they are stored. They have the order of
 * the live tag; what it does not hold comes last. No value when TagLib would have
 * to write a frame that it cannot.
 */
inline std::optional<ByteVector> saved_frames(PlainTag plain, const Tag* tag,
                                              std::set<std::string> edited) {
    const Id3v2FrameFactory factory;
    TagLib::ID3v2::Header header;
    header.setMajorVersion(plain.version);
    std::map<std::string, std::queue<ByteVector*>> stored;
    for (ByteVector& frame : plain.frames) {
        const std::string field = raw_field(factory, frame, &header);
        if (edited.contains(field)) {
            frame.clear();
        } else {
            stored[field].push(&frame);
        }
    }
    FramesByField fresh = written_fields(tag);
    ByteVector frames;
    for (Frame* frame : frames_of(tag)) {
        const std::string field = stored_field(frame);
        if (edited.contains(field)) {
            if (is_opaque(frame)) return std::nullopt;
            // ID3v2.3 can state a text of several frames in one, or in others.
            const bool asOne = plain.version == 3 &&
                               (field == "TIPL" || field.starts_with(kPropertyField));
            frames.append(render_frames(
                asOne ? std::exchange(fresh[field], {}) : std::vector{frame},
                plain.version == 3 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4));
            continue;
        }
        auto& own = stored[field];
        if (own.empty()) continue;
        frames.append(*own.front());
        own.front()->clear();
        own.pop();
    }
    for (const ByteVector& frame : plain.frames) frames.append(frame);
    return frames;
}

/**
 * What a save as ID3v2.\a version writes for \a tag: its own bytes when it was
 * not edited, and nothing when an edit emptied it. No value when the edit
 * cannot be written without losing what else a damaged tag holds.
 */
inline std::optional<ByteVector> saved_bytes(const LaterId3v2Tag& tag,
                                             TagLib::ID3v2::Version version) {
    const auto edited = edited_fields(LaterId3v2Tag(tag.raw).tag(), tag.tag());
    if (edited.empty()) return tag.raw;
    const auto plain = plain_form(tag.raw);
    if (!plain) return std::nullopt;
    if (plain->version == 2) {
        // Frames cannot be written as ID3v2.2: TagLib renders the whole tag.
        if (tag.hasOpaque) return std::nullopt;
        if (version == TagLib::ID3v2::v3) keep_id3v23_text(tag.tag());
        return tag.tag()->render(version);
    }
    const auto frames = saved_frames(*plain, tag.tag(), edited);
    if (!frames || frames->isEmpty()) return frames;
    const unsigned int used = TagLib::ID3v2::Header::size() + frames->size();
    return write_tag(plain->version, plain->flags, *frames,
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

/**
 * The frames a save as ID3v2.\a version writes in \a file's first tag. No value
 * when TagLib has to write them all: the tag is new, damaged, or of another
 * version, or has a protected frame inside an edited one.
 */
inline std::optional<TagLib::ByteVector> first_id3v2_frames(
    TagLib::File* file, TagLib::ID3v2::Version version) {
    using namespace later_id3v2_detail;
    const Tag* tag = file_id3v2_tag(file, false);
    const auto place = id3v2_tag_place(file, tag);
    if (!place) return std::nullopt;
    const ByteVector raw = read_at(file, place->location,
                                   TagLib::ID3v2::Header::size() + place->size);
    const auto plain = plain_form(raw);
    if (!plain || plain->version != static_cast<unsigned int>(version)) {
        return std::nullopt;
    }
    ParsedId3v2Tag stored(raw);
    return saved_frames(*plain, tag, edited_fields(stored.tag(), tag));
}

/** The ID of the frame that keeps the room of a tag's frames during a save. */
inline constexpr const char* kHeldFrame = "ZZZZ";

/**
 * Right before TagLib writes \a file as ID3v2.\a version: make the frames of its
 * first tag one frame of their size. Returns their bytes, for
 * settle_id3v2_frames; nothing when TagLib writes the tag anew, or removes it.
 */
inline std::optional<TagLib::ByteVector> hold_id3v2_frames(
    TagLib::File* file, TagLib::ID3v2::Version version) {
    auto* tag = file_id3v2_tag(file, false);
    const auto frames = first_id3v2_frames(file, version);
    if (!frames) {
        if (version == TagLib::ID3v2::v3) keep_id3v23_text(tag);
        return std::nullopt;
    }
    for (auto* frame : frames_of(tag)) tag->removeFrame(frame);
    if (frames->isEmpty()) return std::nullopt;
    tag->addFrame(new TagLib::ID3v2::UnknownFrame(
        TagLib::ByteVector(kHeldFrame) +
        TagLib::ID3v2::SynchData::fromUInt(frames->size() - 10) +
        TagLib::ByteVector(2, '\0') + frames->mid(10)));
    return frames;
}

/**
 * After TagLib's save, on \a file read anew: write \a frames in place of the frame
 * that kept their room. False when it is not there.
 */
inline bool settle_id3v2_frames(TagLib::File* file,
                                const TagLib::ByteVector& frames) {
    const auto place = id3v2_tag_place(file, file_id3v2_tag(file, false));
    if (!place || place->size < frames.size()) return false;
    const auto at = place->location + TagLib::ID3v2::Header::size();
    if (read_at(file, at, 4) != kHeldFrame) return false;
    file->seek(at);
    file->writeBlock(frames);
    return true;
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
