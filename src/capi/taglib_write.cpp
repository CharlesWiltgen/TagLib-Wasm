/**
 * @fileoverview WASI C++ shim - live structured write dispatch and property patch.
 *
 * The MessagePack argument map of a structured live-handle write carries only
 * dedicated channel arguments (pictures, ratings, chapters, synchronized
 * frames, BWF, raw ID3v2 frames, exact MP4 atom edits). Properties have ONE
 * write path: a plain PropertyMap patch applied through
 * taglib_wasm::apply_live_property_map().
 */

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

#include <cstdlib>
#include <iterator>
#include <span>
#include <string>
#include <utility>
#include <vector>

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

/*! Read one msgpack string into \a out, losslessly. */
static tl_error_code read_plain_string(mpack_reader_t& reader, std::string& out) {
    const uint32_t len = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (!taglib_wasm::msgpack_has_remaining(&reader, len)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    out.assign(len, '\0');
    if (len > 0) mpack_read_bytes(&reader, out.data(), len);
    mpack_done_str(&reader);
    return mpack_reader_error(&reader) == mpack_ok ? TL_SUCCESS
                                                   : TL_ERROR_PARSE_FAILED;
}

/*! Read the `{values: [...], mp4Atom: "..."}` form of a patch value. */
static tl_error_code read_named_values(mpack_reader_t& reader,
                                       taglib_wasm::PropertyEdit& edit) {
    const uint32_t fields = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    bool sawValues = false;
    for (uint32_t i = 0; i < fields; i++) {
        std::string field;
        if (const tl_error_code rc = read_plain_string(reader, field);
            rc != TL_SUCCESS) {
            return rc;
        }
        tl_error_code rc = TL_ERROR_INVALID_INPUT;
        if (field == "values") {
            rc = read_string_list(reader, edit.values);
            sawValues = true;
        } else if (field == "mp4Atom") {
            rc = read_plain_string(reader, edit.mp4Atom);
        }
        if (rc != TL_SUCCESS) return rc;
    }
    mpack_done_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return sawValues ? TL_SUCCESS : TL_ERROR_INVALID_INPUT;
}

/*!
 * Decode one entry of a PropertyMap patch: `{key: [string, ...]}`, or
 * `{key: {values: [string, ...], mp4Atom: string}}` when the key names the
 * exact MP4 atom a new value takes. Empty values remove the key.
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

    // An empty key edits nothing, but its value is still checked, so a
    // malformed patch is rejected whole on both bindings.
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    taglib_wasm::PropertyEdit edit;
    tl_error_code rc = TL_ERROR_INVALID_INPUT;
    if (tag.type == mpack_type_array) {
        rc = read_string_list(reader, edit.values);
    } else if (tag.type == mpack_type_map) {
        rc = read_named_values(reader, edit);
    }
    if (rc != TL_SUCCESS) return rc;
    if (key.empty()) return TL_SUCCESS;
    edit.key = std::move(key);
    edits.push_back(std::move(edit));
    return TL_SUCCESS;
}

/*! Read the `edits` map: one entry per edited key. */
static tl_error_code read_patch_edits(
    mpack_reader_t& reader, std::vector<taglib_wasm::PropertyEdit>& edits) {
    const uint32_t count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    for (uint32_t i = 0; i < count; i++) {
        if (const tl_error_code rc = decode_property_map_entry(reader, edits);
            rc != TL_SUCCESS) {
            return rc;
        }
        if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    }
    mpack_done_map(&reader);
    return mpack_reader_error(&reader) == mpack_ok ? TL_SUCCESS
                                                   : TL_ERROR_PARSE_FAILED;
}

/*! Read the `spellings` map: field identity to its spellings. */
static tl_error_code read_patch_spellings(
    mpack_reader_t& reader, taglib_wasm::PropertySpellings& spellings) {
    const uint32_t count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    for (uint32_t i = 0; i < count; i++) {
        std::string identity;
        if (const tl_error_code rc = read_plain_string(reader, identity);
            rc != TL_SUCCESS) {
            return rc;
        }
        TagLib::StringList field;
        if (const tl_error_code rc = read_string_list(reader, field);
            rc != TL_SUCCESS) {
            return rc;
        }
        spellings.push_back(std::move(field));
    }
    mpack_done_map(&reader);
    return mpack_reader_error(&reader) == mpack_ok ? TL_SUCCESS
                                                   : TL_ERROR_PARSE_FAILED;
}

/*!
 * Decode a property patch, `{edits: {key: values, ...}, spellings: {field:
 * [spelling, ...], ...}}` (src/taglib/property-merge.ts NativePropertyPatch).
 * Both fields are required and nothing else is accepted; the Embind binding
 * (build/taglib_embind.cpp FileHandle::setProperties) applies the same rule.
 */
static tl_error_code decode_property_patch(
    const uint8_t* data, size_t len,
    std::vector<taglib_wasm::PropertyEdit>& edits,
    taglib_wasm::PropertySpellings& spellings) {
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t count = mpack_expect_map(&reader);
    tl_error_code rc = mpack_reader_error(&reader) == mpack_ok
                           ? TL_SUCCESS
                           : TL_ERROR_PARSE_FAILED;
    bool sawEdits = false;
    bool sawSpellings = false;
    for (uint32_t i = 0; rc == TL_SUCCESS && i < count; i++) {
        std::string field;
        rc = read_plain_string(reader, field);
        if (rc != TL_SUCCESS) break;
        if (field == "edits" && !sawEdits) {
            rc = read_patch_edits(reader, edits);
            sawEdits = true;
        } else if (field == "spellings" && !sawSpellings) {
            rc = read_patch_spellings(reader, spellings);
            sawSpellings = true;
        } else {
            rc = TL_ERROR_INVALID_INPUT;
        }
    }
    if (rc == TL_SUCCESS && !(sawEdits && sawSpellings)) rc = TL_ERROR_INVALID_INPUT;
    if (rc == TL_SUCCESS) mpack_done_map(&reader);
    const mpack_error_t error = mpack_reader_destroy(&reader);
    if (rc != TL_SUCCESS) return rc;
    return error == mpack_ok ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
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
    taglib_wasm::PropertySpellings spellings;
    if (const tl_error_code rc = decode_property_patch(
            data.data(), data.size(), edits, spellings);
        rc != TL_SUCCESS) {
        return rc;
    }
    taglib_wasm::apply_property_patch(file, edits, spellings);
    return TL_SUCCESS;
}

tl_error_code apply_live_write_map(
    TagLib::File* file, std::span<const uint8_t> data) {
    if (file == nullptr) return TL_ERROR_INVALID_INPUT;
    if (data.empty()) return TL_SUCCESS;

    std::vector<taglib_wasm::MP4AtomEdit> atomEdits;
    if (const tl_error_code rc =
            read_mp4_atom_edits(data.data(), data.size(), atomEdits);
        rc != TL_SUCCESS) {
        return rc;
    }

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
