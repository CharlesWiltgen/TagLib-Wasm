/**
 * @fileoverview WASI C++ shim - live write map decoding and application.
 *
 * Decodes the MessagePack argument map of one live-handle write operation.
 * Property fields patch the live File::properties() map and then go through
 * TagLib::File::setProperties(); the structured channels use their per-format
 * helpers. Full handles save their live object directly through taglib_live.cpp.
 */

#include "taglib_shim_common.h"
#include "taglib_live_bridge.h"
#include "taglib_pictures.h"
#include "taglib_ratings.h"
#include "taglib_chapters.h"
#include "taglib_synchronized.h"
#include "taglib_bwf.h"
#include "taglib_id3v2_frames.h"
#include "taglib_mp4_items.h"
#include "taglib_property_patch.h"
#include "core/taglib_msgpack_safe.h"
#include "core/taglib_core.h"

#include <tfile.h>
#include <mp4file.h>
#include <tpropertymap.h>
#include <tbytevector.h>

#include <mpack/mpack.h>

#include <array>
#include <cstdlib>
#include <iterator>
#include <numeric>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

// MUST stay sorted (byte-wise strcmp) — this array is binary-searched.
// Audio/derived keys and structured operation arguments ride the same wire as
// tags but are never properties. Only the actual internal channels are listed:
// a legitimate native property key (including one starting with `_`) must
// reach TagLib's PropertyMap.
static constexpr std::array<const char*, 32> SKIP_KEYS = {{
    "_addPicture", "_mp4AtomEdits", "_mp4ChapterStyle", "bextData",
    "bitrate", "bitrateMode", "bitsPerSample", "channels", "chapters",
    "codec", "codecId", "containerFormat", "duration", "eventTimingCodes",
    "formatVersion", "id3Tags", "id3v2Frames", "isEncrypted", "isLossless",
    "ixml", "length", "lengthMs", "lyrics", "mpegLayer", "mpegVersion",
    "outputGainDb", "pictures", "ratings", "sampleRate",
    "synchronizedLyrics", "track", "year",
}};

static bool should_skip(std::string_view key) {
    // Length-aware comparisons: a key with an embedded NUL must not match a
    // shorter internal channel name (or a full `----:mean:name` key).
    int left = 0;
    int right = static_cast<int>(std::size(SKIP_KEYS)) - 1;
    while (left <= right) {
        const int mid = std::midpoint(left, right);
        const std::string_view candidate(SKIP_KEYS[static_cast<size_t>(mid)]);
        if (key == candidate) return true;
        if (key < candidate) right = mid - 1;
        else left = mid + 1;
    }
    return false;
}

static const char* map_camel_to_prop(std::string_view key) {
    for (size_t i = 0; i < FIELD_MAP_SIZE; i++) {
        if (key == FIELD_MAP[i].camel) return FIELD_MAP[i].prop;
    }
    return nullptr;
}

/*! Read a msgpack string array into \a list, losslessly (no length cap). */
static tl_error_code read_string_list(mpack_reader_t& reader,
                                      TagLib::StringList& list) {
    const uint32_t arr_count = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    for (uint32_t j = 0; j < arr_count; j++) {
        const uint32_t slen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
        if (!taglib_wasm::msgpack_has_remaining(&reader, slen)) {
            taglib_wasm::msgpack_flag_malformed(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
        std::string text(slen, '\0');
        if (slen > 0) mpack_read_bytes(&reader, text.data(), slen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
        list.append(TagLib::String(text, TagLib::String::UTF8));
    }

    mpack_done_array(&reader);
    return (mpack_reader_error(&reader) == mpack_ok)
               ? TL_SUCCESS
               : TL_ERROR_PARSE_FAILED;
}

/*! Read a msgpack string scalar into \a value, losslessly. */
static tl_error_code read_string_scalar(mpack_reader_t& reader,
                                        TagLib::String& value,
                                        bool& has_value) {
    const uint32_t vlen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (!taglib_wasm::msgpack_has_remaining(&reader, vlen)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    std::string text(vlen, '\0');
    if (vlen > 0) mpack_read_bytes(&reader, text.data(), vlen);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (vlen > 0) {
        value = TagLib::String(text, TagLib::String::UTF8);
        has_value = true;
    }
    return TL_SUCCESS;
}

/*! Read a string/number/bool scalar; \a has_value false means "do not write". */
static tl_error_code read_scalar_value(mpack_reader_t& reader, mpack_tag_t tag,
                                       TagLib::String& value, bool& has_value) {
    has_value = false;
    if (tag.type == mpack_type_str) {
        return read_string_scalar(reader, value, has_value);
    }
    if (tag.type == mpack_type_uint) {
        const uint64_t num = mpack_expect_u64(&reader);
        if (num > 0 && num <= INT32_MAX) {
            value = TagLib::String::number(static_cast<int>(num));
            has_value = true;
        }
    } else if (tag.type == mpack_type_int) {
        const int64_t num = mpack_expect_i64(&reader);
        if (num != 0 && num >= INT32_MIN && num <= INT32_MAX) {
            value = TagLib::String::number(static_cast<int>(num));
            has_value = true;
        }
    } else if (tag.type == mpack_type_bool) {
        value = TagLib::String(mpack_expect_bool(&reader) ? "1" : "0");
        has_value = true;
    }
    return (mpack_reader_error(&reader) == mpack_ok)
               ? TL_SUCCESS
               : TL_ERROR_PARSE_FAILED;
}

/*! Decode one top-level `{key: value}` entry into a property patch edit. */
static tl_error_code decode_property_entry(
    mpack_reader_t& reader, std::vector<taglib_wasm::PropertyEdit>& edits) {
    const uint32_t klen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (!taglib_wasm::msgpack_has_remaining(&reader, klen)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    std::string key(klen, '\0');
    if (klen > 0) mpack_read_bytes(&reader, key.data(), klen);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (key.find('\0') != std::string::npos) return TL_ERROR_INVALID_INPUT;

    if (key.empty() || should_skip(key)) {
        taglib_wasm::discard_value(&reader);
        return TL_SUCCESS;
    }

    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    auto add_edit = [&](TagLib::StringList values) {
        taglib_wasm::PropertyEdit edit;
        const char* mapped = map_camel_to_prop(key);
        edit.key = mapped != nullptr ? std::string(mapped) : key;
        edit.values = std::move(values);
        edits.push_back(std::move(edit));
    };

    if (tag.type == mpack_type_array) {
        TagLib::StringList list;
        if (const tl_error_code rc = read_string_list(reader, list);
            rc != TL_SUCCESS) {
            return rc;
        }
        // An empty list removes the key(s); it is a real patch operation, not
        // an omitted key.
        add_edit(std::move(list));
        return TL_SUCCESS;
    }

    if (tag.type != mpack_type_str && tag.type != mpack_type_uint &&
        tag.type != mpack_type_int && tag.type != mpack_type_bool) {
        taglib_wasm::discard_value(&reader);
        return TL_SUCCESS;
    }

    TagLib::String value;
    bool has_value = false;
    if (const tl_error_code rc =
            read_scalar_value(reader, tag, value, has_value);
        rc != TL_SUCCESS) {
        return rc;
    }
    if (!has_value) return TL_SUCCESS;
    add_edit(TagLib::StringList(value));
    return TL_SUCCESS;
}

static tl_error_code decode_msgpack_to_edits(
    const uint8_t* data, size_t len,
    std::vector<taglib_wasm::PropertyEdit>& edits) {
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);

    const uint32_t count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    for (uint32_t i = 0; i < count; i++) {
        if (const tl_error_code rc = decode_property_entry(reader, edits);
            rc != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return rc;
        }
        if (mpack_reader_error(&reader) != mpack_ok) break;
    }

    mpack_done_map(&reader);
    mpack_error_t error = mpack_reader_destroy(&reader);
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}

/*!
 * Decode one entry of a plain PropertyMap patch: `{key: [string, ...]}` only.
 * This transport has no channel filtering, camelCase remapping, or structured
 * operation interpretation; empty arrays remove the key.
 */
static tl_error_code decode_property_map_entry(
    mpack_reader_t& reader, std::vector<taglib_wasm::PropertyEdit>& edits) {
    const uint32_t klen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (!taglib_wasm::msgpack_has_remaining(&reader, klen)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    std::string key(klen, '\0');
    if (klen > 0) mpack_read_bytes(&reader, key.data(), klen);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (key.find('\0') != std::string::npos) return TL_ERROR_INVALID_INPUT;
    if (key.empty()) {
        taglib_wasm::discard_value(&reader);
        return TL_SUCCESS;
    }

    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_array) return TL_ERROR_INVALID_INPUT;

    TagLib::StringList list;
    if (const tl_error_code rc = read_string_list(reader, list);
        rc != TL_SUCCESS) {
        return rc;
    }
    taglib_wasm::PropertyEdit edit;
    edit.key = std::move(key);
    edit.values = std::move(list);
    edits.push_back(std::move(edit));
    return TL_SUCCESS;
}

static tl_error_code decode_property_map_to_edits(
    const uint8_t* data, size_t len,
    std::vector<taglib_wasm::PropertyEdit>& edits) {
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    for (uint32_t i = 0; i < count; i++) {
        if (const tl_error_code rc = decode_property_map_entry(reader, edits);
            rc != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return rc;
        }
        if (mpack_reader_error(&reader) != mpack_ok) break;
    }
    mpack_done_map(&reader);
    mpack_error_t error = mpack_reader_destroy(&reader);
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}

/*! Read the `key` field of an edit. */
static tl_error_code read_edit_key(mpack_reader_t& reader, std::string& key) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_str) return TL_ERROR_INVALID_INPUT;
    const uint32_t key_len = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (key_len == 0) return TL_ERROR_INVALID_INPUT;
    if (!taglib_wasm::msgpack_has_remaining(&reader, key_len)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    key.assign(key_len, '\0');
    mpack_read_bytes(&reader, key.data(), key_len);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read the `type` field of an edit. */
static tl_error_code read_edit_type(mpack_reader_t& reader, int& type) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_int && tag.type != mpack_type_uint) {
        return TL_ERROR_INVALID_INPUT;
    }
    type = tag.type == mpack_type_uint
               ? static_cast<int>(mpack_expect_u32(&reader))
               : static_cast<int>(mpack_expect_i32(&reader));
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (type < 0 || type > 255) return TL_ERROR_INVALID_INPUT;
    return TL_SUCCESS;
}

/*! Read one binary value of an edit. */
static tl_error_code read_edit_value(mpack_reader_t& reader,
                                     TagLib::ByteVector& value) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_bin) return TL_ERROR_INVALID_INPUT;
    const uint32_t len = mpack_expect_bin(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (len > taglib_wasm::kMp4ItemValueLimit) return TL_ERROR_INVALID_INPUT;
    if (!taglib_wasm::msgpack_has_remaining(&reader, len)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    value = TagLib::ByteVector(len, 0);
    if (len > 0) mpack_read_bytes(&reader, value.data(), len);
    mpack_done_bin(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read the `values` array of an edit. */
static tl_error_code read_edit_values(
    mpack_reader_t& reader, std::vector<TagLib::ByteVector>& values) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_array) return TL_ERROR_INVALID_INPUT;
    const uint32_t count = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    for (uint32_t j = 0; j < count; j++) {
        TagLib::ByteVector value;
        const tl_error_code rc = read_edit_value(reader, value);
        if (rc != TL_SUCCESS) return rc;
        values.push_back(value);
    }
    mpack_done_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read one `[key, type, values]` edit. */
static tl_error_code read_mp4_atom_edit(mpack_reader_t& reader,
                                        taglib_wasm::MP4AtomEdit& edit) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_array) return TL_ERROR_INVALID_INPUT;
    if (mpack_expect_array(&reader) != 3) return TL_ERROR_INVALID_INPUT;
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    if (const tl_error_code rc = read_edit_key(reader, edit.key);
        rc != TL_SUCCESS) {
        return rc;
    }
    if (const tl_error_code rc = read_edit_type(reader, edit.type);
        rc != TL_SUCCESS) {
        return rc;
    }
    if (const tl_error_code rc = read_edit_values(reader, edit.values);
        rc != TL_SUCCESS) {
        return rc;
    }
    mpack_done_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read one map key of the `_mp4AtomEdits` payload. */
static tl_error_code read_log_key(mpack_reader_t& reader, std::string& key) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_str) return TL_ERROR_PARSE_FAILED;
    const uint32_t klen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (!taglib_wasm::msgpack_has_remaining(&reader, klen)) {
        return TL_ERROR_PARSE_FAILED;
    }
    key.assign(klen, '\0');
    mpack_read_bytes(&reader, key.data(), klen);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read the `_mp4AtomEdits` array into `edits`. */
static tl_error_code read_edit_list(
    mpack_reader_t& reader, std::vector<taglib_wasm::MP4AtomEdit>& edits) {
    const mpack_tag_t value_tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (value_tag.type != mpack_type_array) return TL_ERROR_INVALID_INPUT;
    const uint32_t count = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    for (uint32_t j = 0; j < count; j++) {
        taglib_wasm::MP4AtomEdit edit;
        const tl_error_code rc = read_mp4_atom_edit(reader, edit);
        if (rc != TL_SUCCESS) return rc;
        edits.push_back(std::move(edit));
    }
    mpack_done_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*!
 * Exact MP4 atom edits (`_mp4AtomEdits`): one `[key, type, values]` entry per
 * atom operation, applied in order.
 */
static tl_error_code read_mp4_atom_edits(
    const uint8_t* data, size_t len,
    std::vector<taglib_wasm::MP4AtomEdit>& edits) {
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    for (uint32_t i = 0; i < map_count; i++) {
        std::string key;
        if (const tl_error_code rc = read_log_key(reader, key);
            rc != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return rc;
        }
        if (key != "_mp4AtomEdits") {
            taglib_wasm::discard_value(&reader);
            if (mpack_reader_error(&reader) != mpack_ok) {
                mpack_reader_destroy(&reader);
                return TL_ERROR_PARSE_FAILED;
            }
            continue;
        }
        if (const tl_error_code rc = read_edit_list(reader, edits);
            rc != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return rc;
        }
        mpack_reader_destroy(&reader);
        return TL_SUCCESS;
    }
    mpack_reader_destroy(&reader);
    return TL_SUCCESS;
}

namespace taglib_wasm {

tl_error_code apply_live_property_map(
    TagLib::File* file, std::span<const uint8_t> data) {
    if (file == nullptr) return TL_ERROR_INVALID_INPUT;
    std::vector<taglib_wasm::PropertyEdit> edits;
    if (const tl_error_code rc =
            decode_property_map_to_edits(data.data(), data.size(), edits);
        rc != TL_SUCCESS) {
        return rc;
    }
    taglib_wasm::apply_property_patch(file, edits);
    return TL_SUCCESS;
}

tl_error_code apply_live_write_map(
    TagLib::File* file, std::span<const uint8_t> data) {
    if (file == nullptr) return TL_ERROR_INVALID_INPUT;
    if (data.empty()) return TL_SUCCESS;

    std::vector<taglib_wasm::PropertyEdit> propertyEdits;
    if (const tl_error_code rc =
            decode_msgpack_to_edits(data.data(), data.size(), propertyEdits);
        rc != TL_SUCCESS) {
        return rc;
    }
    std::vector<taglib_wasm::MP4AtomEdit> atomEdits;
    if (const tl_error_code rc =
            read_mp4_atom_edits(data.data(), data.size(), atomEdits);
        rc != TL_SUCCESS) {
        return rc;
    }

    taglib_wasm::apply_property_patch(file, propertyEdits);

    tl_error_code rc = apply_pictures_from_msgpack(file, data);
    if (rc == TL_SUCCESS) {
        rc = apply_ratings_from_msgpack(file, data);
    }
    if (rc == TL_SUCCESS) {
        rc = apply_chapters_from_msgpack(file, data);
    }
    if (rc == TL_SUCCESS) {
        rc = apply_synchronized_from_msgpack(file, data);
    }
    if (rc == TL_SUCCESS) rc = apply_bwf_from_msgpack(file, data);
    if (rc != TL_SUCCESS) return rc;

    rc = apply_id3v2_frames_from_msgpack(file, data.data(), data.size());
    if (rc != TL_SUCCESS) return rc;

    if (atomEdits.empty()) return TL_SUCCESS;
    const bool replayed = taglib_wasm::replay_mp4_atom_edits(file, atomEdits);
    return replayed ? TL_SUCCESS : TL_ERROR_INVALID_INPUT;
}

} // namespace taglib_wasm
