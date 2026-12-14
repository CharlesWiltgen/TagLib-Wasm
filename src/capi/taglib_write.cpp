/**
 * @fileoverview WASI C++ shim - live write map decoding and application.
 *
 * Decodes the MessagePack argument map of one live-handle write operation and
 * applies it through the format-specific appliers. The old full-file snapshot
 * writer (`taglib_write_shim` / `tl_write_tags`) is gone: full handles save
 * their live object directly through taglib_live.cpp.
 */

#include "taglib_shim_common.h"
#include "taglib_live_bridge.h"
#include "taglib_live_property_delta.h"
#include "taglib_pictures.h"
#include "taglib_ratings.h"
#include "taglib_chapters.h"
#include "taglib_synchronized.h"
#include "taglib_bwf.h"
#include "taglib_id3_strip.h"
#include "taglib_id3v2_frames.h"
#include "taglib_mp4_atoms.h"
#include "taglib_mp4_properties.h"
#include "taglib_mp4_items.h"
#include "taglib_intpair.h"
#include "core/taglib_msgpack_safe.h"
#include "core/taglib_core.h"

#include <tfile.h>
#include <mp4file.h>
#include <tpropertymap.h>
#include <tbytevector.h>

#include <mpack/mpack.h>

#include <array>
#include <cstdlib>
#include <cstring>
#include <iterator>
#include <numeric>
#include <set>
#include <span>
#include <string>
#include <vector>

// MUST stay sorted (byte-wise strcmp) — this array is binary-searched.
// Audio/derived keys ride the same wire as tags (the WASI read merges them
// into the snapshot) but are never properties: writing them through the
// PropertyMap would materialize junk frames (e.g. TXXX:bitrateMode).
static constexpr std::array<const char*, 29> SKIP_KEYS = {{
    "bextData", "bitrate", "bitrateMode", "bitsPerSample", "channels",
    "chapters", "codec", "codecId", "containerFormat", "duration",
    "eventTimingCodes", "formatVersion",
    "id3Tags", "id3v2Frames", "isEncrypted", "isLossless", "ixml", "length",
    // "lyrics" stays skipped: the batch encoder ships the raw structured
    // key and this list keeps it off the PropertyMap (taglib-0mx removed
    // the dead complexProperties path, not this guard).
    "lengthMs", "lyrics", "mpegLayer", "mpegVersion", "outputGainDb",
    "pictures", "ratings", "sampleRate", "synchronizedLyrics", "track", "year",
}};

static bool should_skip(const char* key) {
    // A full `----:mean:name` key is the foreign-atom read channel
    // (taglib-5ibr). The atom already lives in the file's own bytes; pushing
    // the key through the PropertyMap would re-file it in Apple's namespace
    // under a mangled name. Never a property, whatever its case.
    if (strncmp(key, "----:", 5) == 0) return true;
    // Write-time directives ride `_`-prefixed pseudo-keys (_mp4ChapterStyle,
    // _stripId3, _mp4ItemNames, ...); never properties. Narrow to the
    // `_`+lowercase convention those keys use, so a legitimate user property
    // like an all-uppercase "_FOO" still round-trips (taglib-984r review).
    if (key[0] == '_' && key[1] >= 'a' && key[1] <= 'z') return true;
    int left = 0;
    int right = static_cast<int>(std::size(SKIP_KEYS)) - 1;
    while (left <= right) {
        const int mid = std::midpoint(left, right);
        const int cmp = strcmp(key, SKIP_KEYS[static_cast<size_t>(mid)]);
        if (cmp == 0) return true;
        if (cmp < 0) right = mid - 1;
        else left = mid + 1;
    }
    return false;
}

static const char* map_camel_to_prop(const char* key) {
    for (size_t i = 0; i < FIELD_MAP_SIZE; i++) {
        if (strcmp(key, FIELD_MAP[i].camel) == 0) return FIELD_MAP[i].prop;
    }
    return nullptr;
}

static const uint32_t MAX_STRING_VALUE_LEN = 1024 * 1024;  // 1 MB

/*! Read a msgpack string array into \a list, capped by the value limit. */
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

        if (slen < 4096) {
            std::array<char, 4096> sbuf{};
            mpack_read_bytes(&reader, sbuf.data(), slen);
            mpack_done_str(&reader);
            sbuf[slen] = '\0';
            list.append(TagLib::String(std::string(sbuf.data(), slen),
                                       TagLib::String::UTF8));
        } else if (slen <= MAX_STRING_VALUE_LEN) {
            auto* heap = static_cast<char*>(malloc(slen + 1));
            if (!heap) return TL_ERROR_MEMORY_ALLOCATION;
            mpack_read_bytes(&reader, heap, slen);
            mpack_done_str(&reader);
            heap[slen] = '\0';
            list.append(TagLib::String(std::string(heap, slen),
                                       TagLib::String::UTF8));
            free(heap);
        } else {
            return TL_ERROR_PARSE_FAILED;
        }
        if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    }

    mpack_done_array(&reader);
    return (mpack_reader_error(&reader) == mpack_ok)
               ? TL_SUCCESS
               : TL_ERROR_PARSE_FAILED;
}

/*! Read a msgpack string scalar into \a value. */
static tl_error_code read_string_scalar(mpack_reader_t& reader,
                                        TagLib::String& value,
                                        bool& has_value) {
    const uint32_t vlen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (!taglib_wasm::msgpack_has_remaining(&reader, vlen)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    if (vlen < 4096) {
        std::array<char, 4096> vbuf{};
        mpack_read_bytes(&reader, vbuf.data(), vlen);
        mpack_done_str(&reader);
        vbuf[vlen] = '\0';
        if (vlen > 0) {
            value = TagLib::String(std::string(vbuf.data(), vlen),
                                   TagLib::String::UTF8);
            has_value = true;
        }
    } else if (vlen <= MAX_STRING_VALUE_LEN) {
        auto* heap = static_cast<char*>(malloc(vlen + 1));
        if (!heap) return TL_ERROR_MEMORY_ALLOCATION;
        mpack_read_bytes(&reader, heap, vlen);
        mpack_done_str(&reader);
        heap[vlen] = '\0';
        value = TagLib::String(std::string(heap, vlen), TagLib::String::UTF8);
        has_value = true;
        free(heap);
    } else {
        return TL_ERROR_PARSE_FAILED;
    }

    return (mpack_reader_error(&reader) == mpack_ok)
               ? TL_SUCCESS
               : TL_ERROR_PARSE_FAILED;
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

/*! Decode one top-level `{key: value}` entry into the PropertyMap. */
static tl_error_code decode_property_entry(mpack_reader_t& reader,
                                           TagLib::PropertyMap& propMap) {
    const uint32_t klen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    std::array<char, 256> key{};
    if (klen >= key.size()) return TL_ERROR_PARSE_FAILED;
    mpack_read_bytes(&reader, key.data(), klen);
    mpack_done_str(&reader);
    key[klen] = '\0';
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    if (should_skip(key.data())) {
        taglib_wasm::discard_value(&reader);
        return TL_SUCCESS;
    }

    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    if (tag.type == mpack_type_array) {
        TagLib::StringList list;
        if (const tl_error_code rc = read_string_list(reader, list);
            rc != TL_SUCCESS) {
            return rc;
        }
        // An EMPTY list is the delta protocol's explicit clear (taglib-6ubi.22)
        // and is stored: the C++ side applies only the fields it is handed, so
        // a written field with no values must reach it to remove the atom.
        const char* mapped = map_camel_to_prop(key.data());
        if (mapped) {
            propMap[mapped] = list;
        } else {
            // Any non-skipped key reaches the PropertyMap verbatim.
            // Channel/pseudo keys are filtered by should_skip, so
            // raw lowercase wire names (ASF attributes like
            // "replaygain_track_gain", Xiph fields) survive the
            // round-trip — the old uppercase gate dropped them,
            // which made a no-op save DELETE the attribute
            // (taglib-984r review).
            propMap[key.data()] = list;
        }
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

    if (const char* mapped = map_camel_to_prop(key.data()); mapped) {
        propMap[mapped] = TagLib::StringList(value);
    } else {
        // Same verbatim rule as the array branch: should_skip filters
        // channel/pseudo keys, everything else is a real wire name.
        propMap[key.data()] = TagLib::StringList(value);
    }
    return TL_SUCCESS;
}

static tl_error_code decode_msgpack_to_propmap(
    const uint8_t* data, size_t len, TagLib::PropertyMap& propMap)
{
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);

    const uint32_t count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    for (uint32_t i = 0; i < count; i++) {
        if (const tl_error_code rc = decode_property_entry(reader, propMap);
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

/*! Read one top-level entry; \a matched reports the wanted key was consumed. */
static bool read_mp4_key_list_entry(mpack_reader_t& reader, const char* want,
                                    std::vector<std::string>& names,
                                    bool& matched) {
    const uint32_t klen = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return false;

    std::array<char, 64> key{};
    if (klen >= key.size()) {
        // A key too long to be ours: SKIP it and keep scanning. Breaking out
        // here abandoned the rest of the map, so one long user property key
        // encoded before "_mp4ItemNames" silently reverted the atom-casing
        // fix with no error (taglib-bnhl review).
        mpack_skip_bytes(&reader, klen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return false;
        taglib_wasm::discard_value(&reader);
        return true;
    }
    mpack_read_bytes(&reader, key.data(), klen);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return false;
    key[klen] = '\0';

    if (strcmp(key.data(), want) != 0) {
        taglib_wasm::discard_value(&reader);
        return true;
    }

    const uint32_t count = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return false;
    for (uint32_t j = 0; j < count; j++) {
        const uint32_t nlen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return false;
        if (nlen > 512) {
            mpack_skip_bytes(&reader, nlen);
            mpack_done_str(&reader);
            continue;
        }
        std::array<char, 513> nbuf{};
        mpack_read_bytes(&reader, nbuf.data(), nlen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return false;
        nbuf[nlen] = '\0';
        names.emplace_back(nbuf.data());
    }
    mpack_done_array(&reader);
    matched = true;
    return mpack_reader_error(&reader) == mpack_ok;
}

/*!
 * Exact MP4 atom names the JS layer is creating this save, sent under the
 * reserved "_mp4ItemNames" key (setMP4Item's argument, or the canonical atom
 * name from the PROPERTIES table for a typed property). A name that is not yet
 * on disk cannot be captured from the file, so the caller has to supply it —
 * see taglib_mp4_atoms.h (taglib-bnhl).
 */
static std::vector<std::string> read_mp4_key_list(const uint8_t* data, size_t len,
                                                  const char* want)
{
    std::vector<std::string> names;
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return names;
    }

    for (uint32_t i = 0; i < map_count; i++) {
        bool matched = false;
        if (!read_mp4_key_list_entry(reader, want, names, matched) || matched)
            break;
    }

    mpack_reader_destroy(&reader);
    return names;
}

static std::vector<std::string> read_mp4_item_names(const uint8_t* data, size_t len)
{
    return read_mp4_key_list(data, len, "_mp4ItemNames");
}

/*! Foreign-mean atom deletions queued by removeMP4Item (taglib-65nm). */
static std::vector<std::string> read_mp4_item_removals(const uint8_t* data, size_t len)
{
    return read_mp4_key_list(data, len, "_mp4ItemRemovals");
}

/*! Read one `{atomName: stringValue}` map into \a values. */
static void read_mp4_item_entries(
    mpack_reader_t& reader, std::vector<taglib_wasm::MP4ItemValue>& values) {
    const uint32_t count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return;

    for (uint32_t j = 0; j < count; j++) {
        const uint32_t nlen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return;
        std::array<char, 64> name{};
        if (nlen >= name.size()) {
            mpack_skip_bytes(&reader, nlen);
            mpack_done_str(&reader);
            if (mpack_reader_error(&reader) != mpack_ok) return;
            taglib_wasm::discard_value(&reader);
            continue;
        }
        mpack_read_bytes(&reader, name.data(), nlen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return;
        name[nlen] = '\0';

        const uint32_t vlen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return;
        if (!taglib_wasm::msgpack_has_remaining(&reader, vlen)) {
            taglib_wasm::msgpack_flag_malformed(&reader);
            return;
        }
        std::string value;
        if (vlen < 4096) {
            std::array<char, 4096> buf{};
            mpack_read_bytes(&reader, buf.data(), vlen);
            mpack_done_str(&reader);
            buf[vlen] = '\0';
            value.assign(buf.data(), vlen);
        } else if (vlen <= MAX_STRING_VALUE_LEN) {
            // Same cap as the property decoder: a long raw item (lyrics,
            // for example) must not be dropped silently.
            auto* heap = static_cast<char*>(malloc(vlen + 1));
            if (!heap) return;
            mpack_read_bytes(&reader, heap, vlen);
            mpack_done_str(&reader);
            heap[vlen] = '\0';
            value.assign(heap, vlen);
            free(heap);
        } else {
            // The value is a string, fully consumed by skip+done_str; a
            // discard here would eat the NEXT entry's key and misalign the
            // whole map (taglib-5y0s review). Drop this entry only.
            mpack_skip_bytes(&reader, vlen);
            mpack_done_str(&reader);
            continue;
        }
        if (mpack_reader_error(&reader) != mpack_ok) return;
        values.emplace_back(name.data(), std::move(value), std::string());
    }
    mpack_done_map(&reader);
}

/*!
 * Exact-name raw MP4 item writes (`_mp4ItemValues`, taglib-5y0s): one entry
 * per atom name. The PropertyMap cannot express an unmapped 4CC — TagLib files
 * it as an Apple freeform twin — so the save applies these through setItem().
 */
static std::vector<taglib_wasm::MP4ItemValue>
read_mp4_item_values(const uint8_t* data, size_t len) {
    std::vector<taglib_wasm::MP4ItemValue> values;
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return values;
    }
    for (uint32_t i = 0; i < map_count; i++) {
        const uint32_t klen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) {
            mpack_reader_destroy(&reader);
            return values;
        }
        std::array<char, 64> key{};
        if (klen >= key.size()) {
            mpack_skip_bytes(&reader, klen);
            mpack_done_str(&reader);
            taglib_wasm::discard_value(&reader);
            continue;
        }
        mpack_read_bytes(&reader, key.data(), klen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) {
            mpack_reader_destroy(&reader);
            return values;
        }
        key[klen] = '\0';
        if (strcmp(key.data(), "_mp4ItemValues") != 0) {
            taglib_wasm::discard_value(&reader);
            continue;
        }
        read_mp4_item_entries(reader, values);
        break;
    }
    mpack_reader_destroy(&reader);
    return values;
}

/*! Read the `key` field of an edit. */
static tl_error_code read_edit_key(mpack_reader_t& reader, std::string& key) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_str) return TL_ERROR_INVALID_INPUT;
    const uint32_t key_len = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (key_len == 0 || key_len > MAX_STRING_VALUE_LEN) {
        return TL_ERROR_INVALID_INPUT;
    }
    if (!taglib_wasm::msgpack_has_remaining(&reader, key_len)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    // No fixed key buffer: the log accepts the same long foreign keys the
    // item API does (ADR-010 decision 4).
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
    if (len > MAX_STRING_VALUE_LEN) return TL_ERROR_INVALID_INPUT;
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
    mpack_done_array(&reader);  // values
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    return TL_SUCCESS;
}

/*! Read one `[key, type, values]` edit (ADR-010 decision 4). */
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
    mpack_done_array(&reader);  // the [key, type, values] entry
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
    if (klen > MAX_STRING_VALUE_LEN ||
        !taglib_wasm::msgpack_has_remaining(&reader, klen)) {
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
 * The ordered MP4 atom-edit log (`_mp4AtomEdits`, ADR-010 decision 4): one
 * `[key, type, values]` entry per atom, last write wins. A syntactically
 * malformed payload is TL_ERROR_PARSE_FAILED; a well-formed payload whose
 * entries are not edits is TL_ERROR_INVALID_INPUT. Nothing is applied here —
 * the caller validates the whole vector before replaying any edit.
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

/** Report the property keys a write named, upper-cased (COMMENT, DATE, ...). */
static void record_written_keys(const TagLib::PropertyMap& propMap,
                                std::set<std::string>* writtenKeys) {
    if (writtenKeys == nullptr) return;
    for (const auto& entry : propMap) {
        writtenKeys->insert(entry.first.upper().to8Bit(true));
    }
}

tl_error_code apply_live_property_map(TagLib::File* file,
                                      std::span<const uint8_t> data,
                                      std::set<std::string>* writtenKeys) {
    if (file == nullptr) return TL_ERROR_INVALID_INPUT;
    TagLib::PropertyMap propMap;
    if (tl_error_code rc = decode_msgpack_to_propmap(data.data(), data.size(), propMap);
        rc != TL_SUCCESS) {
        return rc;
    }
    record_written_keys(propMap, writtenKeys);
    if (dynamic_cast<TagLib::MP4::File*>(file) != nullptr) {
        apply_mp4_written_properties(
            file, propMap, read_mp4_item_names(data.data(), data.size()));
    } else {
        // A live map is a DELTA (taglib_live_bridge.h): the int-pair fold
        // still runs, but each named field goes to its physical owner instead
        // of replacing every tag from the union projection.
        if (taglib_wasm::uses_intpair_format(file)) {
            taglib_wasm::merge_intpair_properties(propMap);
        }
        apply_live_property_delta(file, propMap);
    }
    return TL_SUCCESS;
}

tl_error_code apply_live_write_map(TagLib::File* file,
                                   std::span<const uint8_t> data,
                                   std::set<std::string>* rawMappedIdsWritten,
                                   std::set<std::string>* rawMappedIdsRemoved,
                                   std::set<std::string>* writtenKeys) {
    if (file == nullptr) return TL_ERROR_INVALID_INPUT;
    if (data.empty()) return TL_SUCCESS;

    // Property fields and directives first: decode_msgpack_to_propmap skips
    // the structured channels and the `_`-prefixed directives.
    TagLib::PropertyMap propMap;
    if (tl_error_code rc = decode_msgpack_to_propmap(data.data(), data.size(), propMap);
        rc != TL_SUCCESS) {
        return rc;
    }
    record_written_keys(propMap, writtenKeys);
    std::vector<taglib_wasm::MP4AtomEdit> atomEdits;
    if (tl_error_code rc =
            read_mp4_atom_edits(data.data(), data.size(), atomEdits);
        rc != TL_SUCCESS) {
        return rc;
    }

    // Exact-item removals, exact-item writes, then the property surface.
    apply_mp4_item_removals(file,
                            read_mp4_item_removals(data.data(), data.size()));
    apply_mp4_item_values(file,
                          read_mp4_item_values(data.data(), data.size()), nullptr);
    if (dynamic_cast<TagLib::MP4::File*>(file) != nullptr) {
        apply_mp4_written_properties(
            file, propMap, read_mp4_item_names(data.data(), data.size()));
    } else if (!propMap.isEmpty()) {
        apply_live_property_delta(file, propMap);
    }

    tl_error_code rc = apply_pictures_from_msgpack(file, data);
    if (rc == TL_SUCCESS) rc = apply_ratings_from_msgpack(file, data);
    if (rc == TL_SUCCESS) rc = apply_chapters_from_msgpack(file, data);
    if (rc == TL_SUCCESS) rc = apply_synchronized_from_msgpack(file, data);
    if (rc == TL_SUCCESS) rc = apply_bwf_from_msgpack(file, data);
    if (rc == TL_SUCCESS)
        rc = apply_id3_strip_from_msgpack(file, data.data(), data.size());
    if (rc != TL_SUCCESS) return rc;

    rc = apply_id3v2_frames_from_msgpack(file, data.data(), data.size(),
                                         rawMappedIdsWritten,
                                         rawMappedIdsRemoved);
    if (rc != TL_SUCCESS) return rc;

    // The atom-edit log is the last mutation, after every property and
    // structured channel (ADR-010 decision 4).
    return taglib_wasm::replay_mp4_atom_edits(file, atomEdits)
               ? TL_SUCCESS
               : TL_ERROR_INVALID_INPUT;
}

} // namespace taglib_wasm
