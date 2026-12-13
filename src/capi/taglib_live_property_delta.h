/**
 * @fileoverview Live PropertyMap delta application, shared by both backends.
 *
 * A live property write names the fields it changes and nothing else. Applying
 * that delta must not go through a replace-style, file-level setProperties():
 * MPEG writes every existing tag from the union projection (mpegfile.cpp), so
 * an unrelated COMPOSER write rewrote ID3v1's artist from ID3v2's, and the
 * typed mirrors (tagunion.cpp setUnion) then rewrote APEv2's too.
 *
 * Here the basic single-value fields go through the same union typed setters a
 * caller's `tag()` setter uses, while DATE/TRACKNUMBER (raw strings) and every
 * other key go to the tag the projection came from. A secondary tag is never
 * rebuilt from a value it did not supply. Header-inline so the WASI boundary
 * (taglib_write.cpp) and the Embind binding (build/taglib_embind.cpp) apply
 * writes identically without linking the WASI-only translation unit.
 */
#ifndef TAGLIB_LIVE_PROPERTY_DELTA_H
#define TAGLIB_LIVE_PROPERTY_DELTA_H

#include "taglib_asf_properties.h"
#include "taglib_id3_duplicate.h"
#include "taglib_read_fallbacks.h"

#include <asffile.h>
#include <id3v2tag.h>
#include <mpegfile.h>
#include <tag.h>
#include <tagunion.h>
#include <tfile.h>
#include <tpropertymap.h>

namespace taglib_wasm {

/**
 * The physical tag the read projection came from: the first non-empty member
 * of a TagUnion (the same member TagUnion::properties() reads), or the file's
 * single tag. Null when a union has no tag yet.
 */
inline TagLib::Tag* projection_owner(TagLib::File* file)
{
    TagLib::Tag* tag = file->tag();
    auto* unionTag = dynamic_cast<TagLib::TagUnion*>(tag);
    if (unionTag == nullptr) return tag;
    for (int index = 0; index < 3; index++) {
        TagLib::Tag* member = (*unionTag)[index];
        if (member != nullptr && !member->isEmpty()) return member;
    }
    return nullptr;
}

/** Merge `delta` into one tag's own map and replace THAT tag only. */
inline void apply_tag_delta(TagLib::File* file, TagLib::Tag* tag,
                            const TagLib::PropertyMap& delta)
{
    // Start from the file's OWN projection, not the tag's raw map: ASF's
    // untranslated attributes live in unsupportedData() and only the read
    // fallback surfaces them as keys. Without it a rebuild treats every
    // unknown attribute as omitted and deletes it.
    TagLib::PropertyMap merged = file->properties();
    taglib_wasm::merge_asf_unsupported_properties(file, merged);
    for (const auto& [key, values] : delta) {
        if (values.isEmpty()) merged.erase(key);
        else merged[key] = values;
    }
    const TagLib::PropertyMap ignored = tag->setProperties(merged);
    // ASF drops attributes it does not translate (asftag.cpp): write the
    // ignored keys as real attributes and remove the unknown attributes this
    // delta emptied (taglib-984r). No-op on every other format.
    taglib_wasm::apply_asf_properties(file, merged, ignored);
}

/**
 * Apply a live PropertyMap DELTA (taglib_live_bridge.h): the named fields
 * change and nothing else does.
 */
inline void apply_live_property_delta(TagLib::File* file,
                                      const TagLib::PropertyMap& delta)
{
    if (file == nullptr || delta.isEmpty()) return;
    TagLib::Tag* tag = file->tag();
    TagLib::Tag* owner = projection_owner(file);
    TagLib::PropertyMap ownerDelta;
    // ASF's typed setters write the content-description field while the file
    // may hold the same value as an attribute; only its PropertyMap write
    // erases both. Every key therefore goes to the owner map on ASF.
    const bool asf = dynamic_cast<TagLib::ASF::File*>(file) != nullptr;
    for (const auto& [key, values] : delta) {
        const bool basic = key == "TITLE" || key == "ARTIST" ||
                           key == "ALBUM" || key == "GENRE";
        if (!asf && basic && values.size() <= 1 && tag != nullptr) {
            // A hidden numeric TCON projects GENRE as [""]; writing that
            // projection back is a round-trip echo, not a clear — the frame
            // and ID3v1's genre byte must survive (taglib-yc1x/nvn5).
            if (key == "GENRE" && values.size() == 1 &&
                values.front().isEmpty()) {
                auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
                if (mpeg &&
                    taglib_wasm::id3v2_genre_is_hidden(mpeg->ID3v2Tag()))
                    continue;
            }
            const TagLib::String value =
                values.isEmpty() ? TagLib::String() : values.front();
            if (key == "TITLE") tag->setTitle(value);
            else if (key == "ARTIST") tag->setArtist(value);
            else if (key == "ALBUM") tag->setAlbum(value);
            else tag->setGenre(value);
            continue;
        }
        if (!asf && (key == "DATE" || key == "TRACKNUMBER") &&
            tag != nullptr) {
            // Numeric members of every tag get the parsed value (old
            // file-level setProperties wrote ID3v1's year/track too), and the
            // owner keeps the raw string: TDRC/TRCK can hold "1975-10-31" and
            // "3/12", ID3v1 only holds integers. The owner write runs last, so
            // the raw value wins wherever it is representable.
            const int number = values.isEmpty() ? 0 : values.front().toInt();
            if (key == "DATE") tag->setYear(static_cast<unsigned int>(number));
            else tag->setTrack(static_cast<unsigned int>(number));
            ownerDelta[key] = values;
            continue;
        }
        if (key == "COMMENT" && tag != nullptr) {
            if (asf || taglib_wasm::has_xiph_comment(file)) {
                // Xiph stores COMMENT as a first-class field.
                ownerDelta[key] = values;
                continue;
            }
            // The owner's own property map carries described COMM keys
            // ("COMMENT:iTunNORM"), so a bare-comment edit through it keeps
            // those frames; a typed union setComment("") deletes every COMM
            // frame. Secondary tags get the same typed comment the old union
            // mirror gave them (never an empty one, which would materialize a
            // tag that hides the owner's basics).
            ownerDelta[key] = values;
            const TagLib::String text =
                values.isEmpty() ? TagLib::String() : values.front();
            if (auto* unionTag = dynamic_cast<TagLib::TagUnion*>(tag)) {
                for (int index = 0; index < 3; index++) {
                    TagLib::Tag* member = (*unionTag)[index];
                    if (member != nullptr && member != owner &&
                        !member->isEmpty())
                        member->setComment(text);
                }
            }
            continue;
        }
        ownerDelta[key] = values;
    }
    if (ownerDelta.isEmpty()) return;
    if (owner == nullptr) {
        // No tag exists yet: the file's own setProperties creates the
        // format's default tag, and there is no secondary state to protect.
        file->setProperties(ownerDelta);
        return;
    }
    apply_tag_delta(file, owner, ownerDelta);
}

} // namespace taglib_wasm

#endif // TAGLIB_LIVE_PROPERTY_DELTA_H
