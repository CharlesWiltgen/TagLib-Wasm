/**
 * @fileoverview Secondary-tag fallbacks for the read property map.
 *
 * TagLib's tag union reports the FIRST non-empty tag's PropertyMap, while its
 * scalar accessors fall back per field across the union (TagUnion::title()).
 * `tag()` is a projection of the map (taglib-6ubi.14), so a value that lives
 * only in a secondary tag reads empty and a read-back save erases it
 * (taglib-fs46). This header fills those values into the map.
 *
 * Only tags the property-map WRITE path can both carry and clear are read.
 * `File::setProperties()` writes a fixed set of tag types per format, so a
 * value surfaced from any other tag could never be removed: the removal would
 * be a visible no-op, which is exactly why Matroska segment titles stay out.
 * The same rule excludes MPEG's optional APEv2 tag (MPEG writes only the ID3
 * tags) and FLAC's embedded ID3 tags (FLAC writes only the Xiph comment).
 * DSDIFF is excluded: its second tag is the DIIN container chunk.
 */

#ifndef TAGLIB_WASM_TAGLIB_READ_FALLBACKS_H
#define TAGLIB_WASM_TAGLIB_READ_FALLBACKS_H

#include <apefile.h>
#include <apetag.h>
#include <flacfile.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <tag.h>
#include <tpropertymap.h>
#include <trueaudiofile.h>
#include <tstring.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <vector>

#include "taglib_id3_duplicate.h"

namespace taglib_wasm {

/*! True when \a props carries at least one non-empty value for \a key. */
inline bool properties_have_value(const TagLib::PropertyMap& props,
                                  const char* key) {
    auto it = props.find(key);
    if (it == props.end()) return false;
    for (const auto& value : it->second) {
        if (!value.isEmpty()) return true;
    }
    return false;
}

/*!
 * The tags whose values `File::setProperties()` can write for \a file, in the
 * order the format's tag union resolves them (highest priority first).
 *
 * Deliberately excludes the tags `setProperties()` does not touch, even when
 * the union contains them: MPEG's APEv2, FLAC's embedded ID3v2/ID3v1, and
 * DSDIFF's DIIN chunk. A value read from those could not be cleared.
 */
inline void collect_writable_tag_sources(
    TagLib::File* file, std::vector<const TagLib::Tag*>& out) {
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file)) {
        if (auto* v2 = mpeg->ID3v2Tag()) out.push_back(v2);
        if (auto* v1 = mpeg->ID3v1Tag()) out.push_back(v1);
    } else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        if (auto* xiph = flac->xiphComment()) out.push_back(xiph);
    } else if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        if (auto* v2 = wav->ID3v2Tag()) out.push_back(v2);
        if (auto* info = wav->InfoTag()) out.push_back(info);
    } else if (auto* ape = dynamic_cast<TagLib::APE::File*>(file)) {
        if (auto* tag = ape->APETag()) out.push_back(tag);
        if (auto* v1 = ape->ID3v1Tag()) out.push_back(v1);
    } else if (auto* mpc = dynamic_cast<TagLib::MPC::File*>(file)) {
        if (auto* tag = mpc->APETag()) out.push_back(tag);
        if (auto* v1 = mpc->ID3v1Tag()) out.push_back(v1);
    } else if (auto* tta = dynamic_cast<TagLib::TrueAudio::File*>(file)) {
        if (auto* v2 = tta->ID3v2Tag()) out.push_back(v2);
        if (auto* v1 = tta->ID3v1Tag()) out.push_back(v1);
    } else if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file)) {
        if (auto* tag = wv->APETag()) out.push_back(tag);
        if (auto* v1 = wv->ID3v1Tag()) out.push_back(v1);
    }
}

/*!
 * True when an ID3v2 source carries a TCON that reads as an empty genre (a
 * number outside the ID3v1 list, id3v2tag.cpp). That projection is the file's
 * real genre state: filling it from a lower tag would let a write replace the
 * frame with another tag's genre (taglib-6ubi.2).
 */
inline bool has_hidden_id3v2_genre(
    const std::vector<const TagLib::Tag*>& sources) {
    for (const auto* source : sources) {
        if (auto* v2 = dynamic_cast<const TagLib::ID3v2::Tag*>(source)) {
            if (id3v2_genre_is_hidden(v2)) return true;
        }
    }
    return false;
}

/*!
 * Surface values that only a secondary tag carries (taglib-fs46).
 *
 * A key is filled only when the map has no non-empty value for it. That skips
 * the union's own first-tag value and covers a present-but-empty projection
 * (an empty TIT2 frame, an empty bare COMM) exactly like TagUnion's accessor
 * fallback. The source tag's own PropertyMap is copied, so a multi-value item
 * keeps its values instead of collapsing through the scalar accessor's
 * " / " join. GENRE is the exception: a hidden numeric TCON is a real value
 * that projects as empty, so it is never filled from a lower tag.
 *
 * COMMENT is deliberately not merged: ID3v2::Tag::comment() falls back to a
 * DESCRIBED COMM frame, which the map keeps out of COMMENT (taglib-o3sl).
 */
inline void merge_secondary_tag_fallbacks(TagLib::File* file,
                                          TagLib::PropertyMap& props) {
    if (!file) return;
    std::vector<const TagLib::Tag*> sources;
    collect_writable_tag_sources(file, sources);
    // One source cannot have a union fallback: File::properties() already is
    // that tag's map.
    if (sources.size() < 2) return;
    const bool genreHidden = has_hidden_id3v2_genre(sources);
    struct Field {
        const char* key;
        bool guardHiddenGenre;
    };
    static constexpr Field FIELDS[] = {
        {"TITLE", false},
        {"ARTIST", false},
        {"ALBUM", false},
        {"GENRE", true},
    };
    for (const auto& field : FIELDS) {
        if (field.guardHiddenGenre && genreHidden) continue;
        if (properties_have_value(props, field.key)) continue;
        for (const auto* source : sources) {
            const TagLib::PropertyMap sourceProps = source->properties();
            auto it = sourceProps.find(field.key);
            if (it == sourceProps.end()) continue;
            if (!properties_have_value(sourceProps, field.key)) continue;
            props[field.key] = it->second;
            break;
        }
    }
}

}  // namespace taglib_wasm

#endif
