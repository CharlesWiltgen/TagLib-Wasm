/**
 * @fileoverview Files that start with several ID3v2 tags (taglib-mfmy.36).
 *
 * THE TAGLIB BEHAVIOR. ID3v2::Tag::read() parses the first tag and counts the
 * ones behind it as its padding ("a workaround for some faulty files", and for
 * duplicates TagLib itself wrote until 1.10), so their content is never shown
 * and every save overwrites it. A tagger that prepends a tag without removing
 * the old one leaves the fuller tag second.
 *
 * TagLib-Wasm keeps them all (owner decision, 2026-12-18):
 *   - On open, the frames the first tag lacks are copied into it, in memory,
 *     from the first later tag holding them. Every reader then sees them.
 *   - On save, a field that changed since is changed in each later tag that
 *     holds it; the copies that did not change are taken out of the first tag
 *     again; and the later tags are written back behind it, with their own
 *     bytes when nothing in them changed.
 * What counts as one field is frame_slot(). MPEG, TrueAudio and FLAC read
 * their leading ID3v2 tag this way; the file classes are made by
 * create_file_for_format as WithLaterId3v2Tags.
 */
#ifndef TAGLIB_LATER_ID3V2_H
#define TAGLIB_LATER_ID3V2_H

#include "taglib_id3v2_factory.h"
#include "taglib_id3v2_frames.h"
#include "taglib_id3v2_property_delta.h"
#include "taglib_id3v23_text.h"

#include <id3v2header.h>
#include <id3v2tag.h>
#include <mpeg/id3v2/frames/attachedpictureframe.h>
#include <mpeg/id3v2/frames/generalencapsulatedobjectframe.h>
#include <mpeg/id3v2/frames/popularimeterframe.h>
#include <mpeg/id3v2/frames/privateframe.h>
#include <mpeg/id3v2/frames/uniquefileidentifierframe.h>
#include <mpeg/id3v2/frames/unknownframe.h>
#include <mpegfile.h>
#include <tbytevectorstream.h>
#include <tfile.h>
#include <tstring.h>

#include <map>
#include <memory>
#include <set>
#include <string>
#include <vector>

namespace taglib_wasm {

/** One ID3v2 tag behind the first: its bytes, and a parse of them. */
struct LaterId3v2Tag {
    TagLib::ByteVector raw;
    std::unique_ptr<TagLib::ByteVectorStream> stream;
    std::unique_ptr<TagLib::MPEG::File> file;
    bool edited = false;

    TagLib::ID3v2::Tag* tag() const { return file->ID3v2Tag(); }
};

/** The later ID3v2 tags of a file that can have them. */
class LaterId3v2Tags {
public:
    virtual ~LaterId3v2Tags() = default;

    std::vector<LaterId3v2Tag> tags;
    /** Further tags past the parsed ones, kept as bytes. */
    TagLib::ByteVector rest;
    /** Where the first tag starts, and the size its own header states. */
    TagLib::offset_t location = 0;
    unsigned int firstTagSize = 0;
    /** Slots copied into the first tag. */
    std::set<std::string> copied;
    /** The first tag's bytes for each slot a later tag holds, at open. */
    std::map<std::string, TagLib::ByteVector> atOpen;
};

template <typename Format>
class WithLaterId3v2Tags final : public Format, public LaterId3v2Tags {
public:
    using Format::Format;
};

namespace later_id3v2_detail {

using TagLib::ByteVector;
using TagLib::ID3v2::Frame;
using TagLib::ID3v2::Tag;

/** More tags than any tagger leaves; the rest are only kept. */
inline constexpr size_t kMaxTags = 16;

/** A frame whose meaning a render would change (see taglib_live_save.h). */
inline bool is_opaque(const Frame* frame) {
    const auto* header = frame->header();
    return header != nullptr &&
           (header->encryption() || header->groupingIdentity());
}

/**
 * The field a frame states a value of: frames of one slot replace each other.
 * A text, comment or lyrics frame is its property keys; a picture its type; a
 * private, identifier, rating or object frame its owner; chapters, with their
 * table of contents, are one field; any other frame is its ID.
 */
inline std::string frame_slot(Frame* frame) {
    using namespace TagLib::ID3v2;
    const ByteVector rawId = frame->frameID();
    const std::string id(rawId.data(), rawId.size());
    if (is_opaque(frame)) return "opaque:" + id;
    if (id == "CHAP" || id == "CTOC") return "chapters";
    if (id == "TIPL" || id == "TMCL") return id;
    if (const auto* f = dynamic_cast<AttachedPictureFrame*>(frame)) {
        return "APIC:" + std::to_string(static_cast<int>(f->type()));
    }
    if (const auto* f = dynamic_cast<PopularimeterFrame*>(frame)) {
        return "POPM:" + f->email().to8Bit(true);
    }
    if (const auto* f = dynamic_cast<PrivateFrame*>(frame)) {
        return "PRIV:" + f->owner().to8Bit(true);
    }
    if (const auto* f = dynamic_cast<UniqueFileIdentifierFrame*>(frame)) {
        return "UFID:" + f->owner().to8Bit(true);
    }
    if (const auto* f = dynamic_cast<GeneralEncapsulatedObjectFrame*>(frame)) {
        return "GEOB:" + f->description().to8Bit(true);
    }
    std::string keys;
    for (const auto& [key, _] : id3v2_frame_properties(frame)) {
        keys += "|" + key.to8Bit(true);
    }
    return keys.empty() ? id : "property" + keys;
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

/** The frames of \a tag, as a list that does not own them. */
inline std::vector<Frame*> frames_of(const Tag* tag) {
    std::vector<Frame*> frames;
    for (auto* frame : tag->frameList()) frames.push_back(frame);
    return frames;
}

/** \a tag's frames by slot. */
inline std::map<std::string, std::vector<Frame*>> slots_of(const Tag* tag) {
    std::map<std::string, std::vector<Frame*>> slots;
    for (Frame* frame : frames_of(tag)) {
        slots[frame_slot(frame)].push_back(frame);
    }
    return slots;
}

inline ByteVector slot_bytes(const std::vector<Frame*>& frames) {
    ByteVector bytes;
    for (Frame* frame : frames) bytes.append(frame_bytes(frame));
    return bytes;
}

inline ByteVector read_at(TagLib::File* file, TagLib::offset_t at,
                          unsigned int size) {
    file->seek(at);
    return file->readBlock(size);
}

inline bool is_tag_header(const ByteVector& bytes) {
    return bytes.size() >= TagLib::ID3v2::Header::size() &&
           bytes.startsWith(TagLib::ID3v2::Header::fileIdentifier());
}

inline LaterId3v2Tag parse_later_tag(const ByteVector& raw) {
    LaterId3v2Tag later;
    later.raw = raw;
    later.stream = std::make_unique<TagLib::ByteVectorStream>(raw);
    later.file = std::make_unique<TagLib::MPEG::File>(
        later.stream.get(), false, TagLib::AudioProperties::Average,
        Id3v2FrameFactory::instance());
    restore_id3v23_text(later.file.get());
    return later;
}

/** Locate the tags behind the first; false when there is none. */
inline bool locate_tags(TagLib::File* file, const Tag* first,
                        LaterId3v2Tags& later) {
    using TagLib::ID3v2::Header;
    // A tag that was not read from the file has no size.
    if (first->header()->tagSize() == 0) return false;
    if (!is_tag_header(read_at(file, 0, Header::size()))) {
        // TagLib accepts other bytes in front of an MPEG file's tag.
        later.location = file->find(Header::fileIdentifier());
        if (later.location < 0) return false;
    }
    const Header own(read_at(file, later.location, Header::size()));
    // The live header states the first tag's size plus all those behind it.
    if (own.tagSize() >= first->header()->tagSize()) return false;
    later.firstTagSize = own.tagSize();
    TagLib::offset_t at = later.location + own.completeTagSize();
    for (;;) {
        const ByteVector head = read_at(file, at, Header::size());
        if (!is_tag_header(head)) break;
        const unsigned int size = Header(head).completeTagSize();
        const ByteVector raw = read_at(file, at, size);
        if (later.tags.size() < kMaxTags) {
            later.tags.push_back(parse_later_tag(raw));
        } else {
            later.rest.append(raw);
        }
        at += size;
    }
    return !later.tags.empty();
}

/** The slots whose frames in the first tag changed since the file was opened. */
inline std::set<std::string> changed_slots(const LaterId3v2Tags& later,
                                           const Tag* first) {
    const auto now = slots_of(first);
    std::set<std::string> changed;
    for (const auto& [slot, bytes] : later.atOpen) {
        const auto found = now.find(slot);
        const ByteVector current =
            found == now.end() ? ByteVector() : slot_bytes(found->second);
        if (current != bytes) changed.insert(slot);
    }
    return changed;
}

/** \a file's later tags, or nullptr when it has none. */
inline LaterId3v2Tags* later_tags(TagLib::File* file) {
    auto* later = dynamic_cast<LaterId3v2Tags*>(file);
    return later != nullptr && !later->tags.empty() ? later : nullptr;
}

}  // namespace later_id3v2_detail

/** Read the tags behind the first one and fill in what the first lacks. */
inline void read_later_id3v2_tags(TagLib::File* file) {
    using namespace later_id3v2_detail;
    auto* later = dynamic_cast<LaterId3v2Tags*>(file);
    Tag* first = later == nullptr ? nullptr : file_id3v2_tag(file, false);
    if (first == nullptr || !locate_tags(file, first, *later)) return;
    auto held = slots_of(first);
    std::set<std::string> slots;
    for (const LaterId3v2Tag& tag : later->tags) {
        for (const auto& [slot, frames] : slots_of(tag.tag())) {
            slots.insert(slot);
            if (held.contains(slot) || is_opaque(frames.front())) continue;
            for (Frame* frame : frames) first->addFrame(clone_frame(frame));
            later->copied.insert(slot);
            held[slot] = {};
        }
    }
    const auto filled = slots_of(first);
    for (const std::string& slot : slots) {
        const auto found = filled.find(slot);
        later->atOpen[slot] =
            found == filled.end() ? ByteVector() : slot_bytes(found->second);
    }
}

/**
 * The ID of a frame in a later tag that cannot be rendered (encrypted or
 * grouped), when an edit needs that tag rendered; else "".
 */
inline std::string later_id3v2_refusal(TagLib::File* file) {
    using namespace later_id3v2_detail;
    const LaterId3v2Tags* later = later_tags(file);
    const Tag* first = file_id3v2_tag(file, false);
    if (later == nullptr || first == nullptr) return {};
    const std::set<std::string> changed = changed_slots(*later, first);
    for (const LaterId3v2Tag& tag : later->tags) {
        std::string opaque;
        bool edited = false;
        for (const auto& [slot, frames] : slots_of(tag.tag())) {
            edited = edited || changed.contains(slot);
            if (is_opaque(frames.front())) {
                const ByteVector id = frames.front()->frameID();
                opaque = std::string(id.data(), id.size());
            }
        }
        if (edited && !opaque.empty()) return opaque;
    }
    return {};
}

/**
 * Right before TagLib renders the first tag: carry its edits into the later
 * tags, and take the unchanged copies out of it.
 */
inline void split_later_id3v2_tags(TagLib::File* file) {
    using namespace later_id3v2_detail;
    LaterId3v2Tags* later = later_tags(file);
    if (later == nullptr) return;
    Tag* first = file_id3v2_tag(file, false);
    if (first == nullptr) {
        // ID3v2 was stripped from the file.
        later->tags.clear();
        later->rest.clear();
        return;
    }
    const std::set<std::string> changed = changed_slots(*later, first);
    auto current = slots_of(first);
    for (LaterId3v2Tag& tag : later->tags) {
        for (const auto& [slot, frames] : slots_of(tag.tag())) {
            if (!changed.contains(slot)) continue;
            for (Frame* frame : frames) tag.tag()->removeFrame(frame);
            for (Frame* frame : current[slot]) {
                tag.tag()->addFrame(clone_frame(frame));
            }
            tag.edited = true;
        }
    }
    for (const std::string& slot : later->copied) {
        if (changed.contains(slot)) continue;
        for (Frame* frame : current[slot]) first->removeFrame(frame);
    }
    // Without the later tags' sizes, which TagLib would turn into padding.
    first->header()->setTagSize(later->firstTagSize);
}

/** After TagLib's save: write the later tags back behind the first. */
inline void append_later_id3v2_tags(TagLib::File* file,
                                    TagLib::ID3v2::Version version) {
    using namespace later_id3v2_detail;
    using TagLib::ID3v2::Header;
    LaterId3v2Tags* later = later_tags(file);
    if (later == nullptr) return;
    ByteVector bytes;
    for (const LaterId3v2Tag& tag : later->tags) {
        if (!tag.edited) {
            bytes.append(tag.raw);
        } else if (!tag.tag()->isEmpty()) {
            if (version == TagLib::ID3v2::v3) keep_id3v23_text(tag.tag());
            bytes.append(tag.tag()->render(version));
        }
    }
    bytes.append(later->rest);
    TagLib::offset_t at = later->location;
    if (!file_id3v2_tag(file, false)->isEmpty()) {
        at += Header(read_at(file, at, Header::size())).completeTagSize();
    }
    file->insert(bytes, at, 0);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_LATER_ID3V2_H
