/**
 * @fileoverview Removing a tag without losing a value the file showed, shared by
 * both backends (taglib-mfmy.49.6).
 *
 * THE TAGLIB BEHAVIOR. FLAC::File::strip() and MPEG::File::strip() drop a tag with
 * all that only it holds. A read shows the fields of every tag, so a composer that
 * only a FLAC's ID3v2 tag has, or an artist that only ID3v1 has, was shown and then
 * gone.
 *
 * TagLib-Wasm compares what the file shows before and after the removal, and gives
 * what would be gone to the format's own tag: FLAC's Xiph comment, an MP3's first
 * ID3v2 tag. No other tag changes. A FLAC's pictures and ratings go the same way,
 * to its picture blocks and its Vorbis comment (taglib-mfmy.49.1).
 */
#ifndef TAGLIB_TAG_REMOVAL_H
#define TAGLIB_TAG_REMOVAL_H

#include "taglib_id3v1_render.h"
#include "taglib_later_id3v2.h"
#include "taglib_pair_totals.h"
#include "taglib_pictures_support.h"
#include "taglib_property_patch.h"
#include "taglib_property_read.h"
#include "taglib_rating_core.h"

#include <flacfile.h>
#include <mpegfile.h>
#include <tbytevectorstream.h>
#include <tpropertymap.h>
#include <xiphcomment.h>

namespace taglib_wasm {

namespace tag_removal_detail {

/** The fields of the read \a before that the read \a after does not show the same. */
inline TagLib::PropertyMap lost_fields(const TagLib::PropertyMap& before,
                                       const TagLib::PropertyMap& after) {
    const TagLib::PropertyMap left = stated_fields(after);
    TagLib::PropertyMap lost;
    for (const auto& [field, values] : stated_fields(before)) {
        if (has_text_value(values) && left.value(field) != values) {
            lost[field] = values;
        }
    }
    return lost;
}

/** Write the \a lost fields of the read \a before to \a own alone. */
inline void give_fields(TagLib::Tag* own, TagLib::PropertyMap lost,
                        const TagLib::PropertyMap& before) {
    using namespace pair_totals_detail;
    for (const auto& pair : kPairs) {
        if (!lost.contains(pair.numberKey) || !lost.contains(pair.totalKey)) continue;
        const TagLib::StringList numbers = before.value(pair.numberKey);
        if (lost[pair.totalKey] == TagLib::StringList(stated(stated_total(numbers)))) {
            // "3/12" that goes as a whole comes back in that form.
            lost[pair.numberKey] = numbers;
            lost.erase(pair.totalKey);
        } else {
            // The total stands apart. Beside it, the slash of "3/0" would clear it.
            lost[pair.numberKey] = map_with_total(numbers, TagLib::String(), false);
        }
    }
    const PropertySpellings& spellings = property_spellings();
    property_patch_detail::apply_tag_delta(
        own,
        with_spellings_removed(
            reconcile_pair_totals(own, text_properties(own), lost, before, true, spellings), spellings),
        before, {});
}

/** What an ID3v1 \a block states, as a read gives it. */
inline TagLib::PropertyMap id3v1_block_fields(const TagLib::ByteVector& block) {
    TagLib::ByteVectorStream stream(block);
    TagLib::MPEG::File file(&stream, false);
    const TagLib::ID3v1::Tag* tag = file.ID3v1Tag();
    return tag == nullptr ? TagLib::PropertyMap()
                          : stated_fields(text_properties(tag));
}

/** Give \a file's own pictures those of \a before of a type it no longer shows. */
inline void give_pictures(TagLib::File* file, const std::vector<ShownPicture>& before) {
    std::set<int> left;
    for (const auto& picture : shown_pictures(file)) left.insert(picture.type);
    for (const auto& picture : before) {
        if (!left.contains(picture.type)) add_own_picture(file, picture.stored);
    }
}

/** Give \a file's own ratings \a before, where it no longer shows one. */
inline void give_ratings(TagLib::File* file, const std::vector<RatingEntry>& before) {
    std::vector<RatingEntry> left;
    collect_ratings(file, left);
    if (left.empty() && !before.empty()) apply_ratings_to_file(file, before);
}

}  // namespace tag_removal_detail

/** FLAC: remove the ID3v1 tag, or every ID3v2 tag, at the next save. */
inline void strip_flac_id3_tags(TagLib::File* file, bool v1, bool v2) {
    using namespace tag_removal_detail;
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(file);
    if (flac == nullptr || (!v1 && !v2)) return;
    const TagLib::PropertyMap before = read_properties(file);
    const std::vector<ShownPicture> pictures = shown_pictures(file);
    std::vector<RatingEntry> ratings;
    collect_ratings(file, ratings);
    flac->strip((v1 ? TagLib::FLAC::File::ID3v1 : 0) |
                (v2 ? TagLib::FLAC::File::ID3v2 : 0));
    if (auto* later = dynamic_cast<LaterId3v2Tags*>(file); v2 && later != nullptr) {
        later->tags.clear();
        later->rest.clear();
    }
    const auto lost = lost_fields(before, read_properties(file));
    if (!lost.isEmpty()) give_fields(flac->xiphComment(true), lost, before);
    give_pictures(file, pictures);
    give_ratings(file, ratings);
}

/**
 * MPEG: remove the ID3v1 tag. Only what its block on disk states is kept: an edit
 * of this session went to ID3v2 as well, so what is in ID3v1 alone by now was
 * removed there on purpose (removeId3v2Frames). strip() keeps the tag in memory when
 * none is on disk (mpegfile.cpp:361-367).
 *
 * \returns whether a value moved to ID3v2.
 */
inline bool strip_mpeg_id3v1_tag(TagLib::MPEG::File* mpeg) {
    using namespace tag_removal_detail;
    const TagLib::ByteVector block = mpeg->hasID3v1Tag()
                                         ? trailing_id3v1_block(mpeg)
                                         : TagLib::ByteVector();
    const TagLib::PropertyMap before = read_properties(mpeg);
    mpeg->strip(TagLib::MPEG::File::ID3v1);
    if (block.isEmpty()) return false;
    const TagLib::PropertyMap stored = id3v1_block_fields(block);
    TagLib::PropertyMap lost;
    for (const auto& [field, values] : lost_fields(before, read_properties(mpeg))) {
        if (stored.value(field) == values) lost[field] = values;
    }
    if (!lost.isEmpty()) give_fields(mpeg->ID3v2Tag(true), lost, before);
    return !lost.isEmpty();
}

}  // namespace taglib_wasm

#endif  // TAGLIB_TAG_REMOVAL_H
