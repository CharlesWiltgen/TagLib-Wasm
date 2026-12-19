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
 * holds a non-empty value. A field counts as held under any of its spellings
 * (taglib_property_spellings.h), so the first tag's ALBUM ARTIST is not replaced
 * by a lower one's ALBUMARTIST, and a total also when it stands in the number. A
 * file can have several ID3v2 tags (taglib_id3v2_tags.h); the union knows the
 * first, and the others follow right behind it.
 * Each value read is text, and none is empty. TagLib gives nothing for some values
 * that have a text form; narrowed_text() gives that. A field stored without text (an
 * empty TPE1, a binary MP4 atom) keeps its key here with no values, so that
 * clearTags() can name it; properties() leaves it out (audio-file-base.ts).
 * Formats without a union report File::properties(), plus MP4's native rtng
 * advisory (taglib_mp4_properties.h) and ASF's text attributes outside
 * TagLib's table (taglib_asf_properties.h).
 */
#pragma once

#include "taglib_asf_properties.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v2_tags.h"
#include "taglib_mp4_properties.h"
#include "taglib_pair_totals.h"
#include "taglib_property_spellings.h"

#include <id3v1tag.h>
#include <id3v2tag.h>
#include <podcastframe.h>
#include <tagunion.h>
#include <textidentificationframe.h>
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

/**
 * The text of what \a tag stores and TagLib's properties() gives as nothing:
 *   - a podcast flag, "1" as in MP4: the PCST frame has no text
 *     (podcastframe.cpp asProperties);
 *   - a genre number outside the ID3v1 list, as the number: both tags look the
 *     name up (textidentificationframe.cpp:186-194, id3v1tag.cpp:142-145);
 *   - an ID3v1 year that is no number ("????"), as it is stored: year() reads 0.
 */
inline TagLib::PropertyMap narrowed_text(const TagLib::Tag* tag) {
    using namespace TagLib;
    PropertyMap texts;
    if (const auto* v2 = dynamic_cast<const ID3v2::Tag*>(tag)) {
        for (const auto* frame : v2->frameList("PCST")) {
            if (dynamic_cast<const ID3v2::PodcastFrame*>(frame) != nullptr) {
                texts["PODCAST"] = StringList("1");
            }
        }
        StringList genres;
        for (const auto* frame : v2->frameList("TCON")) {
            const auto* text =
                dynamic_cast<const ID3v2::TextIdentificationFrame*>(frame);
            if (text == nullptr) continue;
            for (const auto& value : text->fieldList()) {
                if (!value.isEmpty()) genres.append(value);
            }
        }
        if (!genres.isEmpty() && !has_value(v2->properties(), "GENRE")) {
            texts["GENRE"] = genres;
        }
    } else if (const auto* v1 = dynamic_cast<const ID3v1::Tag*>(tag)) {
        constexpr unsigned int kNoGenre = 255;
        if (v1->genreNumber() != kNoGenre && v1->genre().isEmpty()) {
            texts["GENRE"] = String::number(static_cast<int>(v1->genreNumber()));
        }
        const String year = id3v1_year_text(v1);
        bool isNumber = false;
        year.toInt(&isNumber);
        if (!year.isEmpty() && !isNumber && v1->year() == 0) texts["DATE"] = year;
    }
    return texts;
}

/** Give each field \a props has no text for the first \a tags store of it. */
inline void add_narrowed_text(TagLib::PropertyMap& props,
                              const std::vector<const TagLib::Tag*>& tags) {
    for (const auto* tag : tags) {
        for (const auto& [key, values] : narrowed_text(tag)) {
            if (!has_value(by_field(props), key)) props[key] = values;
        }
    }
}

/** What the tags read so far state together. */
struct MergedRead {
    /** As a read reports it: under the key, and in the form, of its tag. */
    TagLib::PropertyMap shown;
    /** The same by field, with a total in a number as the field it is. */
    TagLib::PropertyMap fields;
    /** The fields that \a shown has under a key of their own. */
    std::set<TagLib::String> keyed;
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
    // A genre with a name, in whichever tag, counts before a number without one.
    add_narrowed_text(merged.shown, tags);
    return merged.shown;
}

/** What \a tag holds, as a read gives it. */
inline TagLib::PropertyMap text_properties(const TagLib::Tag* tag) {
    TagLib::PropertyMap props = tag->properties();
    property_read_detail::add_narrowed_text(props, {tag});
    return props;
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
    if (tagUnion == nullptr) {
        if (file->tag() != nullptr) add_narrowed_text(native, {file->tag()});
        return native;
    }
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
        TagLib::StringList texts;
        for (const auto& value : values) {
            // Text that UTF-8 cannot express (half a surrogate pair) would reach
            // the caller as "".
            if (!value.to8Bit(true).empty()) texts.append(value);
        }
        values = texts;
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
            // hide it.
            shown[key] = values;
        }
    }
    for (const auto& id : held.unsupportedData()) shown.addUnsupportedData(id);
    return shown;
}

}  // namespace taglib_wasm
