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
 *   - On open, the fields the first tag lacks are copied into it, in memory,
 *     from the first later tag holding them. Every reader then sees them.
 *   - On save, what changed since is carried into each later tag that holds
 *     it: properties through the same code as any other secondary tag
 *     (taglib_property_patch.h), other frames as copies. Only the frames of a
 *     changed field are replaced in the tag's own bytes; everything else in
 *     it, frames TagLib cannot represent included, stays as it was.
 *   - The copies that did not change are taken out of the first tag again, and
 *     the later tags are written back behind it.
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
#include "taglib_property_patch.h"

#include <id3v2header.h>
#include <id3v2tag.h>
#include <mpeg/id3v2/frames/attachedpictureframe.h>
#include <mpeg/id3v2/frames/generalencapsulatedobjectframe.h>
#include <mpeg/id3v2/frames/popularimeterframe.h>
#include <mpeg/id3v2/frames/privateframe.h>
#include <mpeg/id3v2/frames/synchronizedlyricsframe.h>
#include <mpeg/id3v2/frames/uniquefileidentifierframe.h>
#include <mpeg/id3v2/frames/unknownframe.h>
#include <mpegfile.h>
#include <tbytevectorstream.h>
#include <tfile.h>
#include <tstring.h>

#include <algorithm>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace taglib_wasm {

/** The later ID3v2 tags of a file that can have them. */
class LaterId3v2Tags {
public:
    virtual ~LaterId3v2Tags() = default;

    /** Each later tag's bytes; after a save's split, the bytes to write. */
    std::vector<TagLib::ByteVector> tags;
    /** Further tags past the limits, kept as bytes and not read. */
    TagLib::ByteVector rest;
    /** Where the first tag starts, and the size its own header states. */
    TagLib::offset_t location = 0;
    unsigned int firstTagSize = 0;
    /** What was copied into the first tag: slots, and single credits. */
    std::set<std::string> copiedSlots;
    TagLib::PropertyMap copiedCredits;
    /** The first tag at open, copies included. */
    TagLib::PropertyMap propertiesAtOpen;
    std::map<std::string, TagLib::ByteVector> slotsAtOpen;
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
/** More frames than real tags hold; a hostile file pays no more than this. */
inline constexpr unsigned int kMaxFrames = 2000;

/** The slot of a tag's credits (TIPL and TMCL, IPLS before ID3v2.4). */
inline constexpr const char* kCredits = "credits";

/** A frame whose meaning a render would change (see taglib_live_save.h). */
inline bool is_opaque(const Frame* frame) {
    const auto* header = frame->header();
    return header != nullptr &&
           (header->encryption() || header->groupingIdentity());
}

/**
 * Whether TagLib renders \a frame. It drops an ID3v2.2 frame without an
 * ID3v2.4 name, and the older ones ID3v2.4 replaced (TDAT, TSIZ, RVAD).
 */
inline bool is_renderable(const Frame* frame) {
    return frame->frameID().size() == 4 &&
           !frame->header()->tagAlterPreservation();
}

/**
 * The field a frame states a value of: frames of one slot replace each other.
 * A text, comment or lyrics frame is its property keys; a picture its type; a
 * private, identifier, rating or object frame its owner; synchronized lyrics
 * their language and description; chapters, with their table of contents, are
 * one field; any other frame is its ID.
 */
inline std::string frame_slot(Frame* frame) {
    using namespace TagLib::ID3v2;
    const ByteVector rawId = frame->frameID();
    const std::string id(rawId.data(), rawId.size());
    if (is_opaque(frame)) return "opaque:" + id;
    if (id == "CHAP" || id == "CTOC") return "chapters";
    if (id == "TIPL" || id == "TMCL") return kCredits;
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
    if (const auto* f = dynamic_cast<SynchronizedLyricsFrame*>(frame)) {
        const ByteVector language = f->language();
        return "SYLT:" + std::string(language.data(), language.size()) + ":" +
               f->description().to8Bit(true);
    }
    std::string keys;
    for (const auto& [key, _] : id3v2_frame_properties(frame)) {
        keys += "|" + key.to8Bit(true);
    }
    return keys.empty() ? id : "property" + keys;
}

inline bool is_property_slot(const std::string& slot) {
    return slot == kCredits || slot.starts_with("property");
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

using Slots = std::map<std::string, std::vector<Frame*>>;

/** \a tag's frames by slot, without those a render drops. */
inline Slots slots_of(const Tag* tag) {
    Slots slots;
    for (Frame* frame : frames_of(tag)) {
        if (is_renderable(frame)) slots[frame_slot(frame)].push_back(frame);
    }
    return slots;
}

inline ByteVector slot_bytes(const Slots& slots, const std::string& slot) {
    ByteVector bytes;
    if (const auto found = slots.find(slot); found != slots.end()) {
        for (Frame* frame : found->second) bytes.append(frame_bytes(frame));
    }
    return bytes;
}

/** Copy \a frames into \a tag; a frame that does not survive is left out. */
inline void add_clones(Tag* tag, const std::vector<Frame*>& frames) {
    for (Frame* frame : frames) {
        if (Frame* clone = clone_frame(frame)) tag->addFrame(clone);
    }
}

/** The credits \a tag states, role by role. */
inline TagLib::PropertyMap credits_of(const Tag* tag) {
    TagLib::PropertyMap credits;
    for (Frame* frame : frames_of(tag)) {
        if (!is_renderable(frame) || frame_slot(frame) != kCredits) continue;
        for (const auto& [key, values] : id3v2_frame_properties(frame)) {
            credits[key].append(values);
        }
    }
    return credits;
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

/** A parse of one tag's bytes, on a file of its own. */
struct ParsedTag {
    TagLib::ByteVectorStream stream;
    TagLib::MPEG::File file;

    explicit ParsedTag(const ByteVector& raw)
        : stream(raw),
          file(&stream, false, TagLib::AudioProperties::Average,
               Id3v2FrameFactory::instance()) {
        restore_id3v23_text(&file);
    }
    Tag* tag() { return file.ID3v2Tag(); }
};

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
    unsigned int frames = 0;
    for (;;) {
        const ByteVector head = read_at(file, at, Header::size());
        if (!is_tag_header(head)) break;
        const unsigned int size = Header(head).completeTagSize();
        const ByteVector raw = read_at(file, at, size);
        if (later.rest.isEmpty() && later.tags.size() < kMaxTags) {
            frames += ParsedTag(raw).tag()->frameList().size();
        }
        if (later.rest.isEmpty() && later.tags.size() < kMaxTags &&
            frames <= kMaxFrames) {
            later.tags.push_back(raw);
        } else {
            later.rest.append(raw);
        }
        at += size;
    }
    return !later.tags.empty() || !later.rest.isEmpty();
}

/** What changed in the first tag since the file was opened. */
struct Changes {
    /** Changed properties; an empty list removes. */
    TagLib::PropertyMap properties;
    /** Changed slots. Those of a property also count when only bytes did. */
    std::set<std::string> slots;
};

inline Changes changes_since_open(const LaterId3v2Tags& later, const Tag* first) {
    Changes changes;
    const TagLib::PropertyMap now = first->properties();
    for (const auto& [key, values] : now) {
        if (!later.propertiesAtOpen.contains(key) ||
            later.propertiesAtOpen[key] != values) {
            changes.properties[key] = values;
        }
    }
    for (const auto& [key, _] : later.propertiesAtOpen) {
        if (!now.contains(key)) changes.properties[key] = {};
    }
    const Slots slots = slots_of(first);
    for (const auto& [slot, bytes] : later.slotsAtOpen) {
        if (slot_bytes(slots, slot) != bytes) changes.slots.insert(slot);
    }
    return changes;
}

/** One frame in a tag's own bytes, and its slot. */
struct RawFrame {
    ByteVector bytes;
    std::string slot;
};

/** The slot of a frame given as bytes of a tag with \a header. */
inline std::string raw_slot(const ByteVector& bytes,
                            const TagLib::ID3v2::Header& header) {
    const ByteVector id = bytes.mid(0, 4);
    // The rest of an ID3v2.3 date; TagLib joins TDAT and TIME to TYER.
    if (header.majorVersion() == 3 &&
        (id == "TDAT" || id == "TIME" || id == "TRDA")) {
        return "property|DATE";
    }
    const std::unique_ptr<Frame> frame(
        Id3v2FrameFactory::instance()->createFrame(bytes, &header));
    if (frame == nullptr || !is_renderable(frame.get())) return {};
    return frame_slot(frame.get());
}

/**
 * The frames in \a raw's body, or nothing when its form is not plain: an
 * ID3v2.2 tag, header flags (unsynchronisation, extended header, footer), or
 * sizes that do not lead from frame to frame to the padding.
 */
inline std::optional<std::vector<RawFrame>> split_frames(const ByteVector& raw) {
    const TagLib::ID3v2::Header header(raw);
    const unsigned int version = header.majorVersion();
    if ((version != 3 && version != 4) || raw[5] != 0) return std::nullopt;
    constexpr unsigned int kFrameHeader = 10;
    const unsigned int end =
        std::min(raw.size(), TagLib::ID3v2::Header::size() + header.tagSize());
    std::vector<RawFrame> frames;
    unsigned int at = TagLib::ID3v2::Header::size();
    while (at < end && raw[at] != 0) {
        if (end - at < kFrameHeader) return std::nullopt;
        const ByteVector field = raw.mid(at + 4, 4);
        const bool syncsafe = std::all_of(field.begin(), field.end(),
                                          [](char byte) { return byte >= 0; });
        if (version == 4 && !syncsafe) return std::nullopt;
        const unsigned int size = version == 4
                                      ? TagLib::ID3v2::SynchData::toUInt(field)
                                      : field.toUInt();
        if (size > end - at - kFrameHeader) return std::nullopt;
        const ByteVector bytes = raw.mid(at, kFrameHeader + size);
        frames.push_back({bytes, raw_slot(bytes, header)});
        at += kFrameHeader + size;
    }
    const ByteVector padding = raw.mid(at, end - at);
    const bool blank = std::all_of(padding.begin(), padding.end(),
                                   [](char byte) { return byte == 0; });
    return blank ? std::optional(std::move(frames)) : std::nullopt;
}

/** \a slots' frames from \a tag, as bytes of an ID3v2.\a version tag. */
inline ByteVector render_slots(const Tag* tag, const std::set<std::string>& slots,
                               TagLib::ID3v2::Version version) {
    Tag fresh;
    for (const auto& [slot, frames] : slots_of(tag)) {
        if (slots.contains(slot)) add_clones(&fresh, frames);
    }
    if (fresh.isEmpty()) return {};
    if (version == TagLib::ID3v2::v3) keep_id3v23_text(&fresh);
    ByteVector bytes;
    for (const RawFrame& frame :
         split_frames(fresh.render(version)).value_or(std::vector<RawFrame>{})) {
        bytes.append(frame.bytes);
    }
    return bytes;
}

/** What a save writes for one later tag. */
struct LaterEdit {
    ByteVector bytes;
    /** A frame the edit would destroy; nothing may be written then. */
    std::string refused;
};

/** \a frames as a tag like \a raw, filled up to its size with padding. */
inline ByteVector wrap_frames(ByteVector frames, const ByteVector& raw) {
    const unsigned int headerSize = TagLib::ID3v2::Header::size();
    if (frames.isEmpty()) return {};
    if (frames.size() + headerSize < raw.size()) {
        frames.resize(raw.size() - headerSize, 0);
    }
    return raw.mid(0, 6) + TagLib::ID3v2::SynchData::fromUInt(frames.size()) +
           frames;
}

/**
 * Carry \a changes into the later tag \a raw, for the fields it holds.
 * \a first is the edited first tag. The result is \a raw itself when nothing
 * in it changes.
 */
inline LaterEdit edit_later_tag(const ByteVector& raw, const Changes& changes,
                                const LaterId3v2Tags& later, const Tag* first,
                                TagLib::ID3v2::Version version) {
    using namespace property_patch_detail;
    ParsedTag parsed(raw);
    Tag* tag = parsed.tag();
    std::map<std::string, ByteVector> before;
    const Slots original = slots_of(tag);
    for (const auto& [slot, _] : original) {
        before[slot] = slot_bytes(original, slot);
    }

    const TagLib::PropertyMap& atOpen = later.propertiesAtOpen;
    apply_tag_delta(
        tag,
        delta_for_holder(
            tag,
            reconcile_pair_totals(tag, changes.properties, atOpen, false, {}),
            {}),
        atOpen, {});
    const Slots firstSlots = slots_of(first);
    for (const auto& [slot, frames] : slots_of(tag)) {
        if (is_property_slot(slot) || !changes.slots.contains(slot)) continue;
        for (Frame* frame : frames) tag->removeFrame(frame);
        if (const auto found = firstSlots.find(slot); found != firstSlots.end()) {
            add_clones(tag, found->second);
        }
    }

    std::set<std::string> edited;
    const Slots after = slots_of(tag);
    for (const auto& [slot, _] : after) {
        if (slot_bytes(after, slot) != before[slot]) edited.insert(slot);
    }
    for (const auto& [slot, bytes] : before) {
        if (!bytes.isEmpty() && !after.contains(slot)) edited.insert(slot);
    }
    if (edited.empty()) return {raw, {}};

    if (const auto frames = split_frames(raw)) {
        ByteVector kept;
        for (const RawFrame& frame : *frames) {
            if (!edited.contains(frame.slot)) kept.append(frame.bytes);
        }
        const auto own = TagLib::ID3v2::Header(raw).majorVersion() == 3
                             ? TagLib::ID3v2::v3
                             : TagLib::ID3v2::v4;
        return {wrap_frames(kept + render_slots(tag, edited, own), raw), {}};
    }
    // Not spliceable: TagLib writes the whole tag, in the version of the save.
    for (Frame* frame : frames_of(tag)) {
        if (!is_opaque(frame)) continue;
        const ByteVector id = frame->frameID();
        return {{}, std::string(id.data(), id.size())};
    }
    if (tag->isEmpty()) return {};
    if (version == TagLib::ID3v2::v3) keep_id3v23_text(tag);
    return {tag->render(version), {}};
}

/** \a file's later tags, or nullptr when it has none. */
inline LaterId3v2Tags* later_tags(TagLib::File* file) {
    auto* later = dynamic_cast<LaterId3v2Tags*>(file);
    const bool some = later != nullptr &&
                      (!later->tags.empty() || !later->rest.isEmpty());
    return some ? later : nullptr;
}

/** Copy the fields \a first lacks from the later tag \a raw. */
inline void fill_from_later_tag(Tag* first, const ByteVector& raw,
                                LaterId3v2Tags& later,
                                std::set<std::string>& held,
                                std::set<std::string>& seen) {
    ParsedTag parsed(raw);
    for (const auto& [slot, frames] : slots_of(parsed.tag())) {
        seen.insert(slot);
        if (slot == kCredits || held.contains(slot) ||
            is_opaque(frames.front())) {
            continue;
        }
        add_clones(first, frames);
        later.copiedSlots.insert(slot);
        held.insert(slot);
    }
    const TagLib::PropertyMap shown = first->properties();
    TagLib::PropertyMap missing;
    for (const auto& [key, values] : credits_of(parsed.tag())) {
        if (shown.contains(key)) continue;
        missing[key] = values;
        later.copiedCredits[key] = values;
    }
    apply_id3v2_delta(first, missing);
}

}  // namespace later_id3v2_detail

/** Read the tags behind the first one and fill in what the first lacks. */
inline void read_later_id3v2_tags(TagLib::File* file) {
    using namespace later_id3v2_detail;
    auto* later = dynamic_cast<LaterId3v2Tags*>(file);
    Tag* first = later == nullptr ? nullptr : file_id3v2_tag(file, false);
    if (first == nullptr || !locate_tags(file, first, *later)) return;
    std::set<std::string> held;
    std::set<std::string> seen;
    for (const auto& [slot, _] : slots_of(first)) held.insert(slot);
    for (const ByteVector& raw : later->tags) {
        fill_from_later_tag(first, raw, *later, held, seen);
    }
    later->propertiesAtOpen = first->properties();
    const Slots filled = slots_of(first);
    for (const std::string& slot : seen) {
        later->slotsAtOpen[slot] = slot_bytes(filled, slot);
    }
}

/**
 * The ID of a frame in a later tag that the pending edit would destroy, or "".
 * Only a tag that cannot be spliced (split_frames) can have one.
 */
inline std::string later_id3v2_refusal(TagLib::File* file) {
    using namespace later_id3v2_detail;
    const LaterId3v2Tags* later = later_tags(file);
    const Tag* first = file_id3v2_tag(file, false);
    if (later == nullptr || first == nullptr) return {};
    const Changes changes = changes_since_open(*later, first);
    for (const ByteVector& raw : later->tags) {
        const LaterEdit edit =
            edit_later_tag(raw, changes, *later, first, TagLib::ID3v2::v4);
        if (!edit.refused.empty()) return edit.refused;
    }
    return {};
}

/**
 * Right before TagLib renders the first tag: carry its edits into the later
 * tags, and take the unchanged copies out of it.
 */
inline void split_later_id3v2_tags(TagLib::File* file,
                                   TagLib::ID3v2::Version version) {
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
    const Changes changes = changes_since_open(*later, first);
    for (ByteVector& raw : later->tags) {
        raw = edit_later_tag(raw, changes, *later, first, version).bytes;
    }
    const Slots current = slots_of(first);
    for (const std::string& slot : later->copiedSlots) {
        if (changes.slots.contains(slot)) continue;
        if (const auto found = current.find(slot); found != current.end()) {
            for (Frame* frame : found->second) first->removeFrame(frame);
        }
    }
    TagLib::PropertyMap credits;
    for (const auto& [key, _] : later->copiedCredits) {
        if (!changes.properties.contains(key)) credits[key] = {};
    }
    apply_id3v2_delta(first, credits);
    // Without the later tags' sizes, which TagLib would turn into padding.
    first->header()->setTagSize(later->firstTagSize);
}

/** After TagLib's save: write the later tags back behind the first. */
inline void append_later_id3v2_tags(TagLib::File* file) {
    using namespace later_id3v2_detail;
    using TagLib::ID3v2::Header;
    const LaterId3v2Tags* later = later_tags(file);
    if (later == nullptr) return;
    ByteVector bytes;
    for (const ByteVector& raw : later->tags) bytes.append(raw);
    bytes.append(later->rest);
    TagLib::offset_t at = later->location;
    if (!file_id3v2_tag(file, false)->isEmpty()) {
        at += Header(read_at(file, at, Header::size())).completeTagSize();
    }
    file->insert(bytes, at, 0);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_LATER_ID3V2_H
