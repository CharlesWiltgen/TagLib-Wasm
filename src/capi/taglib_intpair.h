/**
 * @fileoverview Write-side int-pair merge shared by both backends.
 *
 * ID3v2 TRCK/TPOS and MP4 trkn/disk store a number and its total in ONE field.
 * TagLib's PropertyMap has no separate TRACKTOTAL/DISCTOTAL mapping for those
 * formats, so a caller supplying `track: 3, totalTracks: 12` would otherwise get
 * TRACKNUMBER "3" plus a non-standard TXXX:TRACKTOTAL frame or freeform
 * TRACKTOTAL atom that ordinary players and Apple Music do not read — the total
 * silently disappears from every consumer's view.
 *
 * This is the WRITE side only, and it is not the inverse of a read-side split —
 * there is deliberately no split, because the raw string is canonical and
 * splitting it made the two backends disagree (taglib-asg). Narrowing a pair
 * into number + total is the typed surface's job (src/utils/tag-mapping.ts).
 *
 * Both the WASI shim and the Embind binding must call this before their
 * `File::setProperties`: the merge lived only in the WASI shim, so Emscripten
 * produced a different on-disk file from the same typed input.
 */
#pragma once

#include <tfile.h>
#include <tpropertymap.h>
#include <tstringlist.h>
#include <mpegfile.h>
#include <mp4file.h>

namespace taglib_wasm {

/** Formats whose track/disc number and total share one on-disk field. */
static inline bool uses_intpair_format(TagLib::File* file) {
    return dynamic_cast<TagLib::MP4::File*>(file) ||
           dynamic_cast<TagLib::MPEG::File*>(file);
}

/*!
 * Normalize a separate TRACKTOTAL/DISCTOTAL into the number field, ONCE.
 *
 * The pair is ONE stored value, so the caller's intent for the numerator
 * decides what happens; nothing is synthesized before that intent is known:
 *
 *  - An empty numerator list (`[]`) is an EXPLICIT CLEAR. It clears the
 *    pending total too, and the empty entry stays in the map so the apply pass
 *    removes the field. A lone `[""]` is a literal value, NOT a clear.
 *  - A total with no numerator key at all must not synthesize one: "0/total"
 *    invents track zero, and leaving the total in place would let TagLib
 *    materialize it as a separate TXXX/freeform property nobody reads. The
 *    total is dropped; callers that can read the file pair a total-only write
 *    with the stored number BEFORE this runs (`carry_written_pair_numbers`,
 *    the read-modify-write total pairing in tag-mapping-write.ts).
 *  - A numerator that already contains "/" is the caller's own pair and is
 *    authoritative: a separate total is redundant and dropped, never appended
 *    again.
 *  - Otherwise a non-empty total folds into the numerator exactly once
 *    ("5" + "12" -> "5/12") and the total key is consumed.
 *
 * Every non-empty total is consumed by one of the branches above, so running
 * this on its own output is a no-op and a second pass over one handle cannot
 * append a second denominator.
 */
static inline void merge_intpair_properties(TagLib::PropertyMap& propMap) {
    auto normalizePair = [&propMap](const char* numberKey, const char* totalKey) {
        auto totalIt = propMap.find(totalKey);
        if (totalIt == propMap.end() || totalIt->second.isEmpty()) return;

        auto numIt = propMap.find(numberKey);
        if (numIt == propMap.end()) {
            // Total-only: no numerator exists to pair with. Never fabricate
            // "0/total" and never leak the total into a separate property.
            propMap.erase(totalKey);
            return;
        }
        if (numIt->second.isEmpty()) {
            // Explicit numerator clear: the pair goes with it.
            propMap.erase(totalKey);
            return;
        }
        const TagLib::String number = numIt->second.front();
        if (number.find("/") != -1) {
            // The caller supplied the pair themselves and it is authoritative,
            // so a separate total is redundant rather than additional.
            propMap.erase(totalKey);
            return;
        }
        const TagLib::String total = totalIt->second.front();
        propMap[numberKey] = TagLib::StringList(number + "/" + total);
        propMap.erase(totalKey);
    };
    normalizePair("TRACKNUMBER", "TRACKTOTAL");
    normalizePair("DISCNUMBER", "DISCTOTAL");
}

} // namespace taglib_wasm
