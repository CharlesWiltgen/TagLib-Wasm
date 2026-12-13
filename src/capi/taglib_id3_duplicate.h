#ifndef TAGLIB_ID3_DUPLICATE_H
#define TAGLIB_ID3_DUPLICATE_H

/*!
 * Non-destructive replacement for MPEG::File::save()'s ID3v1<->ID3v2 Duplicate
 * pass (taglib-9m0w).
 *
 * THE DEFECT. ID3v2::Tag::track() narrows the TRCK frame text with
 * String::toInt(), and year() does the same to TDRC's first four characters
 * (id3v2tag.cpp:220-233). A frame holding a vinyl "A1" or a date of "unknown"
 * therefore reads back 0 — indistinguishable from an ABSENT frame.
 * Tag::duplicate(source, target, overwrite=false) acts on exactly that 0
 * (tag.cpp:186-189):
 *
 *     if(target->track() == 0)
 *       target->setTrack(source->track());
 *
 * and ID3v2::Tag::setTrack(0) / setYear(0) are each defined as removeFrames()
 * (id3v2tag.cpp:300-315). So the "fill in what's missing" pass DELETES a value
 * it cannot read. Worse, MPEG::File::read() ends with ID3v1Tag(true)
 * (mpegfile.cpp:511-512), so ID3v1Tag() is never null and the v1 -> v2 half of
 * that pass runs on EVERY MPEG save — including for a file that carries no
 * ID3v1 tag at all, where the empty source makes the call setTrack(0)
 * unconditionally. An ordinary open + save silently dropped the frame.
 *
 * WHY NOT JUST DoNotDuplicate. The escape hatch added for taglib-b67 skips the
 * pass outright, which is right there (a raw UnknownFrame is unreadable to the
 * typed getters, so ANY sync would clobber it) but wrong here: the sync has a
 * legitimate job in both directions, and dropping it would stop populating the
 * ID3v1 tag and stop filling a genuinely absent TRCK from ID3v1. So this
 * reproduces the pass faithfully and skips only the two guards that destroy.
 *
 * Callers run duplicate_id3_tags_losslessly() and then save with
 * DoNotDuplicate, which together are equivalent to a default save minus the
 * data loss. Only the AllTags + StripOthers call shape is reproduced, because
 * that is the only shape this project saves MPEG files with.
 */

#include <id3v1tag.h>
#include <id3v2tag.h>
#include <algorithm>

#include <apefile.h>
#include <apetag.h>
#include <commentsframe.h>
#include <textidentificationframe.h>
#include <flacfile.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <trueaudiofile.h>
#include <wavpackfile.h>
#include <xiphcomment.h>
#include <tag.h>
#include <tbytevector.h>
#include <tfilestream.h>
#include <tiostream.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <cstring>
#include <string>
#include <vector>

namespace taglib_wasm {

/*!
 * The comment + track region of a trailing ID3v1 block (file offsets 97..126).
 *
 * ID3v1::Tag::render() always writes 28 comment bytes + a NUL + the track byte
 * (id3v1tag.cpp:100-114), so saving a valid ID3v1.0 tag -- a 30-byte comment
 * with no v1.1 marker -- truncates its last two bytes even on a save that
 * never touched COMMENT or TRACKNUMBER. The save paths capture this region
 * before the save and restore it afterwards unless the delta touched those
 * fields. For a v1.1 block the round trip is lossless, so the restore is an
 * identity (and also freezes a comment the save did not touch).
 */
struct Id3v1CommentRegion {
    bool present = false;
    TagLib::ByteVector bytes;  // exactly 30 bytes (offsets 97..126)
};

/*! Capture the region from a 128-byte block; absent when it is not ID3v1. */
inline Id3v1CommentRegion id3v1_comment_region(
    const TagLib::ByteVector& block) {
    Id3v1CommentRegion region;
    if (block.size() != 128 || !block.startsWith(TagLib::ByteVector("TAG")))
        return region;
    region.present = true;
    region.bytes = block.mid(97, 30);
    return region;
}

/*! Capture the trailing ID3v1 block through \a stream (read or write mode). */
inline Id3v1CommentRegion capture_id3v1_comment_region(
    TagLib::IOStream& stream) {
    if (stream.length() < 128) return Id3v1CommentRegion();
    stream.seek(-128, TagLib::IOStream::End);
    return id3v1_comment_region(stream.readBlock(128));
}

/*!
 * Restore the captured bytes when the stream still ends with an ID3v1 block.
 * A stripped tag (id3v1: "remove") is never recreated.
 */
inline bool restore_id3v1_comment_region(
    TagLib::IOStream& stream, const Id3v1CommentRegion& region) {
    if (!region.present || stream.length() < 128) return false;
    stream.seek(-128, TagLib::IOStream::End);
    TagLib::ByteVector block = stream.readBlock(128);
    if (block.size() != 128 || !block.startsWith(TagLib::ByteVector("TAG")))
        return false;
    std::memcpy(block.data() + 97, region.bytes.data(), 30);
    stream.seek(-128, TagLib::IOStream::End);
    stream.writeBlock(block);
    return true;
}

/*!
 * Whether the file currently has a physical ID3v1 tag. The comment-region
 * restore is only meaningful when a block the save rendered survives: a
 * stripped tag must never be re-created, and a coincidental `TAG` in an APE
 * payload must not be mistaken for one (review #1).
 */
inline bool has_physical_id3v1(const TagLib::File* file) {
    if (auto* mpeg = dynamic_cast<const TagLib::MPEG::File*>(file))
        return mpeg->hasID3v1Tag();
    if (auto* flac = dynamic_cast<const TagLib::FLAC::File*>(file))
        return flac->hasID3v1Tag();
    if (auto* ape = dynamic_cast<const TagLib::APE::File*>(file))
        return ape->hasID3v1Tag();
    if (auto* mpc = dynamic_cast<const TagLib::MPC::File*>(file))
        return mpc->hasID3v1Tag();
    if (auto* tta = dynamic_cast<const TagLib::TrueAudio::File*>(file))
        return tta->hasID3v1Tag();
    if (auto* wavpack = dynamic_cast<const TagLib::WavPack::File*>(file))
        return wavpack->hasID3v1Tag();
    return false;
}

/*! True when \a frameId is in the caller's v1 -> v2 fill suppression list. */
inline bool id3v2_fill_suppressed(const std::vector<std::string>& ids,
                                  const char* frameId) {
    for (const std::string& candidate : ids) {
        if (candidate == frameId) return true;
    }
    return false;
}

/*! True when \a props carries at least one non-empty value for \a key. */
inline bool property_has_value(const TagLib::PropertyMap& props,
                               const char* key) {
    auto it = props.find(key);
    if (it == props.end()) return false;
    for (const auto& value : it->second) {
        if (!value.isEmpty()) return true;
    }
    return false;
}

/*!
 * True when the ID3v2 tag holds ANY non-empty physical representation of
 * \a key (its own PropertyMap: every frame, TXXX spellings, described frames
 * under their own keys). The scalar getters read only the FIRST frame, so an
 * empty first frame followed by a real one made them report absent -- and
 * Tag::duplicate's "fill what is missing" then deleted every frame with an
 * empty-source setter (review #3).
 */
inline bool id3v2_holds_property(const TagLib::ID3v2::Tag* tag,
                                 const char* key) {
    if (!tag) return false;
    return property_has_value(tag->properties(), key);
}

/*!
 * True when `frameId` is present with non-empty text but its typed ID3v2 getter
 * reports 0 — the precise condition under which Tag::duplicate's numeric guard
 * mistakes a real value for a missing one. `narrowed` is that getter's answer,
 * passed in so this stays the single definition of "hidden" for both TRCK
 * (track()) and TDRC (year(), which narrows only the first four characters).
 */
inline bool id3v2_value_is_hidden(const TagLib::ID3v2::Tag* tag, const char* frameId,
                                  unsigned int narrowed) {
    if (!tag || narrowed != 0) return false;
    const TagLib::ID3v2::FrameList& frames = tag->frameList(frameId);
    if (frames.isEmpty() || !frames.front()) return false;
    return !frames.front()->toString().isEmpty();
}

inline bool id3v2_track_is_hidden(const TagLib::ID3v2::Tag* tag) {
    return id3v2_value_is_hidden(tag, "TRCK", tag ? tag->track() : 0);
}

inline bool id3v2_year_is_hidden(const TagLib::ID3v2::Tag* tag) {
    return id3v2_value_is_hidden(tag, "TDRC", tag ? tag->year() : 0);
}

/*!
 * TCON hides the same way, for a different reason: ID3v2::Tag::genre() maps a
 * purely numeric field through ID3v1::genre(n) (id3v2tag.cpp:200-217), and that
 * answers "" for any index outside the ID3v1 genre list. So a TCON of "255"
 * reads back empty while the frame is plainly present, and Tag::duplicate's
 * `if(target->genre().isEmpty())` guard then calls setGenre(""), which
 * id3v2tag.cpp:274-279 defines as removeFrames("TCON"). The value narrows to an
 * empty STRING rather than to zero, so it needs its own test.
 */
inline bool id3v2_genre_is_hidden(const TagLib::ID3v2::Tag* tag) {
    if (!tag) return false;
    const TagLib::ID3v2::FrameList& frames = tag->frameList("TCON");
    if (frames.isEmpty() || !frames.front()) return false;
    if (frames.front()->toString().isEmpty()) return false;
    // Ask the frame the same way the property map does. asProperties()
    // converts EVERY parseable integer through ID3v1::genre(), which answers
    // "" outside the list, while the scalar genre() only converts 0..255. A
    // TCON of "999" therefore projects as GENRE [""] too, and must not be
    // replaced from another tag any more than "200" must. (The base Frame's
    // asProperties is protected; the text frame's override is public.)
    auto* text = dynamic_cast<const TagLib::ID3v2::TextIdentificationFrame*>(
        frames.front());
    if (!text) return false;
    return !property_has_value(text->asProperties(), "GENRE");
}

/*!
 * ID3v2's bare (empty-description) COMM frame text, and whether one exists.
 * CommentsFrame keys a DESCRIBED frame as "COMMENT:<DESC>", so only the bare
 * frame corresponds to the plain COMMENT property key.
 */
inline bool id3v2_bare_comment(const TagLib::ID3v2::Tag* tag, TagLib::String* text) {
    if (!tag) return false;
    for (const auto& frame : tag->frameList("COMM")) {
        auto const* comm = dynamic_cast<TagLib::ID3v2::CommentsFrame*>(frame);
        if (!comm || !comm->description().isEmpty()) continue;
        if (text) *text = comm->toString();
        return true;
    }
    return false;
}

/*! True when ID3v2 carries a COMM frame that has a description. */
inline bool id3v2_has_described_comment(const TagLib::ID3v2::Tag* tag) {
    if (!tag) return false;
    for (const auto& frame : tag->frameList("COMM")) {
        auto const* comm = dynamic_cast<TagLib::ID3v2::CommentsFrame*>(frame);
        if (comm && !comm->description().isEmpty()) return true;
    }
    return false;
}

/*!
 * True when saving `file` with TagLib's default Duplicate mode would destroy a
 * value. Non-MPEG files are never affected: no other format runs the pass, which
 * is why the same ID3v2 tag survives verbatim inside an AIFF or WAV container.
 */
inline bool id3_duplicate_would_destroy(TagLib::File* file) {
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (!mpeg) return false;
    const TagLib::ID3v2::Tag* v2 = mpeg->ID3v2Tag();
    const TagLib::ID3v1::Tag* v1 = mpeg->ID3v1Tag();
    // A described COMM (iTunNORM, iTunSMPB) too: Tag::duplicate's comment step
    // calls setComment(""), deleting every COMM frame, whenever the bare frame
    // reads empty, and copies a described payload into ID3v1 when there is no
    // bare frame (tag.cpp:180-181, id3v2tag.cpp:250-256).
    if (id3v2_track_is_hidden(v2) || id3v2_year_is_hidden(v2) ||
        id3v2_genre_is_hidden(v2) || id3v2_has_described_comment(v2))
        return true;
    if (!v1) return false;
    // Tag::duplicate calls setField(source->field()) whenever the TARGET
    // scalar reads empty. With an EMPTY source that setter deletes every
    // physical representation — including ones the scalar getter cannot see
    // (an empty first TPE1 followed by a real one). Treat that as destructive
    // so the lossless pass runs and skips only the fill (review #3).
    const TagLib::PropertyMap v2props = v2->properties();
    auto emptyFillWouldClear = [&v2props](const TagLib::String& source,
                                          const TagLib::String& target,
                                          const char* key) {
        return source.isEmpty() && target.isEmpty() &&
               property_has_value(v2props, key);
    };
    return emptyFillWouldClear(v1->title(), v2->title(), "TITLE") ||
           emptyFillWouldClear(v1->artist(), v2->artist(), "ARTIST") ||
           emptyFillWouldClear(v1->album(), v2->album(), "ALBUM") ||
           emptyFillWouldClear(v1->comment(), v2->comment(), "COMMENT") ||
           emptyFillWouldClear(v1->genre(), v2->genre(), "GENRE") ||
           (v1->year() == 0 && v2->year() == 0 &&
            property_has_value(v2props, "DATE")) ||
           (v1->track() == 0 && v2->track() == 0 &&
            property_has_value(v2props, "TRACKNUMBER"));
}

/*!
 * Run the Duplicate pass by hand, skipping only the guards that would delete a
 * hidden value. Mirrors mpegfile.cpp:216-226 and tag.cpp:175-190; the caller
 * must then save with DoNotDuplicate so TagLib does not redo it destructively.
 *
 * \a suppressedFillIds names ID3v2 frame IDs whose v1 -> v2 half is skipped: a
 * pending raw removal must not be recreated from ID3v1, and a field the
 * caller's delta touched must not be filled over (an explicit delta or clear
 * is authoritative even when the value reads empty). The v2 -> v1 half still
 * runs for them, so ID3v1 sync is preserved.
 */
inline void duplicate_id3_tags_losslessly(
    TagLib::MPEG::File* mpeg,
    const std::vector<std::string>& suppressedFillIds = {},
    bool suppressId3v1TrackFill = false) {
    if (!mpeg) return;
    TagLib::ID3v2::Tag* v2 = mpeg->ID3v2Tag(true);
    if (!v2) return;
    auto suppressed = [&suppressedFillIds](const char* frameId) {
        return id3v2_fill_suppressed(suppressedFillIds, frameId);
    };

    // ID3v1 -> ID3v2, the destructive half. Every string field keeps
    // Tag::duplicate's exact "only if the target is empty" semantics.
    if (TagLib::ID3v1::Tag const* v1 = mpeg->ID3v1Tag()) {
        // APEv2 outranks ID3v1 in MPEG's tag union, so a field APEv2 already
        // carries must not be copied from ID3v1 into ID3v2: that would change
        // which tag `tag()` reports (and make Emscripten's no-edit save
        // disagree with WASI, whose map write materializes APEv2's value).
        const TagLib::PropertyMap apeProps =
            mpeg->APETag() ? mpeg->APETag()->properties()
                           : TagLib::PropertyMap();
        auto apeHas = [&apeProps](const char* key) {
            return property_has_value(apeProps, key);
        };
        // A fill is safe only when the target holds NO representation of the
        // field and the source is non-empty: an empty-source setter deletes
        // every physical representation, which is the defect (review #3).
        if (!id3v2_holds_property(v2, "TITLE") && !apeHas("TITLE") &&
            !suppressed("TIT2") && !v1->title().isEmpty())
            v2->setTitle(v1->title());
        if (!id3v2_holds_property(v2, "ARTIST") && !apeHas("ARTIST") &&
            !suppressed("TPE1") && !v1->artist().isEmpty()) {
            v2->setArtist(v1->artist());
        }
        if (!id3v2_holds_property(v2, "ALBUM") && !apeHas("ALBUM") &&
            !suppressed("TALB") && !v1->album().isEmpty())
            v2->setAlbum(v1->album());
        // setComment("") deletes EVERY COMM frame, described ones included
        // (id3v2tag.cpp:250-256), and comment() reads empty whenever the bare
        // frame is empty, so copying an empty ID3v1 comment would destroy
        // iTunNORM/iTunSMPB on a save that changed nothing.
        // A described COMM is still a comment representation (comment() falls
        // back to it), so it blocks the fill exactly as before.
        if (!id3v2_holds_property(v2, "COMMENT") &&
            !id3v2_has_described_comment(v2) && !v1->comment().isEmpty() &&
            !apeHas("COMMENT") && !suppressed("COMM")) {
            v2->setComment(v1->comment());
        }
        if (!id3v2_holds_property(v2, "GENRE") && !id3v2_genre_is_hidden(v2) &&
            !apeHas("GENRE") && !suppressed("TCON") &&
            !v1->genre().isEmpty()) {
            v2->setGenre(v1->genre());
        }
        // A TDRC/TRCK that EXISTS and merely narrows to 0 is left alone; a
        // genuinely absent one is still filled from ID3v1.
        if (!id3v2_holds_property(v2, "DATE") && !id3v2_year_is_hidden(v2) &&
            !apeHas("DATE") && !suppressed("TDRC") && v1->year() != 0) {
            v2->setYear(v1->year());
        }
        if (!id3v2_holds_property(v2, "TRACKNUMBER") &&
            !id3v2_track_is_hidden(v2) && !apeHas("TRACKNUMBER") &&
            !suppressed("TRCK") && v1->track() != 0) {
            v2->setTrack(v1->track());
        }
    }

    // ID3v2 -> ID3v1 needs no such care: ID3v1::Tag stores a year string and a
    // track byte, so its setters can never delete a frame. Creating the tag
    // here matches MPEG::File::save(), which writes an ID3v1 tag on every save.
    TagLib::ID3v1::Tag* v1 = mpeg->ID3v1Tag(true);
    const bool v1HadComment = !v1->comment().isEmpty();
    // The pair plan skipped or excluded ID3v1's track (256, non-numeric,
    // multi-value, NUL/empty exclusion): the reverse sync must not fill it
    // from ID3v2's narrowed numerator, independently of comment restoration
    // (§B3.6, review Important B3.6/B6).
    const unsigned int v1TrackBefore = suppressId3v1TrackFill ? v1->track() : 0;
    TagLib::Tag::duplicate(v2, v1, false);
    if (suppressId3v1TrackFill)
        v1->setTrack(v1TrackBefore);
    // ID3v2::Tag::comment() falls back to the first DESCRIBED frame when there
    // is no bare one, so duplicate() would copy an iTunNORM/iTunSMPB payload
    // into an empty ID3v1 comment. Only a bare frame is the comment. A comment
    // ID3v1 already held is never touched, whatever it equals.
    if (!v1HadComment && !id3v2_bare_comment(v2, nullptr) &&
        id3v2_has_described_comment(v2)) {
        v1->setComment(TagLib::String());
    }
}

/*!
 * Surface ID3v1 values that ID3v2 does not carry (taglib-nft5).
 *
 * MPEG::File::properties() delegates to TagUnion::properties()
 * (tagunion.cpp:108-114), which returns the FIRST non-empty tag's map — ID3v2 —
 * and never merges ID3v1. So a value living only in ID3v1 was invisible, and
 * every defect in this area followed from that one fact: the declarative save
 * could not carry what it could not see, so it erased it; preserving it down in
 * C++ instead then made a deliberate clear inexpressible, because clearTags()
 * builds its map from properties() and so could never name the field it needed
 * to remove, and the value came back as a ghost in ID3v2.
 *
 * Reporting it on READ settles both directions at once. A round-trip now
 * carries the value like any other property, so no write-side preservation is
 * needed; and a clear can finally address it, because it is in the map the
 * caller enumerates. ID3v2 stays authoritative — this only fills gaps.
 */
inline void merge_id3v1_only_properties(TagLib::File* file,
                                        TagLib::PropertyMap& props) {
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (!mpeg) return;
    TagLib::ID3v1::Tag const* v1 = mpeg->ID3v1Tag();
    if (!v1 || v1->isEmpty()) return;

    // An ID3v2 field whose values are all empty (an empty bare COMM reads
    // [""]) holds nothing, so ID3v1's value still fills it; otherwise it stays
    // hidden, and a save writes the "" back over ID3v1.
    auto fill = [&props](const char* key, const TagLib::String& value) {
        if (value.isEmpty()) return;
        if (auto it = props.find(key);
            it != props.end() &&
            std::any_of(it->second.begin(), it->second.end(),
                        [](const TagLib::String& v) { return !v.isEmpty(); }))
            return;
        props[key] = TagLib::StringList(value);
    };

    fill("TITLE", v1->title());
    fill("ARTIST", v1->artist());
    fill("ALBUM", v1->album());
    // COMMENT is deliberately merged the same way as every other key, even
    // though CommentsFrame keys a DESCRIBED frame as "COMMENT:<DESC>" so a file
    // whose only COMM carries a description reads as commentless here and would
    // gain a second, bare COMM on write. Suppressing the merge when any COMM
    // exists was tried (8cb65a0f) and REVERTED: withholding the value from the
    // map makes MPEG::File::setProperties clear ID3v1's comment, which
    // duplicate_id3_tags_losslessly then backfills from the described frame —
    // so a no-op save DESTROYED the ID3v1 comment. The fix lives on the write
    // side instead: a COMMENT write is a targeted delta that removes only the
    // bare frame (write-intent Task 8), so the merged value is never replayed
    // as a new ID3v2 frame (taglib-o3sl).
    fill("COMMENT", v1->comment());
    // A TCON holding a number outside the ID3v1 list reads as GENRE [""] yet
    // carries a value; filling it would let a save overwrite that frame.
    if (!id3v2_genre_is_hidden(mpeg->ID3v2Tag())) fill("GENRE", v1->genre());
    if (v1->year() != 0) fill("DATE", TagLib::String::number(v1->year()));
    if (v1->track() != 0) {
        fill("TRACKNUMBER", TagLib::String::number(v1->track()));
    }
}


}  // namespace taglib_wasm

#endif  // TAGLIB_ID3_DUPLICATE_H
