#pragma once

/**
 * @fileoverview Write-intent delta model: the types every physical tag shares
 * and the single home of the format table.
 *
 * A Delta is the ordered list of logical changes a caller made: values to
 * write, or a remove. physical_deltas() expands each logical entry into the
 * physical tags that own it for the file's format, so the dispatcher never
 * derives a write from the merged read snapshot. preflight_delta() walks the
 * plan before any mutation; Task 5 adds the per-tag collision checks on top of
 * the table cases decided here.
 *
 * Keys are TagLib PropertyMap keys (uppercase, see tpropertymap.h). The seven
 * basic fields are the Tag interface scalars: TITLE, ARTIST, ALBUM, COMMENT,
 * GENRE, DATE, TRACKNUMBER. Any other key is a nonbasic property and belongs
 * only to the format's primary property-map tag (the first owner in the
 * table); applying it to a secondary tag would fabricate frames the read path
 * never surfaces.
 *
 * Format table:
 *   MPEG                -> ID3v2, APEv2, ID3v1
 *   FLAC                -> Xiph, embedded ID3v2, ID3v1
 *   WAV                 -> ID3v2, RIFF INFO
 *   APE/MPC/WavPack     -> APEv2, ID3v1
 *   TrueAudio           -> ID3v2, ID3v1 (not APE)
 *   DSDIFF              -> ID3v2, DIIN (TITLE/ARTIST only)
 *   ASF/Matroska/MP4 (and any unlisted format) -> none
 *
 * ID3v1 holds one value per fixed-width field, so a multi-value write skips
 * the ID3v1 owner; the other owners still take it. DIIN carries only TITLE
 * and ARTIST, each ONE Latin-1 string: a multi-value list, or a value it
 * cannot render (a character above U+00FF, an embedded NUL), is deliberately
 * excluded from the DIIN owner the same way, and the ID3v2 owner still takes
 * the write. A clear always reaches DIIN.
 */

#include <tfile.h>
#include <tstring.h>
#include <tstringlist.h>

#include <apefile.h>
#include <dsdifffile.h>
#include <flacfile.h>
#include <mpegfile.h>
#include <mpcfile.h>
#include <trueaudiofile.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <cstddef>
#include <string>
#include <vector>

namespace taglib_wasm {

enum class TagKind { Id3v2, Ape, Id3v1, Xiph, Info, Diin, Other };

struct KeyDelta {
    TagKind kind;
    TagLib::String key;
    TagLib::StringList values;
    bool remove;
};

/**
 * Numeric component intent (plan §A2/B). One family has one effective
 * numerator slot (`raw` or `number`, never both) and one total slot. `seq` is
 * the family-local public operation counter: assignments from one operation
 * share it, so the planner can tell "the total arrived later" from "same
 * operation".
 */
enum class PairFamily { Track, Disc };
enum class PairSlotKind { Absent, Clear, Values };
enum class PairOwner { None, Id3v2, Ape, Id3v1, Xiph, Info, Asf, Matroska };

struct PairSlot {
    PairSlotKind kind = PairSlotKind::Absent;
    TagLib::StringList values;
    int seq = 0;
};

struct PairIntent {
    PairSlot raw;
    PairSlot number;
    PairSlot total;
    int next_seq = 0;
};

struct PairIntentState {
    PairIntent track;
    PairIntent disc;
};

/**
 * One concrete mutation the pair planner resolved for an owner. Kept apart
 * from KeyDelta because several owners need a target narrower than a property
 * key: an ID3v2 text frame ID, or one TXXX description.
 */
struct PairMutation {
    enum class Target { Property, Id3v2FrameId, Txxx };
    TagKind kind = TagKind::Other;
    PairOwner owner = PairOwner::None;
    Target target = Target::Property;
    TagLib::String key;
    TagLib::StringList values;
    bool remove = false;
};

struct AppliedDelta {
    bool any = false;
    bool apeDirty = false;
    bool id3v1Dirty = false;
};

struct Delta {
    std::vector<KeyDelta> entries;
    PairIntentState pair_intent;
    /** Produced by plan_pairs(); consumed by apply_pair_mutations(). */
    std::vector<PairMutation> pair_mutations;
    /**
     * True when the pair plan had no primary-owner ambiguity and no rejected
     * mutation; the planner is the authority, so preflight skips them.
     */
    bool pair_planned = false;
    /**
     * Pending raw ID3v2 frame IDs the SAME save replays after this delta.
     *
     * A raw replacement/removal is the operation's final word for that frame
     * ID, so the grouped-frame preflight must not reject a typed TIPL/TMCL
     * mutation because of a physical frame the same save definitively
     * replaces: doing so made the identical call sequence pass on Embind
     * (whose raw edits apply immediately) and fail on WASI (whose raw edits
     * replay after the delta). Populated only when raw frames are actually
     * applied (MPEG).
     */
    std::vector<std::string> raw_frame_ids;
};

struct DeltaError {
    /**
     * AmbiguousValue: a total-only or pair write would have to guess between
     * several numerators (an owner states more than one number, or the total
     * list itself is multi-valued). Guessing silently collapsed the others.
     */
    enum Kind { None, BinaryCollision, NoWritableOwner, AmbiguousValue };
    Kind kind = None;
    TagKind tag = TagKind::Other;
    TagLib::String key;
};

struct ApplyResult {
    AppliedDelta applied;
    DeltaError error;
};

/**
 * Whether the pair plan deliberately left ID3v1's track byte alone. The
 * duplicate/sync pass must then not fill it from ID3v2 (§B3.6): the plan
 * produces an ID3v1 mutation only for a representable number or an explicit
 * clear, so a touched track family with no ID3v1 mutation was skipped or
 * excluded (256/non-numeric/multi-value/NUL) and its existing byte is
 * authoritative.
 */
inline bool id3v1_track_fill_suppressed(const Delta &delta)
{
    const PairIntent &track = delta.pair_intent.track;
    const bool touched =
        track.raw.kind != PairSlotKind::Absent ||
        track.number.kind != PairSlotKind::Absent ||
        track.total.kind != PairSlotKind::Absent;
    if(!touched)
        return false;
    for(const PairMutation &mutation : delta.pair_mutations) {
        if(mutation.owner == PairOwner::Id3v1)
            return false;
    }
    return true;
}

namespace delta_detail {

/**
 * Whether DIIN can carry \a value as one field.
 *
 * DSDIFF's DIIN chunk records a character count but serializes through the
 * default Latin-1 toCString() and ByteVector::fromCString() (strlen). Any
 * character above U+00FF narrows to a zero byte, and an embedded NUL
 * terminates the payload, so either produces a declared length longer than the
 * data written. Such a value is deliberately excluded from the DIIN owner
 * (the ID3v2 owner carries it) rather than emitting a malformed chunk.
 */
inline bool diin_text_representable(const TagLib::String &value)
{
    for(unsigned int i = 0; i < value.length(); ++i) {
        const wchar_t ch = value[i];
        if(ch == 0 || ch > 0xFF)
            return false;
    }
    return true;
}

/** The seven Tag interface scalars a basic-field write can reach. */
inline bool is_basic_field(const TagLib::String &key)
{
    static constexpr const char *kBasicFields[] = {
        "ALBUM", "ARTIST", "COMMENT", "DATE", "GENRE", "TITLE", "TRACKNUMBER",
    };
    for(const char *field : kBasicFields) {
        if(key == field)
            return true;
    }
    return false;
}

} // namespace delta_detail

/** Physical tags that own the seven basic fields for this file's format. */
inline std::vector<TagKind> owning_tags(const TagLib::File *file)
{
    if(!file)
        return {};
    if(dynamic_cast<const TagLib::MPEG::File *>(file))
        return {TagKind::Id3v2, TagKind::Ape, TagKind::Id3v1};
    if(dynamic_cast<const TagLib::FLAC::File *>(file))
        return {TagKind::Xiph, TagKind::Id3v2, TagKind::Id3v1};
    if(dynamic_cast<const TagLib::RIFF::WAV::File *>(file))
        return {TagKind::Id3v2, TagKind::Info};
    if(dynamic_cast<const TagLib::APE::File *>(file) ||
       dynamic_cast<const TagLib::MPC::File *>(file) ||
       dynamic_cast<const TagLib::WavPack::File *>(file))
        return {TagKind::Ape, TagKind::Id3v1};
    if(dynamic_cast<const TagLib::TrueAudio::File *>(file))
        return {TagKind::Id3v2, TagKind::Id3v1};
    if(dynamic_cast<const TagLib::DSDIFF::File *>(file))
        return {TagKind::Id3v2, TagKind::Diin};
    return {};
}

/**
 * Expand logical delta entries into physical ones, in entry order and then
 * table order for each entry's owners. A logical entry that expands to nothing
 * has no writable owner and is preflight_delta()'s error.
 *
 * An entry whose `kind` is already concrete is PHYSICAL: it was targeted by a
 * caller that knows the owner (the int-pair total planner writes only the pair
 * that holds the visible total), so it is emitted unchanged instead of being
 * expanded across every owner.
 */
inline std::vector<KeyDelta> physical_deltas(const TagLib::File *file,
                                             const Delta &delta)
{
    const std::vector<TagKind> owners = owning_tags(file);
    std::vector<KeyDelta> physical;
    physical.reserve(delta.entries.size() * owners.size());
    for(const KeyDelta &entry : delta.entries) {
        if(entry.kind != TagKind::Other) {
            physical.push_back(entry);
            continue;
        }
        if(delta_detail::is_basic_field(entry.key)) {
            for(TagKind kind : owners) {
                // ID3v1 renders one value per field; a multi-value write
                // cannot be represented there, so the other owners carry it.
                if(kind == TagKind::Id3v1 && !entry.remove &&
                   entry.values.size() > 1)
                    continue;
                // DIIN carries only a title and an artist, each ONE Latin-1
                // string. A list or a value DIIN cannot render is deliberately
                // excluded (the ID3v2 owner still takes it): writing it would
                // declare a length the serialized payload does not have.
                if(kind == TagKind::Diin) {
                    const TagLib::String key = entry.key.upper();
                    if(key != "TITLE" && key != "ARTIST")
                        continue;
                    const bool remove = entry.remove || entry.values.isEmpty();
                    if(!remove && (entry.values.size() != 1 ||
                                   !delta_detail::diin_text_representable(
                                       entry.values.front())))
                        continue;
                }
                physical.push_back(
                    KeyDelta{kind, entry.key, entry.values, entry.remove});
            }
        }
        else if(!owners.empty()) {
            // A nonbasic key is owned by the primary tag.
            physical.push_back(
                KeyDelta{owners.front(), entry.key, entry.values, entry.remove});
        }
    }
    return physical;
}

/**
 * Walk the plan before any mutation. Reports a format with no writable owner
 * or the first physical collision across every affected tag; it never touches
 * the file. The walk lives in taglib_delta_dispatch.cpp (Task 5) because the
 * collision checks need the real tags, not just the format table.
 */
DeltaError preflight_delta(const TagLib::File *file, const Delta &delta);

} // namespace taglib_wasm
