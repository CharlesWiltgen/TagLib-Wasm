#ifndef TAGLIB_ID3_DUPLICATE_H
#define TAGLIB_ID3_DUPLICATE_H

/*!
 * The one MPEG ID3v1<->ID3v2 duplicate policy.
 *
 * Tag::duplicate(source, target, overwrite=false) fills a field when the
 * target's typed getter reads empty/0 and setter-clears on empty/0. That loses
 * values the getters cannot read: a TRCK "A1", a TDRC "unknown", a TCON "200"
 * (genre() maps outside the ID3v1 list to ""), an encrypted UnknownFrame, and
 * an ID3v1 genre byte 250 (reads "" but is physically present). It also lets
 * ID3v1 shadow APEv2, which outranks it in the tag union.
 *
 * This is the only sync run for MPEG saves (a pending raw write to an
 * ID3v1-mapped ID suspends it until that frame is removed or the save
 * settles): it copies a field only when the target has no PHYSICAL
 * representation of it (any frame under the mapped ID, including an
 * unreadable UnknownFrame, or a TXXX alternate for the numeric fields; the
 * ID3v1 genre byte is present unless 255 and the year text is inspected) and
 * when no higher-precedence tag (APEv2) supplies it. The caller then saves with
 * DoNotDuplicate so TagLib's destructive pass cannot run.
 */

#include <id3v1tag.h>
#include <id3v2tag.h>
#include <algorithm>

#include <apetag.h>
#include <commentsframe.h>
#include <mpeg/id3v2/frames/unknownframe.h>
#include <textidentificationframe.h>
#include <flacfile.h>
#include <mpegfile.h>
#include <xiphcomment.h>
#include <tag.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <string>
#include <string_view>
#include <vector>

namespace taglib_wasm {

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

/** True when \a tag has any physical frame carrying \a frameId. */
inline bool id3v2_has_physical_frame(const TagLib::ID3v2::Tag* tag,
                                     const char* frameId) {
    return tag != nullptr && !tag->frameList(frameId).isEmpty();
}

/**
 * Whether an unreadable COMM frame proves its description matches \a target.
 * Only a plaintext (unflagged) UnknownFrame carries a parseable description;
 * an encrypted/compressed COMM cannot identify which property it belongs to,
 * so it never matches and is never deleted by a targeted write.
 */
inline bool unreadable_comm_matches_description(
    const TagLib::ID3v2::Frame* frame, const TagLib::String& target) {
    if (frame == nullptr) return false;
    if (auto const* header = frame->header();
        header != nullptr &&
        (header->encryption() || header->compression())) {
        return false;
    }
    auto const* unknown =
        dynamic_cast<const TagLib::ID3v2::UnknownFrame*>(frame);
    if (unknown == nullptr) return false;
    const TagLib::ByteVector data = unknown->data();
    if (data.size() < 5) return false;
    const unsigned char encoding = static_cast<unsigned char>(data[0]);
    // Only the single-byte-delimited encodings can be identified reliably.
    if (encoding != 0 && encoding != 3) return false;
    const int terminator = data.find(static_cast<char>(0), 4);
    if (terminator < 0) return false;
    const TagLib::ByteVector raw = data.mid(4, terminator - 4);
    const TagLib::String description(
        std::string(raw.data(), raw.size()),
        encoding == 0 ? TagLib::String::Latin1 : TagLib::String::UTF8);
    return description == target;
}

/**
 * Drop physically present frames under \a frameId that are not the typed frame
 * a supported write creates (an encrypted/compressed UnknownFrame under TIT2,
 * TCOM, COMM, ...). An explicit supported replacement or clear must supersede
 * the unreadable frame instead of silently no-oping on Frame::setText or
 * leaving it beside the new typed frame. TXXX is skipped: a TXXX frame has no
 * per-write description resolution, so an unrelated unknown TXXX payload is
 * never guessed at. For COMM, only an unreadable frame whose description is
 * provably \a commDescription is dropped; an unidentified COMM is left alone.
 */
inline void drop_unreadable_id3v2_frames(
    TagLib::ID3v2::Tag* tag, std::string_view frameId,
    const TagLib::String* commDescription = nullptr) {
    if (tag == nullptr || frameId.empty() || frameId == "TXXX") return;
    const bool textField = frameId[0] == 'T';
    const bool comment = frameId == "COMM";
    if (!textField && !comment) return;
    if (comment && commDescription == nullptr) return;
    const TagLib::ByteVector id(frameId.data(),
                                static_cast<unsigned int>(frameId.size()));
    std::vector<TagLib::ID3v2::Frame*> dead;
    for (TagLib::ID3v2::Frame* frame : tag->frameList(id)) {
        if (textField &&
            dynamic_cast<TagLib::ID3v2::TextIdentificationFrame*>(frame) !=
                nullptr) {
            continue;
        }
        if (comment &&
            dynamic_cast<TagLib::ID3v2::CommentsFrame*>(frame) != nullptr) {
            continue;
        }
        if (comment &&
            !unreadable_comm_matches_description(frame, *commDescription)) {
            continue;
        }
        dead.push_back(frame);
    }
    for (TagLib::ID3v2::Frame* frame : dead) tag->removeFrame(frame);
}

/** True when \a tag carries a TXXX frame whose property key is \a key. */
inline bool id3v2_has_txxx_key(const TagLib::ID3v2::Tag* tag, const char* key) {
    if (tag == nullptr) return false;
    const TagLib::String wanted(key, TagLib::String::UTF8);
    for (const auto* frame : tag->frameList("TXXX")) {
        auto const* user =
            dynamic_cast<const TagLib::ID3v2::UserTextIdentificationFrame*>(
                frame);
        if (user != nullptr &&
            TagLib::ID3v2::UserTextIdentificationFrame::txxxToKey(
                user->description()) == wanted) {
            return true;
        }
    }
    return false;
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

/** ID3v2's bare COMM text, ignoring described frames and unknown frames. */
inline bool id3v2_bare_comment_text(const TagLib::ID3v2::Tag* tag,
                                    TagLib::String& text) {
    if (tag == nullptr) return false;
    for (const auto& frame : tag->frameList("COMM")) {
        auto const* comm = dynamic_cast<const TagLib::ID3v2::CommentsFrame*>(frame);
        if (comm == nullptr || !comm->description().isEmpty()) continue;
        text = comm->toString();
        return true;
    }
    return false;
}

/** True when the ID3v1 year bytes (offset 93..97) carry any non-blank text. */
inline bool id3v1_year_present(const TagLib::ID3v1::Tag* v1) {
    const TagLib::ByteVector rendered = v1->render();
    if (rendered.size() < 128) return false;
    for (int i = 93; i < 97; ++i) {
        const unsigned char c = static_cast<unsigned char>(rendered[i]);
        if (c != 0 && c != ' ') return true;
    }
    return false;
}

/**
 * True when an ID3v1 tag carries a physically populated field that TagLib's
 * typed accessors (Tag::isEmpty, genre(), year()) cannot report: an out-of-list
 * genre byte, a nonnumeric year, or a track byte (Tag::isEmpty ignores track).
 * MPEG::save() would otherwise treat the tag as empty and strip the footer.
 */
inline bool id3v1_has_unreadable_fields(const TagLib::ID3v1::Tag* v1) {
    if (v1 == nullptr) return false;
    if (v1->genreNumber() != 255) return true;
    if (v1->track() != 0) return true;
    return id3v1_year_present(v1);
}

/**
 * True when an ID3v2 frame carries header flags whose semantics TagLib's
 * Frame::Header::render() cannot reproduce (it blanks all flag bytes), or
 * marks the frame to be dropped on render. Saving such a frame would silently
 * change its meaning (encrypted ciphertext becomes ordinary text), so the save
 * is refused before writing instead.
 */
inline bool id3v2_has_unpreservable_frame(const TagLib::ID3v2::Tag* tag,
                                          std::string* frameIdOut = nullptr) {
    if (tag == nullptr) return false;
    for (const auto* frame : tag->frameList()) {
        if (frame == nullptr) continue;
        auto const* header = frame->header();
        if (header == nullptr) continue;
        const bool opaque =
            header->encryption() || header->compression() ||
            header->groupingIdentity() || header->unsynchronisation() ||
            header->dataLengthIndicator() || header->tagAlterPreservation();
        if (!opaque) continue;
        if (frameIdOut != nullptr) {
            const TagLib::ByteVector id = frame->frameID();
            frameIdOut->assign(id.data(), id.size());
        }
        return true;
    }
    return false;
}

/**
 * Run the one MPEG duplicate policy, then the caller saves with DoNotDuplicate.
 * Mirrors mpegfile.cpp:216-226 in order, but checks physical presence and
 * APEv2 precedence instead of typed getters.
 */
inline void duplicate_id3_tags_losslessly(TagLib::MPEG::File* mpeg) {
    if (mpeg == nullptr) return;
    TagLib::ID3v2::Tag* v2 = mpeg->ID3v2Tag(true);
    if (v2 == nullptr) return;

    TagLib::ID3v1::Tag const* v1 = mpeg->ID3v1Tag();
    if (v1 != nullptr) {
        const TagLib::APE::Tag* ape = mpeg->APETag(false);
        const TagLib::PropertyMap apeProps =
            ape != nullptr ? ape->properties() : TagLib::PropertyMap();
        auto apeHas = [&apeProps](const char* key) {
            return property_has_value(apeProps, key);
        };
        if (!id3v2_has_physical_frame(v2, "TIT2") && !v1->title().isEmpty() &&
            !apeHas("TITLE")) {
            v2->setTitle(v1->title());
        }
        if (!id3v2_has_physical_frame(v2, "TPE1") && !v1->artist().isEmpty() &&
            !apeHas("ARTIST")) {
            v2->setArtist(v1->artist());
        }
        if (!id3v2_has_physical_frame(v2, "TALB") && !v1->album().isEmpty() &&
            !apeHas("ALBUM")) {
            v2->setAlbum(v1->album());
        }
        if (!id3v2_has_physical_frame(v2, "COMM") &&
            !v1->comment().isEmpty() && !apeHas("COMMENT")) {
            v2->setComment(v1->comment());
        }
        if (!id3v2_has_physical_frame(v2, "TCON") &&
            !id3v2_has_txxx_key(v2, "GENRE") &&
            !v1->genre().isEmpty() && !apeHas("GENRE")) {
            v2->setGenre(v1->genre());
        }
        if (!id3v2_has_physical_frame(v2, "TDRC") &&
            !id3v2_has_txxx_key(v2, "DATE") && v1->year() != 0 &&
            !apeHas("DATE")) {
            v2->setYear(v1->year());
        }
        if (!id3v2_has_physical_frame(v2, "TRCK") &&
            !id3v2_has_txxx_key(v2, "TRACKNUMBER") && v1->track() != 0 &&
            !apeHas("TRACKNUMBER")) {
            v2->setTrack(v1->track());
        }
    }

    // ID3v2 -> ID3v1: never overwrite a physically present ID3v1 field.
    // Creating the tag here matches MPEG::File::save()'s write shape.
    TagLib::ID3v1::Tag* target = mpeg->ID3v1Tag(true);
    if (target == nullptr) return;
    if (target->title().isEmpty() && !v2->title().isEmpty()) {
        target->setTitle(v2->title());
    }
    if (target->artist().isEmpty() && !v2->artist().isEmpty()) {
        target->setArtist(v2->artist());
    }
    if (target->album().isEmpty() && !v2->album().isEmpty()) {
        target->setAlbum(v2->album());
    }
    TagLib::String comment;
    if (target->comment().isEmpty() &&
        id3v2_bare_comment_text(v2, comment) && !comment.isEmpty()) {
        target->setComment(comment);
    }
    if (target->genreNumber() == 255 && !v2->genre().isEmpty()) {
        target->setGenre(v2->genre());
    }
    if (!id3v1_year_present(target) && v2->year() != 0) {
        target->setYear(v2->year());
    }
    if (target->track() == 0 && v2->track() != 0) {
        target->setTrack(v2->track());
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
    // A file whose only COMM carries a description reads as commentless here
    // and gains a bare COMMENT key from ID3v1; explicit deltas now touch only
    // the frames their keys name, so no snapshot-era echo withdrawal is needed.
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
