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
 * create_file_for_format as WithLaterId3v2Tags. How a tag's bytes divide into
 * frames is taglib_id3v2_layout.h's to say.
 */
#ifndef TAGLIB_LATER_ID3V2_H
#define TAGLIB_LATER_ID3V2_H

#include "taglib_chapter_edit.h"
#include "taglib_id3v2_factory.h"
#include "taglib_id3v2_file.h"
#include "taglib_id3v2_frames.h"
#include "taglib_id3v2_layout.h"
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
class LaterId3v2Tags : public ShowsCopies {
public:
    bool is_copy(const TagLib::String& key,
                 const TagLib::StringList& values) const override {
        return (copiedKeys.contains(canonical_spelling(key).to8Bit(true)) ||
                copiedCredits.contains(key)) &&
               by_field(propertiesAtOpen).value(canonical_spelling(key)) == values;
    }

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
    /** The copied frames that state a property, by slot, as ID3v2.4 bytes. */
    std::map<std::string, std::set<std::string>> copiedFrames;
    /** The properties the copied frames state, by canonical spelling. */
    std::set<std::string> copiedKeys;
    TagLib::PropertyMap copiedCredits;
    /** The first tag at open, copies included. */
    TagLib::PropertyMap propertiesAtOpen;
    std::map<std::string, TagLib::ByteVector> slotsAtOpen;
    std::vector<ChapterEntry> chaptersAtOpen;
    /** The IDs the later tags' chapters and tables of contents have. */
    std::set<std::string> chapterIds;
};

template <typename Format>
class WithLaterId3v2Tags final : public Id3v2File<Format>, public LaterId3v2Tags {
public:
    using Id3v2File<Format>::Id3v2File;
};

namespace later_id3v2_detail {

using TagLib::ByteVector;
using TagLib::ID3v2::Frame;
using TagLib::ID3v2::Tag;
using namespace id3v2_layout;

/** More tags than any tagger leaves; the rest are only kept. */
inline constexpr size_t kMaxTags = 16;
/** More frames than real tags hold; a hostile file pays no more than this. */
inline constexpr unsigned int kMaxFrames = 2000;

/** The slot of a tag's credits (TIPL and TMCL, IPLS before ID3v2.4). */
inline constexpr const char* kCredits = "credits";
/** The slot of a tag's chapters and their tables of contents. */
inline constexpr const char* kChapters = "chapters";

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

/**
 * The field a frame states a value of: frames of one slot replace each other.
 * A text, comment or lyrics frame is its property keys, each by the canonical
 * spelling of its field, and so is a MusicBrainz identifier; a picture its type; a
 * private, identifier, rating or object frame its owner; synchronized lyrics
 * their language and description; chapters, with their table of contents, are
 * one field; any other frame is its ID.
 */
inline std::string frame_slot(Frame* frame) {
    using namespace TagLib::ID3v2;
    const ByteVector rawId = frame->frameID();
    const std::string id(rawId.data(), rawId.size());
    if (is_opaque(frame)) return "opaque:" + id;
    if (id == "CHAP" || id == "CTOC") return kChapters;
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
        keys += "|" + canonical_spelling(key).to8Bit(true);
    }
    if (!keys.empty()) return "property" + keys;
    if (const auto* f = dynamic_cast<UniqueFileIdentifierFrame*>(frame)) {
        return "UFID:" + f->owner().to8Bit(true);
    }
    return id;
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

/** A later tag as TagLib-Wasm shows it. */
struct ParsedTag : ParsedId3v2Tag {
    explicit ParsedTag(const ByteVector& raw) : ParsedId3v2Tag(raw) {
        restore_id3v23_text(&file);
    }
};

/** Locate the tags behind the first; false when there is none. */
inline bool locate_tags(TagLib::File* file, const Tag* first,
                        LaterId3v2Tags& later) {
    using TagLib::ID3v2::Header;
    // A tag that was not read from the file has no size.
    if (first->header()->tagSize() == 0) return false;
    if (const auto place = id3v2_tag_place(file, first)) {
        later.location = place->location;
    } else if (!is_tag_header(read_at(file, 0, Header::size()))) {
        // An empty first tag is never parsed, so its place is not noted. TagLib
        // accepts other bytes in front of an MPEG file's tag.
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

/**
 * \a props by field, with a total that stands in the number ("9/14") as the
 * field it is, so that moving it there is no change.
 */
inline TagLib::PropertyMap stated_fields(const TagLib::PropertyMap& props) {
    using namespace pair_totals_detail;
    TagLib::PropertyMap fields = by_field(props);
    for (const auto& pair : kPairs) {
        const TagLib::StringList numbers = fields.value(pair.numberKey);
        const TagLib::String total = stated(stated_total(numbers));
        if (total.isEmpty()) continue;
        TagLib::StringList bare;
        for (const auto& number : numbers) {
            const TagLib::String own = numerator_of(number);
            if (!own.isEmpty() && !is_zero(own)) bare.append(own);
        }
        fields.erase(pair.numberKey);
        if (!bare.isEmpty()) fields[pair.numberKey] = bare;
        fields[pair.totalKey] = TagLib::StringList(total);
    }
    return fields;
}

inline Changes changes_since_open(const LaterId3v2Tags& later, const Tag* first) {
    Changes changes;
    // By field: the same value under another spelling is no change.
    const TagLib::PropertyMap now = stated_fields(first->properties());
    const TagLib::PropertyMap then = stated_fields(later.propertiesAtOpen);
    for (const auto& [key, values] : now) {
        if (!then.contains(key) || then[key] != values) {
            changes.properties[key] = values;
        }
    }
    for (const auto& [key, _] : then) {
        if (!now.contains(key)) changes.properties[key] = {};
    }
    const Slots slots = slots_of(first);
    for (const auto& [slot, bytes] : later.slotsAtOpen) {
        if (slot_bytes(slots, slot) != bytes) changes.slots.insert(slot);
    }
    return changes;
}

/**
 * The slot of the frame with these \a bytes in an ID3v2.\a version tag. The
 * frames of one tag share a \a factory, and with it the limit on inflating.
 */
inline std::string raw_slot(const Id3v2FrameFactory& factory,
                            const ByteVector& bytes, unsigned int version) {
    const ByteVector id = bytes.mid(0, 4);
    // The rest of an ID3v2.3 date; TagLib joins TDAT and TIME to TYER.
    if (version == 3 && (id == "TDAT" || id == "TIME" || id == "TRDA")) {
        return "property|DATE";
    }
    TagLib::ID3v2::Header header;
    header.setMajorVersion(version);
    const std::unique_ptr<Frame> frame(factory.createFrame(bytes, &header));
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

/** \a entries by ID, or nothing when chapters share one. */
inline std::optional<std::map<std::string, ChapterEntry>> by_id(
    const std::vector<ChapterEntry>& entries) {
    std::map<std::string, ChapterEntry> byId;
    for (const auto& entry : entries) byId.emplace(*entry.id, entry);
    if (byId.size() != entries.size()) return std::nullopt;
    return byId;
}

/**
 * The chapter of \a first that \a own, one of another tag, is a copy of: the one
 * with its ID, else the one that starts with it and whose ID \a others, the
 * other tag's chapters, do not have. Programs name the same chapters
 * differently.
 */
inline std::optional<ChapterEntry> counterpart(
    const ChapterEntry& own, const std::map<std::string, ChapterEntry>& first,
    const std::map<std::string, ChapterEntry>& others) {
    if (const auto same = first.find(*own.id); same != first.end()) {
        return same->second;
    }
    for (const auto& [id, entry] : first) {
        if (entry.startTimeMs == own.startTimeMs && !others.contains(id)) {
            return entry;
        }
    }
    return std::nullopt;
}

/**
 * Carry the changes to the first tag's chapters since it was opened into the
 * chapters of the later tag \a tag: a changed chapter changes there too, a
 * removed one goes and a new one comes, and the others, and what else a changed
 * one holds, stay. The first tag's list is taken over where none of its old
 * chapters is left, and where chapters share an ID, as they then cannot be told
 * apart between tags.
 */
inline void edit_later_chapters(Tag* tag, const LaterId3v2Tags& later,
                                const Tag* first) {
    const std::vector<ChapterEntry> list = read_id3v2_chapters(first);
    const std::vector<ChapterEntry> own = read_id3v2_chapters(tag);
    const auto now = by_id(list);
    const auto then = by_id(later.chaptersAtOpen);
    const auto held = by_id(own);
    const bool someStay =
        now && then &&
        std::any_of(then->begin(), then->end(),
                    [&](const auto& entry) { return now->contains(entry.first); });
    if (!someStay || !held) {
        write_id3v2_chapters(tag, list);
        return;
    }
    std::vector<ChapterEntry> entries;
    for (const auto& entry : own) {
        const auto was = counterpart(entry, *then, *held);
        if (!was) {
            // Not listed before either: the first tag's chapters hide it.
            entries.push_back(entry);
            continue;
        }
        const auto is = now->find(*was->id);
        if (is == now->end()) continue;
        ChapterEntry changed = is->second;
        changed.id = entry.id;
        entries.push_back(is->second == *was ? entry : changed);
    }
    for (const auto& entry : list) {
        if (!then->contains(*entry.id)) entries.push_back(entry);
    }
    std::stable_sort(entries.begin(), entries.end(),
                     [](const auto& a, const auto& b) {
                         return a.startTimeMs < b.startTimeMs;
                     });
    write_id3v2_chapters(tag, entries);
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
    const PropertySpellings& spellings = property_spellings();
    const TagLib::PropertyMap delta = with_spellings_removed(
        reconcile_pair_totals(tag, changes.properties, atOpen, false, spellings),
        spellings);
    apply_tag_delta(tag, delta_for_holder(tag, delta, spellings), atOpen, {});
    const Slots firstSlots = slots_of(first);
    for (const auto& [slot, frames] : slots_of(tag)) {
        if (is_property_slot(slot) || !changes.slots.contains(slot)) continue;
        if (slot == kChapters) {
            edit_later_chapters(tag, later, first);
            continue;
        }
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
    const Id3v2FrameFactory factory;
    ByteVector frames;
    for (const ByteVector& frame : plain->frames) {
        if (!edited.contains(raw_slot(factory, frame, plain->version))) {
            frames.append(frame);
        }
    }
    frames.append(render_slots(
        tag, edited,
        plain->version == 3 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4));
    if (frames.isEmpty()) return {};
    const unsigned int used = TagLib::ID3v2::Header::size() + frames.size();
    return {write_tag(plain->version, plain->flags, frames,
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

inline std::string bytes_of(Frame* frame) {
    const ByteVector bytes = frame_bytes(frame);
    return std::string(bytes.data(), bytes.size());
}

/**
 * Take copies out of \a first beside which a raw frame write put the field in a
 * frame of another kind: TPE2 beside a copied TXXX "ALBUM ARTIST". The copy was
 * never the caller's, and would state the old value.
 */
inline void drop_outdated_copies(Tag* first, const LaterId3v2Tags& later) {
    for (const auto& [slot, frames] : slots_of(first)) {
        const auto copied = later.copiedFrames.find(slot);
        if (copied == later.copiedFrames.end()) continue;
        std::vector<Frame*> copies;
        std::vector<Frame*> own;
        for (Frame* frame : frames) {
            const bool copy = copied->second.contains(bytes_of(frame));
            (copy ? copies : own).push_back(frame);
        }
        for (Frame* copy : copies) {
            const bool outdated =
                std::any_of(own.begin(), own.end(), [&](const Frame* frame) {
                    return frame->frameID() != copy->frameID();
                });
            if (outdated) first->removeFrame(copy);
        }
    }
}

/** What the tags read so far hold, while a file's later tags are read. */
struct Held {
    /** Slots with content. */
    std::set<std::string> slots;
    /** The first tag's empty text frames by slot: a copy replaces them. */
    std::map<std::string, std::vector<Frame*>> empty;
    /** The slots of the later tags. */
    std::set<std::string> seen;
};

/**
 * Whether one of \a shown, the properties shown so far by field, has a value for
 * a property \a frame states. One field can be stated by frames of two kinds: a
 * producer by a credit and by a TXXX.
 */
inline bool is_shown(Frame* frame, const TagLib::PropertyMap& shown) {
    const TagLib::PropertyMap stated = id3v2_frame_properties(frame);
    return std::any_of(stated.begin(), stated.end(), [&](const auto& entry) {
        return has_text_value(shown.value(canonical_spelling(entry.first)));
    });
}

/** Copy the fields \a first lacks from the later tag \a raw. */
inline void fill_from_later_tag(Tag* first, const ByteVector& raw,
                                LaterId3v2Tags& later, Held& held) {
    ParsedTag parsed(raw);
    const TagLib::PropertyMap shown = by_field(first->properties());
    for (const auto& [slot, frames] : slots_of(parsed.tag())) {
        held.seen.insert(slot);
        if (slot == kCredits || held.slots.contains(slot) ||
            is_opaque(frames.front())) {
            continue;
        }
        for (Frame* frame : frames) {
            if (is_empty_text(frame)) continue;
            if (is_property_slot(slot) && is_shown(frame, shown)) continue;
            std::unique_ptr<Frame> clone(clone_frame(frame));
            // A damaged frame can come back as another field, or not at all.
            if (clone == nullptr || frame_slot(clone.get()) != slot) continue;
            if (const auto empty = held.empty.find(slot); empty != held.empty.end()) {
                for (Frame* old : empty->second) first->removeFrame(old);
                held.empty.erase(empty);
            }
            if (is_property_slot(slot)) {
                for (const auto& [key, _] : id3v2_frame_properties(clone.get())) {
                    later.copiedKeys.insert(canonical_spelling(key).to8Bit(true));
                }
                later.copiedFrames[slot].insert(bytes_of(clone.get()));
            }
            first->addFrame(clone.release());
            later.copiedSlots.insert(slot);
            held.slots.insert(slot);
        }
    }
    TagLib::PropertyMap missing;
    for (const auto& [key, values] : credits_of(parsed.tag())) {
        if (has_text_value(shown.value(key))) continue;
        missing[key] = values;
        later.copiedCredits[key] = values;
    }
    apply_id3v2_delta(first, missing);
    for (const auto* chapter : parsed.tag()->frameList("CHAP")) {
        if (const auto* f = dynamic_cast<const TagLib::ID3v2::ChapterFrame*>(chapter)) {
            later.chapterIds.insert(chapter_id_text(f->elementID()));
        }
    }
    for (const auto* table : parsed.tag()->frameList("CTOC")) {
        if (const auto* f =
                dynamic_cast<const TagLib::ID3v2::TableOfContentsFrame*>(table)) {
            later.chapterIds.insert(chapter_id_text(f->elementID()));
        }
    }
}

}  // namespace later_id3v2_detail

/** Read the tags behind the first one and fill in what the first lacks. */
inline void read_later_id3v2_tags(TagLib::File* file) {
    using namespace later_id3v2_detail;
    auto* later = dynamic_cast<LaterId3v2Tags*>(file);
    Tag* first = later == nullptr ? nullptr : file_id3v2_tag(file, false);
    if (first == nullptr || !locate_tags(file, first, *later)) return;
    Held held;
    for (Frame* frame : frames_of(first)) {
        const std::string slot = frame_slot(frame);
        if (is_empty_text(frame)) {
            held.empty[slot].push_back(frame);
        } else {
            held.slots.insert(slot);
        }
    }
    for (const ByteVector& raw : later->tags) {
        fill_from_later_tag(first, raw, *later, held);
    }
    later->propertiesAtOpen = first->properties();
    later->chaptersAtOpen = read_id3v2_chapters(first);
    const Slots filled = slots_of(first);
    for (const std::string& slot : held.seen) {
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
    Tag* first = file_id3v2_tag(file, false);
    if (first == nullptr) return true;
    drop_outdated_copies(first, *later);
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

/** The IDs the chapters of \a file's later tags have; a new one differs. */
inline std::set<std::string> later_chapter_ids(TagLib::File* file) {
    const auto* later = later_id3v2_detail::later_tags(file);
    return later == nullptr ? std::set<std::string>() : later->chapterIds;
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
