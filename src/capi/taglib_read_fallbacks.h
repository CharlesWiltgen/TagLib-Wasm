/**
 * @fileoverview Secondary-tag fallbacks for the read property map.
 *
 * TagLib's tag union reports the FIRST non-empty tag's PropertyMap, while its
 * scalar accessors fall back per field across the union (TagUnion::title()).
 * `tag()` is a projection of the map (taglib-6ubi.14), so a value that lives
 * only in a secondary tag reads empty and a read-back save erases it
 * (taglib-fs46). This header fills those values into the map.
 *
 * EVERY tag in the format's union is read, including tags the property-map
 * write path does not itself write (MPEG's APEv2, FLAC's embedded ID3). That is
 * deliberate: the WASI save replays single-value fields through TagUnion
 * setters, which write EVERY tag. If the fill skipped a higher-priority tag and
 * took a lower tag's value instead, that replay would overwrite the skipped
 * tag (e.g. replace a multi-value APEv2 artist with ID3v1's scalar). Reading
 * union priority keeps each value with its owner.
 *
 * The trade-off is that a value living only in a tag `setProperties` does not
 * write (APEv2 on MPEG, embedded ID3 on FLAC) cannot be removed by a property
 * write; tracked as taglib-addh. Silently destroying it is worse.
 *
 * A key is filled only when the map has no non-empty value for it, which
 * covers a present-but-empty projection (an empty TIT2 frame). The source
 * tag's own PropertyMap is copied, so a multi-value item keeps its values
 * instead of collapsing through the scalar accessor's " / " join. GENRE is
 * the exception: a hidden numeric TCON is a real value that projects as empty,
 * so it is never filled from a lower tag.
 *
 * COMMENT is deliberately not merged: ID3v2::Tag::comment() falls back to a
 * DESCRIBED COMM frame, which the map keeps out of COMMENT (taglib-o3sl).
 */

#ifndef TAGLIB_WASM_TAGLIB_READ_FALLBACKS_H
#define TAGLIB_WASM_TAGLIB_READ_FALLBACKS_H

#include <apefile.h>
#include <apetag.h>
#include <dsdifffile.h>
#include <flacfile.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <tag.h>
#include <tpropertymap.h>
#include <trueaudiofile.h>
#include <tstring.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <algorithm>
#include <vector>

#include "taglib_id3_duplicate.h"

namespace taglib_wasm {

/*!
 * The tags of \a file's tag union, in the order the union resolves them
 * (highest priority first).
 *
 * Formats without a union contribute nothing. DSDIFF's DIIN chunk is a real
 * tag in the union (ID3v2 first), so its title/artist fallbacks are surfaced
 * exactly like a secondary tag's.
 */
inline void collect_union_tag_sources(
    TagLib::File* file, std::vector<const TagLib::Tag*>& out) {
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file)) {
        if (auto* v2 = mpeg->ID3v2Tag()) out.push_back(v2);
        if (auto* ape = mpeg->APETag()) out.push_back(ape);
        if (auto* v1 = mpeg->ID3v1Tag()) out.push_back(v1);
    } else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        if (auto* xiph = flac->xiphComment()) out.push_back(xiph);
        if (auto* v2 = flac->ID3v2Tag()) out.push_back(v2);
        if (auto* v1 = flac->ID3v1Tag()) out.push_back(v1);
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
    } else if (auto* dsdiff = dynamic_cast<TagLib::DSDIFF::File*>(file)) {
        if (auto* v2 = dsdiff->ID3v2Tag(false)) out.push_back(v2);
        if (auto* diin = dsdiff->DIINTag(false)) out.push_back(diin);
    }
}

/*!
 * True when an ID3v2 source carries a TCON whose property-map projection is
 * empty (a number outside the ID3v1 list; see id3v2_genre_is_hidden). That
 * projection is the file's real genre state: filling it from a lower tag would
 * let a write replace the frame with another tag's genre (taglib-6ubi.2,
 * taglib-nvn5).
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
 * (an empty TIT2 frame) exactly like TagUnion's accessor fallback. GENRE is
 * the exception: a hidden numeric TCON is a real value that projects as empty,
 * so it is never filled from a lower tag.
 */
inline void merge_secondary_tag_fallbacks(TagLib::File* file,
                                          TagLib::PropertyMap& props) {
    if (!file) return;
    // DSDIFF's DIIN::Tag::properties() ALWAYS emits TITLE and ARTIST, even
    // when empty (dsdiffdiintag.cpp). When DIIN is the union's first non-empty
    // tag, that synthetic empty is the projection: a cleared title reads as
    // [""] instead of absent. Strip it unless ID3v2 itself holds the key.
    if (auto* dsdiff = dynamic_cast<TagLib::DSDIFF::File*>(file)) {
        const TagLib::ID3v2::Tag* v2 = dsdiff->ID3v2Tag(false);
        for (const char* key : {"TITLE", "ARTIST"}) {
            if (v2 && v2->properties().contains(key)) continue;
            const auto it = props.find(key);
            if (it == props.end()) continue;
            const bool anyValue = std::any_of(
                it->second.begin(), it->second.end(),
                [](const TagLib::String& value) { return !value.isEmpty(); });
            if (!anyValue) props.erase(key);
        }
    }
    std::vector<const TagLib::Tag*> sources;
    collect_union_tag_sources(file, sources);
    // One source cannot have a union fallback: File::properties() already is
    // that tag's map.
    if (sources.size() < 2) return;
    // Build each source's map once: a read can miss all four fields, and
    // properties() walks every frame of the tag.
    std::vector<TagLib::PropertyMap> sourceMaps;
    sourceMaps.reserve(sources.size());
    for (const auto* source : sources) sourceMaps.push_back(source->properties());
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
        if (property_has_value(props, field.key)) continue;
        for (const auto& sourceMap : sourceMaps) {
            auto it = sourceMap.find(field.key);
            if (it == sourceMap.end()) continue;
            if (!property_has_value(sourceMap, field.key)) continue;
            props[field.key] = it->second;
            break;
        }
    }
}

}  // namespace taglib_wasm

#endif
