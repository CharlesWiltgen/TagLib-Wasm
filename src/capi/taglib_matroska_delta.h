#pragma once

/**
 * @fileoverview Targeted mutation of one basic field on a Matroska tag.
 *
 * Matroska::Tag::setProperties() is replace-style: it erases EVERY translated
 * simple tag and reconstructs the named ones, so an unrelated global ARTIST
 * loses its language and default-language flag (matroskatag.cpp:519-545;
 * SimpleTag's qualifiers are immutable after construction). A basic-field
 * write is addressable individually: the physical name and target level of
 * each of the seven fields are fixed by the pinned translation table, and the
 * tag exposes simpleTagsList() plus removeSimpleTag()/addSimpleTag().
 *
 * Only the seven basic keys are handled here. A nonbasic key still falls back
 * to the replace-style map write in apply_single_tag_delta(), which is the
 * contract for keys the typed surface does not own.
 */

#include "taglib_write_delta.h"

#include <matroskasimpletag.h>
#include <matroskatag.h>

#include <vector>

namespace taglib_wasm {
namespace matroska_delta_detail {

using TargetType = TagLib::Matroska::SimpleTag::TargetTypeValue;

/** The physical identity of a basic field's global simple tag. */
struct BasicSpec {
    const char* name;
    TargetType target;
    /** Whether a SimpleTag with no target level also projects this field. */
    bool acceptsNone;
};

/** Physical identity of \a key, or false when it is not one of the seven. */
inline bool basic_spec(const TagLib::String& key, BasicSpec* spec)
{
    // The table in matroskatag.cpp: TITLE/ARTIST/COMMENT/GENRE/DATE_RECORDED/
    // PART_NUMBER map to the Track level and, because they are not "strict",
    // a tag with no target level is accepted on read too. ALBUM is TITLE at
    // the Album level and IS strict, so a None-target TITLE is never an album.
    if(key == "TITLE") {
        *spec = BasicSpec{"TITLE", TargetType::Track, true};
    }
    else if(key == "ARTIST") {
        *spec = BasicSpec{"ARTIST", TargetType::Track, true};
    }
    else if(key == "COMMENT") {
        *spec = BasicSpec{"COMMENT", TargetType::Track, true};
    }
    else if(key == "GENRE") {
        *spec = BasicSpec{"GENRE", TargetType::Track, true};
    }
    else if(key == "ALBUM") {
        *spec = BasicSpec{"TITLE", TargetType::Album, false};
    }
    else if(key == "DATE") {
        *spec = BasicSpec{"DATE_RECORDED", TargetType::Track, true};
    }
    else if(key == "TRACKNUMBER") {
        *spec = BasicSpec{"PART_NUMBER", TargetType::Track, true};
    }
    else {
        return false;
    }
    return true;
}

/** Whether \a tag is a translated GLOBAL string tag projecting \a spec. */
inline bool projects_global_field(const TagLib::Matroska::SimpleTag& tag,
                                  const BasicSpec& spec)
{
    if(tag.type() != TagLib::Matroska::SimpleTag::StringType)
        return false;
    // A UID-targeted tag is not part of the global property map.
    if(tag.trackUid() != 0 || tag.editionUid() != 0 ||
       tag.chapterUid() != 0 || tag.attachmentUid() != 0)
        return false;
    if(tag.name() != spec.name)
        return false;
    return tag.targetTypeValue() == spec.target ||
           (spec.acceptsNone &&
            tag.targetTypeValue() == TargetType::None);
}

} // namespace matroska_delta_detail

/**
 * Apply one basic-field delta to a Matroska tag, leaving every other simple
 * tag (and its language/default flag) exactly as it was. Returns false for a
 * key the helper does not own.
 */
inline bool apply_matroska_basic_delta(TagLib::Matroska::Tag& tag,
                                       const KeyDelta& delta)
{
    using namespace matroska_delta_detail;
    BasicSpec spec{};
    if(!basic_spec(delta.key.upper(), &spec))
        return false;

    const TagLib::Matroska::SimpleTagsList& tags = tag.simpleTagsList();
    std::vector<unsigned int> removeIndices;
    for(unsigned int i = 0; i < tags.size(); ++i) {
        if(projects_global_field(tags[i], spec))
            removeIndices.push_back(i);
    }
    for(auto it = removeIndices.rbegin(); it != removeIndices.rend(); ++it)
        tag.removeSimpleTag(*it);

    if(delta.remove || delta.values.isEmpty())
        return true;
    for(const TagLib::String& value : delta.values) {
        tag.addSimpleTag(
            TagLib::Matroska::SimpleTag(spec.name, value, spec.target));
    }
    return true;
}

} // namespace taglib_wasm
