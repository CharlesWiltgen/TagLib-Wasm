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
#include <flacfile.h>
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
class LaterId3v2Tags : public HoldsPropertySpellings {
public:
    /** Each later tag's bytes. */
    std::vector<TagLib::ByteVector> tags;
    /**
     * The save in progress, decided before anything touches the first tag:
     * what each later tag becomes, and the copies to take out again.
     */
    std::vector<TagLib::ByteVector> toWrite;
    std::set<std::string> slotsToRemove;
    TagLib::PropertyMap creditsToRemove;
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

/** A tag whose every byte is accounted for: header, frames, zero padding. */
struct PlainTag {
    unsigned int version = 0;
    /** The experimental indicator, the one header flag that stays. */
    char flags = 0;
    /** Each frame's bytes, its header included. */
    std::vector<ByteVector> frames;
};

inline constexpr char kUnsynchronised = '\x80';
inline constexpr char kExperimental = '\x20';
inline constexpr char kFooter = '\x10';

inline bool is_zero(const ByteVector& bytes) {
    return std::all_of(bytes.begin(), bytes.end(),
                       [](char byte) { return byte == 0; });
}

/**
 * Whether a frame ID stands at \a at. iTunes wrote ID3v2.2 names, three
 * characters and a NUL or space, into ID3v2.3 tags; TagLib reads them.
 */
inline bool is_frame_id(const ByteVector& body, unsigned int at,
                        unsigned int version) {
    const unsigned int idSize = version == 2 ? 3 : 4;
    if (at > body.size() || body.size() - at < idSize) return false;
    for (unsigned int i = 0; i < idSize; ++i) {
        const char c = body[at + i];
        const bool named = (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
        const bool oldName = version == 3 && i == 3 && (c == 0 || c == ' ');
        if (!named && !oldName) return false;
    }
    return true;
}

/** Whether a frame may end at \a at: another follows, or only padding. */
inline bool is_frame_end(const ByteVector& body, unsigned int at,
                         unsigned int version) {
    if (at > body.size()) return false;
    return at == body.size() || is_frame_id(body, at, version) ||
           (body[at] == 0 && is_zero(body.mid(at)));
}

/**
 * The size of the frame at \a at in an ID3v2.\a version body, or nothing.
 * iTunes also wrote plain sizes into ID3v2.4 tags, where they are syncsafe:
 * the reading that leads to the next frame is the right one.
 */
inline std::optional<unsigned int> frame_size(const ByteVector& body,
                                              unsigned int at,
                                              unsigned int version) {
    const unsigned int idSize = version == 2 ? 3 : 4;
    const unsigned int headerSize = version == 2 ? 6 : 10;
    if (body.size() - at < headerSize || !is_frame_id(body, at, version)) {
        return std::nullopt;
    }
    const ByteVector field = body.mid(at + idSize, idSize);
    const unsigned int available = body.size() - at - headerSize;
    const auto ends = [&](unsigned int size) {
        return size <= available &&
               is_frame_end(body, at + headerSize + size, version);
    };
    if (version == 4) {
        const bool syncsafe = std::all_of(field.begin(), field.end(),
                                          [](char byte) { return byte >= 0; });
        const unsigned int size = TagLib::ID3v2::SynchData::toUInt(field);
        if (syncsafe && ends(size)) return headerSize + size;
    }
    const unsigned int size = field.toUInt();
    if (!ends(size)) return std::nullopt;
    return headerSize + size;
}

/**
 * \a raw in plain form: unsynchronisation and a footer undone. Nothing when
 * bytes stay unexplained: an extended header, an unknown flag, junk in the
 * padding, or sizes that do not lead from frame to frame.
 */
inline std::optional<PlainTag> plain_form(const ByteVector& raw) {
    const TagLib::ID3v2::Header header(raw);
    PlainTag plain;
    plain.version = header.majorVersion();
    plain.flags = static_cast<char>(raw[5] & kExperimental);
    const bool unsynchronised = (raw[5] & kUnsynchronised) != 0;
    const char known = plain.version == 4 ? kUnsynchronised | kExperimental | kFooter
                       : plain.version == 3 ? kUnsynchronised | kExperimental
                                            : kUnsynchronised;
    if (plain.version < 2 || plain.version > 4 || (raw[5] & ~known) != 0) {
        return std::nullopt;
    }
    ByteVector body =
        raw.mid(TagLib::ID3v2::Header::size(), header.tagSize());
    if (body.size() != header.tagSize()) return std::nullopt;
    if (unsynchronised && plain.version < 4) {
        body = TagLib::ID3v2::SynchData::decode(body);
    }
    unsigned int at = 0;
    while (at < body.size() && body[at] != 0) {
        const auto size = frame_size(body, at, plain.version);
        if (!size) return std::nullopt;
        ByteVector frame = body.mid(at, *size);
        if (plain.version == 4) {
            frame = frame.mid(0, 4) +
                    TagLib::ID3v2::SynchData::fromUInt(*size - 10) + frame.mid(8);
        }
        // ID3v2.4 unsynchronises frame by frame, and flags each one.
        constexpr char kFrameUnsynchronised = 0x02;
        if (unsynchronised && plain.version == 4) frame[9] |= kFrameUnsynchronised;
        plain.frames.push_back(frame);
        at += *size;
    }
    if (!is_zero(body.mid(at))) return std::nullopt;
    return plain;
}

/** A tag of \a frames behind \a plain's header, \a padding zeros after them. */
inline ByteVector write_tag(const PlainTag& plain, const ByteVector& frames,
                            unsigned int padding) {
    ByteVector tag(TagLib::ID3v2::Header::fileIdentifier());
    tag.append(static_cast<char>(plain.version));
    tag.append('\0');
    tag.append(plain.flags);
    tag.append(TagLib::ID3v2::SynchData::fromUInt(frames.size() + padding));
    tag.append(frames);
    tag.append(ByteVector(padding, '\0'));
    return tag;
}

/**
 * \a frame without the flag that asks to drop it when the tag is altered.
 * TagLib then leaves it out of every render, and sets the same flag itself on
 * frames it cannot write (is_renderable).
 */
inline ByteVector without_discard_flag(ByteVector frame, unsigned int version) {
    if (version == 3) frame[8] &= 0x7f;
    if (version == 4) frame[8] &= static_cast<char>(~0x40);
    return frame;
}

/** The frames in \a raw, counted without reading them, to just past the limit. */
inline unsigned int count_frames(const ByteVector& raw) {
    const unsigned int version = TagLib::ID3v2::Header(raw).majorVersion();
    unsigned int at = TagLib::ID3v2::Header::size();
    unsigned int count = 0;
    while (count <= kMaxFrames && at < raw.size() && raw[at] != 0) {
        const auto size = frame_size(raw, at, version);
        if (!size) break;
        at += *size;
        ++count;
    }
    return count;
}

/** \a raw as TagLib reads all of it: in plain form where it has one. */
inline ByteVector readable_form(const ByteVector& raw) {
    const auto plain = plain_form(raw);
    if (!plain) return raw;
    ByteVector frames;
    for (const ByteVector& frame : plain->frames) {
        frames.append(without_discard_flag(frame, plain->version));
    }
    // TagLib does not read a short last frame without padding behind it.
    constexpr unsigned int kReadPadding = 32;
    return write_tag(*plain, frames, kReadPadding);
}

/** A parse of one tag's bytes, on a file of its own. */
struct ParsedTag {
    TagLib::ByteVectorStream stream;
    TagLib::MPEG::File file;

    explicit ParsedTag(const ByteVector& raw)
        : stream(readable_form(raw)),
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
        if (later.rest.isEmpty()) {
            unsigned int count = count_frames(raw);
            // TagLib reads past some frames the count stops at.
            if (count <= kMaxFrames && !plain_form(raw)) {
                count = ParsedTag(raw).tag()->frameList().size();
            }
            frames += count;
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

/** The slot of the frame with these \a bytes in an ID3v2.\a version tag. */
inline std::string raw_slot(const ByteVector& bytes, unsigned int version) {
    const ByteVector id = bytes.mid(0, 4);
    // The rest of an ID3v2.3 date; TagLib joins TDAT and TIME to TYER.
    if (version == 3 && (id == "TDAT" || id == "TIME" || id == "TRDA")) {
        return "property|DATE";
    }
    TagLib::ID3v2::Header header;
    header.setMajorVersion(version);
    const std::unique_ptr<Frame> frame(
        Id3v2FrameFactory::instance()->createFrame(
            without_discard_flag(bytes, version), &header));
    if (frame == nullptr || !is_renderable(frame.get())) return {};
    return frame_slot(frame.get());
}

/** \a slots' frames from \a tag, as bytes of an ID3v2.\a version tag. */
inline ByteVector render_slots(const Tag* tag, const std::set<std::string>& slots,
                               TagLib::ID3v2::Version version) {
    Tag fresh;
    ByteVector bytes;
    for (const auto& [slot, frames] : slots_of(tag)) {
        if (!slots.contains(slot)) continue;
        for (Frame* frame : frames) {
            const ByteVector id = frame->frameID();
            // Not text, and left out of an ID3v2.3 tag by TagLib.
            const bool leftOut = version == TagLib::ID3v2::v3 &&
                                 (id == "RVA2" || id == "EQU2" || id == "ASPI" ||
                                  id == "SEEK" || id == "SIGN");
            if (!leftOut) {
                add_clones(&fresh, {frame});
                continue;
            }
            const ByteVector v24 = frame_bytes(frame);
            bytes.append(id + ByteVector::fromUInt(v24.size() - 10) + v24.mid(8));
        }
    }
    if (fresh.isEmpty()) return bytes;
    if (version == TagLib::ID3v2::v3) keep_id3v23_text(&fresh);
    if (const auto plain = plain_form(fresh.render(version))) {
        for (const ByteVector& frame : plain->frames) bytes.append(frame);
    }
    return bytes;
}

/** What a save writes for one later tag. */
struct LaterEdit {
    ByteVector bytes;
    /** The edit could lose other data in the tag; nothing may be written. */
    bool refused = false;
};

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
    const PropertySpellings& spellings = later.spellings;
    const TagLib::PropertyMap delta = with_spellings_removed(
        reconcile_pair_totals(tag, changes.properties, atOpen, false, spellings),
        spellings);
    apply_tag_delta(tag, delta_for_holder(tag, delta, spellings), atOpen, {});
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
    if (edited.empty()) return {raw};
    const auto plain = plain_form(raw);
    if (!plain) return {{}, true};
    if (plain->version == 2) {
        // Frames cannot be written as ID3v2.2: TagLib renders the whole tag.
        if (version == TagLib::ID3v2::v3) keep_id3v23_text(tag);
        return {tag->render(version)};
    }
    ByteVector frames;
    for (const ByteVector& frame : plain->frames) {
        if (!edited.contains(raw_slot(frame, plain->version))) {
            frames.append(frame);
        }
    }
    frames.append(render_slots(
        tag, edited,
        plain->version == 3 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4));
    if (frames.isEmpty()) return {};
    const unsigned int used = TagLib::ID3v2::Header::size() + frames.size();
    return {write_tag(*plain, frames,
                      used < raw.size() ? raw.size() - used : 0)};
}

/** \a file's later tags, or nullptr when it has none. */
inline LaterId3v2Tags* later_tags(TagLib::File* file) {
    auto* later = dynamic_cast<LaterId3v2Tags*>(file);
    const bool some = later != nullptr &&
                      (!later->tags.empty() || !later->rest.isEmpty());
    return some ? later : nullptr;
}

/** Whether \a frame states a property without a value. It hides no other tag's. */
inline bool is_empty_text(Frame* frame) {
    if (is_opaque(frame)) return false;
    const TagLib::PropertyMap properties = id3v2_frame_properties(frame);
    return !properties.isEmpty() &&
           std::all_of(properties.begin(), properties.end(), [](const auto& entry) {
               return std::all_of(
                   entry.second.begin(), entry.second.end(),
                   [](const auto& value) { return value.isEmpty(); });
           });
}

/** Remove \a tag's frames of \a slot: empty ones that a copy replaces. */
inline void remove_slot(Tag* tag, const std::string& slot) {
    for (Frame* frame : frames_of(tag)) {
        if (frame_slot(frame) == slot) tag->removeFrame(frame);
    }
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
        for (Frame* frame : frames) {
            if (is_empty_text(frame)) continue;
            std::unique_ptr<Frame> clone(clone_frame(frame));
            // A damaged frame can come back as another field, or not at all.
            if (clone == nullptr || frame_slot(clone.get()) != slot) continue;
            if (!later.copiedSlots.contains(slot)) remove_slot(first, slot);
            first->addFrame(clone.release());
            later.copiedSlots.insert(slot);
            held.insert(slot);
        }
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
    for (Frame* frame : frames_of(first)) {
        if (!is_empty_text(frame)) held.insert(frame_slot(frame));
    }
    for (const ByteVector& raw : later->tags) {
        fill_from_later_tag(first, raw, *later, held, seen);
    }
    later->propertiesAtOpen = first->properties();
    const Slots filled = slots_of(first);
    for (const std::string& slot : seen) {
        later->slotsAtOpen[slot] = slot_bytes(filled, slot);
    }
}

/** FLAC: strip the ID3v1 tag, or every ID3v2 tag, at the next save. */
inline void strip_flac_id3_tags(TagLib::File* file, bool v1, bool v2) {
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(file);
    if (flac == nullptr) return;
    int mask = 0;
    if (v1) mask |= TagLib::FLAC::File::ID3v1;
    if (v2) mask |= TagLib::FLAC::File::ID3v2;
    if (mask != 0) flac->strip(mask);
    if (auto* later = later_id3v2_detail::later_tags(file); v2 && later != nullptr) {
        later->tags.clear();
        later->rest.clear();
    }
}

/**
 * Decide what a save as ID3v2.\a version makes of the later tags. Call it
 * before anything else the save does to the first tag: its ID3v1 pass fills in
 * values that are not edits. False when an edit needs a later tag rewritten
 * that cannot be; nothing may be written then.
 */
inline bool plan_later_id3v2_tags(TagLib::File* file,
                                  TagLib::ID3v2::Version version) {
    using namespace later_id3v2_detail;
    LaterId3v2Tags* later = later_tags(file);
    if (later == nullptr) return true;
    later->toWrite.clear();
    later->slotsToRemove.clear();
    later->creditsToRemove.clear();
    const Tag* first = file_id3v2_tag(file, false);
    if (first == nullptr) return true;
    const Changes changes = changes_since_open(*later, first);
    for (const ByteVector& raw : later->tags) {
        LaterEdit edit = edit_later_tag(raw, changes, *later, first, version);
        if (edit.refused) return false;
        later->toWrite.push_back(std::move(edit.bytes));
    }
    for (const std::string& slot : later->copiedSlots) {
        if (!changes.slots.contains(slot)) later->slotsToRemove.insert(slot);
    }
    for (const auto& [key, _] : later->copiedCredits) {
        if (!changes.properties.contains(key)) later->creditsToRemove[key] = {};
    }
    return true;
}

/** Right before TagLib renders the first tag: take the plan's copies out. */
inline void split_later_id3v2_tags(TagLib::File* file) {
    using namespace later_id3v2_detail;
    const LaterId3v2Tags* later = later_tags(file);
    Tag* first = file_id3v2_tag(file, false);
    if (later == nullptr || first == nullptr) return;
    const Slots current = slots_of(first);
    for (const std::string& slot : later->slotsToRemove) {
        if (const auto found = current.find(slot); found != current.end()) {
            for (Frame* frame : found->second) first->removeFrame(frame);
        }
    }
    apply_id3v2_delta(first, later->creditsToRemove);
    // Without the later tags' sizes, which TagLib would turn into padding.
    first->header()->setTagSize(later->firstTagSize);
}

/** After TagLib's save: write the later tags back behind the first. */
inline void append_later_id3v2_tags(TagLib::File* file) {
    using namespace later_id3v2_detail;
    using TagLib::ID3v2::Header;
    const LaterId3v2Tags* later = later_tags(file);
    const Tag* first = file_id3v2_tag(file, false);
    if (later == nullptr || first == nullptr) return;
    ByteVector bytes;
    for (const ByteVector& tag : later->toWrite) bytes.append(tag);
    bytes.append(later->rest);
    TagLib::offset_t at = later->location;
    if (!first->isEmpty()) {
        at += Header(read_at(file, at, Header::size())).completeTagSize();
    }
    file->insert(bytes, at, 0);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_LATER_ID3V2_H
