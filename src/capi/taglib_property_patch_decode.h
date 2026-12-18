/**
 * @fileoverview Decode a native property patch, for both bindings.
 *
 * A patch is MessagePack `{edits: {key: values, ...}, spellings: {field:
 * [spelling, ...], ...}}` (src/taglib/property-merge.ts NativePropertyPatch,
 * encoded by src/msgpack/encoder.ts). The WASI export tl_live_set_properties
 * and the Embind FileHandle::setProperties both take those bytes and decode
 * them here, so the two backends accept exactly the same shapes.
 */
#pragma once

#include "core/taglib_core.h"
#include "core/taglib_msgpack_safe.h"
#include "taglib_property_patch.h"
#include "taglib_property_spellings.h"

#include <mpack/mpack.h>
#include <tstring.h>
#include <tstringlist.h>

#include <cstddef>
#include <cstdint>
#include <string>
#include <utility>
#include <vector>

namespace taglib_wasm {

namespace property_patch_decode {

/**
 * Whether a tag can store \a text, read by TagLib as \a converted, as given.
 * TagLib::String turns a malformed sequence into something else (an invalid
 * key into ""), so the round trip is the test, and TagLib decides what is
 * well-formed. An embedded NUL survives TagLib::String but ends or splits the
 * text in every tag. TypeScript rejects both before encoding
 * (assertStorableString); this holds the line for raw bytes.
 */
inline bool is_storable(const TagLib::String& converted, const std::string& text) {
    return text.find('\0') == std::string::npos && converted.to8Bit(true) == text;
}

/*! Read a msgpack string array into \a list, losslessly (no length cap). */
inline tl_error_code read_string_list(mpack_reader_t& reader,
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
        TagLib::String value(text, TagLib::String::UTF8);
        if (!is_storable(value, text)) return TL_ERROR_INVALID_INPUT;
        list.append(value);
    }

    mpack_done_array(&reader);
    return (mpack_reader_error(&reader) == mpack_ok)
               ? TL_SUCCESS
               : TL_ERROR_PARSE_FAILED;
}

/*! Read one msgpack string into \a out, losslessly. */
inline tl_error_code read_plain_string(mpack_reader_t& reader, std::string& out) {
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
inline tl_error_code read_named_values(mpack_reader_t& reader,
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
inline tl_error_code decode_property_map_entry(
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
    if (!is_storable(TagLib::String(key, TagLib::String::UTF8), key)) {
        return TL_ERROR_INVALID_INPUT;
    }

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
    // An empty key edits nothing; apply_property_patch skips it.
    edit.key = std::move(key);
    edits.push_back(std::move(edit));
    return TL_SUCCESS;
}

/*! Read the `edits` map: one entry per edited key. */
inline tl_error_code read_patch_edits(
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
inline tl_error_code read_patch_spellings(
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
 * Both fields are required and nothing else is accepted. This is the one
 * decoder: both bindings pass it the bytes src/msgpack/encoder.ts produces.
 */
inline tl_error_code decode_property_patch(
    const uint8_t* data, size_t len,
    std::vector<taglib_wasm::PropertyEdit>& edits,
    taglib_wasm::PropertySpellings& spellings) {
    mpack_reader_t reader;
    if (data == nullptr || len == 0) return TL_ERROR_INVALID_INPUT;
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

}  // namespace property_patch_decode

using property_patch_decode::decode_property_patch;

}  // namespace taglib_wasm
