/**
 * @fileoverview The tag union's scalar read surface, derived per tag.
 *
 * TagLib's TagUnion reports the FIRST non-empty tag's PropertyMap from
 * properties() and falls back per field only in its scalar accessors
 * (tagunion.cpp stringUnion/numberUnion), so the union itself has no merged
 * map. A `tag()` projection that reads one map therefore needs a compensating
 * merge to see secondary-tag values — and a merged map has no owning tag. This
 * header answers the scalar question directly from each tag's own map: for
 * every field, the first tag in union priority order whose map holds a
 * non-empty value, and that entry's FIRST value. Nothing is merged, and no
 * map produced here is an instruction to a write.
 */

#ifndef TAGLIB_WASM_TAGLIB_UNION_READ_H
#define TAGLIB_WASM_TAGLIB_UNION_READ_H

#include <apefile.h>
#include <apetag.h>
#include <dsdifffile.h>
#include <flacfile.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <tag.h>
#include <tfile.h>
#include <trueaudiofile.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <algorithm>
#include <cstddef>
#include <vector>

namespace taglib_wasm {

/** The five scalars `tag()` exposes as strings. */
inline constexpr const char* kScalarReadFields[] = {
    "TITLE", "ARTIST", "ALBUM", "COMMENT", "GENRE"};
inline constexpr std::size_t kScalarReadFieldCount = 5;

/** The seven Tag scalars a basic-field write can reach. */
inline constexpr const char* kBasicReadFields[] = {
    "TITLE", "ARTIST", "ALBUM", "COMMENT", "GENRE", "DATE", "TRACKNUMBER"};
inline constexpr std::size_t kBasicReadFieldCount = 7;

/*!
 * The tags of \a file's tag union, in the order the union resolves them
 * (highest priority first). Formats without a union contribute their single
 * tag.
 */
inline void collect_union_tag_sources(TagLib::File* file,
                                      std::vector<const TagLib::Tag*>& out) {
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
    } else if (auto* tag = file->tag()) {
        out.push_back(tag);
    }
}

/** The scalar projection plus the fields whose selected entry is multi-value. */
struct UnionScalarSurface {
    TagLib::PropertyMap values;
    TagLib::StringList multiValueKeys;
};

/*!
 * The first value of the first tag (priority order) whose own map holds a
 * non-empty value for each field. An entry whose values are all empty (a
 * present-but-empty frame) is not a value; a multi-value entry contributes its
 * FIRST value only, and its key is listed in `multiValueKeys` so the scalar
 * echo guard can tell "read then write back" from "collapse the list".
 */
inline UnionScalarSurface union_read_surface(TagLib::File* file,
                                             const char* const* fields,
                                             std::size_t count) {
    UnionScalarSurface result;
    if (!file) return result;
    std::vector<const TagLib::Tag*> sources;
    collect_union_tag_sources(file, sources);
    // Each tag's map is built once: a read can miss every field, and
    // properties() walks every frame of the tag.
    std::vector<TagLib::PropertyMap> maps;
    maps.reserve(sources.size());
    for (const auto* source : sources) maps.push_back(source->properties());

    for (std::size_t i = 0; i < count; ++i) {
        const TagLib::String key(fields[i]);
        for (const auto& map : maps) {
            const auto it = map.find(key);
            if (it == map.end() || it->second.isEmpty()) continue;
            const bool anyValue = std::any_of(
                it->second.begin(), it->second.end(),
                [](const TagLib::String& value) { return !value.isEmpty(); });
            if (!anyValue) continue;
            result.values[key] = TagLib::StringList(it->second.front());
            if (it->second.size() > 1) result.multiValueKeys.append(key);
            break;
        }
    }
    return result;
}

/*!
 * The first value of the first tag (priority order) whose own map holds a
 * non-empty value for \a field. An entry whose values are all empty (a
 * present-but-empty frame) is not a value; a multi-value entry contributes its
 * FIRST value only.
 */
inline TagLib::PropertyMap union_read_projection(
    TagLib::File* file, const char* const* fields, std::size_t count) {
    return union_read_surface(file, fields, count).values;
}

/**
 * The union's numeric scalars (TagUnion::numberUnion semantics: the first tag
 * in priority order whose year()/track() is non-zero). Never the primary
 * tag's property map: an ID3v1-only year/track beside a nonempty ID3v2 is a
 * real scalar value.
 */
struct UnionNumericSurface {
    unsigned int year = 0;
    unsigned int track = 0;
};

inline UnionNumericSurface union_numeric_projection(TagLib::File* file) {
    UnionNumericSurface result;
    if (!file) return result;
    std::vector<const TagLib::Tag*> sources;
    collect_union_tag_sources(file, sources);
    for (const auto* source : sources) {
        if (result.year == 0) result.year = source->year();
        if (result.track == 0) result.track = source->track();
    }
    return result;
}

/** `tag()`'s five string fields, one value each. */
inline TagLib::PropertyMap union_scalar_read_projection(TagLib::File* file) {
    return union_read_projection(file, kScalarReadFields,
                                 kScalarReadFieldCount);
}

/*!
 * The seven basic scalars for the FLAC no-Xiph pre-save snapshot. TagLib's
 * save-time duplicate copies exactly these union scalars into the new Xiph
 * block, so they are the fields the bounded reconciliation must keep.
 */
inline TagLib::PropertyMap union_basic_read_projection(TagLib::File* file) {
    return union_read_projection(file, kBasicReadFields, kBasicReadFieldCount);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_WASM_TAGLIB_UNION_READ_H
