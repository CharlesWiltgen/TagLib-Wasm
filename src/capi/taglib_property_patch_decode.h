/**
 * @fileoverview Decode a native property patch, and encode what it did, for both
 * bindings.
 *
 * A patch is MessagePack `{edits: {key: values, ...}, strict: boolean, check: boolean}`
 * (src/taglib/property-merge.ts NativePropertyPatch, encoded by
 * src/msgpack/encoder.ts), and its outcome `{changed: boolean, notStored: [key,
 * ...]}`. The WASI export tl_live_set_properties and the Embind
 * FileHandle::setProperties both take and give those bytes through
 * run_property_patch(), so the two backends accept and report the same.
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
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;

    for (uint32_t j = 0; j < arr_count; j++) {
        const uint32_t slen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;
        if (!taglib_wasm::msgpack_has_remaining(&reader, slen)) {
            taglib_wasm::msgpack_flag_malformed(&reader);
            return TL_ERROR_INTERNAL;
        }
        std::string text(slen, '\0');
        if (slen > 0) mpack_read_bytes(&reader, text.data(), slen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;
        TagLib::String value(text, TagLib::String::UTF8);
        if (!is_storable(value, text)) return TL_ERROR_INVALID_VALUE;
        list.append(value);
    }

    mpack_done_array(&reader);
    return (mpack_reader_error(&reader) == mpack_ok)
               ? TL_SUCCESS
               : TL_ERROR_INTERNAL;
}

/*! Read one msgpack string into \a out, losslessly. */
inline tl_error_code read_plain_string(mpack_reader_t& reader, std::string& out) {
    const uint32_t len = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;
    if (!taglib_wasm::msgpack_has_remaining(&reader, len)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_INTERNAL;
    }
    out.assign(len, '\0');
    if (len > 0) mpack_read_bytes(&reader, out.data(), len);
    mpack_done_str(&reader);
    return mpack_reader_error(&reader) == mpack_ok ? TL_SUCCESS
                                                   : TL_ERROR_INTERNAL;
}

/*! Read the `{values: [...], mp4Atom: "...", id3v2Comment: "..."}` form of a patch value. */
inline tl_error_code read_named_values(mpack_reader_t& reader,
                                       taglib_wasm::PropertyEdit& edit) {
    const uint32_t fields = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;
    bool sawValues = false;
    for (uint32_t i = 0; i < fields; i++) {
        std::string field;
        if (const tl_error_code rc = read_plain_string(reader, field);
            rc != TL_SUCCESS) {
            return rc;
        }
        tl_error_code rc = TL_ERROR_INTERNAL;
        if (field == "values") {
            rc = read_string_list(reader, edit.values);
            sawValues = true;
        } else if (field == "mp4Atom") {
            rc = read_plain_string(reader, edit.mp4Atom);
        } else if (field == "id3v2Comment") {
            rc = read_plain_string(reader, edit.id3v2Comment);
        }
        if (rc != TL_SUCCESS) return rc;
    }
    mpack_done_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;
    return sawValues ? TL_SUCCESS : TL_ERROR_INTERNAL;
}

/*!
 * Decode one entry of a PropertyMap patch: `{key: [string, ...]}`, or
 * `{key: {values: [string, ...], mp4Atom: string, id3v2Comment: string}}` when
 * the key names the exact place a new value takes; either name can be absent. Empty values remove the key.
 */
inline tl_error_code decode_property_map_entry(
    mpack_reader_t& reader, std::vector<taglib_wasm::PropertyEdit>& edits) {
    const uint32_t klen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;
    if (!taglib_wasm::msgpack_has_remaining(&reader, klen)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_INTERNAL;
    }
    std::string key(klen, '\0');
    if (klen > 0) mpack_read_bytes(&reader, key.data(), klen);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;
    if (!is_storable(TagLib::String(key, TagLib::String::UTF8), key)) {
        return TL_ERROR_INVALID_VALUE;
    }

    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;
    taglib_wasm::PropertyEdit edit;
    tl_error_code rc = TL_ERROR_INTERNAL;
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
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;
    for (uint32_t i = 0; i < count; i++) {
        if (const tl_error_code rc = decode_property_map_entry(reader, edits);
            rc != TL_SUCCESS) {
            return rc;
        }
        if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_INTERNAL;
    }
    mpack_done_map(&reader);
    return mpack_reader_error(&reader) == mpack_ok ? TL_SUCCESS
                                                   : TL_ERROR_INTERNAL;
}

/*!
 * Decode a property patch, `{edits: {key: values, ...}, strict: boolean, check:
 * boolean}` (src/taglib/property-merge.ts NativePropertyPatch). `edits` is required and
 * nothing else is accepted. This is the one decoder: both bindings pass it the
 * bytes src/msgpack/encoder.ts produces. Refused before the module has the
 * spellings table, without which an edit would leave other spellings behind.
 */
inline tl_error_code decode_property_patch(
    const uint8_t* data, size_t len,
    std::vector<taglib_wasm::PropertyEdit>& edits, bool& strict, bool& check) {
    if (data == nullptr || len == 0 || property_spellings().empty()) {
        return TL_ERROR_INTERNAL;
    }
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t count = mpack_expect_map(&reader);
    tl_error_code rc = mpack_reader_error(&reader) == mpack_ok
                           ? TL_SUCCESS
                           : TL_ERROR_INTERNAL;
    bool sawEdits = false;
    for (uint32_t i = 0; rc == TL_SUCCESS && i < count; i++) {
        std::string field;
        rc = read_plain_string(reader, field);
        if (rc != TL_SUCCESS) break;
        if (field == "edits" && !sawEdits) {
            sawEdits = true;
            rc = read_patch_edits(reader, edits);
        } else if (field == "strict") {
            strict = mpack_expect_bool(&reader);
            if (mpack_reader_error(&reader) != mpack_ok) rc = TL_ERROR_INTERNAL;
        } else if (field == "check") {
            check = mpack_expect_bool(&reader);
            if (mpack_reader_error(&reader) != mpack_ok) rc = TL_ERROR_INTERNAL;
        } else {
            rc = TL_ERROR_INTERNAL;
        }
    }
    if (rc == TL_SUCCESS && !sawEdits) rc = TL_ERROR_INTERNAL;
    if (rc == TL_SUCCESS) mpack_done_map(&reader);
    const mpack_error_t error = mpack_reader_destroy(&reader);
    if (rc != TL_SUCCESS) return rc;
    return error == mpack_ok ? TL_SUCCESS : TL_ERROR_INTERNAL;
}

/*! \a outcome as MessagePack, in a buffer the caller frees. */
inline tl_error_code encode_property_outcome(const PropertyOutcome& outcome,
                                             uint8_t** outBuf, size_t* outSize) {
    char* buffer = nullptr;
    size_t size = 0;
    mpack_writer_t writer;
    mpack_writer_init_growable(&writer, &buffer, &size);
    mpack_start_map(&writer, 2);
    mpack_write_cstr(&writer, "changed");
    mpack_write_bool(&writer, outcome.changed);
    mpack_write_cstr(&writer, "notStored");
    mpack_start_array(&writer, static_cast<uint32_t>(outcome.notStored.size()));
    for (const auto& key : outcome.notStored) {
        mpack_write_str(&writer, key.data(), static_cast<uint32_t>(key.size()));
    }
    mpack_finish_array(&writer);
    mpack_finish_map(&writer);
    if (mpack_writer_destroy(&writer) != mpack_ok) return TL_ERROR_INTERNAL;
    *outBuf = reinterpret_cast<uint8_t*>(buffer);
    *outSize = size;
    return TL_SUCCESS;
}

/*! Apply the patch in \a data to \a file; the outcome goes to \a outBuf. */
inline tl_error_code run_property_patch(TagLib::File* file, const uint8_t* data,
                                        size_t len, uint8_t** outBuf,
                                        size_t* outSize) {
    std::vector<PropertyEdit> edits;
    bool strict = false;
    bool check = false;
    if (const tl_error_code rc =
            decode_property_patch(data, len, edits, strict, check);
        rc != TL_SUCCESS) {
        return rc;
    }
    return encode_property_outcome(apply_property_patch(file, edits, strict, check),
                                   outBuf, outSize);
}

/*!
 * Take the module's spellings table, a list of each field's spellings,
 * canonical first (src/constants/properties.ts PROPERTY_SPELLINGS).
 */
inline tl_error_code set_property_spellings(const uint8_t* data, size_t len) {
    if (data == nullptr || len == 0) return TL_ERROR_INTERNAL;
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t count = mpack_expect_array(&reader);
    tl_error_code rc = mpack_reader_error(&reader) == mpack_ok
                           ? TL_SUCCESS
                           : TL_ERROR_INTERNAL;
    PropertySpellings table;
    for (uint32_t i = 0; rc == TL_SUCCESS && i < count; i++) {
        TagLib::StringList field;
        rc = read_string_list(reader, field);
        if (rc == TL_SUCCESS && field.size() < 2) rc = TL_ERROR_INTERNAL;
        table.push_back(field);
    }
    if (rc == TL_SUCCESS) mpack_done_array(&reader);
    const mpack_error_t error = mpack_reader_destroy(&reader);
    if (rc != TL_SUCCESS) return rc;
    if (error != mpack_ok) return TL_ERROR_INTERNAL;
    property_spellings() = std::move(table);
    return TL_SUCCESS;
}

}  // namespace property_patch_decode

using property_patch_decode::run_property_patch;
using property_patch_decode::set_property_spellings;

}  // namespace taglib_wasm
