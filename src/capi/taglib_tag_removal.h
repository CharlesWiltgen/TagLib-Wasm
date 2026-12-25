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
#include "taglib_id3v23_text.h"
#include "taglib_id3v2_tags.h"
#include "taglib_pair_totals.h"
#include "taglib_pictures_support.h"
#include "taglib_property_patch.h"
#include "taglib_property_read.h"
#include "taglib_rating_core.h"
#include "taglib_xiph_fields.h"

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

/** The edit that writes the \a lost fields of the read \a before to \a own alone. */
inline TagLib::PropertyMap giving_delta(TagLib::Tag* own, TagLib::PropertyMap lost,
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
            lost[pair.numberKey] = without_totals(numbers);
        }
    }
    return with_spellings_removed(
        reconcile_pair_totals(own, text_properties(own), lost, before, true),
        property_spellings());
}

/** Write the \a lost fields of the read \a before to \a own alone. */
inline void give_fields(TagLib::Tag* own, const TagLib::PropertyMap& lost,
                        const TagLib::PropertyMap& before) {
    property_patch_detail::apply_tag_delta(own, giving_delta(own, lost, before), before, {});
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

/**
 * FLAC: remove the ID3v1 tag, or every ID3v2 tag, at the next save. A field that only
 * ID3v2 holds, under a name that a Vorbis comment cannot hold, has no place to go, and
 * another name is the caller's to choose: nothing changes then, and the outcome names it
 * (owner decision, 2026-12-19).
 */
inline PropertyOutcome strip_flac_id3_tags(TagLib::File* file, bool v1, bool v2) {
    using namespace tag_removal_detail;
    PropertyOutcome outcome;
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(file);
    if (flac == nullptr || (!v1 && !v2)) return outcome;
    const TagLib::PropertyMap before = read_properties(file);
    if (v2) {
        const TagLib::PropertyMap own =
            flac->hasXiphComment() ? read_tags({flac->xiphComment()})
                                   : TagLib::PropertyMap();
        for (const auto& [field, values] : lost_fields(before, own)) {
            if (!xiph_holds(field, values)) outcome.notStored.push_back(field.to8Bit(true));
        }
        if (!outcome.notStored.empty()) return outcome;
    }
    outcome.changed = true;
    const std::vector<ShownPicture> pictures = shown_pictures(file);
    std::vector<RatingEntry> ratings;
    collect_ratings(file, ratings);
    flac->strip((v1 ? TagLib::FLAC::File::ID3v1 : 0) |
                (v2 ? TagLib::FLAC::File::ID3v2 : 0));
    // The tags go whole, those the fold did not read as well.
    if (auto* stack = dynamic_cast<StackedId3v2Tags*>(file); v2 && stack != nullptr) {
        *stack = StackedId3v2Tags();
    }
    const auto lost = lost_fields(before, read_properties(file));
    if (!lost.isEmpty()) give_fields(flac->xiphComment(true), lost, before);
    give_pictures(file, pictures);
    give_ratings(file, ratings);
    return outcome;
}

/** What only an MPEG file's ID3v1 tag shows, and the read it is taken from. */
struct Id3v1OnlyFields {
    TagLib::PropertyMap before;
    TagLib::PropertyMap fields;
};

/**
 * MPEG, before its ID3v1 tag is removed: what only ID3v1 shows, which the removal
 * gives its first ID3v2 tag (give_id3v1_only_fields). Only what its block on disk
 * states counts: an edit of this session went to ID3v2 as well, so what is in
 * ID3v1 alone by now was removed there on purpose (removeId3v2Frames). Nothing
 * is changed.
 */
inline Id3v1OnlyFields id3v1_only_fields(TagLib::MPEG::File* mpeg) {
    using namespace tag_removal_detail;
    Id3v1OnlyFields only;
    if (!mpeg->hasID3v1Tag()) return only;
    const TagLib::ByteVector block = trailing_id3v1_block(mpeg);
    if (block.isEmpty()) return only;
    only.before = read_properties(mpeg);
    const TagLib::PropertyMap stored = id3v1_block_fields(block);
    for (const auto& [field, values] :
         lost_fields(only.before, read_properties(mpeg, mpeg->ID3v1Tag()))) {
        if (stored.value(field) == values) only.fields[field] = values;
    }
    return only;
}

/**
 * The ID of a frame of \a mpeg's ID3v2 tag that cannot be read and that giving it
 * the fields of \a only would drop. "" for none.
 */
inline std::string id3v1_only_conflict(TagLib::MPEG::File* mpeg, const Id3v1OnlyFields& only) {
    TagLib::ID3v2::Tag* v2 = mpeg->ID3v2Tag(false);
    if (v2 == nullptr || only.fields.isEmpty()) return {};
    const auto delta = tag_removal_detail::giving_delta(v2, only.fields, only.before);
    const auto superseded = superseded_id3v2_frames(v2, delta);
    for (auto* frame : v2->frameList()) {
        if (!superseded.contains(frame) || !id3v2_tags_detail::is_opaque(frame)) continue;
        return id3v2_tags_detail::to_std_string(frame->frameID());
    }
    return {};
}

/** Give \a mpeg's first ID3v2 tag the fields of \a only. \returns whether it has any. */
inline bool give_id3v1_only_fields(TagLib::MPEG::File* mpeg, const Id3v1OnlyFields& only) {
    if (only.fields.isEmpty()) return false;
    TagLib::ID3v2::Tag* v2 = mpeg->ID3v2Tag(true);
    if (only.fields.contains("DATE")) {
        // A day and time without a year: the date given is no edit of them, and
        // does not take them in either, as the read did not.
        id3v23_text_detail::set_older_fields_apart(v2, {"TDAT", "TIME"});
    }
    // Nobody edited a field whose text cannot be decoded: it stays, behind the one given.
    std::vector<TagLib::ID3v2::Frame*> unread;
    const auto delta = tag_removal_detail::giving_delta(v2, only.fields, only.before);
    const auto superseded = superseded_id3v2_frames(v2, delta);
    for (auto* frame : v2->frameList()) {
        if (superseded.contains(frame) && !unread_id3v2_field(frame).isEmpty()) {
            unread.push_back(frame);
        }
    }
    for (auto* frame : unread) v2->removeFrame(frame, false);
    property_patch_detail::apply_tag_delta(v2, delta, only.before, {});
    for (auto* frame : unread) v2->addFrame(frame);
    return true;
}

}  // namespace taglib_wasm

#endif  // TAGLIB_TAG_REMOVAL_H
