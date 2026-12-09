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

namespace taglib_wasm {

// Matches the TypeScript encoder's maxDepth so a valid snapshot always fits.
inline constexpr unsigned kMaxMsgpackDepth = 32;

/*! True when the reader has at least \a len bytes left in its input buffer. */
inline bool msgpack_has_remaining(mpack_reader_t* reader, size_t len) {
    return len <= mpack_reader_remaining(reader, nullptr);
}

/*! Mark the reader as malformed; callers already propagate the error. */
inline void msgpack_flag_malformed(mpack_reader_t* reader) {
    mpack_reader_flag_error(reader, mpack_error_data);
}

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
        if (!msgpack_has_remaining(reader, tag.v.l)) {
            msgpack_flag_malformed(reader);
            return false;
        }
        mpack_skip_bytes(reader, tag.v.l);
        mpack_done_str(reader);
        break;
    case mpack_type_bin:
        if (!msgpack_has_remaining(reader, tag.v.l)) {
            msgpack_flag_malformed(reader);
            return false;
        }
        mpack_skip_bytes(reader, tag.v.l);
        mpack_done_bin(reader);
        break;
#if MPACK_EXTENSIONS
    case mpack_type_ext:
        if (!msgpack_has_remaining(reader, tag.v.l)) {
            msgpack_flag_malformed(reader);
            return false;
        }
        mpack_skip_bytes(reader, tag.v.l);
        mpack_done_ext(reader);
        break;
#endif
    case mpack_type_array:
        if (tag.v.n > mpack_reader_remaining(reader, nullptr)) {
            msgpack_flag_malformed(reader);
            return false;
        }
        for (uint32_t i = 0; i < tag.v.n; i++) {
            if (!discard_value(reader, depth + 1)) return false;
        }
        mpack_done_array(reader);
        break;
    case mpack_type_map:
        // Every pair needs at least a key and a value byte.
        if (tag.v.n > mpack_reader_remaining(reader, nullptr) / 2) {
            msgpack_flag_malformed(reader);
            return false;
        }
        for (uint32_t i = 0; i < tag.v.n; i++) {
            if (!discard_value(reader, depth + 1)) return false;
            if (!discard_value(reader, depth + 1)) return false;
        }
        mpack_done_map(reader);
        break;
    default:
        break;
    }

    return mpack_reader_error(reader) == mpack_ok;
}

} // namespace taglib_wasm
