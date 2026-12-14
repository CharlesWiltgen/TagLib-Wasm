/**
 * @fileoverview Apply a live diff directly to a target file.
 *
 * The encoded diff wire stays an internal detail of the shared diff engine:
 * callers name the baseline, edited, and target files, and the differences
 * from baseline to edited are applied straight to the target.
 */
#pragma once

#include "taglib_live_diff.h"

#include <cstdint>
#include <cstdlib>
#include <span>

namespace taglib_wasm {
namespace live_diff {

/**
 * Diff `from` -> `to` and apply the result directly to `target`, without
 * exposing the encoded wire to a caller. `applied` reports whether any record
 * was applied; `commentTouched` and `touchedOwners` carry apply_diff's
 * side-effect signals back to the caller.
 */
inline tl_error_code transfer_diff(TagLib::File* from, TagLib::File* to,
                                   TagLib::File* target, bool* applied,
                                   bool* commentTouched,
                                   uint32_t* touchedOwners = nullptr) {
    if (from == nullptr || to == nullptr || target == nullptr ||
        applied == nullptr)
        return TL_ERROR_INVALID_INPUT;
    *applied = false;
    uint8_t* out = nullptr;
    size_t size = 0;
    const tl_error_code encoded = encode_diff(from, to, &out, &size);
    if (encoded != TL_SUCCESS) return encoded;
    const std::span<const uint8_t> data(out, size);
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data.data()),
                           data.size());
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    const bool changed = tag.type == mpack_type_array && tag.v.n > 0;
    mpack_reader_destroy(&reader);
    const tl_error_code rc =
        apply_diff(target, data, commentTouched, touchedOwners);
    std::free(out);
    if (rc != TL_SUCCESS) return rc;
    *applied = changed;
    return TL_SUCCESS;
}

} // namespace live_diff
} // namespace taglib_wasm
