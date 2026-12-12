/**
 * @fileoverview Union-wide mirrors for the five basic tag fields.
 *
 * `file->tag()` is a TagUnion for the multi-tag formats (MPEG, FLAC, WAV, APE,
 * MPC, WavPack, TrueAudio), and TagUnion::setTitle() et al. write EVERY tag in
 * the union (tagunion.cpp:58-66). `file->setProperties()`, by contrast, writes
 * only the tags its format owns — MPEG writes ID3v2 (+ID3v1), FLAC writes the
 * Xiph comment (mpegfile.cpp:187-194, flacfile.cpp:158-160). A value living in
 * APEv2 (MPEG) or an embedded ID3 tag (FLAC) therefore never sees the
 * PropertyMap write, which is why this mirror exists.
 *
 * The read path is union-wide too (taglib_read_fallbacks.h), so the two must
 * agree or a value the caller can see becomes a value the caller cannot
 * change: an APEv2-only artist was visible through properties()/tag() and
 * survived every clear (taglib-addh).
 *
 * An EMPTY list is an explicit clear: it must reach every tag, or the read
 * fallback resurfaces the value from the tag the write never addressed. The
 * one non-instruction is a single empty string that equals what the file
 * already holds — the snapshot echoing an empty frame, which setProperties
 * leaves alone (taglib-yc1x).
 *
 * DATE and TRACKNUMBER are cleared here but never written: setYear(0) and
 * setTrack(0) are their union-wide clear, while a non-empty value must stay
 * with setProperties so a full date string or "3/12" is not truncated
 * (taglib-bk7, taglib-qpl).
 */

#ifndef TAGLIB_WASM_TAGLIB_WRITE_MIRRORS_H
#define TAGLIB_WASM_TAGLIB_WRITE_MIRRORS_H

#include <array>

#include <tag.h>
#include <tfile.h>
#include <tpropertymap.h>

#include "taglib_id3_duplicate.h"
#include "taglib_read_fallbacks.h"

namespace taglib_wasm {

/*!
 * The map to hand TagLib's replace-style setProperties().
 *
 * An empty list means "remove this field" (explicit clear), but TagLib treats
 * an EMPTY list on a mapped key as a value — it can materialise an empty frame
 * or item, which reads back as [""] (clearTags() left COMMENT [""] on an MP3).
 * Absence is the removal idiom there, so the clear is expressed by dropping
 * the key; the mirrors keep the original map and do the union-wide clear.
 */
inline TagLib::PropertyMap without_empty_values(
    const TagLib::PropertyMap& propMap) {
    TagLib::PropertyMap out;
    for (const auto& entry : propMap) {
        if (entry.second.isEmpty()) continue;
        out.insert(entry.first, entry.second);
    }
    return out;
}

/*!
 * Clear COMMENT across every tag in the union WITHOUT destroying described
 * COMM frames.
 *
 * ID3v2::Tag::setComment("") removes EVERY COMM frame (id3v2tag.cpp:265), so
 * the documented payloads players write there (iTunNORM, iTunSMPB) would go
 * with the bare comment. Only the bare frames are removed instead.
 *
 * Xiph is skipped: the PropertyMap write owns COMMENT there, and
 * XiphComment::setComment() rewrites DESCRIPTION when the file has one
 * (xiphcomment.cpp:145-155) — clearing the comment must not clear a different
 * property.
 */
inline void clear_comment_union(TagLib::File* file) {
    std::vector<TagLib::Tag*> tags;
    collect_union_tag_sources(file, tags);

    // A reference parameter: every call site is non-null by construction, and
    // the analyzer can see it (cpp:S2259 on the nullable-pointer form).
    auto clear = [](TagLib::Tag& tag) {
        if (auto* v2 = dynamic_cast<TagLib::ID3v2::Tag*>(&tag)) {
            // frameList() returns a copy, so removing inside the loop is safe;
            // the first bare frame is the comment key (taglib-o3sl).
            for (auto* frame : v2->frameList("COMM")) {
                auto* comment = dynamic_cast<TagLib::ID3v2::CommentsFrame*>(frame);
                if (comment && comment->description().isEmpty()) {
                    v2->removeFrame(comment);
                    break;
                }
            }
            return;
        }
        if (dynamic_cast<TagLib::Ogg::XiphComment*>(&tag)) return;
        tag.setComment(TagLib::String());
    };

    if (tags.empty()) {
        if (!has_xiph_comment(file)) {
            if (TagLib::Tag* tag = file->tag()) clear(*tag);
        }
        return;
    }
    for (auto* tag : tags) clear(*tag);
}

/*!
 * Apply \a propMap's five basic fields to every tag in \a file's tag union.
 *
 * Callers run this AFTER their PropertyMap write and BEFORE the comment and
 * genre guards, matching the order the WASI save has always used: the mirrors
 * must see a bare COMM frame to write to (id3v2tag.cpp:265), and the genre
 * guard's "no TCON left" test only holds once an explicit clear has removed
 * it.
 */
inline void apply_basic_tag_mirrors(TagLib::File* file,
                                    const TagLib::PropertyMap& propMap) {
    if (!file) return;
    TagLib::Tag* tag = file->tag();
    if (!tag) return;

    struct Mirror {
        const char* key;
        void (TagLib::Tag::*setter)(const TagLib::String&);
    };
    static constexpr std::array<Mirror, 5> MIRRORS = {{
        {"TITLE", &TagLib::Tag::setTitle},
        {"ARTIST", &TagLib::Tag::setArtist},
        {"ALBUM", &TagLib::Tag::setAlbum},
        {"COMMENT", &TagLib::Tag::setComment},
        {"GENRE", &TagLib::Tag::setGenre},
    }};

    // Built lazily: file->properties() walks every frame allocating a
    // String/StringList per frame, and the echo check only needs it when an
    // empty string actually arrives (taglib-k3vw).
    struct PriorCache {
        bool built = false;
        TagLib::PropertyMap map;
    };
    PriorCache prior;
    auto echoesPriorEmpty = [&prior, file](const char* key,
                                           const TagLib::String& incoming) {
        if (!incoming.isEmpty()) return false;
        if (!prior.built) {
            // Merged exactly as the read path builds the snapshot
            // (taglib_read.cpp encode_file_to_msgpack): without the fallbacks
            // an ID3v1-only value would look changed here when the caller
            // never touched it.
            prior.map = file->properties();
            merge_secondary_tag_fallbacks(file, prior.map);
            merge_id3v1_only_properties(file, prior.map);
            prior.built = true;
        }
        auto p = prior.map.find(key);
        return p != prior.map.end() && p->second.size() == 1 &&
               p->second.front().isEmpty();
    };

    const bool xiphComment = has_xiph_comment(file);
    for (const auto& m : MIRRORS) {
        auto it = propMap.find(m.key);
        if (it == propMap.end()) continue;
        if (it->second.isEmpty()) {
            // Explicit clear: reaches every tag, unlike file->setProperties.
            if (m.setter == &TagLib::Tag::setComment) clear_comment_union(file);
            else (tag->*m.setter)(TagLib::String());
            continue;
        }
        if (xiphComment && m.setter == &TagLib::Tag::setComment) continue;
        if (it->second.size() == 1 && !echoesPriorEmpty(m.key, it->second.front())) {
            (tag->*m.setter)(it->second.front());
        }
    }

    // Numeric clears only: an empty list means "remove the field", and
    // setYear(0)/setTrack(0) is the union-wide removal. Non-empty values are
    // left to setProperties for the truncation reasons in the header comment.
    auto date = propMap.find("DATE");
    if (date != propMap.end() && date->second.isEmpty()) tag->setYear(0);
    auto track = propMap.find("TRACKNUMBER");
    if (track != propMap.end() && track->second.isEmpty()) tag->setTrack(0);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_WASM_TAGLIB_WRITE_MIRRORS_H
