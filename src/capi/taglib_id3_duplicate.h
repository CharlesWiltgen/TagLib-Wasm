/**
 * @fileoverview The MPEG save path's ID3v1 <-> ID3v2 duplicate pass, without
 * the data loss of TagLib's own (taglib-9m0w, taglib-mfmy.1).
 *
 * THE TAGLIB BEHAVIOR. MPEG::File::save() with the default Duplicate mode runs
 * Tag::duplicate(v1, v2, false) and Tag::duplicate(v2, v1, false)
 * (mpegfile.cpp:216-226). Its "fill only what is missing" guards read the
 * typed getters (tag.cpp:175-190), and several of those narrow a value that is
 * present to "missing":
 *   - track() runs TRCK through String::toInt(), so "A1", "Side A" and "0"
 *     read 0; year() does the same to TDRC ("unknown", "n/a").
 *   - genre() maps a numeric TCON through ID3v1::genre(), which answers ""
 *     outside the ID3v1 list ("255", "200").
 *   - comment() reads "" when the bare COMM is empty, and falls back to the
 *     first DESCRIBED COMM when there is no bare one (id3v2tag.cpp:172-178).
 *   - Every getter reads one frame ID, but FrameFactory stores a list of
 *     comments as TXXX:COMMENT, so comment() reads "" and the fill adds the
 *     ID3v1 comment to the list (["a", "b"] became ["a", "b", "a"]).
 *   - In ID3v1, genre() reads "" for a byte outside the list (250), and
 *     year() reads a stored "????" as 0; the fill then rewrites them.
 * The ID3v2 setters then delete: setTrack(0), setYear(0) and setGenre("") are
 * removeFrames() (id3v2tag.cpp:274-315), and setComment("") removes every
 * COMM, iTunNORM and iTunSMPB included. MPEG::File::read() always creates an
 * ID3v1 tag (mpegfile.cpp:511-512), so this runs on every save, even an
 * unchanged one on a file with no ID3v1 tag at all.
 *
 * WHY NOT JUST DoNotDuplicate. Only Duplicate fills a genuinely absent ID3v2
 * field from ID3v1, gives an ID3v1-only file an ID3v2 tag, and writes a
 * complete ID3v1. So the pass is reproduced here, skipping only the guards
 * that would destroy, and the save then runs with DoNotDuplicate.
 *
 * DELETE THE HIDDEN-VALUE GUARDS when "TagLib's typed ID3v2 getters narrow a
 * present value to missing" fails in tests/property-raw-values.test.ts: the
 * typed getters would then no longer hide a present value. On a TagLib bump,
 * also re-read Tag::duplicate (tag.cpp) and the two halves in MPEG::File::save
 * (mpegfile.cpp): this pass mirrors them (taglib-mfmy.22 tracks a native
 * byte-for-byte drift test).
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

/** True when \a props carries at least one non-empty value for \a key. */
inline bool property_has_value(const TagLib::PropertyMap& props,
                               const char* key) {
    auto it = props.find(key);
    if (it == props.end()) return false;
    for (const auto& value : it->second) {
        if (!value.isEmpty()) return true;
    }
    return false;
}

/**
 * True when any \a frameId frame carries text. The typed getters read only
 * the first frame and narrow it ("A1" -> 0, "unknown" -> 0, TCON "255" -> ""),
 * while the setters that "fill" a missing value remove every such frame.
 */
inline bool id3v2_frames_carry_text(const TagLib::ID3v2::Tag* tag,
                                    const char* frameId) {
    if (tag == nullptr) return false;
    for (const auto* frame : tag->frameList(frameId)) {
        if (frame != nullptr && !frame->toString().isEmpty()) return true;
    }
    return false;
}

/** True when ID3v2 carries a bare (empty-description) COMM frame. */
inline bool id3v2_has_bare_comment(const TagLib::ID3v2::Tag* tag) {
    if (tag == nullptr) return false;
    for (const auto& frame : tag->frameList("COMM")) {
        auto const* comm = dynamic_cast<TagLib::ID3v2::CommentsFrame*>(frame);
        if (comm != nullptr && comm->description().isEmpty()) return true;
    }
    return false;
}

/** True when ID3v2 carries a COMM frame that has a description. */
inline bool id3v2_has_described_comment(const TagLib::ID3v2::Tag* tag) {
    if (tag == nullptr) return false;
    for (const auto& frame : tag->frameList("COMM")) {
        auto const* comm = dynamic_cast<TagLib::ID3v2::CommentsFrame*>(frame);
        if (comm != nullptr && !comm->description().isEmpty()) return true;
    }
    return false;
}

/**
 * ID3v1 -> ID3v2 (mpegfile.cpp:221-222), keeping Tag::duplicate's "only if
 * the target is empty" rule but never acting on a hidden value, nor on a field
 * ID3v2 projects from another frame (TXXX:COMMENT, TXXX:TITLE). A field APEv2
 * carries is not copied either: APEv2 outranks ID3v1 in MPEG's tag union, so
 * the copy would change what tag() reports. Nor is one that a further ID3v2 tag
 * of the file states.
 */
inline void duplicate_id3v1_into_id3v2(TagLib::MPEG::File* mpeg) {
    TagLib::ID3v1::Tag const* v1 = mpeg->ID3v1Tag();
    if (v1 == nullptr) return;
    TagLib::ID3v2::Tag* v2 = mpeg->ID3v2Tag(true);
    const auto tags = id3v2_tags(mpeg);
    TagLib::PropertyMap laterFields;
    for (size_t i = 1; i < tags.size(); ++i) {
        const auto properties = id3v2_tags_detail::readable_properties(tags[i]);
        for (const auto& [key, values] : by_field(properties)) {
            if (has_text_value(values)) laterFields[key] = values;
        }
    }
    const auto carriesText = [&](const char* frameId) {
        return std::any_of(tags.begin(), tags.end(), [&](const auto* tag) {
            return id3v2_frames_carry_text(tag, frameId);
        });
    };
    const TagLib::PropertyMap ape =
        mpeg->APETag() ? mpeg->APETag()->properties() : TagLib::PropertyMap();
    const TagLib::PropertyMap held = v2->properties();
    auto hasField = [&](const char* key) {
        return property_has_value(held, key) || property_has_value(ape, key) ||
               property_has_value(laterFields, key);
    };
    // Every fill also requires that no frame of the ID carries text: the
    // getters read the first frame only, and the setters replace them all.
    if (v2->title().isEmpty() && !carriesText("TIT2") &&
        !hasField("TITLE")) {
        v2->setTitle(v1->title());
    }
    if (v2->artist().isEmpty() && !carriesText("TPE1") &&
        !hasField("ARTIST")) {
        v2->setArtist(v1->artist());
    }
    if (v2->album().isEmpty() && !carriesText("TALB") &&
        !hasField("ALBUM")) {
        v2->setAlbum(v1->album());
    }
    // Copying an EMPTY comment would be setComment(""), which deletes every
    // COMM frame, described ones included.
    if (v2->comment().isEmpty() && !v1->comment().isEmpty() &&
        !hasField("COMMENT")) {
        v2->setComment(v1->comment());
    }
    if (v2->genre().isEmpty() && !carriesText("TCON") &&
        !hasField("GENRE")) {
        v2->setGenre(v1->genre());
    }
    if (v2->year() == 0 && !carriesText("TDRC") &&
        !hasField("DATE")) {
        v2->setYear(v1->year());
    }
    if (v2->track() == 0 && !carriesText("TRCK") &&
        !hasField("TRACKNUMBER")) {
        v2->setTrack(v1->track());
    }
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
    if (v1->comment().isEmpty() &&
        (id3v2_has_bare_comment(v2) || !id3v2_has_described_comment(v2))) {
        v1->setComment(v2->comment());
    }
    if (v1->genreNumber() == 255) v1->setGenre(v2->genre());
    if (id3v1_year_is_empty(v1)) v1->setYear(v2->year());
    if (v1->track() == 0 && !keepComment30) v1->setTrack(v2->track());
}

/**
 * Run TagLib's Duplicate pass for a save of \a tags with \a strip, minus its
 * data loss. The caller then saves with DoNotDuplicate. The halves run under
 * the same conditions as mpegfile.cpp:221-225. Every ID3v2 tag of the file takes
 * part, as every one is shown.
 */
inline void duplicate_id3_tags_losslessly(TagLib::MPEG::File* mpeg, int tags,
                                          TagLib::File::StripTags strip,
                                          bool keepComment30) {
    using TagLib::MPEG::File;
    const bool othersKept = strip != TagLib::File::StripOthers;
    if ((tags & File::ID3v2) && (othersKept || (tags & File::ID3v1))) {
        duplicate_id3v1_into_id3v2(mpeg);
    }
    if ((tags & File::ID3v1) && (othersKept || (tags & File::ID3v2))) {
        const auto id3v2 = id3v2_tags(mpeg);
        for (const auto* v2 : id3v2) {
            if (v2 == id3v2.front()) {
                duplicate_id3v2_into_id3v1(v2, mpeg, keepComment30);
                continue;
            }
            const LentId3v2Frames shown(id3v2_tags_detail::readable_frames(v2));
            duplicate_id3v2_into_id3v1(&shown.scratch, mpeg, keepComment30);
        }
    }
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3_DUPLICATE_H
