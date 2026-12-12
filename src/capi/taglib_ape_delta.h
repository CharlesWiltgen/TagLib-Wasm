#pragma once

/**
 * @fileoverview Targeted APEv2 mutation for the write-intent delta model.
 *
 * apply_ape_delta() applies one logical KeyDelta entry (write or remove) to an
 * APE tag by editing only the item(s) whose physical key carries the target
 * property. It is the APE half of the delta dispatcher: unlike
 * APE::Tag::setProperties(), which removes every text item not represented in
 * the new map, it never removes an untargeted text item and never touches a
 * Binary or Locator item.
 *
 * Invariants (measured against the pinned TagLib 2.3.2; see
 * tests/capi/README-write-semantics.md and tests/capi/write-ape.test.cpp):
 *
 *  - Items are unique by UPPERCASED physical key. APE::Tag parses and stores
 *    every key uppercased, and removeItem()/setItem() uppercase their key, so
 *    the helper uppercases the logical key before inspecting the map.
 *
 *  - A logical PropertyMap key maps to the canonical physical key through
 *    APE::Tag's own keyConversions (apetag.cpp): TRACKNUMBER -> TRACK,
 *    DATE -> YEAR, ALBUMARTIST -> "ALBUM ARTIST", DISCNUMBER -> DISC,
 *    REMIXER -> MIXARTIST, RELEASESTATUS -> MUSICBRAINZ_ALBUMSTATUS,
 *    RELEASETYPE -> MUSICBRAINZ_ALBUMTYPE. The literal logical key is a
 *    different physical key and is legitimate: TRACK=3 and TRACKNUMBER=9
 *    coexist and both project into properties()["TRACKNUMBER"] as
 *    ["3","9"] (matrix row 4). Both candidate keys are inspected before
 *    deciding:
 *      * a remove deletes the Text item under either candidate key;
 *      * a nonempty write targets the canonical key and also removes a Text
 *        item under the literal key, the same collapse TagLib's
 *        setProperties() performs (matrix row 5), so the projection reports
 *        exactly the written values.
 *
 *  - Only Item::Text items are removed or replaced. Binary and Locator items
 *    are always preserved: a remove leaves them in place, and a nonempty
 *    write never retypes them.
 *
 *  - Collision policy: preflight runs before any deletion. When a nonempty
 *    write would replace a Binary or Locator item at the canonical key, the
 *    helper returns DeltaError{BinaryCollision, TagKind::Ape, key} and
 *    mutates nothing (the literal-key text item included). TagLib's own
 *    setProperties()/addValue() silently retype such an item to Text and
 *    lose its payload (matrix row 6); this helper reports that collision
 *    instead of logging a successful no-op.
 *
 *  - List writes: a nonempty write removes the target text item once, then
 *    creates ONE replacement text item carrying the exact incoming value
 *    list (append semantics, no per-value addValue() replacement scans).
 *    Empty strings in the list are values, not removal markers: ["","2024"]
 *    reparses as two values. An empty list removes; remove=true always
 *    removes.
 *
 *  - A lone [""] is an explicit empty value, not a removal: the helper
 *    creates(keeps) an Item::Text item whose values() is [""]. Persistence
 *    is bounded by the pinned renderer: Item::render() drops every item for
 *    which Item::isEmpty() is true, and a lone empty text value is such an
 *    item, so [""] exists in memory but does not survive a save/reparse.
 *    A positional empty value inside a multi-value list does survive.
 *
 *  - A nonempty write whose canonical key is not a valid APE key
 *    (APE::Tag::checkKey(): 2..255 printable ASCII characters, not one of
 *    ID3/TAG/OGGS/MP+) cannot be represented. The helper returns
 *    NoWritableOwner without mutating instead of letting setItem() drop it
 *    silently.
 */

#include "taglib_write_delta.h"

#include <apeitem.h>
#include <apetag.h>
#include <tstring.h>
#include <tstringlist.h>

#include <vector>

namespace taglib_wasm {
namespace ape_delta_detail {

using TagLib::APE::Item;
using TagLib::APE::Tag;

inline DeltaError error_for(DeltaError::Kind kind, const TagLib::String &key)
{
    DeltaError error;
    error.kind = kind;
    error.tag = TagKind::Ape;
    error.key = key;
    return error;
}

/**
 * The physical APE item key APE::Tag::properties()/setProperties() map a
 * PropertyMap key to. Mirrors apetag.cpp's keyConversions table.
 */
inline TagLib::String canonical_key(const TagLib::String &key)
{
    static constexpr const char *kConversions[][2] = {
        {"TRACKNUMBER", "TRACK"},
        {"DATE", "YEAR"},
        {"ALBUMARTIST", "ALBUM ARTIST"},
        {"DISCNUMBER", "DISC"},
        {"REMIXER", "MIXARTIST"},
        {"RELEASESTATUS", "MUSICBRAINZ_ALBUMSTATUS"},
        {"RELEASETYPE", "MUSICBRAINZ_ALBUMTYPE"},
    };
    for(const auto &conversion : kConversions) {
        if(key == conversion[0])
            return TagLib::String(conversion[1]);
    }
    return key;
}

/**
 * Physical keys the logical property can occupy: the canonical key first,
 * then the literal logical key when the conversion renamed it. A literal
 * legacy item is legitimate data, not an alias to ignore.
 */
inline std::vector<TagLib::String> candidate_keys(const TagLib::String &key)
{
    const TagLib::String canonical = canonical_key(key);
    std::vector<TagLib::String> keys;
    keys.push_back(canonical);
    if(canonical != key)
        keys.push_back(key);
    return keys;
}

} // namespace ape_delta_detail

/**
 * Apply one logical delta entry to an APE tag. Returns DeltaError::None on
 * success; BinaryCollision (nonempty write over a Binary/Locator item) and
 * NoWritableOwner (unrepresentable key) mutate nothing.
 */
inline DeltaError apply_ape_delta(TagLib::APE::Tag &tag, const KeyDelta &delta)
{
    using namespace ape_delta_detail;

    const TagLib::String key = delta.key.upper();
    if(key.isEmpty())
        return error_for(DeltaError::NoWritableOwner, delta.key);

    const bool remove = delta.remove || delta.values.isEmpty();
    const TagLib::String canonical = canonical_key(key);

    if(!remove && !TagLib::APE::Tag::checkKey(canonical))
        return error_for(DeltaError::NoWritableOwner, key);

    // Preflight the whole candidate set before deleting anything: a collision
    // in the canonical item must leave the literal-key text item intact too.
    // itemListMap() is read-only and removeItem() invalidates its entries, so
    // collect keys, never iterators or pointers, while scanning.
    std::vector<TagLib::String> textKeys;
    for(const TagLib::String &candidate : candidate_keys(key)) {
        if(!tag.itemListMap().contains(candidate))
            continue;
        const Item item = tag.itemListMap().value(candidate);
        if(item.type() != Item::Text) {
            if(!remove && candidate == canonical)
                return error_for(DeltaError::BinaryCollision, key);
            continue; // Binary and Locator items are always preserved.
        }
        textKeys.push_back(candidate);
    }

    for(const TagLib::String &textKey : textKeys)
        tag.removeItem(textKey);

    if(remove)
        return DeltaError{};

    // One replacement item carrying the exact list: ["","2024"] keeps its
    // positional empty value, and [""] stays a value rather than a removal.
    tag.setItem(canonical, Item(canonical, delta.values));
    return DeltaError{};
}

} // namespace taglib_wasm
