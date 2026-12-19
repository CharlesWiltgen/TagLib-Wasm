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
#include "taglib_picture_mime.h"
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
#include <vector>

namespace taglib_wasm {

namespace id3v2_tags_detail {

using TagLib::ByteVector;
using TagLib::ID3v2::Frame;
using TagLib::ID3v2::Tag;

inline bool is_opaque(const Frame* frame) {
    return !opaque_id3v2_frame(frame).isEmpty();
}

/**
 * Whether TagLib renders \a frame. It drops an ID3v2.2 frame without an
 * ID3v2.4 name, and the older ones ID3v2.4 replaced (TDAT, TSIZ, RVAD).
 */
inline bool is_renderable(const Frame* frame) {
    return frame->frameID().size() == 4 &&
           !frame->header()->tagAlterPreservation();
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

    explicit LaterId3v2Tag(const TagLib::ByteVector& bytes)
        : raw(bytes), parsed_(bytes) {
        using namespace id3v2_tags_detail;
        restore_id3v23_text(&parsed_.file);
        for (Frame* frame : frames_of(parsed_.tag())) {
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
    return Id3v2FrameFactory::instance()->createFrame(frame_bytes(frame),
                                                      &header);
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
 * included, is its frame ID. A frame TagLib cannot represent is a field apart.
 */
inline std::string frame_field(Frame* frame) {
    using namespace TagLib::ID3v2;
    const std::string id = to_std_string(frame->frameID());
    if (is_opaque(frame)) return "opaque:" + id;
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

/** Two pictures of a type, whatever text encoding and MIME spelling they have. */
inline bool same_picture(const TagLib::ID3v2::AttachedPictureFrame* a,
                         const TagLib::ID3v2::AttachedPictureFrame* b) {
    return a->description() == b->description() &&
           normalize_picture_mime(a->mimeType()) ==
               normalize_picture_mime(b->mimeType()) &&
           a->picture() == b->picture();
}

inline bool same_lyrics(const TagLib::ID3v2::SynchronizedLyricsFrame* a,
                        const TagLib::ID3v2::SynchronizedLyricsFrame* b) {
    const auto left = a->synchedText();
    const auto right = b->synchedText();
    return a->language() == b->language() && a->description() == b->description() &&
           a->type() == b->type() && a->timestampFormat() == b->timestampFormat() &&
           left.size() == right.size() &&
           std::equal(left.begin(), left.end(), right.begin(),
                      [](const auto& x, const auto& y) {
                          return x.time == y.time && x.text == y.text;
                      });
}

/** Whether \a a and \a b, of one field, state the same. */
inline bool same_frame(Frame* a, Frame* b) {
    using namespace TagLib::ID3v2;
    const auto* picture = dynamic_cast<AttachedPictureFrame*>(a);
    const auto* otherPicture = dynamic_cast<AttachedPictureFrame*>(b);
    if (picture != nullptr && otherPicture != nullptr) {
        return same_picture(picture, otherPicture);
    }
    const auto* lyrics = dynamic_cast<SynchronizedLyricsFrame*>(a);
    const auto* otherLyrics = dynamic_cast<SynchronizedLyricsFrame*>(b);
    if (lyrics != nullptr && otherLyrics != nullptr) {
        return same_lyrics(lyrics, otherLyrics);
    }
    return frame_bytes(a) == frame_bytes(b);
}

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
 * Make \a fresh the frames with \a id that \a file shows; those it shows already
 * are no edit (ADR-012). In a file with one ID3v2 tag they replace that tag's.
 * With several, only the fields that change do: in the first tag, and in each
 * other that holds the field.
 */
inline void set_id3v2_frames(TagLib::File* file, const TagLib::ByteVector& id,
                             OwnedId3v2Frames fresh) {
    using namespace id3v2_tags_detail;
    if (!fresh.empty()) file_id3v2_tag(file, true);
    const std::vector<Tag*> tags = id3v2_tags(file);
    if (tags.empty()) return;
    if (tags.size() == 1) {
        const auto held = shown_id3v2_frames(file, id);
        const bool same = std::equal(
            held.begin(), held.end(), fresh.begin(), fresh.end(),
            [](Frame* a, const auto& b) { return same_frame(a, b.get()); });
        if (same) return;
        tags.front()->removeFrames(id);
        for (auto& frame : fresh) tags.front()->addFrame(frame.release());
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
                        now->second.end(), same_frame)) {
            changed.insert(field);
        }
    }
    for (const auto& [field, _] : after) {
        if (!before.contains(field)) changed.insert(field);
    }
    write_fields(tags, id, changed, after);
}

/**
 * Make \a fresh the one frame with its ID. A tag can hold more, of which a read
 * shows the first; \a fresh is no edit when that states the same.
 */
inline void set_one_id3v2_frame(TagLib::File* file,
                                std::unique_ptr<TagLib::ID3v2::Frame> fresh) {
    const TagLib::ByteVector id = fresh->frameID();
    const auto shown = shown_id3v2_frames(file, id);
    if (!shown.empty() && id3v2_tags_detail::same_frame(shown.front(), fresh.get())) {
        return;
    }
    OwnedId3v2Frames frames;
    frames.push_back(std::move(fresh));
    set_id3v2_frames(file, id, std::move(frames));
}

/**
 * Add \a fresh to a \a file with several ID3v2 tags: to the first, and to each
 * other that holds its field, beside what they hold.
 */
inline void add_id3v2_frame(TagLib::File* file,
                            std::unique_ptr<TagLib::ID3v2::Frame> fresh) {
    using namespace id3v2_tags_detail;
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

/** Make \a fresh all that a \a file with several ID3v2 tags has of its field. */
inline void replace_id3v2_field(TagLib::File* file,
                                std::unique_ptr<TagLib::ID3v2::Frame> fresh) {
    using namespace id3v2_tags_detail;
    const std::string field = frame_field(fresh.get());
    FramesByField frames{{field, {fresh.get()}}};
    write_fields(id3v2_tags(file), fresh->frameID(), {field}, frames);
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
    set_id3v2_frames(file, id, std::move(frames));
    return true;
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_TAGS_H
