/**
 * @fileoverview Bounded MessagePack reads for caller-controlled snapshots.
 *
 * mpack's `mpack_discard` recurses once per container level with no limit, and
 * its `mpack_expect_str/bin` return a declared length before checking that the
 * payload exists. Both are dangerous on the WASI boundary, where the snapshot
 * is caller-controlled and a Wasm stack overflow/trap cannot be caught. These
 * helpers reject over-deep values and verify declared payload lengths against
 * the bytes actually left in the reader.
 */
#pragma once

#include <cstddef>
#include <cstdint>

#include <mpack/mpack.h>

#include "taglib_core.h"

namespace taglib_wasm {

// Matches the TypeScript encoder's maxDepth so a valid snapshot always fits.
inline constexpr unsigned kMaxMsgpackDepth = 32;

/*! The code of a writer that ended with \a error. */
inline tl_error_code msgpack_writer_code(mpack_error_t error) {
    if (error == mpack_ok) return TL_SUCCESS;
    return error == mpack_error_memory ? TL_ERROR_OUT_OF_MEMORY : TL_ERROR_INTERNAL;
}

/*! True when the reader has at least \a len bytes left in its input buffer. */
inline bool msgpack_has_remaining(mpack_reader_t* reader, size_t len) {
    return len <= mpack_reader_remaining(reader, nullptr);
}

/*! Mark the reader as malformed; callers already propagate the error. */
inline void msgpack_flag_malformed(mpack_reader_t* reader) {
    mpack_reader_flag_error(reader, mpack_error_data);
}

/*! Skip a str/bin/ext payload after checking it exists. */
inline bool discard_blob(mpack_reader_t* reader, uint32_t len,
                         mpack_type_t type) {
    if (!msgpack_has_remaining(reader, len)) {
        msgpack_flag_malformed(reader);
        return false;
    }
    mpack_skip_bytes(reader, len);
    switch (type) {
    case mpack_type_str: mpack_done_str(reader); break;
    case mpack_type_bin: mpack_done_bin(reader); break;
#if MPACK_EXTENSIONS
    case mpack_type_ext: mpack_done_ext(reader); break;
#endif
    default: break;
    }
    return mpack_reader_error(reader) == mpack_ok;
}

inline bool discard_array(mpack_reader_t* reader, uint32_t count,
                          unsigned depth);
inline bool discard_map(mpack_reader_t* reader, uint32_t count, unsigned depth);

/*!
 * Discard one value, with a depth limit. Returns false after flagging a
 * malformed reader when the value is nested deeper than kMaxMsgpackDepth or
 * declares more bytes/elements than remain. Mirrors mpack_discard's cases.
 */
inline bool discard_value(mpack_reader_t* reader, unsigned depth = 0) {
    if (depth > kMaxMsgpackDepth) {
        msgpack_flag_malformed(reader);
        return false;
    }

    mpack_tag_t tag = mpack_read_tag(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;

    switch (tag.type) {
    case mpack_type_str:
    case mpack_type_bin:
#if MPACK_EXTENSIONS
    case mpack_type_ext:
#endif
        return discard_blob(reader, tag.v.l, tag.type);
    case mpack_type_array:
        return discard_array(reader, tag.v.n, depth);
    case mpack_type_map:
        return discard_map(reader, tag.v.n, depth);
    default:
        return true;
    }
}

inline bool discard_array(mpack_reader_t* reader, uint32_t count,
                          unsigned depth) {
    if (count > mpack_reader_remaining(reader, nullptr)) {
        msgpack_flag_malformed(reader);
        return false;
    }
    for (uint32_t i = 0; i < count; i++) {
        if (!discard_value(reader, depth + 1)) return false;
    }
    mpack_done_array(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

inline bool discard_map(mpack_reader_t* reader, uint32_t count,
                        unsigned depth) {
    // Every pair needs at least a key and a value byte.
    if (count > mpack_reader_remaining(reader, nullptr) / 2) {
        msgpack_flag_malformed(reader);
        return false;
    }
    for (uint32_t i = 0; i < count; i++) {
        if (!discard_value(reader, depth + 1)) return false;
        if (!discard_value(reader, depth + 1)) return false;
    }
    mpack_done_map(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

} // namespace taglib_wasm
