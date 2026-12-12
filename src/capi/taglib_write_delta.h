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
 *   ASF/Matroska/DSDIFF/MP4 (and any unlisted format) -> none
 *
 * ID3v1 holds one value per fixed-width field, so a multi-value write skips
 * the ID3v1 owner; the other owners still take it.
 */

#include <tfile.h>
#include <tstring.h>
#include <tstringlist.h>

#include <apefile.h>
#include <flacfile.h>
#include <mpegfile.h>
#include <mpcfile.h>
#include <trueaudiofile.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <cstddef>
#include <vector>

namespace taglib_wasm {

enum class TagKind { Id3v2, Ape, Id3v1, Xiph, Info, Other };

struct KeyDelta {
    TagKind kind;
    TagLib::String key;
    TagLib::StringList values;
    bool remove;
};

struct AppliedDelta {
    bool any = false;
    bool apeDirty = false;
    bool id3v1Dirty = false;
};

struct Delta {
    std::vector<KeyDelta> entries;
};

struct DeltaError {
    enum Kind { None, BinaryCollision, NoWritableOwner };
    Kind kind = None;
    TagKind tag = TagKind::Other;
    TagLib::String key;
};

struct ApplyResult {
    AppliedDelta applied;
    DeltaError error;
};

namespace delta_detail {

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
    return {};
}

/**
 * Expand logical delta entries into physical ones, in entry order and then
 * table order for each entry's owners. A logical entry that expands to nothing
 * has no writable owner and is preflight_delta()'s error.
 */
inline std::vector<KeyDelta> physical_deltas(const TagLib::File *file,
                                             const Delta &delta)
{
    const std::vector<TagKind> owners = owning_tags(file);
    std::vector<KeyDelta> physical;
    physical.reserve(delta.entries.size() * owners.size());
    for(const KeyDelta &entry : delta.entries) {
        if(delta_detail::is_basic_field(entry.key)) {
            for(TagKind kind : owners) {
                // ID3v1 renders one value per field; a multi-value write
                // cannot be represented there, so the other owners carry it.
                if(kind == TagKind::Id3v1 && !entry.remove &&
                   entry.values.size() > 1)
                    continue;
                physical.push_back(
                    KeyDelta{kind, entry.key, entry.values, entry.remove});
            }
        }
        else if(!owners.empty()) {
            physical.push_back(
                KeyDelta{owners.front(), entry.key, entry.values, entry.remove});
        }
    }
    return physical;
}

/**
 * Walk the plan before any mutation. Reports the first logical entry that has
 * no writable physical owner. Binary-collision checks live in Task 5, which
 * walks the real tags; this table pass decides the format-only cases and never
 * touches the file.
 */
inline DeltaError preflight_delta(const TagLib::File *file, const Delta &delta)
{
    if(delta.entries.empty())
        return DeltaError{};
    if(!owning_tags(file).empty())
        return DeltaError{};
    DeltaError error;
    error.kind = DeltaError::NoWritableOwner;
    error.tag = TagKind::Other;
    error.key = delta.entries.front().key;
    return error;
}

} // namespace taglib_wasm
