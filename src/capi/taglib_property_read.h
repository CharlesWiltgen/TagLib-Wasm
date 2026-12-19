/**
 * @fileoverview The property map a read reports, shared by both backends.
 *
 * THE TAGLIB BEHAVIOR. A file with several tags (MPEG: ID3v2, APEv2, ID3v1;
 * FLAC: Xiph, ID3v2, ID3v1; WAV: ID3v2, RIFF INFO; DSDIFF: ID3v2, DIIN; ...)
 * keeps them in a TagUnion, and File::properties() reports only the FIRST
 * non-empty one's map (tagunion.cpp:108-114), where "non-empty" asks only the
 * seven basic fields. A value held only in another tag is invisible: an
 * INFO-only title beside an ID3v2 composer, an ID3v1-only artist, an APEv2
 * album once a write gives the MP3 an ID3v2 tag. Yet TagUnion's own scalar
 * accessors fall back field by field, and other software reads those tags.
 *
 * TagLib-Wasm reports, for every key, the value of the first tag in the
 * union's own order (TagUnion::tag(index), TagLib's read precedence) that
 * holds a non-empty value; a key only present empty keeps that projection. A
 * field counts as held under any of its spellings (taglib_property_spellings.h),
 * so the first tag's ALBUM ARTIST is not replaced by a lower one's ALBUMARTIST,
 * and a total also when it stands in the number. A file can have several ID3v2
 * tags (taglib_id3v2_tags.h); the union knows the first, and the others follow
 * right behind it.
 * A stored field without text reads as [""], never as TagLib's []: a podcast flag
 * (PCST), an empty TPE1. In a write, no values means remove, so a map written back
 * as it was read would delete it.
 * Formats without a union report File::properties(), plus MP4's native rtng
 * advisory (taglib_mp4_properties.h) and ASF's text attributes outside
 * TagLib's table (taglib_asf_properties.h).
 *
 * GENRE is the one narrowing: an ID3v2 TCON holding a number outside the
 * ID3v1 list (taglib-nvn5) projects as GENRE [""] although the frame holds a
 * value. It is never filled from a lower tag, or a read-back write would
 * replace the frame with another tag's genre.
 */
#pragma once

#include "taglib_asf_properties.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v2_tags.h"
#include "taglib_mp4_properties.h"
#include "taglib_pair_totals.h"
#include "taglib_property_spellings.h"

#include <id3v2tag.h>
#include <tagunion.h>
#include <tfile.h>
#include <tpropertymap.h>

#include <set>
#include <vector>

namespace taglib_wasm {

namespace property_read_detail {

/** TagUnion's slot count (tagunion.cpp: std::array<Tag*, 3>). */
inline constexpr int kUnionSlots = 3;

/** True when \a props carries a non-empty value for \a key. */
inline bool has_value(const TagLib::PropertyMap& props,
                      const TagLib::String& key) {
    const auto it = props.find(key);
    return it != props.end() && has_text_value(it->second);
}

/** Whether \a tag holds a TCON whose projection narrows to an empty GENRE. */
inline bool hides_genre(const TagLib::Tag* tag,
                        const TagLib::PropertyMap& props) {
    const auto* v2 = dynamic_cast<const TagLib::ID3v2::Tag*>(tag);
    return v2 != nullptr && id3v2_frames_carry_text(v2, "TCON") &&
           !has_value(props, "GENRE");
}

/** What the tags read so far state together. */
struct MergedRead {
    /** As a read reports it: under the key, and in the form, of its tag. */
    TagLib::PropertyMap shown;
    /** The same by field, with a total in a number as the field it is. */
    TagLib::PropertyMap fields;
    /** The fields that \a shown has under a key of their own. */
    std::set<TagLib::String> keyed;
    bool genrePinned = false;
};

/** The pair \a key is the number of, or nullptr. */
inline const pair_totals_detail::PairKeys* pair_of(const TagLib::String& key) {
    for (const auto& pair : pair_totals_detail::kPairs) {
        if (key == pair.numberKey) return &pair;
    }
    return nullptr;
}

/**
 * The number \a values as shown beside the total \a merged already has: with its
 * own when the two agree, else without. "0/14" states no number then.
 */
inline TagLib::StringList number_beside_total(const MergedRead& merged,
                                              const TagLib::String& key,
                                              const TagLib::StringList& values) {
    const auto* pair = pair_of(key);
    if (pair == nullptr || !has_value(merged.fields, pair->totalKey)) return values;
    TagLib::PropertyMap own;
    own[key] = values;
    own = stated_fields(own);
    const bool agrees = own.contains(key) && own.value(pair->totalKey) ==
                                                 merged.fields.value(pair->totalKey);
    return agrees ? values
                  : pair_totals_detail::map_with_total(values, TagLib::String(),
                                                       false);
}

/** Whether \a own, a tag's number, is the \a shown one ("03" and "3") or none. */
inline bool same_number(const TagLib::StringList& own,
                        const TagLib::StringList& shown) {
    using pair_totals_detail::first_non_empty;
    const TagLib::String a = first_non_empty(own);
    const TagLib::String b = first_non_empty(shown);
    if (a.isEmpty() || a == b) return true;
    bool aIsInt = false;
    bool bIsInt = false;
    const int first = a.toInt(&aIsInt);
    const int second = b.toInt(&bIsInt);
    return aIsInt && bIsInt && first == second;
}

/** Add to \a merged what the next tag, \a tag, has and the earlier ones lack. */
inline void merge_tag(MergedRead& merged, const TagLib::Tag* tag, bool laterId3v2) {
    const TagLib::PropertyMap props = tag->properties();
    TagLib::PropertyMap added;
    for (const auto& [key, stored] : props) {
        const bool filled = has_text_value(stored);
        // As with frames, a later ID3v2 tag shows no field that is empty.
        if (!filled && (laterId3v2 || merged.shown.contains(key))) continue;
        if (merged.genrePinned && key == "GENRE") continue;
        const TagLib::String field = canonical_spelling(key);
        if (has_value(merged.shown, key) || has_value(merged.fields, field)) {
            // A total that an earlier tag has in its number may be repeated here,
            // not contradicted.
            const bool repeats = !merged.keyed.contains(field) &&
                                 merged.fields.value(field) == stored;
            if (!repeats) continue;
        }
        const TagLib::StringList values = number_beside_total(merged, key, stored);
        if (!values.isEmpty() || stored.isEmpty()) added[key] = values;
    }
    // A total in a number that is not shown stands on its own, if it belongs to
    // the number that is.
    const TagLib::PropertyMap stated = stated_fields(props);
    for (const auto& pair : pair_totals_detail::kPairs) {
        if (has_value(stated, pair.totalKey) &&
            !has_value(merged.fields, pair.totalKey) &&
            !has_value(stated_fields(added), pair.totalKey) &&
            same_number(stated.value(pair.numberKey),
                        merged.fields.value(pair.numberKey))) {
            added[pair.totalKey] = stated[pair.totalKey];
        }
    }
    for (const auto& [key, values] : added) {
        merged.shown[key] = values;
        if (has_text_value(values)) merged.keyed.insert(canonical_spelling(key));
    }
    for (const auto& [field, values] : stated_fields(added)) {
        if (!has_value(merged.fields, field)) merged.fields[field] = values;
    }
    merged.genrePinned = merged.genrePinned || hides_genre(tag, props);
}

}  // namespace property_read_detail

/** What \a tags, the one that counts first, state together; see the file comment. */
inline TagLib::PropertyMap merged_properties(
    const std::vector<const TagLib::Tag*>& tags) {
    using namespace property_read_detail;
    MergedRead merged;
    bool seenId3v2 = false;
    for (const TagLib::Tag* tag : tags) {
        const bool isId3v2 = dynamic_cast<const TagLib::ID3v2::Tag*>(tag) != nullptr;
        merge_tag(merged, tag, isId3v2 && seenId3v2);
        seenId3v2 = seenId3v2 || isId3v2;
    }
    return merged.shown;
}

namespace property_read_detail {

inline TagLib::PropertyMap file_properties(TagLib::File* file) {
    TagLib::PropertyMap native = file->properties();
    if (const auto* mp4 = dynamic_cast<const TagLib::MP4::Tag*>(file->tag())) {
        merge_mp4_advisory(mp4, native);
        return native;
    }
    if (const auto* asf = dynamic_cast<const TagLib::ASF::Tag*>(file->tag())) {
        merge_asf_reads(asf, native);
        return native;
    }
    const auto* tagUnion = dynamic_cast<const TagLib::TagUnion*>(file->tag());
    if (tagUnion == nullptr) return native;
    std::vector<const TagLib::Tag*> tags;
    const auto id3v2 = id3v2_tags(file);
    for (int index = 0; index < kUnionSlots; ++index) {
        const TagLib::Tag* tag = tagUnion->tag(index);
        if (tag == nullptr) continue;
        tags.push_back(tag);
        if (!id3v2.empty() && tag == id3v2.front()) {
            tags.insert(tags.end(), id3v2.begin() + 1, id3v2.end());
        }
    }
    TagLib::PropertyMap merged = merged_properties(tags);
    for (const auto& id : native.unsupportedData()) merged.addUnsupportedData(id);
    return merged;
}

}  // namespace property_read_detail

/** The property map a read of \a file reports; see the file comment. */
inline TagLib::PropertyMap read_properties(TagLib::File* file) {
    TagLib::PropertyMap held = property_read_detail::file_properties(file);
    for (auto& [key, values] : held) {
        for (auto& value : values) {
            // Text that UTF-8 cannot express (half a surrogate pair) reaches the
            // caller as "", so that is what it is compared as when written back.
            if (value.to8Bit(true).empty()) value = TagLib::String();
        }
    }
    const TagLib::PropertyMap fields = stated_fields(held);
    TagLib::PropertyMap shown;
    for (const auto& [key, values] : held) {
        // A TXXX without a description, or with one that reaches the caller as "",
        // states no field, and cannot be written.
        if (key.to8Bit(true).empty()) continue;
        if (has_text_value(values)) {
            shown[key] = values;
        } else if (!property_read_detail::has_value(fields, canonical_spelling(key))) {
            // Beside a filled spelling, or a total in a number, an empty one would
            // hide it, and clear it when written back.
            shown[key] = values.isEmpty() ? TagLib::StringList(TagLib::String())
                                          : values;
        }
    }
    for (const auto& id : held.unsupportedData()) shown.addUnsupportedData(id);
    return shown;
}

}  // namespace taglib_wasm
