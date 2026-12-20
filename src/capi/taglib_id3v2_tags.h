/**
 * @fileoverview The ID3v2 tags of a file: usually one, but MP3, TrueAudio and
 * FLAC files can start with several (taglib-mfmy.36).
 *
 * THE TAGLIB BEHAVIOR. TagLib reads the first and counts the others as its
 * padding, so they are never shown and every save overwrites them.
 *
 * TagLib-Wasm keeps them all (owner decision, 2026-12-18). Each is a live tag
 * of its own; nothing is copied between them:
 *   - A read takes a field from the first tag that holds it: frames through
 *     shown_id3v2_frames, properties through read_properties.
 *   - A write of a field as it is shown is no edit of it (ADR-012). Any other changes the
 *     field in the first tag and in every other that holds it: frames through
 *     set_id3v2_frames and its neighbours, properties through
 *     apply_property_patch, chapters through set_id3v2_chapters.
 *   - Everything else in a tag stays. taglib_later_id3v2.h finds the later tags
 *     and writes them back. A frame of theirs that TagLib cannot represent is
 *     not in the live tag at all, so no read or write meets it.
 * What counts as one field is frame_field().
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

#include <id3v2tag.h>
#include <mpeg/id3v2/frames/attachedpictureframe.h>
#include <mpeg/id3v2/frames/chapterframe.h>
#include <mpeg/id3v2/frames/generalencapsulatedobjectframe.h>
#include <mpeg/id3v2/frames/popularimeterframe.h>
#include <mpeg/id3v2/frames/privateframe.h>
#include <mpeg/id3v2/frames/synchronizedlyricsframe.h>
#include <mpeg/id3v2/frames/tableofcontentsframe.h>
#include <mpeg/id3v2/frames/uniquefileidentifierframe.h>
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
    return !opaque_id3v2_frame(frame).isEmpty();
}

/** Whether TagLib renders \a frame. It drops TDAT and TIME, parts of the date. */
inline bool is_renderable(const Frame* frame) {
    return !frame->header()->tagAlterPreservation();
}

}  // namespace id3v2_tags_detail

/**
 * An ID3v2 tag behind a file's first: its bytes, and the live tag in them. The
 * live tag has the frames TagLib can read and write again. Others, encrypted or
 * grouped ones say, are in the bytes only, where a save keeps them.
 */
class LaterId3v2Tag {
public:
    const TagLib::ByteVector raw;
    /** Whether \a raw holds a frame that TagLib cannot write again. */
    bool hasOpaque = false;

    explicit LaterId3v2Tag(const TagLib::ByteVector& bytes)
        : raw(bytes), parsed_(bytes) {
        using namespace id3v2_tags_detail;
        for (Frame* frame : frames_of(parsed_.tag())) {
            hasOpaque = hasOpaque || is_opaque(frame);
            if (is_opaque(frame) || !is_renderable(frame)) {
                parsed_.tag()->removeFrame(frame);
            }
        }
    }
    TagLib::ID3v2::Tag* tag() const { return parsed_.tag(); }

private:
    /** TagLib's accessor of a file's tag is not const. */
    mutable ParsedId3v2Tag parsed_;
};

/** The later ID3v2 tags of a file that can have them. */
class LaterId3v2Tags {
public:
    virtual ~LaterId3v2Tags() = default;

    std::vector<std::unique_ptr<LaterId3v2Tag>> tags;
    /** Further tags past the limits, kept as bytes and not read. */
    TagLib::ByteVector rest;
    /** Where the first tag starts, and the size its own header states. */
    TagLib::offset_t location = 0;
    unsigned int firstTagSize = 0;
};

/** \a file's live ID3v2 tags, in the file's order; none when it has none. */
inline std::vector<TagLib::ID3v2::Tag*> id3v2_tags(TagLib::File* file) {
    std::vector<TagLib::ID3v2::Tag*> tags;
    auto* first = file == nullptr ? nullptr : file_id3v2_tag(file, false);
    if (first == nullptr) return tags;
    tags.push_back(first);
    if (const auto* later = dynamic_cast<const LaterId3v2Tags*>(file)) {
        for (const auto& tag : later->tags) tags.push_back(tag->tag());
    }
    return tags;
}

namespace id3v2_tags_detail {

inline std::string to_std_string(const ByteVector& bytes) {
    return std::string(bytes.data(), bytes.size());
}

/** \a frame's bytes as ID3v2.4, the form two frames are compared in. */
inline ByteVector frame_bytes(Frame* frame) {
    frame->header()->setVersion(4);
    return frame->render();
}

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
 * The field a frame states a value of: frames of one field replace each other.
 * A text, comment or lyrics frame, and a MusicBrainz identifier, is the
 * properties it states; a picture its type; a private, identifier, rating or
 * object frame its owner; synchronized lyrics their language and description;
 * a chapter or table of contents its ID; any other frame, the lists of credits
 * included, is its frame ID. Each frame TagLib cannot represent is a field apart.
 */
inline std::string frame_field(Frame* frame) {
    using namespace TagLib::ID3v2;
    const std::string id = to_std_string(frame->frameID());
    if (is_opaque(frame)) return "opaque:" + id + to_std_string(frame_bytes(frame));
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
    return id;
}

/**
 * The field that decides which tag's frames are shown: as frame_field, but a
 * tag's chapters and tables of contents are one list.
 */
inline std::string shown_field(const Frame* frame, const std::string& field) {
    const ByteVector id = frame->frameID();
    const bool chapter = (id == "CHAP" || id == "CTOC") && !is_opaque(frame);
    return chapter ? kChapters : field;
}

/** Whether \a frame states a property without a value. It hides nothing. */
inline bool is_empty_text(Frame* frame) {
    if (is_opaque(frame)) return false;
    const TagLib::PropertyMap properties = id3v2_frame_properties(frame);
    return !properties.isEmpty() &&
           std::none_of(properties.begin(), properties.end(), [](const auto& entry) {
               return has_text_value(entry.second);
           });
}

/** A frame that a file shows, and the field it states. */
struct ShownFrame {
    Frame* frame = nullptr;
    std::string field;
};

/** The frames of \a file with \a id, or all, as it shows them. */
inline std::vector<ShownFrame> shown_frames(const std::vector<Tag*>& tags,
                                            const ByteVector& id) {
    std::vector<ShownFrame> shown;
    std::set<std::string> held;
    TagLib::PropertyMap heldProperties;
    for (const Tag* tag : tags) {
        const bool first = tag == tags.front();
        std::set<std::string> own;
        for (Frame* frame : frames_of(tag)) {
            const std::string field = frame_field(frame);
            const std::string list = shown_field(frame, field);
            const bool empty = is_empty_text(frame);
            if (!empty) own.insert(list);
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
            if (id.isEmpty() || frame->frameID() == id) {
                shown.push_back({frame, field});
            }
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
    const auto in_utf8 = [](auto* f) {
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
 * Make the frames of each of \a fields those in \a fresh, in the first tag and
 * in each other that holds the field.
 */
inline void write_fields(const std::vector<Tag*>& tags, const ByteVector& id,
                         const std::set<std::string>& fields, FramesByField& fresh) {
    for (Tag* tag : tags) {
        const bool first = tag == tags.front();
        const FramesByField own = frames_by_field(tag);
        for (const std::string& field : fields) {
            const auto held = own.find(field);
            if (held == own.end() && !first) continue;
            if (held != own.end()) {
                for (Frame* frame : held->second) {
                    // The first tag takes the write as it is. Another may state
                    // the field in a frame of another kind.
                    if (!first || frame->frameID() == id) tag->removeFrame(frame);
                }
            }
            for (Frame* frame : fresh[field]) {
                if (Frame* clone = clone_frame(frame)) tag->addFrame(clone);
            }
        }
    }
}

}  // namespace id3v2_tags_detail

/** The frames with \a id, or all, that \a file shows; its tags own them. */
inline std::vector<TagLib::ID3v2::Frame*> shown_id3v2_frames(
    TagLib::File* file, const TagLib::ByteVector& id = {}) {
    using namespace id3v2_tags_detail;
    const std::vector<Tag*> tags = id3v2_tags(file);
    std::vector<Frame*> frames;
    if (tags.size() == 1) {
        for (Frame* frame : frames_of(tags.front())) {
            if (id.isEmpty() || frame->frameID() == id) frames.push_back(frame);
        }
        return frames;
    }
    for (const auto& shown : shown_frames(tags, id)) frames.push_back(shown.frame);
    return frames;
}

using OwnedId3v2Frames = std::vector<std::unique_ptr<TagLib::ID3v2::Frame>>;

/**
 * Make \a fresh the frames with \a id that \a file shows. In a file with one
 * ID3v2 tag they replace that tag's, in this order, where one that is there already,
 * with the same \a bytes, stays itself. With several, only the fields that change
 * are written: in the first tag, and in each other that holds the field.
 */
inline void set_id3v2_frames(
    TagLib::File* file, const TagLib::ByteVector& id, OwnedId3v2Frames fresh,
    id3v2_tags_detail::FrameBytes bytes = id3v2_tags_detail::stated_bytes) {
    using namespace id3v2_tags_detail;
    if (!fresh.empty()) file_id3v2_tag(file, true);
    const std::vector<Tag*> tags = id3v2_tags(file);
    if (tags.empty()) return;
    if (tags.size() == 1) {
        std::multimap<ByteVector, Frame*> old;
        for (Frame* frame : shown_id3v2_frames(file, id)) {
            tags.front()->removeFrame(frame, false);
            old.emplace(bytes(frame), frame);
        }
        for (auto& frame : fresh) {
            const auto held = old.extract(bytes(frame.get()));
            tags.front()->addFrame(held ? held.mapped() : frame.release());
        }
        for (const auto& [_, frame] : old) delete frame;
        return;
    }
    FramesByField before;
    FramesByField after;
    for (const auto& shown : shown_frames(tags, id)) {
        before[shown.field].push_back(shown.frame);
    }
    for (const auto& frame : fresh) {
        after[frame_field(frame.get())].push_back(frame.get());
    }
    std::set<std::string> changed;
    for (const auto& [field, frames] : before) {
        const auto now = after.find(field);
        if (now == after.end() ||
            !std::equal(frames.begin(), frames.end(), now->second.begin(),
                        now->second.end(), [&](Frame* a, Frame* b) {
                            return bytes(a) == bytes(b);
                        })) {
            changed.insert(field);
        }
    }
    for (const auto& [field, _] : after) {
        if (!before.contains(field)) changed.insert(field);
    }
    write_fields(tags, id, changed, after);
}

/**
 * Add \a fresh to \a file: to its first ID3v2 tag, and to each other that holds
 * its field, beside what they hold.
 */
inline void add_id3v2_frame(TagLib::File* file,
                            std::unique_ptr<TagLib::ID3v2::Frame> fresh) {
    using namespace id3v2_tags_detail;
    file_id3v2_tag(file, true);
    const std::vector<Tag*> tags = id3v2_tags(file);
    const std::string field = frame_field(fresh.get());
    std::vector<Frame*> shown;
    for (const auto& frame : shown_frames(tags, fresh->frameID())) {
        if (frame.field == field) shown.push_back(frame.frame);
    }
    for (Tag* tag : tags) {
        const bool first = tag == tags.front();
        const bool holds = frames_by_field(tag).contains(field);
        if (!first && !holds) continue;
        // Alone in the first tag, the new one would hide those of a later tag.
        if (!holds) {
            for (Frame* frame : shown) {
                if (Frame* clone = clone_frame(frame)) tag->addFrame(clone);
            }
        }
        if (Frame* clone = clone_frame(fresh.get())) tag->addFrame(clone);
    }
}

/** Make \a fresh all that the ID3v2 tags of \a file have of its field. */
inline void replace_id3v2_field(TagLib::File* file,
                                std::unique_ptr<TagLib::ID3v2::Frame> fresh) {
    using namespace id3v2_tags_detail;
    file_id3v2_tag(file, true);
    const std::string field = frame_field(fresh.get());
    FramesByField frames{{field, {fresh.get()}}};
    write_fields(id3v2_tags(file), fresh->frameID(), {field}, frames);
}

/**
 * Where an ID3v2 tag of \a file holds the field of \a probe, make \a fresh,
 * frames of that field, all that the tags have of it: in the first tag and in
 * each other that holds it. Where none holds it, none gains it: the ID3v2 tags
 * hold a copy of another tag's field (a FLAC's).
 */
inline void set_held_id3v2_field(TagLib::File* file, TagLib::ID3v2::Frame* probe,
                                 const OwnedId3v2Frames& fresh) {
    using namespace id3v2_tags_detail;
    const std::string field = frame_field(probe);
    const std::vector<Tag*> tags = id3v2_tags(file);
    if (std::none_of(tags.begin(), tags.end(), [&](const Tag* tag) {
            return frames_by_field(tag).contains(field);
        })) {
        return;
    }
    FramesByField frames{{field, {}}};
    for (const auto& frame : fresh) frames[field].push_back(frame.get());
    write_fields(tags, probe->frameID(), {field}, frames);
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
    if (!bodies.empty() && file_id3v2_tag(file, true) == nullptr) return false;
    set_id3v2_frames(file, id, std::move(frames),
                     id3v2_tags_detail::frame_bytes);
    return true;
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_TAGS_H
