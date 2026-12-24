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
 * by a lower one's ALBUMARTIST, and a total also when it stands in the number.
 * Stacked ID3v2 tags are folded into one at open (taglib_later_id3v2.h).
 * Each value read is text, and none is empty. TagLib gives nothing for some values
 * that have a text form; tag_properties() and add_unread_text() give that. A field
 * stored without text (an empty TPE1, a binary MP4 atom, ID3v2 text that cannot be
 * decoded) keeps its key here with no values, so that clearTags() can name it;
 * properties() leaves it out (audio-file-base.ts).
 * Formats without a union report File::properties(), plus MP4's native rtng
 * advisory (taglib_mp4_properties.h) and ASF's text attributes outside
 * TagLib's table (taglib_asf_properties.h).
 */
#pragma once

#include "taglib_asf_properties.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v2_property_delta.h"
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
#include <xiphcomment.h>

#include <algorithm>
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

/** An ID3v1 year that is no number ("199?", "????"), else "": year() reads 199 and 0. */
inline TagLib::String odd_id3v1_year(const TagLib::Tag* tag) {
    const auto* v1 = dynamic_cast<const TagLib::ID3v1::Tag*>(tag);
    if (v1 == nullptr) return {};
    const TagLib::String year = id3v1_year_text(v1);
    const bool isNumber = std::all_of(year.begin(), year.end(), [](wchar_t digit) {
        return digit >= L'0' && digit <= L'9';
    });
    return isNumber ? TagLib::String() : year;
}

/**
 * What \a tag projects, with a podcast flag as "1", as in MP4: the PCST frame has
 * no text of its own (podcastframe.cpp asProperties). An ASF tag adds the text
 * attributes TagLib names only as unsupported (taglib_asf_properties.h). An ID3v1
 * year that is no number is left out: add_unread_text() gives it as it is stored. So
 * is a picture of a Vorbis comment that cannot be decoded (taglib_xiph_fields.h).
 */
inline TagLib::PropertyMap tag_properties(const TagLib::Tag* tag) {
    using namespace TagLib;
    PropertyMap props = tag->properties();
    if (const auto* asf = dynamic_cast<const ASF::Tag*>(tag)) {
        merge_asf_reads(asf, props);
        return props;
    }
    if (dynamic_cast<const Ogg::XiphComment*>(tag) != nullptr) {
        props.erase("METADATA_BLOCK_PICTURE");
        props.erase("COVERART");
        return props;
    }
    if (!odd_id3v1_year(tag).isEmpty()) props.erase("DATE");
    const auto* v2 = dynamic_cast<const ID3v2::Tag*>(tag);
    if (v2 == nullptr) return props;
    for (const auto* frame : v2->frameList()) {
        const String field = unread_id3v2_field(frame);
        if (!field.isEmpty() && !props.contains(field)) props[field] = StringList();
    }
    if (has_value(props, "PODCAST")) return props;
    for (const auto* frame : v2->frameList("PCST")) {
        if (dynamic_cast<const ID3v2::PodcastFrame*>(frame) != nullptr) {
            props["PODCAST"] = StringList("1");
        }
    }
    return props;
}

/**
 * The genre \a tag stores. A number outside the ID3v1 list is given as it is:
 * TagLib looks the name up and gives none
 * (textidentificationframe.cpp:186-194, id3v1tag.cpp:142-145).
 */
inline TagLib::StringList genre_text(const TagLib::Tag* tag) {
    using namespace TagLib;
    const StringList named = tag->properties().value("GENRE");
    if (has_text_value(named)) return named;
    StringList numbers;
    if (const auto* v2 = dynamic_cast<const ID3v2::Tag*>(tag)) {
        for (const auto* frame : v2->frameList("TCON")) {
            const auto* text =
                dynamic_cast<const ID3v2::TextIdentificationFrame*>(frame);
            if (text == nullptr) continue;
            for (const auto& value : text->fieldList()) {
                if (!value.isEmpty()) numbers.append(value);
            }
        }
    } else if (const auto* v1 = dynamic_cast<const ID3v1::Tag*>(tag)) {
        constexpr unsigned int kNoGenre = 255;
        if (v1->genreNumber() != kNoGenre) {
            numbers.append(String::number(static_cast<int>(v1->genreNumber())));
        }
    }
    return numbers;
}

/** Whether one of the genres \a values is a name, not a number. */
inline bool has_genre_name(const TagLib::StringList& values) {
    return std::any_of(values.begin(), values.end(), [](const auto& value) {
        bool isNumber = false;
        value.toInt(&isNumber);
        return !value.isEmpty() && !isNumber;
    });
}

/** The genre \a tags show: the first with a name, else the first. */
inline TagLib::StringList shown_genre(const std::vector<const TagLib::Tag*>& tags) {
    TagLib::StringList first;
    for (const auto* tag : tags) {
        const TagLib::StringList genre = genre_text(tag);
        if (has_genre_name(genre)) return genre;
        if (first.isEmpty()) first = genre;
    }
    return first;
}

/**
 * Give \a props, read from \a tags, the text of what TagLib reads as nothing. It
 * counts last: after a genre with a name, and after a year under either key.
 */
inline void add_unread_text(TagLib::PropertyMap& props,
                            const std::vector<const TagLib::Tag*>& tags) {
    if (const auto genre = shown_genre(tags); !genre.isEmpty()) {
        props["GENRE"] = genre;
    }
    for (const auto* tag : tags) {
        if (has_value(props, "DATE") || has_value(props, "YEAR")) return;
        if (const auto year = odd_id3v1_year(tag); !year.isEmpty()) {
            props["DATE"] = year;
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
                  : pair_totals_detail::without_totals(values);
}

/** The pair \a field is the total of, or nullptr. */
inline const pair_totals_detail::PairKeys* total_pair_of(const TagLib::String& field) {
    for (const auto& pair : pair_totals_detail::kPairs) {
        if (field == pair.totalKey) return &pair;
    }
    return nullptr;
}

/**
 * Whether \a own, a tag's number, is the \a shown one ("03" and "3"), or
 * either is none. A number of 0 is none, as TagLib's track() reads it.
 */
inline bool same_number(const TagLib::StringList& own,
                        const TagLib::StringList& shown) {
    using pair_totals_detail::first_non_empty;
    using pair_totals_detail::is_zero;
    const TagLib::String a = first_non_empty(own);
    const TagLib::String b = first_non_empty(shown);
    if (a.isEmpty() || is_zero(a) || b.isEmpty() || is_zero(b) || a == b) return true;
    bool aIsInt = false;
    bool bIsInt = false;
    const int first = a.toInt(&aIsInt);
    const int second = b.toInt(&bIsInt);
    return aIsInt && bIsInt && first == second;
}

/** Add to \a merged what the next tag, \a tag, has and the earlier ones lack. */
inline void merge_tag(MergedRead& merged, const TagLib::Tag* tag) {
    const TagLib::PropertyMap props = tag_properties(tag);
    const TagLib::PropertyMap stated = stated_fields(props);
    // A total of this tag is shown only beside its own number: when it states
    // none, or the one shown (taglib-mfmy.49.9).
    const auto belongs = [&](const pair_totals_detail::PairKeys& pair) {
        return same_number(stated.value(pair.numberKey),
                           merged.fields.value(pair.numberKey));
    };
    TagLib::PropertyMap added;
    for (const auto& [key, stored] : props) {
        // A total of 0 is not set: it fills nothing, and hides no later tag's.
        const bool filled = has_text_value(stored) && !is_zero_total(key, stored);
        if (!filled && merged.shown.contains(key)) continue;
        const TagLib::String field = canonical_spelling(key);
        if (const auto* total = total_pair_of(field);
            total != nullptr && !belongs(*total)) {
            // Not shown, but stored: its key stays, so clearTags() names it.
            if (!merged.shown.contains(key)) added[key] = TagLib::StringList();
            continue;
        }
        const bool shown = has_value(merged.shown, key) &&
                           !is_zero_total(key, merged.shown.value(key));
        if (shown || has_value(merged.fields, field)) {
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
    for (const auto& pair : pair_totals_detail::kPairs) {
        if (has_value(stated, pair.totalKey) &&
            !has_value(merged.fields, pair.totalKey) &&
            !has_value(stated_fields(added), pair.totalKey) && belongs(pair)) {
            added[pair.totalKey] = stated[pair.totalKey];
        }
    }
    for (const auto& [key, values] : added) {
        merged.shown[key] = values;
        if (has_text_value(values) && !is_zero_total(key, values)) {
            merged.keyed.insert(canonical_spelling(key));
        }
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
    for (const TagLib::Tag* tag : tags) merge_tag(merged, tag);
    add_unread_text(merged.shown, tags);
    return merged.shown;
}

/** What \a tag holds, as a read gives it. */
inline TagLib::PropertyMap text_properties(const TagLib::Tag* tag) {
    TagLib::PropertyMap props = property_read_detail::tag_properties(tag);
    property_read_detail::add_unread_text(props, {tag});
    return props;
}

namespace property_read_detail {

inline TagLib::PropertyMap file_properties(TagLib::File* file,
                                           const TagLib::Tag* without) {
    TagLib::PropertyMap native = file->properties();
    if (const auto* mp4 = dynamic_cast<const TagLib::MP4::Tag*>(file->tag())) {
        merge_mp4_reads(mp4, native);
        return native;
    }
    if (dynamic_cast<const TagLib::ASF::Tag*>(file->tag()) != nullptr ||
        dynamic_cast<const TagLib::Ogg::XiphComment*>(file->tag()) != nullptr) {
        return tag_properties(file->tag());
    }
    const auto* tagUnion = dynamic_cast<const TagLib::TagUnion*>(file->tag());
    if (tagUnion == nullptr) {
        if (dynamic_cast<const TagLib::ID3v2::Tag*>(file->tag()) != nullptr) {
            return text_properties(file->tag());
        }
        return native;
    }
    std::vector<const TagLib::Tag*> tags;
    for (int index = 0; index < kUnionSlots; ++index) {
        const TagLib::Tag* tag = tagUnion->tag(index);
        if (tag != nullptr && tag != without) tags.push_back(tag);
    }
    TagLib::PropertyMap merged = merged_properties(tags);
    for (const auto& id : native.unsupportedData()) merged.addUnsupportedData(id);
    return merged;
}

/** The property map \a held as a read reports it: without what is no text. */
inline TagLib::PropertyMap as_read(TagLib::PropertyMap held) {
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
        } else if (!has_value(fields, canonical_spelling(key))) {
            // Beside a filled spelling, or a total in a number, an empty one would
            // hide it.
            shown[key] = values;
        }
    }
    for (const auto& id : held.unsupportedData()) shown.addUnsupportedData(id);
    return without_zero_totals(shown);
}

}  // namespace property_read_detail

/** What \a tags, the one that counts first, state together, as a read reports it. */
inline TagLib::PropertyMap read_tags(const std::vector<const TagLib::Tag*>& tags) {
    return property_read_detail::as_read(merged_properties(tags));
}

/**
 * The property map a read of \a file reports; see the file comment. With \a
 * without, one of the tags it unites, the read is as it would be without it.
 */
inline TagLib::PropertyMap read_properties(TagLib::File* file,
                                           const TagLib::Tag* without = nullptr) {
    return property_read_detail::as_read(
        property_read_detail::file_properties(file, without));
}

}  // namespace taglib_wasm
