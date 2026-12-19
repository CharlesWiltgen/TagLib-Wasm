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
 * so the first tag's ALBUM ARTIST is not replaced by a lower one's ALBUMARTIST.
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
#include "taglib_mp4_properties.h"
#include "taglib_property_spellings.h"

#include <id3v2tag.h>
#include <tagunion.h>
#include <tfile.h>
#include <tpropertymap.h>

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

/** Fill \a out with \a source's keys whose field no earlier tag gave a value. */
inline void merge_lower(TagLib::PropertyMap& out,
                        const TagLib::PropertyMap& source, bool genrePinned) {
    const TagLib::PropertyMap higher = by_field(out);
    for (const auto& [key, values] : source) {
        if (has_value(higher, canonical_spelling(key))) continue;
        if (genrePinned && key == "GENRE") continue;
        if (!has_value(source, key)) {
            if (!out.contains(key)) out[key] = values;
            continue;
        }
        // An empty spelling of a higher tag would hide this value.
        if (const auto* field = spellings_of(property_spellings(), key)) {
            for (const auto& spelling : *field) {
                if (!has_value(out, spelling)) out.erase(spelling);
            }
        }
        out[key] = values;
    }
}

}  // namespace property_read_detail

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
    TagLib::PropertyMap merged;
    bool genrePinned = false;
    for (int index = 0; index < kUnionSlots; ++index) {
        const TagLib::Tag* tag = tagUnion->tag(index);
        if (tag == nullptr) continue;
        const TagLib::PropertyMap props = tag->properties();
        merge_lower(merged, props, genrePinned);
        genrePinned = genrePinned || hides_genre(tag, props);
    }
    // Nor does a tag's empty spelling of a field hide its own filled one.
    const TagLib::PropertyMap fields = by_field(merged);
    for (const auto& [key, _] : TagLib::PropertyMap(merged)) {
        if (!has_value(merged, key) && has_value(fields, canonical_spelling(key))) {
            merged.erase(key);
        }
    }
    for (const auto& id : native.unsupportedData()) merged.addUnsupportedData(id);
    return merged;
}

}  // namespace taglib_wasm
