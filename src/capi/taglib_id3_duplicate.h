/**
 * @fileoverview An ID3v1 tag from an MP3's ID3v2 tags, for a caller who asks for one
 * with `id3v1: "write"`.
 *
 * THE TAGLIB BEHAVIOR. MPEG::File::save() copies between the two tags on every save,
 * in both directions, and makes the one that is missing (mpegfile.cpp:216-226). It
 * reads a TRCK of "A1" or an ID3v1 genre of 250 as missing, and overwrites it.
 *
 * TagLib-Wasm saves with DoNotDuplicate: a save writes what was asked for (owner
 * decision, 2026-12-19). Nothing is ever copied into ID3v2.
 */
#ifndef TAGLIB_ID3_DUPLICATE_H
#define TAGLIB_ID3_DUPLICATE_H

#include "taglib_id3v1_render.h"
#include "taglib_id3v2_tags.h"
#include "taglib_property_spellings.h"

#include <apetag.h>
#include <commentsframe.h>
#include <id3v1tag.h>
#include <id3v2tag.h>
#include <mpegfile.h>
#include <tag.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <algorithm>

namespace taglib_wasm {

/** The text of ID3v2's comment without a description, or nothing. */
inline TagLib::String id3v2_bare_comment(const TagLib::ID3v2::Tag* tag) {
    for (const auto& frame : tag->frameList("COMM")) {
        auto const* comm = dynamic_cast<TagLib::ID3v2::CommentsFrame*>(frame);
        if (comm != nullptr && comm->description().isEmpty()) return comm->text();
    }
    return {};
}

/**
 * ID3v2 -> ID3v1 (mpegfile.cpp:224-225): Tag::duplicate's "only if the target
 * is empty" rule, field by field, with "empty" read so that no stored ID3v1
 * value counts as missing. The typed getters hide two: a genre byte outside
 * the list (250) reads "", and a year such as "????" reads 0. A described COMM
 * (iTunNORM) is not the comment, although comment() falls back to it. And
 * when \a keepComment30 (an unchanged v1.0 comment holds the track byte's
 * place, capture_id3v1), the track is not filled.
 */
inline void duplicate_id3v2_into_id3v1(const TagLib::ID3v2::Tag* v2,
                                       TagLib::MPEG::File* mpeg,
                                       bool keepComment30) {
    TagLib::ID3v1::Tag* v1 = mpeg->ID3v1Tag(true);
    if (v1->title().isEmpty()) v1->setTitle(v2->title());
    if (v1->artist().isEmpty()) v1->setArtist(v2->artist());
    if (v1->album().isEmpty()) v1->setAlbum(v2->album());
    if (v1->comment().isEmpty()) v1->setComment(id3v2_bare_comment(v2));
    if (v1->genreNumber() == 255) v1->setGenre(v2->genre());
    if (id3v1_year_is_empty(v1)) v1->setYear(v2->year());
    if (v1->track() == 0 && !keepComment30) v1->setTrack(v2->track());
}

/**
 * Write \a mpeg's ID3v1 tag, made when there is none, from what its ID3v2 tags
 * state. A field ID3v1 has already stays.
 */
inline void fill_id3v1(TagLib::MPEG::File* mpeg, bool keepComment30) {
    for (const auto* v2 : id3v2_tags(mpeg)) {
        duplicate_id3v2_into_id3v1(v2, mpeg, keepComment30);
    }
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3_DUPLICATE_H
