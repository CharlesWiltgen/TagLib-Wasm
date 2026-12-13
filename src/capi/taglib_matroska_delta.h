#pragma once

/**
 * @fileoverview Targeted mutation of ONE logical key on a Matroska tag.
 *
 * Matroska::Tag::setProperties() is replace-style: it erases EVERY translated
 * simple tag and reconstructs the named ones, so an unrelated global ARTIST
 * loses its language and default-language flag and a pair-owned PART_NUMBER
 * record is rewritten from the projection (matroskatag.cpp:519-545). The
 * projection is not invertible, so capture-and-restore traded one loss for
 * another.
 *
 * A key is addressable physically instead. Translation is TagLib's own
 * setProperties() run on a scratch tag, so the pinned table is never
 * duplicated; removal matches the records whose OWN projection is the edited
 * key (which keeps a UID-qualified twin, a literal record at an unrelated
 * target and a different-target twin untouched). This is the physical owner
 * preparing its own mutation — there is no property-map rebuild.
 */

#include "taglib_write_delta.h"

#include <matroskasimpletag.h>
#include <matroskatag.h>

#include <vector>

namespace taglib_wasm {
namespace matroska_delta_detail {

/** The property key TagLib's own translation projects for one record. */
inline TagLib::String
projected_property(const TagLib::Matroska::SimpleTag& record)
{
    TagLib::Matroska::Tag scratch;
    scratch.addSimpleTag(record);
    for(const auto& [key, values] : scratch.properties()) {
        (void)values;
        if(!key.isEmpty())
            return key;
    }
    return TagLib::String();
}

} // namespace matroska_delta_detail

/**
 * Apply one logical key delta to a Matroska tag, leaving every other simple
 * tag (and its language/default flags, target level and UID qualifiers)
 * exactly as it was.
 *
 * The replacement records are exactly those TagLib's translator creates for
 * the key from the supplied values (canonical physical name and target; the
 * SimpleTag constructor defaults for language/default). Returns false for a
 * key this owner cannot address (an empty key).
 */
inline bool apply_matroska_delta(TagLib::Matroska::Tag& tag,
                                 const KeyDelta& delta)
{
    const TagLib::String key = delta.key.upper();
    if(key.isEmpty())
        return false;
    const bool remove = delta.remove || delta.values.isEmpty();

    // Remove the records this key owns: StringType, all four UIDs zero, and
    // whose own translation projects to the key. A literal property-name
    // record at Track/None projects through TagLib's fallback, so it is owned
    // here too; a record at an unsupported target projects to nothing and is
    // left untouched.
    const TagLib::Matroska::SimpleTagsList& tags = tag.simpleTagsList();
    std::vector<unsigned int> removeIndices;
    for(unsigned int i = 0; i < tags.size(); ++i) {
        const TagLib::Matroska::SimpleTag& candidate = tags[i];
        if(candidate.type() != TagLib::Matroska::SimpleTag::StringType)
            continue;
        if(candidate.trackUid() != 0 || candidate.editionUid() != 0 ||
           candidate.chapterUid() != 0 || candidate.attachmentUid() != 0)
            continue;
        if(matroska_delta_detail::projected_property(candidate) == key)
            removeIndices.push_back(i);
    }
    for(auto it = removeIndices.rbegin(); it != removeIndices.rend(); ++it)
        tag.removeSimpleTag(*it);

    if(remove)
        return true;

    TagLib::Matroska::Tag created;
    TagLib::PropertyMap props;
    props[key] = delta.values;
    created.setProperties(props);
    for(const auto& record : created.simpleTagsList())
        tag.addSimpleTag(record);
    return true;
}

} // namespace taglib_wasm
