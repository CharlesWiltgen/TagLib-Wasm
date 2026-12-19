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

/** \a values of \a key, a number, without a total that a higher tag states. */
inline TagLib::StringList without_held_total(const TagLib::String& key,
                                             const TagLib::StringList& values,
                                             const TagLib::PropertyMap& higher) {
    using namespace pair_totals_detail;
    for (const auto& pair : kPairs) {
        if (key == pair.numberKey && has_value(higher, pair.totalKey)) {
            return map_with_total(values, TagLib::String(), false);
        }
    }
    return values;
}

/**
 * \a props, those of a later ID3v2 tag, as they are shown behind \a higher: no
 * field that is empty, as with frames, and a total in a number that is not shown
 * stands on its own.
 */
inline TagLib::PropertyMap shown_behind(const TagLib::PropertyMap& higher,
                                        const TagLib::PropertyMap& props) {
    TagLib::PropertyMap shown;
    for (const auto& [key, values] : props) {
        if (has_text_value(values)) shown[key] = values;
    }
    const TagLib::PropertyMap held = by_field(props);
    const TagLib::PropertyMap stated = stated_fields(props);
    for (const auto& pair : pair_totals_detail::kPairs) {
        if (has_value(higher, pair.numberKey) && !has_value(held, pair.totalKey) &&
            has_value(stated, pair.totalKey)) {
            shown[pair.totalKey] = stated[pair.totalKey];
        }
    }
    return shown;
}

/** Fill \a out with \a source's keys whose field no earlier tag gave a value. */
inline void merge_lower(TagLib::PropertyMap& out,
                        const TagLib::PropertyMap& source, bool genrePinned) {
    const TagLib::PropertyMap higher = stated_fields(out);
    for (const auto& [key, stored] : source) {
        const TagLib::String field = canonical_spelling(key);
        if (has_value(out, key) || has_value(higher, field)) {
            // A total a higher tag has in its number may be repeated here, not
            // contradicted.
            const bool repeats = !has_value(by_field(out), field) &&
                                 higher.value(field) == stored;
            if (!repeats) continue;
        }
        if (genrePinned && key == "GENRE") continue;
        if (!has_value(source, key) && out.contains(key)) continue;
        const TagLib::StringList values = without_held_total(key, stored, higher);
        // "0/14" states no number beside a total that is held.
        if (!values.isEmpty() || stored.isEmpty()) out[key] = values;
    }
}

}  // namespace property_read_detail

/** What \a tags, the one that counts first, state together; see the file comment. */
inline TagLib::PropertyMap merged_properties(
    const std::vector<const TagLib::Tag*>& tags) {
    using namespace property_read_detail;
    TagLib::PropertyMap merged;
    bool genrePinned = false;
    bool seenId3v2 = false;
    for (const TagLib::Tag* tag : tags) {
        TagLib::PropertyMap props = tag->properties();
        const bool isId3v2 = dynamic_cast<const TagLib::ID3v2::Tag*>(tag) != nullptr;
        if (isId3v2 && seenId3v2) props = shown_behind(stated_fields(merged), props);
        seenId3v2 = seenId3v2 || isId3v2;
        merge_lower(merged, props, genrePinned);
        genrePinned = genrePinned || hides_genre(tag, props);
    }
    // An empty spelling of a field hides no filled one, of any tag.
    const TagLib::PropertyMap fields = by_field(merged);
    for (const auto& [key, _] : TagLib::PropertyMap(merged)) {
        if (!has_value(merged, key) && has_value(fields, canonical_spelling(key))) {
            merged.erase(key);
        }
    }
    return merged;
}

/** The property map a read of \a file reports; see the file comment. */
inline TagLib::PropertyMap read_properties(TagLib::File* file) {
    using namespace property_read_detail;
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

}  // namespace taglib_wasm
