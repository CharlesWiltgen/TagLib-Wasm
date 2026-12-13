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
 * A logical entry has a SCOPE, and the format table has two owner lists:
 *
 *   - a scalar `tag()` setter (`KeyDelta::tagSet`) is TagUnion::set*, which
 *     writes every tag in the union (tagunion.cpp:58-66);
 *   - a property-map write is File::setProperties, which writes only the
 *     format's documented subset (FormatRow::propertyOwners).
 *
 * Union owners (the tags a tag() setter broadcasts to):
 *   MPEG                -> ID3v2, APEv2, ID3v1
 *   FLAC                -> Xiph, embedded ID3v2, ID3v1
 *   WAV                 -> ID3v2, RIFF INFO
 *   APE/MPC/WavPack     -> APEv2, ID3v1
 *   TrueAudio           -> ID3v2, ID3v1 (not APE)
 *   DSDIFF              -> ID3v2, DIIN (TITLE/ARTIST only)
 *   ASF/Matroska/MP4 (and any unlisted format) -> none
 *
 * Property-map owners (File::setProperties):
 *   MPEG                -> ID3v2 + ID3v1 if present (never APEv2)
 *   FLAC                -> Xiph only
 *   WAV                 -> ID3v2 + RIFF INFO
 *   APE/MPC/WavPack     -> APEv2 + ID3v1 if present
 *   TrueAudio           -> ID3v2 + ID3v1 if present
 *   DSDIFF              -> ID3v2 only (never DIIN)
 *   single-tag formats  -> their one tag (the single-tag route)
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
#include <dsffile.h>
#include <flacfile.h>
#include <mp4file.h>
#include <mpegfile.h>
#include <mpcfile.h>
#include <trueaudiofile.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <algorithm>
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
    /**
     * The entry came from a scalar `tag()` setter, so it is a TagUnion write:
     * it broadcasts to every tag in the union. A property-map write leaves
     * this false and follows the format's `File::setProperties` subset.
     */
    bool tagSet = false;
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
    /** From a scalar `tag()` setter (a TagUnion write), not a property map. */
    bool tagSet = false;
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

/**
 * One targeted ASF attribute write, reported as a PHYSICAL effect so the save
 * compensation knows which trailing list values the caller supplied (the
 * preserved prefix is not part of the caller order contract).
 */
struct AsfAttributeWrite {
    std::string name;
    unsigned int targetedValues = 0;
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

/**
 * RIFF INFO's logical-key -> four-byte-ID table (pinned infotag.cpp:171-195,
 * 219-245). The ONE copy: the INFO delta writes by ID and the nonbasic owner
 * expansion asks whether INFO can hold a key at all.
 */
namespace info_ids {

inline const char *info_id_for_key(const TagLib::String &key)
{
    static constexpr const char *kIds[][2] = {
        {"ALBUM", "IPRD"},         {"ARRANGER", "IENG"},
        {"ARTIST", "IART"},        {"ARTISTWEBPAGE", "IBSU"},
        {"BPM", "IBPM"},           {"COMMENT", "ICMT"},
        {"COMPOSER", "IMUS"},      {"COPYRIGHT", "ICOP"},
        {"DATE", "ICRD"},          {"DISCSUBTITLE", "PRT1"},
        {"ENCODEDBY", "ITCH"},     {"ENCODING", "ISFT"},
        {"ENCODINGTIME", "IDIT"},  {"GENRE", "IGNR"},
        {"ISRC", "ISRC"},          {"LABEL", "IPUB"},
        {"LANGUAGE", "ILNG"},      {"LYRICIST", "IWRI"},
        {"MEDIA", "IMED"},         {"PERFORMER", "ISTR"},
        {"RELEASECOUNTRY", "ICNT"},{"REMIXER", "IEDT"},
        {"TITLE", "INAM"},         {"TRACKNUMBER", "IPRT"},
    };
    for(const auto &entry : kIds) {
        if(key == entry[0])
            return entry[1];
    }
    return nullptr;
}

} // namespace info_ids

/**
 * Intrinsic numeric-pair capability of a loaded owner class (plan §C).
 *
 * This is the ONE owner taxonomy: the physical dispatcher (owning_tags), the
 * WASI read snapshot's `_pairValidation` field and the Embind capability
 * classifier all consume it. A new format registers exactly one row in
 * format_policy(); no caller may classify formats by string or by a second
 * dynamic_cast chain.
 */
enum class PairValidationKind { Separate, Mp4, Folding };

inline const char *pair_validation_kind_name(PairValidationKind kind)
{
    switch(kind) {
    case PairValidationKind::Mp4:
        return "mp4";
    case PairValidationKind::Folding:
        return "folding";
    case PairValidationKind::Separate:
        break;
    }
    return "separate";
}

/**
 * One format's owner policy: the physical union tags that own the seven basic
 * fields (empty for a single-tag format), the tags TagLib's own
 * `File::setProperties` writes for a *property-map* write, and the format's
 * intrinsic pair validation.
 *
 * The two owner lists answer different questions. `owners` is the tag union a
 * scalar `tag()` setter broadcasts to (`TagUnion::setUnion`,
 * `tagunion.cpp:58-66`). `propertyOwners` is the subset the format's
 * `File::setProperties` implementation writes; a property-map write follows
 * it exactly, so a tag outside the subset is never touched.
 */
struct FormatPolicy {
    std::vector<TagKind> owners;
    PairValidationKind pairValidation = PairValidationKind::Separate;
    std::vector<TagKind> propertyOwners;
};

/** One row of the owner taxonomy: a format predicate and its policy. */
struct FormatRow {
    bool (*matches)(const TagLib::File *file);
    std::vector<TagKind> owners;
    PairValidationKind pairValidation;
    std::vector<TagKind> propertyOwners;
};

/**
 * THE owner taxonomy. A new format is one row here — nothing else classifies
 * formats: `owning_tags()`, `property_owners()`, the WASI read snapshot's
 * `_pairValidation` field and Embind's capability classifier all read the
 * policy this table returns. Row order is the match precedence.
 *
 * `propertyOwners` cites the pinned TagLib (v2.3.2, deadc299) per format:
 *
 *   MPEG     mpegfile.cpp:187-194  ID3v1 if present, then ID3v2 (creates).
 *                                  The APEv2 tag is NEVER written.
 *   FLAC     flacfile.cpp:158-160  Xiph comment only (creates it).
 *   WAV      wavfile.cpp:159-163   RIFF INFO and ID3v2 (both always exist).
 *   APE      apefile.cpp:118-124   APEv2 (creates) + ID3v1 if present.
 *   MPC      mpcfile.cpp:111-117   APEv2 (creates) + ID3v1 if present.
 *   WavPack  wavpackfile.cpp:126-132 APEv2 (creates) + ID3v1 if present.
 *   TTA      trueaudiofile.cpp:113-119 ID3v2 (creates) + ID3v1 if present.
 *   DSDIFF   dsdifffile.cpp:203-206 ID3v2 only (creates). DIIN is NEVER
 *                                   written.
 *
 * A single-tag format has no union, so its property write is the same as its
 * one tag and the single-tag route already applies it.
 */
inline const std::vector<FormatRow> &format_rows()
{
    static const std::vector<FormatRow> rows = {
        {[](const TagLib::File *file) {
             return dynamic_cast<const TagLib::MPEG::File *>(file) != nullptr;
         },
         {TagKind::Id3v2, TagKind::Ape, TagKind::Id3v1},
         PairValidationKind::Folding,
         {TagKind::Id3v2, TagKind::Id3v1}},
        {[](const TagLib::File *file) {
             return dynamic_cast<const TagLib::FLAC::File *>(file) != nullptr;
         },
         {TagKind::Xiph, TagKind::Id3v2, TagKind::Id3v1},
         PairValidationKind::Separate,
         {TagKind::Xiph}},
        {[](const TagLib::File *file) {
             return dynamic_cast<const TagLib::RIFF::WAV::File *>(file) !=
                    nullptr;
         },
         {TagKind::Id3v2, TagKind::Info},
         PairValidationKind::Separate,
         {TagKind::Id3v2, TagKind::Info}},
        {[](const TagLib::File *file) {
             return dynamic_cast<const TagLib::APE::File *>(file) != nullptr ||
                    dynamic_cast<const TagLib::MPC::File *>(file) != nullptr ||
                    dynamic_cast<const TagLib::WavPack::File *>(file) !=
                        nullptr;
         },
         {TagKind::Ape, TagKind::Id3v1},
         PairValidationKind::Separate,
         {TagKind::Ape, TagKind::Id3v1}},
        {[](const TagLib::File *file) {
             return dynamic_cast<const TagLib::TrueAudio::File *>(file) !=
                    nullptr;
         },
         {TagKind::Id3v2, TagKind::Id3v1},
         PairValidationKind::Folding,
         {TagKind::Id3v2, TagKind::Id3v1}},
        {[](const TagLib::File *file) {
             return dynamic_cast<const TagLib::DSDIFF::File *>(file) != nullptr;
         },
         {TagKind::Id3v2, TagKind::Diin},
         PairValidationKind::Folding,
         {TagKind::Id3v2}},
        // Single-tag formats: no union list, but the pair capability is still
        // this table's decision.
        {[](const TagLib::File *file) {
             return dynamic_cast<const TagLib::MP4::File *>(file) != nullptr;
         },
         {},
         PairValidationKind::Mp4,
         {}},
        {[](const TagLib::File *file) {
             return dynamic_cast<const TagLib::DSF::File *>(file) != nullptr;
         },
         {},
         PairValidationKind::Folding,
         {}},
    };
    return rows;
}

/**
 * Classify \a file against one row table. The production callers pass
 * format_rows(); the native contract test prepends a fake row to prove that
 * registering a format is exactly one row and that both consumers derive from
 * the returned policy.
 */
inline FormatPolicy classify_table(const std::vector<FormatRow> &rows,
                                   const TagLib::File *file)
{
    for(const FormatRow &row : rows) {
        if(row.matches(file))
            return {row.owners, row.pairValidation, row.propertyOwners};
    }
    return {};
}

/*! The format's owner policy (see format_rows()). */
inline FormatPolicy format_policy(const TagLib::File *file)
{
    return classify_table(format_rows(), file);
}

/** Physical tags that own the seven basic fields for this file's format. */
inline std::vector<TagKind> owning_tags(const TagLib::File *file)
{
    return format_policy(file).owners;
}

/**
 * The tags a PROPERTY-MAP write reaches: TagLib's `File::setProperties`
 * subset. A scalar `tag()` setter must use owning_tags() instead
 * (`TagUnion::setUnion` broadcasts).
 */
inline std::vector<TagKind> property_owners(const TagLib::File *file)
{
    return format_policy(file).propertyOwners;
}

/*! The format's intrinsic pair-validation capability (plan §C). */
inline PairValidationKind pair_validation_kind(const TagLib::File *file)
{
    return format_policy(file).pairValidation;
}

/*! The wire name of a format's intrinsic pair-validation capability. */
inline const char *pair_validation_name(const TagLib::File *file)
{
    return pair_validation_kind_name(pair_validation_kind(file));
}

/**
 * Expand logical delta entries into physical ones, in entry order and then
 * table order for each entry's owners. A logical entry that expands to nothing
 * has no writable owner and is preflight_delta()'s error.
 *
 * Which owner list an entry expands over is TagLib's own distinction between
 * its two write entry points:
 *
 *   - `tagSet` (a scalar `tag()` setter) is `TagUnion::set*`, which writes
 *     every tag in the union (`tagunion.cpp:58-66`).
 *   - A property-map write is `File::setProperties`, which writes only the
 *     format's documented subset (`property_owners()`), e.g. MPEG's ID3v2 and
 *     existing ID3v1 but never APEv2 (mpegfile.cpp:187-194), FLAC's Xiph
 *     comment only (flacfile.cpp:158-160), DSDIFF's ID3v2 only
 *     (dsdifffile.cpp:203-206).
 *
 * An entry whose `kind` is already concrete is PHYSICAL: it was targeted by a
 * caller that knows the owner (the int-pair total planner writes only the pair
 * that holds the visible total), so it is emitted unchanged instead of being
 * expanded across every owner.
 */
inline std::vector<KeyDelta> physical_deltas(const TagLib::File *file,
                                             const Delta &delta)
{
    const std::vector<TagKind> unionOwners = owning_tags(file);
    const std::vector<TagKind> setPropertiesOwners = property_owners(file);
    std::vector<KeyDelta> physical;
    physical.reserve(delta.entries.size() * unionOwners.size());
    for(const KeyDelta &entry : delta.entries) {
        if(entry.kind != TagKind::Other) {
            physical.push_back(entry);
            continue;
        }
        // A property-map write follows File::setProperties; a scalar setter
        // follows the union. An empty property list (single-tag format) never
        // reaches here: those files take the single-tag route.
        const std::vector<TagKind> &owners =
            entry.tagSet || setPropertiesOwners.empty() ? unionOwners
                                                        : setPropertiesOwners;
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
                physical.push_back(KeyDelta{kind, entry.key, entry.values,
                                            entry.remove, entry.tagSet});
            }
        }
        else if(!owners.empty()) {
            // A nonbasic key is owned by the primary tag, and additionally by
            // RIFF INFO when its table names the key: TagLib's
            // File::setProperties passes the WHOLE map to every property owner
            // (wavfile.cpp:159-163), and Info::Tag's own setProperties applies
            // the keys its ID table maps (infotag.cpp:171-195). ID3v1 and the
            // other secondaries ignore nonbasic keys, so they never expand.
            physical.push_back(KeyDelta{owners.front(), entry.key, entry.values,
                                        entry.remove, entry.tagSet});
            if(std::find(owners.begin(), owners.end(), TagKind::Info) !=
                   owners.end() &&
               info_ids::info_id_for_key(entry.key.upper()) != nullptr) {
                physical.push_back(KeyDelta{TagKind::Info, entry.key,
                                            entry.values, entry.remove,
                                            entry.tagSet});
            }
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
