#pragma once

/**
 * @fileoverview Targeted RIFF INFO mutation for the write-intent delta model.
 *
 * apply_info_delta() applies one logical KeyDelta entry (write or remove) to a
 * RIFF INFO tag by editing only the field whose four-byte ID carries the
 * target property. It is the INFO half of the delta dispatcher: unlike
 * Info::Tag::setProperties(), which removes every mapped sibling not present
 * in the new map, it never touches another INFO entry -- mapped or unmapped
 * (probeInfoPerId / probeInfoSetProperties, pinned TagLib 2.3.2 deadc299).
 *
 * Invariants (measured against the pinned TagLib; see
 * lib/taglib/taglib/riff/wav/infotag.cpp and
 * tests/capi/README-write-semantics.md):
 *
 *  - Each logical PropertyMap key maps to the specific four-byte INFO ID the
 *    accessors and the propertyKeyForId table use:
 *        TITLE -> INAM    ARTIST -> IART    ALBUM -> IPRD
 *        COMMENT -> ICMT  GENRE -> IGNR     DATE -> ICRD
 *        TRACKNUMBER -> IPRT
 *
 *  - Only those seven basic fields are handled here. The delta dispatcher
 *    routes nonbasic keys to the format's primary property-map tag only, so
 *    a logical key without one of these IDs returns
 *    DeltaError{NoWritableOwner, TagKind::Info, key} without mutating
 *    anything, never a silent no-op.
 *
 *  - remove=true or an empty value list removes exactly the target ID
 *    (removeField) and leaves every other entry alone.
 *
 *  - A nonempty write calls setFieldText(id, values.front()) on exactly the
 *    target ID. INFO stores one String per field, and Info::Tag's own
 *    setProperties() writes val.front() for the same reason; extra values
 *    cannot be represented in the format.
 *
 *  - [""] is a value, not a removal, but the pinned API cannot hold it:
 *    setFieldText(id, "") calls removeField(id), and render() skips every
 *    field whose rendered text is empty. The helper therefore leaves the
 *    target entry exactly as it was -- it never deletes an existing entry for
 *    an empty value write and never creates an empty one. [] (remove) and
 *    [""] stay distinct decisions even though the upstream renderer bounds
 *    what [""] can persist.
 *
 *  - fieldListMap() returns a copy, so targeted mutation goes only through
 *    setFieldText()/removeField(); no full-map replacement is used.
 */

#include "taglib_write_delta.h"

#include <infotag.h>
#include <tbytevector.h>
#include <tstring.h>
#include <tstringlist.h>

namespace taglib_wasm {
namespace info_delta_detail {

/**
 * The four-byte INFO ID for a logical KeyDelta key, or nullptr when the key
 * is not one of the seven basic fields INFO owns. The table mirrors the
 * accessors (title()/artist()/album()/comment()/genre()/year()/track()) and
 * the propertyKeyForId map in infotag.cpp.
 */
inline const char *info_id_for_key(const TagLib::String &key)
{
    static constexpr const char *kIds[][2] = {
        {"TITLE", "INAM"},   {"ARTIST", "IART"},  {"ALBUM", "IPRD"},
        {"COMMENT", "ICMT"}, {"GENRE", "IGNR"},   {"DATE", "ICRD"},
        {"TRACKNUMBER", "IPRT"},
    };
    for(const auto &entry : kIds) {
        if(key == entry[0])
            return entry[1];
    }
    return nullptr;
}

inline DeltaError no_writable_owner(const TagLib::String &key)
{
    DeltaError error;
    error.kind = DeltaError::NoWritableOwner;
    error.tag = TagKind::Info;
    error.key = key;
    return error;
}

} // namespace info_delta_detail

/**
 * Apply one logical delta entry to a RIFF INFO tag. Returns DeltaError::None
 * on success; NoWritableOwner (mutating nothing) for a logical key without an
 * INFO ID.
 */
inline DeltaError apply_info_delta(TagLib::RIFF::Info::Tag &tag,
                                   const KeyDelta &delta)
{
    using namespace info_delta_detail;

    const TagLib::String key = delta.key.upper();
    const char *infoId = info_id_for_key(key);
    if(!infoId)
        return no_writable_owner(key);

    const TagLib::ByteVector id(infoId);

    if(delta.remove || delta.values.isEmpty()) {
        tag.removeField(id);
        return DeltaError{};
    }

    // [""] is a value, not a removal, and the pinned API cannot store it:
    // setFieldText() removes the field on an empty String and render() skips
    // empty text. Leave the target entry exactly as it was (never delete it,
    // never create it) rather than collapsing the value write into a removal.
    if(delta.values.front().isEmpty())
        return DeltaError{};

    tag.setFieldText(id, delta.values.front());
    return DeltaError{};
}

} // namespace taglib_wasm
