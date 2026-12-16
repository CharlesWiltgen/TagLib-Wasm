/**
 * @fileoverview The MPEG save path's ID3v1 <-> ID3v2 duplicate pass, without
 * the data loss of TagLib's own (taglib-9m0w, taglib-mfmy.1).
 *
 * THE TAGLIB BEHAVIOR. MPEG::File::save() with the default Duplicate mode runs
 * Tag::duplicate(v1, v2, false) and Tag::duplicate(v2, v1, false)
 * (mpegfile.cpp:216-226). Its "fill only what is missing" guards read the
 * typed getters (tag.cpp:175-190), and three of those narrow a value that is
 * present to "missing":
 *   - track() runs TRCK through String::toInt(), so "A1", "Side A" and "0"
 *     read 0; year() does the same to TDRC ("unknown", "n/a").
 *   - genre() maps a numeric TCON through ID3v1::genre(), which answers ""
 *     outside the ID3v1 list ("255", "200").
 *   - comment() reads "" when the bare COMM is empty, and falls back to the
 *     first DESCRIBED COMM when there is no bare one (id3v2tag.cpp:172-178).
 * The setters then delete: setTrack(0), setYear(0) and setGenre("") are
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
 * predicates below would then never fire. On a TagLib bump, also re-read
 * Tag::duplicate (tag.cpp) and the two halves in MPEG::File::save
 * (mpegfile.cpp): this pass mirrors them.
 */
#ifndef TAGLIB_ID3_DUPLICATE_H
#define TAGLIB_ID3_DUPLICATE_H

#include <apetag.h>
#include <commentsframe.h>
#include <id3v1tag.h>
#include <id3v2tag.h>
#include <mpegfile.h>
#include <tag.h>
#include <textidentificationframe.h>
#include <tpropertymap.h>
#include <tstring.h>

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
 * True when \a frameId is present with non-empty text while its typed getter
 * answered \a narrowed == 0: the value Tag::duplicate mistakes for absent.
 */
inline bool id3v2_value_is_hidden(const TagLib::ID3v2::Tag* tag,
                                  const char* frameId, unsigned int narrowed) {
    if (tag == nullptr || narrowed != 0) return false;
    const TagLib::ID3v2::FrameList& frames = tag->frameList(frameId);
    if (frames.isEmpty() || frames.front() == nullptr) return false;
    return !frames.front()->toString().isEmpty();
}

inline bool id3v2_track_is_hidden(const TagLib::ID3v2::Tag* tag) {
    return id3v2_value_is_hidden(tag, "TRCK", tag ? tag->track() : 0);
}

inline bool id3v2_year_is_hidden(const TagLib::ID3v2::Tag* tag) {
    return id3v2_value_is_hidden(tag, "TDRC", tag ? tag->year() : 0);
}

/**
 * True when a TCON is present but projects no genre. Asked the way the
 * property map asks it: the text frame's asProperties() maps every parseable
 * integer through ID3v1::genre(), so "999" hides as well as "255", while the
 * scalar genre() converts only 0..255.
 */
inline bool id3v2_genre_is_hidden(const TagLib::ID3v2::Tag* tag) {
    if (tag == nullptr) return false;
    const TagLib::ID3v2::FrameList& frames = tag->frameList("TCON");
    if (frames.isEmpty() || frames.front() == nullptr) return false;
    if (frames.front()->toString().isEmpty()) return false;
    auto* text = dynamic_cast<const TagLib::ID3v2::TextIdentificationFrame*>(
        frames.front());
    if (text == nullptr) return false;
    return !property_has_value(text->asProperties(), "GENRE");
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
 * the target is empty" rule but never acting on a hidden value. A field APEv2
 * carries is not copied either: APEv2 outranks ID3v1 in MPEG's tag union, so
 * the copy would change what tag() reports.
 */
inline void duplicate_id3v1_into_id3v2(TagLib::MPEG::File* mpeg) {
    TagLib::ID3v1::Tag const* v1 = mpeg->ID3v1Tag();
    if (v1 == nullptr) return;
    TagLib::ID3v2::Tag* v2 = mpeg->ID3v2Tag(true);
    const TagLib::PropertyMap ape =
        mpeg->APETag() ? mpeg->APETag()->properties() : TagLib::PropertyMap();
    auto apeHas = [&ape](const char* key) {
        return property_has_value(ape, key);
    };
    if (v2->title().isEmpty() && !apeHas("TITLE")) v2->setTitle(v1->title());
    if (v2->artist().isEmpty() && !apeHas("ARTIST")) {
        v2->setArtist(v1->artist());
    }
    if (v2->album().isEmpty() && !apeHas("ALBUM")) v2->setAlbum(v1->album());
    // Copying an EMPTY comment would be setComment(""), which deletes every
    // COMM frame, described ones included.
    if (v2->comment().isEmpty() && !v1->comment().isEmpty() &&
        !apeHas("COMMENT")) {
        v2->setComment(v1->comment());
    }
    if (v2->genre().isEmpty() && !id3v2_genre_is_hidden(v2) &&
        !apeHas("GENRE")) {
        v2->setGenre(v1->genre());
    }
    if (v2->year() == 0 && !id3v2_year_is_hidden(v2) && !apeHas("DATE")) {
        v2->setYear(v1->year());
    }
    if (v2->track() == 0 && !id3v2_track_is_hidden(v2) &&
        !apeHas("TRACKNUMBER")) {
        v2->setTrack(v1->track());
    }
}

/**
 * ID3v2 -> ID3v1 (mpegfile.cpp:224-225), through TagLib's own Tag::duplicate,
 * with two corrections:
 *   - ID3v1::Tag::genre() reads "" for a genre byte outside the list (250),
 *     so an empty ID3v2 genre would be filled in as 255. The byte is kept.
 *   - comment() falls back to a described COMM: a payload such as iTunNORM is
 *     not the comment, so an ID3v1 comment that was empty stays empty.
 */
inline void duplicate_id3v2_into_id3v1(TagLib::MPEG::File* mpeg) {
    const TagLib::ID3v2::Tag* v2 = mpeg->ID3v2Tag();
    if (v2 == nullptr) return;
    TagLib::ID3v1::Tag* v1 = mpeg->ID3v1Tag(true);
    const bool v1HadComment = !v1->comment().isEmpty();
    const unsigned int v1GenreNumber = v1->genreNumber();
    TagLib::Tag::duplicate(v2, v1, false);
    if (v2->genre().isEmpty()) v1->setGenreNumber(v1GenreNumber);
    if (!v1HadComment && !id3v2_has_bare_comment(v2) &&
        id3v2_has_described_comment(v2)) {
        v1->setComment(TagLib::String());
    }
}

/**
 * Run TagLib's Duplicate pass for a save of \a tags with \a strip, minus its
 * data loss. The caller then saves with DoNotDuplicate. The halves run under
 * the same conditions as mpegfile.cpp:221-225.
 */
inline void duplicate_id3_tags_losslessly(TagLib::MPEG::File* mpeg, int tags,
                                          TagLib::File::StripTags strip) {
    using TagLib::MPEG::File;
    const bool othersKept = strip != TagLib::File::StripOthers;
    if ((tags & File::ID3v2) && (othersKept || (tags & File::ID3v1))) {
        duplicate_id3v1_into_id3v2(mpeg);
    }
    if ((tags & File::ID3v1) && (othersKept || (tags & File::ID3v2))) {
        duplicate_id3v2_into_id3v1(mpeg);
    }
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3_DUPLICATE_H
