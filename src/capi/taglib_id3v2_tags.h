/**
 * @fileoverview The ID3v2 tag of a file, and what counts as one field of it.
 *
 * MP3, TrueAudio and FLAC files can start with several ID3v2 tags. They are
 * folded into the first at open (taglib_later_id3v2.h), so every read and write
 * here meets one tag. shown_frames() picks what the folded tag takes: from the first
 * tag that holds a field.
 *
 * What counts as one field is frame_field(). A frame TagLib cannot represent is
 * a field of its own.
 */
#ifndef TAGLIB_ID3V2_TAGS_H
#define TAGLIB_ID3V2_TAGS_H

#include "taglib_id3v2_factory.h"
#include "taglib_id3v2_file.h"
#include "taglib_id3v2_frames.h"
#include "taglib_id3v2_property_delta.h"
#include "taglib_id3v23_text.h"
#include "taglib_pair_totals.h"
#include "taglib_property_spellings.h"
#include "taglib_riff_sizes.h"

#include <id3v2tag.h>
#include <mpeg/id3v2/frames/attachedpictureframe.h>
#include <mpeg/id3v2/frames/chapterframe.h>
#include <mpeg/id3v2/frames/generalencapsulatedobjectframe.h>
#include <mpeg/id3v2/frames/popularimeterframe.h>
#include <mpeg/id3v2/frames/privateframe.h>
#include <mpeg/id3v2/frames/relativevolumeframe.h>
#include <mpeg/id3v2/frames/synchronizedlyricsframe.h>
#include <mpeg/id3v2/frames/tableofcontentsframe.h>
#include <mpeg/id3v2/frames/uniquefileidentifierframe.h>
#include <mpeg/id3v2/frames/unknownframe.h>
#include <tfile.h>
#include <tstring.h>

#include <algorithm>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace taglib_wasm {

namespace id3v2_tags_detail {

using TagLib::ByteVector;
using TagLib::ID3v2::Frame;
using TagLib::ID3v2::Tag;

inline bool is_opaque(const Frame* frame) {
    return opaque_id3v2_frame(frame) != nullptr;
}

/** Whether TagLib renders \a frame. It drops TDAT and TIME, parts of the date. */
inline bool is_renderable(const Frame* frame) {
    return !frame->header()->tagAlterPreservation();
}

}  // namespace id3v2_tags_detail

/**
 * What the fold of a file's stacked ID3v2 tags found (taglib_later_id3v2.h). A
 * file that can have them holds one; it is empty while the file has one tag.
 */
class StackedId3v2Tags {
public:
    virtual ~StackedId3v2Tags() = default;

    /** Whether the file has more than one tag, in a row at its start or in chunks. */
    bool stacked = false;
    /** Where the first tag starts, and its version. */
    TagLib::offset_t location = 0;
    unsigned int version = 0;
    /** How many bytes of the tags the fold read, and where TagLib counts them to end. */
    TagLib::offset_t readSize = 0;
    TagLib::offset_t end = 0;
    /**
     * In a WAV or AIFF: the chunks with the tags, those that the fold did not read, and what
     * it did not read of the others.
     */
    RiffChunks::Chunks chunks;
    RiffChunks::Chunks unreadChunks;
    TagLib::ByteVector unreadBytes;
    /** The parts of the tags the fold did not read, from and to, in the file's order. */
    std::vector<std::pair<TagLib::offset_t, TagLib::offset_t>> unread;
    /** The folded tag in the form its bytes are kept in; empty when none can be. */
    TagLib::ByteVector stored;
    /** What the folded tag held right after the fold. */
    TagLib::ByteVector content;
};

namespace id3v2_tags_detail {

inline std::string to_std_string(const ByteVector& bytes) {
    return std::string(bytes.data(), bytes.size());
}

/** \a frame's bytes as ID3v2.4, the form two frames are compared in. */
inline ByteVector frame_bytes_as(Frame* frame, unsigned int version) {
    const unsigned int own = frame->header()->version();
    frame->header()->setVersion(version);
    ByteVector bytes = frame->render();
    frame->header()->setVersion(own);
    return bytes;
}

inline ByteVector frame_bytes(Frame* frame) { return frame_bytes_as(frame, 4); }

inline Frame* clone_frame(Frame* frame) {
    TagLib::ID3v2::Header header;
    header.setMajorVersion(4);
    Frame* clone =
        Id3v2FrameFactory().createFrame(frame_bytes(frame), &header);
    // Read from its bytes, the text "(17)Rock" refers to a genre.
    const auto* text = dynamic_cast<TagLib::ID3v2::TextIdentificationFrame*>(frame);
    auto* copy = dynamic_cast<TagLib::ID3v2::TextIdentificationFrame*>(clone);
    if (text != nullptr && copy != nullptr && frame->frameID() == "TCON") {
        copy->setText(text->fieldList());
    }
    return clone;
}

/** The properties \a frame states, by the canonical spelling of each. */
inline std::set<std::string> property_fields(Frame* frame) {
    std::set<std::string> fields;
    for (const auto& [key, _] : id3v2_frame_properties(frame)) {
        fields.insert(canonical_spelling(key).to8Bit(true));
    }
    return fields;
}

inline constexpr const char* kPropertyField = "property";
inline constexpr const char* kChapters = "chapters";

/**
 * What tells apart frames of \a id, of which a tag can hold several (ID3v2.4
 * 4.11-4.13, 4.20-4.22, 4.25, 4.28), in \a data, those of one TagLib has no class
 * for: an identification, an owner, a linked frame, a language or a group.
 * Nothing for other frames.
 */
inline std::optional<ByteVector> frame_identity(const ByteVector& id, const ByteVector& data) {
    const auto through_nul = [&](unsigned int from) {
        const int nul = data.find('\0', from);
        return data.mid(from, nul < 0 ? data.size() - from : nul - from);
    };
    if (id == "EQU2") return through_nul(1);
    if (id == "AENC" || id == "ENCR" || id == "GRID") return through_nul(0);
    if (id == "LINK") return data.mid(0, 4) + through_nul(4);
    if (id == "USER") return data.mid(1, 3);
    if (id == "SIGN") return data.mid(0, 1);
    return std::nullopt;
}

/**
 * The field a frame states a value of: frames of one field replace each other.
 * A text, comment or lyrics frame, and a MusicBrainz identifier, is the
 * properties it states; a picture its type; a private, identifier, rating or
 * object frame its owner; synchronized lyrics their language and description;
 * a chapter or table of contents its ID; a volume adjustment, and the like, its
 * identification (frame_identity); any other frame, the lists of credits
 * included, is its frame ID. Each frame TagLib cannot represent,
 * and each comment, lyrics or named field that cannot be decoded, is a field apart.
 */
inline std::string frame_field(Frame* frame) {
    using namespace TagLib::ID3v2;
    const std::string id = to_std_string(frame->frameID());
    if (is_opaque(frame)) return "opaque:" + id + to_std_string(frame_bytes(frame));
    // Of these a tag can hold several, by a description.
    const bool isDescribed = id == "COMM" || id == "USLT" || id == "TXXX" || id == "WXXX";
    if (isDescribed && !unread_id3v2_field(frame).isEmpty()) {
        return "unread:" + id + to_std_string(frame_bytes(frame));
    }
    if (const auto* f = dynamic_cast<ChapterFrame*>(frame)) {
        return "CHAP:" + to_std_string(f->elementID());
    }
    if (const auto* f = dynamic_cast<TableOfContentsFrame*>(frame)) {
        return "CTOC:" + to_std_string(f->elementID());
    }
    if (id == "TIPL" || id == "TMCL") return id;
    if (const auto* f = dynamic_cast<AttachedPictureFrame*>(frame)) {
        // A type without a name is shown, and written back, as another.
        const auto type = AttachedPictureFrame::typeFromString(
            AttachedPictureFrame::typeToString(f->type()));
        return "APIC:" + std::to_string(static_cast<int>(type));
    }
    if (const auto* f = dynamic_cast<PopularimeterFrame*>(frame)) {
        return "POPM:" + f->email().to8Bit(true);
    }
    if (const auto* f = dynamic_cast<PrivateFrame*>(frame)) {
        return "PRIV:" + f->owner().to8Bit(true);
    }
    if (const auto* f = dynamic_cast<GeneralEncapsulatedObjectFrame*>(frame)) {
        return "GEOB:" + f->description().to8Bit(true);
    }
    if (const auto* f = dynamic_cast<SynchronizedLyricsFrame*>(frame)) {
        return "SYLT:" + to_std_string(f->language()) + ":" +
               f->description().to8Bit(true);
    }
    std::string fields;
    for (const auto& field : property_fields(frame)) fields += "|" + field;
    if (!fields.empty()) return kPropertyField + fields;
    if (const auto* f = dynamic_cast<UniqueFileIdentifierFrame*>(frame)) {
        return "UFID:" + f->owner().to8Bit(true);
    }
    if (const auto* f = dynamic_cast<RelativeVolumeFrame*>(frame)) {
        return "RVA2:" + f->identification().to8Bit(true);
    }
    if (const auto* f = dynamic_cast<UnknownFrame*>(frame)) {
        if (const auto identity = frame_identity(frame->frameID(), f->data())) {
            return id + ":" + to_std_string(*identity);
        }
    }
    return id;
}

/**
 * The field that decides which tag's frames are shown: as frame_field, but a
 * tag's chapters and tables of contents are one list.
 */
inline std::string shown_field(const Frame* frame, const std::string& field) {
    // One that cannot be read itself is no chapter; one with such a frame inside is.
    const bool chapter =
        dynamic_cast<const TagLib::ID3v2::ChapterFrame*>(frame) != nullptr ||
        dynamic_cast<const TagLib::ID3v2::TableOfContentsFrame*>(frame) != nullptr;
    return chapter ? kChapters : field;
}

/**
 * Whether \a frame states a value. One that states a property without, or a total
 * of 0, which is not set (taglib_pair_totals.h), holds nothing: it hides no other
 * tag's value, and a frame of its field takes its place.
 */
inline bool holds_value(Frame* frame) {
    if (is_opaque(frame)) return true;
    const TagLib::PropertyMap stated = id3v2_frame_properties(frame);
    return stated.isEmpty() ||
           std::any_of(stated.begin(), stated.end(), [](const auto& entry) {
               return has_text_value(entry.second) &&
                      !is_zero_total(entry.first, entry.second);
           });
}

/** A frame that a file shows, and the field it states. */
struct ShownFrame {
    Frame* frame = nullptr;
    std::string field;
};

/** The frames of \a tags that a read of them shows: what the fold takes. */
inline std::vector<ShownFrame> shown_frames(const std::vector<Tag*>& tags) {
    std::vector<ShownFrame> shown;
    std::set<std::string> held;
    TagLib::PropertyMap heldProperties;
    for (const Tag* tag : tags) {
        const bool first = tag == tags.front();
        std::set<std::string> own;
        // A table of contents without chapters hides none (ADR-012).
        const auto chapters = frames_of(tag);
        const bool hasChapters =
            std::any_of(chapters.begin(), chapters.end(), [](const Frame* frame) {
                return dynamic_cast<const TagLib::ID3v2::ChapterFrame*>(frame) != nullptr;
            });
        for (Frame* frame : frames_of(tag)) {
            const std::string field = frame_field(frame);
            const std::string list = shown_field(frame, field);
            const bool empty = !holds_value(frame);
            if (!empty && (list != kChapters || hasChapters)) own.insert(list);
            if (!first) {
                if (empty || held.contains(list)) continue;
                // One property can stand in frames of two kinds, a producer in
                // the credits and in a TXXX. Credits are read role by role.
                const bool property = field.starts_with(kPropertyField);
                const auto fields = property ? property_fields(frame)
                                             : std::set<std::string>();
                if (std::any_of(fields.begin(), fields.end(), [&](const auto& key) {
                        return has_text_value(heldProperties.value(
                            TagLib::String(key, TagLib::String::UTF8)));
                    })) {
                    continue;
                }
            }
            shown.push_back({frame, field});
        }
        held.merge(own);
        if (tag == tags.back()) break;
        for (const auto& [key, values] : stated_fields(tag->properties())) {
            if (!has_text_value(heldProperties.value(key))) {
                heldProperties[key] = values;
            }
        }
    }
    return shown;
}

/**
 * What \a frame states, as bytes: those of a picture or of synchronized lyrics in
 * one text encoding, and of a picture type without a name as the one it is shown as.
 */
inline ByteVector stated_bytes(Frame* frame) {
    using namespace TagLib::ID3v2;
    // Not what the frame holds beside its values.
    const auto frame_bytes = [](Frame* f) {
        const auto* whole = dynamic_cast<const WholeContent*>(f);
        return whole != nullptr ? whole->read_fields()
                                : id3v2_tags_detail::frame_bytes(f).mid(Header::size());
    };
    const auto in_utf8 = [&](auto* f) {
        const auto encoding = f->textEncoding();
        f->setTextEncoding(TagLib::String::UTF8);
        const ByteVector bytes = frame_bytes(f);
        f->setTextEncoding(encoding);
        return bytes;
    };
    if (auto* picture = dynamic_cast<AttachedPictureFrame*>(frame)) {
        const auto type = picture->type();
        picture->setType(AttachedPictureFrame::typeFromString(
            AttachedPictureFrame::typeToString(type)));
        const ByteVector bytes = in_utf8(picture);
        picture->setType(type);
        return bytes;
    }
    auto* lyrics = dynamic_cast<SynchronizedLyricsFrame*>(frame);
    return lyrics != nullptr ? in_utf8(lyrics) : frame_bytes(frame);
}

using FrameBytes = ByteVector (*)(Frame*);
using FramesByField = std::map<std::string, std::vector<Frame*>>;

inline FramesByField frames_by_field(const Tag* tag) {
    FramesByField fields;
    for (Frame* frame : frames_of(tag)) fields[frame_field(frame)].push_back(frame);
    return fields;
}

/**
 * Make \a fresh the frames with \a id of \a tag's \a field. A frame of another ID
 * that states the field, a TXXX beside a TPE2 say, stays.
 */
inline void write_field(Tag* tag, const ByteVector& id, const std::string& field,
                        const std::vector<Frame*>& fresh) {
    const FramesByField own = frames_by_field(tag);
    if (const auto held = own.find(field); held != own.end()) {
        for (Frame* frame : held->second) {
            if (frame->frameID() == id) tag->removeFrame(frame);
        }
    }
    for (Frame* frame : fresh) {
        if (Frame* clone = clone_frame(frame)) tag->addFrame(clone);
    }
}

}  // namespace id3v2_tags_detail

/** The frames with \a id, or all, of \a file's ID3v2 tag, which owns them. */
inline std::vector<TagLib::ID3v2::Frame*> shown_id3v2_frames(
    TagLib::File* file, const TagLib::ByteVector& id = {}) {
    std::vector<TagLib::ID3v2::Frame*> frames;
    const auto* tag = file == nullptr ? nullptr : file_id3v2_tag(*file, false);
    if (tag == nullptr) return frames;
    for (auto* frame : frames_of(tag)) {
        if (id.isEmpty() || frame->frameID() == id) frames.push_back(frame);
    }
    return frames;
}

/**
 * Whether \a frame is a text with more values than TagLib reads: it takes a text with
 * more than about 1,024 short ones for empty.
 */
inline bool has_unreadable_values(const TagLib::ID3v2::Frame* frame) {
    using TagLib::ID3v2::TextIdentificationFrame;
    const auto* text = dynamic_cast<const TextIdentificationFrame*>(frame);
    if (text == nullptr) return false;
    const TagLib::StringList values = text->fieldList();
    const bool hasText = std::any_of(values.begin(), values.end(),
                                     [](const auto& value) { return !value.isEmpty(); });
    if (values.size() < 2 || !hasText) return false;
    TextIdentificationFrame written("TIT1", text->textEncoding());
    written.setText(values);
    return TextIdentificationFrame(written.render()).fieldList().isEmpty();
}

/**
 * Whether the frames of \a tag are more than an ID3v2.\a version tag can hold: it
 * states its size in 28 bits. Room is left for the padding that TagLib adds.
 */
inline bool oversized_id3v2_tag(const TagLib::ID3v2::Tag* tag, unsigned int version) {
    constexpr size_t kMaxTag = 0x0FFFFFFF;
    constexpr size_t kMaxPadding = size_t{1024} * 1024;
    if (tag == nullptr) return false;
    size_t size = 0;
    for (auto* frame : frames_of(tag)) {
        size += id3v2_tags_detail::frame_bytes_as(frame, version).size();
    }
    return size > kMaxTag - kMaxPadding;
}

using OwnedId3v2Frames = std::vector<std::unique_ptr<TagLib::ID3v2::Frame>>;

/**
 * Make \a fresh the frames with \a id of \a file's ID3v2 tag, in this order. One
 * that is there already, with the same \a bytes, stays itself.
 */
inline void set_id3v2_frames(
    TagLib::File* file, const TagLib::ByteVector& id, OwnedId3v2Frames fresh,
    id3v2_tags_detail::FrameBytes bytes = id3v2_tags_detail::stated_bytes) {
    using namespace id3v2_tags_detail;
    Tag* tag = file_id3v2_tag(*file, !fresh.empty());
    if (tag == nullptr) return;
    std::multimap<ByteVector, Frame*> old;
    for (Frame* frame : shown_id3v2_frames(file, id)) {
        tag->removeFrame(frame, false);
        old.emplace(bytes(frame), frame);
    }
    for (auto& frame : fresh) {
        const auto held = old.extract(bytes(frame.get()));
        tag->addFrame(held ? held.mapped() : frame.release());
    }
    for (const auto& [_, frame] : old) delete frame;
}

/** Add \a fresh to \a file's ID3v2 tag, beside what it holds. */
inline void add_id3v2_frame(TagLib::File* file,
                            std::unique_ptr<TagLib::ID3v2::Frame> fresh) {
    using namespace id3v2_tags_detail;
    if (Frame* clone = clone_frame(fresh.get())) file_id3v2_tag(*file, true)->addFrame(clone);
}

/** Make \a fresh all that the ID3v2 tag of \a file has of its field. */
inline void replace_id3v2_field(TagLib::File* file,
                                std::unique_ptr<TagLib::ID3v2::Frame> fresh) {
    using namespace id3v2_tags_detail;
    write_field(file_id3v2_tag(*file, true), fresh->frameID(), frame_field(fresh.get()),
                {fresh.get()});
}

/**
 * Where \a file's ID3v2 tag holds the field of \a probe, make \a fresh, frames of
 * that field, all it has of it. Where it does not, it gains none: it holds a copy
 * of another tag's field (a FLAC's).
 */
inline void set_held_id3v2_field(TagLib::File* file, TagLib::ID3v2::Frame* probe,
                                 const OwnedId3v2Frames& fresh) {
    using namespace id3v2_tags_detail;
    const std::string field = frame_field(probe);
    Tag* tag = file_id3v2_tag(*file, false);
    if (tag == nullptr || !frames_by_field(tag).contains(field)) return;
    std::vector<Frame*> frames;
    for (const auto& frame : fresh) frames.push_back(frame.get());
    write_field(tag, probe->frameID(), field, frames);
}

/**
 * As set_id3v2_frames, with frames of the given \a bodies. False, and nothing
 * written, when one cannot be made or \a file has no ID3v2 tag to write to.
 */
inline bool set_raw_id3v2_frames(TagLib::File* file, const TagLib::ByteVector& id,
                                 const std::vector<TagLib::ByteVector>& bodies) {
    // Made before anything is replaced, and before a tag is created for them.
    OwnedId3v2Frames frames;
    for (const auto& body : bodies) {
        frames.emplace_back(create_id3v2_frame(id, body));
        if (frames.back() == nullptr) return false;
    }
    if (!bodies.empty() && file_id3v2_tag(*file, true) == nullptr) return false;
    set_id3v2_frames(file, id, std::move(frames),
                     id3v2_tags_detail::frame_bytes);
    return true;
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_TAGS_H
