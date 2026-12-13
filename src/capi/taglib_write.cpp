/**
 * @fileoverview WASI C++ shim - write half.
 *
 * Decodes the MessagePack snapshot and applies it through the PropertyMap and
 * the format-specific appliers, then saves while preserving ID3v1/ID3v2 data.
 * Split out of taglib_shim.cpp (taglib-1zc.b6d).
 */

#include "taglib_shim.h"
#include "taglib_shim_common.h"
#include "core/vector_stream.h"
#include <span>
#include "taglib_pictures.h"
#include "taglib_ratings.h"
#include "taglib_chapters.h"
#include "taglib_synchronized.h"
#include "taglib_bwf.h"
#include "taglib_id3_strip.h"
#include "taglib_id3v2_frames.h"
#include "taglib_audio_props.h"
#include "taglib_mp4_atoms.h"
#include "taglib_mp4_properties.h"
#include "taglib_mp4_items.h"
#include "taglib_id3_duplicate.h"
#include "taglib_asf_multi_value.h"
#include "taglib_asf_properties.h"
#include "taglib_mp4_advisory.h"
#include "taglib_mp4_genre.h"
#include "taglib_delta_dispatch.h"
#include "taglib_owner_table.h"
#include "taglib_physical_plan.h"
#include "taglib_render_pipeline.h"
#include "core/taglib_msgpack_safe.h"
#include "core/taglib_core.h"

#include <fileref.h>
#include <tag.h>
#include <tpropertymap.h>
#include <tbytevector.h>
#include <tfilestream.h>
#include <audioproperties.h>
#include <mpegfile.h>
#include <flacfile.h>
#include <mp4file.h>
#include <oggfile.h>
#include <vorbisfile.h>
#include <wavfile.h>
#include <opusfile.h>
#include <aifffile.h>
#include <apefile.h>
#include <wavpackfile.h>
#include <mpcfile.h>
#include <asffile.h>
#include <dsffile.h>
#include <trueaudiofile.h>
#include <oggflacfile.h>
#include <speexfile.h>
#include <dsdifffile.h>
#include <shortenfile.h>
#include <modfile.h>
#include <s3mfile.h>
#include <itfile.h>
#include <xmfile.h>
#include <matroskafile.h>

#include <mpack/mpack.h>

#include <array>
#include <cstdlib>
#include <cstring>
#include <iterator>
#include <memory>
#include <numeric>
#include <set>
#include <string>
#include <vector>

static const uint32_t MAX_STRING_VALUE_LEN = 1024 * 1024;  // 1 MB

/*! The documented bare-property form: `{key: value | [values]}`. */
static const char* map_camel_to_prop(const char* key) {
    for (size_t i = 0; i < FIELD_MAP_SIZE; i++) {
        if (strcmp(key, FIELD_MAP[i].camel) == 0) return FIELD_MAP[i].prop;
    }
    return nullptr;
}

static bool is_channel_key(const char* key) {
    static constexpr const char* kKeys[] = {
        "pictures", "ratings", "lyrics", "chapters", "id3v2Frames",
        "synchronizedLyrics", "eventTimingCodes", "bextData", "ixml",
        "id3Tags",
    };
    for (const char* candidate : kKeys) {
        if (strcmp(key, candidate) == 0) return true;
    }
    return key[0] == '_';
}

/** One bare-form scalar: text, a number, or a bool (the legacy C-API shape). */
static bool read_bare_scalar(mpack_reader_t& reader, mpack_tag_t tag,
                             TagLib::String& value) {
    if (tag.type == mpack_type_str) {
        const uint32_t vlen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) return false;
        if (vlen > MAX_STRING_VALUE_LEN) {
            mpack_skip_bytes(&reader, vlen);
            mpack_done_str(&reader);
            return false;
        }
        std::string text(vlen, '\0');
        if (vlen > 0) mpack_read_bytes(&reader, text.data(), vlen);
        mpack_done_str(&reader);
        value = TagLib::String(text, TagLib::String::UTF8);
        return true;
    }
    if (tag.type == mpack_type_uint) {
        const uint64_t num = mpack_expect_u64(&reader);
        if (num == 0 || num > INT32_MAX) return false;
        value = TagLib::String::number(static_cast<int>(num));
        return true;
    }
    if (tag.type == mpack_type_int) {
        const int64_t num = mpack_expect_i64(&reader);
        if (num == 0 || num < INT32_MIN || num > INT32_MAX) return false;
        value = TagLib::String::number(static_cast<int>(num));
        return true;
    }
    if (tag.type == mpack_type_bool) {
        value = TagLib::String(mpack_expect_bool(&reader) ? "1" : "0");
        return true;
    }
    return false;
}

/*!
 * Decode the bare property form. A direct C-API caller (the WASI host tests,
 * the legacy `writeTags` shape) sends `{title: "x"}`, not a computed diff;
 * those keys are a write to the format's primary owner.
 */
static tl_error_code read_bare_properties(const uint8_t* data, size_t len,
                                          TagLib::PropertyMap& props) {
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    for (uint32_t i = 0; i < count; i++) {
        const uint32_t klen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) break;
        if (klen >= 256) {
            mpack_skip_bytes(&reader, klen);
            mpack_done_str(&reader);
            taglib_wasm::discard_value(&reader);
            continue;
        }
        std::array<char, 256> key{};
        mpack_read_bytes(&reader, key.data(), klen);
        mpack_done_str(&reader);
        key[klen] = '\0';
        if (mpack_reader_error(&reader) != mpack_ok) break;
        if (is_channel_key(key.data())) {
            taglib_wasm::discard_value(&reader);
            continue;
        }
        const char* wire = map_camel_to_prop(key.data());
        const TagLib::String propKey(wire ? wire : key.data(),
                                     TagLib::String::UTF8);
        const mpack_tag_t tag = mpack_peek_tag(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) break;
        if (tag.type == mpack_type_array) {
            const uint32_t values = mpack_expect_array(&reader);
            TagLib::StringList list;
            for (uint32_t j = 0; j < values; j++) {
                const uint32_t vlen = mpack_expect_str(&reader);
                if (mpack_reader_error(&reader) != mpack_ok) break;
                if (vlen > MAX_STRING_VALUE_LEN) {
                    mpack_skip_bytes(&reader, vlen);
                    mpack_done_str(&reader);
                    continue;
                }
                std::string value(vlen, '\0');
                if (vlen > 0) mpack_read_bytes(&reader, value.data(), vlen);
                mpack_done_str(&reader);
                list.append(TagLib::String(value, TagLib::String::UTF8));
            }
            mpack_done_array(&reader);
            if (mpack_reader_error(&reader) != mpack_ok) break;
            props.replace(propKey, list);
        } else if (tag.type == mpack_type_str ||
                   tag.type == mpack_type_uint ||
                   tag.type == mpack_type_int ||
                   tag.type == mpack_type_bool) {
            TagLib::String value;
            if (!read_bare_scalar(reader, tag, value)) {
                // A zero or out-of-range number is a "do not write" marker,
                // exactly as the legacy bare form defined it.
                if (mpack_reader_error(&reader) != mpack_ok) break;
                continue;
            }
            props.replace(propKey, TagLib::StringList(value));
        } else {
            taglib_wasm::discard_value(&reader);
        }
    }
    mpack_done_map(&reader);
    const mpack_error_t error = mpack_reader_destroy(&reader);
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}

/*!
 * The computed structure diff (`_owners`): for each physical owner, exactly
 * the keys whose values changed between the loaded snapshot and the edited
 * one. One discriminated shape — `{owner, entries: [{key, values}]}` — and an
 * empty `values` list is the only removal spelling. Anything else is rejected:
 * a malformed diff must never mutate (or silently succeed with an empty plan).
 */
static tl_error_code read_owner_delta_string(mpack_reader_t& reader,
                                             TagLib::String& value) {
    const uint32_t len = mpack_expect_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (len > MAX_STRING_VALUE_LEN) return TL_ERROR_PARSE_FAILED;
    if (!taglib_wasm::msgpack_has_remaining(&reader, len)) {
        taglib_wasm::msgpack_flag_malformed(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    std::string bytes(len, '\0');
    if (len > 0) mpack_read_bytes(&reader, bytes.data(), len);
    mpack_done_str(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    value = TagLib::String(bytes, TagLib::String::UTF8);
    return TL_SUCCESS;
}

/** The `values` array of one entry: a bare string list, never an object. */
static tl_error_code read_owner_values(mpack_reader_t& reader,
                                       TagLib::StringList& values) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_array) return TL_ERROR_INVALID_INPUT;
    const uint32_t count = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    for (uint32_t i = 0; i < count; i++) {
        TagLib::String value;
        if (const tl_error_code rc = read_owner_delta_string(reader, value);
            rc != TL_SUCCESS) {
            return rc;
        }
        values.append(value);
    }
    mpack_done_array(&reader);
    return (mpack_reader_error(&reader) == mpack_ok)
               ? TL_SUCCESS
               : TL_ERROR_PARSE_FAILED;
}

/** One `{key, values}` entry; an unknown field rejects the whole save. */
static tl_error_code read_owner_entry(mpack_reader_t& reader,
                                      const std::string& owner,
                                      std::vector<taglib_wasm::OwnerDelta>& out) {
    const mpack_tag_t tag = mpack_peek_tag(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (tag.type != mpack_type_map) return TL_ERROR_INVALID_INPUT;
    const uint32_t fields = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    taglib_wasm::OwnerDelta entry;
    entry.owner = owner;
    bool keySeen = false;
    bool valuesSeen = false;
    for (uint32_t i = 0; i < fields; i++) {
        TagLib::String name;
        if (const tl_error_code rc = read_owner_delta_string(reader, name);
            rc != TL_SUCCESS)
            return rc;
        const std::string field = name.to8Bit(true);
        if (field == "key" && !keySeen) {
            if (const tl_error_code rc = read_owner_delta_string(reader, entry.key);
                rc != TL_SUCCESS)
                return rc;
            entry.key = entry.key.upper();
            keySeen = true;
        } else if (field == "values" && !valuesSeen) {
            if (const tl_error_code rc =
                    read_owner_values(reader, entry.values);
                rc != TL_SUCCESS)
                return rc;
            valuesSeen = true;
        } else {
            return TL_ERROR_INVALID_INPUT;
        }
    }
    mpack_done_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (!keySeen || !valuesSeen || entry.key.isEmpty())
        return TL_ERROR_INVALID_INPUT;
    out.push_back(std::move(entry));
    return TL_SUCCESS;
}

/*! Read the reserved `_owners` diff; absent means no property writes. */
static tl_error_code read_owner_deltas(
    const uint8_t* data, size_t len,
    std::vector<taglib_wasm::OwnerDelta>& out) {
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }
    for (uint32_t i = 0; i < count; i++) {
        TagLib::String key;
        if (const tl_error_code rc = read_owner_delta_string(reader, key);
            rc != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return rc;
        }
        if (key != "_owners") {
            taglib_wasm::discard_value(&reader);
            if (mpack_reader_error(&reader) != mpack_ok) {
                mpack_reader_destroy(&reader);
                return TL_ERROR_PARSE_FAILED;
            }
            continue;
        }
        const mpack_tag_t tag = mpack_peek_tag(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
        if (tag.type != mpack_type_array) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_INVALID_INPUT;
        }
        const uint32_t owners = mpack_expect_array(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
        for (uint32_t j = 0; j < owners; j++) {
            const mpack_tag_t ownerTag = mpack_peek_tag(&reader);
            if (mpack_reader_error(&reader) != mpack_ok) {
                mpack_reader_destroy(&reader);
                return TL_ERROR_PARSE_FAILED;
            }
            if (ownerTag.type != mpack_type_map) {
                mpack_reader_destroy(&reader);
                return TL_ERROR_INVALID_INPUT;
            }
            const uint32_t fields = mpack_expect_map(&reader);
            std::string owner;
            const uint32_t* entriesPtr = nullptr;
            uint32_t entryCount = 0;
            bool entriesSeen = false;
            for (uint32_t k = 0; k < fields; k++) {
                TagLib::String name;
                if (const tl_error_code rc =
                        read_owner_delta_string(reader, name);
                    rc != TL_SUCCESS) {
                    mpack_reader_destroy(&reader);
                    return rc;
                }
                if (name == "owner" && owner.empty()) {
                    TagLib::String value;
                    if (const tl_error_code rc =
                            read_owner_delta_string(reader, value);
                        rc != TL_SUCCESS) {
                        mpack_reader_destroy(&reader);
                        return rc;
                    }
                    owner = value.to8Bit(true);
                } else if (name == "entries" && !entriesSeen) {
                    const mpack_tag_t entriesTag = mpack_peek_tag(&reader);
                    if (mpack_reader_error(&reader) != mpack_ok) {
                        mpack_reader_destroy(&reader);
                        return TL_ERROR_PARSE_FAILED;
                    }
                    if (entriesTag.type != mpack_type_array) {
                        mpack_reader_destroy(&reader);
                        return TL_ERROR_INVALID_INPUT;
                    }
                    entryCount = mpack_expect_array(&reader);
                    for (uint32_t e = 0; e < entryCount; e++) {
                        if (const tl_error_code rc =
                                read_owner_entry(reader, owner, out);
                            rc != TL_SUCCESS) {
                            mpack_reader_destroy(&reader);
                            return rc;
                        }
                    }
                    mpack_done_array(&reader);
                    entriesSeen = true;
                } else {
                    mpack_reader_destroy(&reader);
                    return TL_ERROR_INVALID_INPUT;
                }
            }
            mpack_done_map(&reader);
            if (!entriesSeen || owner.empty()) {
                mpack_reader_destroy(&reader);
                return TL_ERROR_INVALID_INPUT;
            }
        }
        mpack_done_array(&reader);
        const mpack_error_t error = mpack_reader_destroy(&reader);
        return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
    }
    mpack_done_map(&reader);
    const mpack_error_t error = mpack_reader_destroy(&reader);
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

/*! Consume one key's value; only the two known numeric directives apply. */
static void apply_id3_save_option(mpack_reader_t& reader, const char* key,
                                  mpack_tag_t tag,
                                  taglib_wasm::Id3SaveOptions& opts) {
    const bool is_version = strcmp(key, "_id3v2Version") == 0;
    const bool is_mode = strcmp(key, "_id3v1Mode") == 0;
    if (const bool numeric =
            tag.type == mpack_type_uint || tag.type == mpack_type_int;
        !numeric || (!is_version && !is_mode)) {
        taglib_wasm::discard_value(&reader);
        return;
    }

    const int64_t value =
        tag.type == mpack_type_uint
            ? static_cast<int64_t>(mpack_expect_u64(&reader))
            : mpack_expect_i64(&reader);
    if (is_version) {
        if (value != 3 && value != 4) return;
        opts.version = static_cast<int>(value);
        opts.explicit_version = true;
        return;
    }
    if (value < 0 || value > 2) return;
    opts.id3v1_mode = static_cast<int>(value);
    opts.explicit_id3v1 = true;
}

/*! Read the MP3 save directives; absent keys keep the historical defaults. */
static taglib_wasm::Id3SaveOptions read_id3_save_options(const uint8_t* data,
                                                        size_t len) {
    taglib_wasm::Id3SaveOptions opts;
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return opts;
    }
    for (uint32_t i = 0; i < map_count; i++) {
        const uint32_t klen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) {
            mpack_reader_destroy(&reader);
            return opts;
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
            return opts;
        }
        key[klen] = '\0';

        apply_id3_save_option(reader, key.data(), mpack_peek_tag(&reader),
                              opts);
    }
    mpack_reader_destroy(&reader);
    return opts;
}

/*! Map a native delta error to the public error code. */
static tl_error_code delta_error_code(const taglib_wasm::DeltaError& error) {
    switch (error.kind) {
        case taglib_wasm::DeltaError::None:
            return TL_SUCCESS;
        case taglib_wasm::DeltaError::BinaryCollision:
            return TL_ERROR_BINARY_COLLISION;
        case taglib_wasm::DeltaError::AmbiguousValue:
            return TL_ERROR_AMBIGUOUS_VALUE;
        case taglib_wasm::DeltaError::NoWritableOwner:
            break;
    }
    return TL_ERROR_INVALID_INPUT;
}

/*!
 * Apply the save's property and exact-atom channels through the ONE physical
 * plan executor (src/capi/taglib_physical_plan.h).
 *
 * MP4 keeps its own exact-atom delta channel (taglib-6ubi.22). Every other
 * format is a written-values delta: the plan resolves the pair intent, expands
 * the logical keys and preflights every physical mutation before the first
 * owner changes, then executes once. The returned physical effects drive the
 * shared render pipeline's masks, duplicate decision and ID3v1 protection —
 * no route recomputes them from the logical delta.
 */
static tl_error_code apply_tag_channels(
    TagLib::File* file, std::vector<taglib_wasm::OwnerDelta> owners,
    const TagLib::PropertyMap& bareProps, taglib_wasm::Delta& delta,
    const uint8_t* tags_msgpack, size_t tags_msgpack_len,
    taglib_wasm::PhysicalEffects& effects) {
    // Pending raw ID3v2 edits are this save's final word for their frame IDs,
    // so the grouped-frame preflight must not validate a TIPL/TMCL mutation
    // against a frame the raw replay replaces, and the duplicate fill must
    // not recreate one.
    if (dynamic_cast<TagLib::MPEG::File*>(file) != nullptr) {
        if (const tl_error_code rc = read_id3v2_frame_ids_from_msgpack(
                tags_msgpack, tags_msgpack_len, &delta.raw_frame_ids);
            rc != TL_SUCCESS) {
            return rc;
        }
    }
    // The bare property form writes to the format's primary owner (TagLib's
    // File::setProperties surface); a computed `_owners` diff takes precedence.
    if (!bareProps.isEmpty()) {
        const std::vector<taglib_wasm::OwnerInfo> infos =
            taglib_wasm::owner_infos(file);
        if (!infos.empty()) {
            std::vector<taglib_wasm::OwnerDelta> explicitOwners = owners;
            const std::string primary = infos.front().name;
            for (const auto& [key, values] : bareProps) {
                bool already = false;
                for (const auto& owner : owners) {
                    if (owner.owner == primary && owner.key == key.upper())
                        already = true;
                }
                if (!already)
                    explicitOwners.push_back(
                        {primary, key.upper(), values});
            }
            effects = taglib_wasm::apply_owner_deltas(
                file, explicitOwners,
                read_mp4_item_names(tags_msgpack, tags_msgpack_len));
            return delta_error_code(effects.error);
        }
    }
    effects = taglib_wasm::apply_owner_deltas(
        file, owners, read_mp4_item_names(tags_msgpack, tags_msgpack_len));
    return delta_error_code(effects.error);
}

/** Path-route output: reparse the saved file for the FLAC reconciliation. */
class PathSavedOutput : public taglib_wasm::SavedOutput {
public:
    explicit PathSavedOutput(const char* path) : m_path(path) {}

    bool id3v1Survived() override {
        // Read the COMMITTED bytes, not the closed writer's in-memory state.
        TagLib::FileRef saved(m_path.c_str());
        return !saved.isNull() &&
               taglib_wasm::has_physical_id3v1(saved.file());
    }

    TagLib::FLAC::File* flacForReconcile() override {
        m_flac = std::make_unique<TagLib::FLAC::File>(m_path.c_str());
        if (!m_flac->isValid()) return nullptr;
        return m_flac.get();
    }

    bool restoreId3v1Region(
        const taglib_wasm::Id3v1CommentRegion& region) override {
        TagLib::FileStream saved(m_path.c_str(), false);
        return saved.isOpen() &&
               taglib_wasm::restore_id3v1_comment_region(saved, region);
    }

private:
    std::string m_path;
    std::unique_ptr<TagLib::FLAC::File> m_flac;
};

/** Buffer-route output: reparse/reconcile over the just-saved bytes. */
class BufferSavedOutput : public taglib_wasm::SavedOutput {
public:
    BufferSavedOutput(taglib_wasm::VectorStream& stream, TagLib::File* live)
        : m_base(stream), m_active(&stream), m_live(live) {}

    bool id3v1Survived() override {
        return taglib_wasm::has_physical_id3v1(m_live);
    }

    TagLib::FLAC::File* flacForReconcile() override {
        m_reparsed = std::make_unique<taglib_wasm::VectorStream>(
            std::span<const char>(m_base.bufData(), m_base.bufSize()));
        m_flac = std::make_unique<TagLib::FLAC::File>(m_reparsed.get(), false);
        m_active = m_reparsed.get();
        if (!m_flac->isValid()) return nullptr;
        return m_flac.get();
    }

    bool restoreId3v1Region(
        const taglib_wasm::Id3v1CommentRegion& region) override {
        return taglib_wasm::restore_id3v1_comment_region(*m_active, region);
    }

    taglib_wasm::VectorStream& output() { return *m_active; }

private:
    taglib_wasm::VectorStream& m_base;
    taglib_wasm::VectorStream* m_active;
    TagLib::File* m_live;
    std::unique_ptr<taglib_wasm::VectorStream> m_reparsed;
    std::unique_ptr<TagLib::FLAC::File> m_flac;
};

static tl_error_code write_to_path(const char* path,
                                   const uint8_t* tags_msgpack, size_t tags_msgpack_len) {
    try {
        // The structure diff is decoded (and structurally rejected) before
        // any mutation, like the atom-edit log below.
        taglib_wasm::Delta delta;
        std::vector<taglib_wasm::OwnerDelta> owners;
        if (tl_error_code rc =
                read_owner_deltas(tags_msgpack, tags_msgpack_len, owners);
            rc != TL_SUCCESS) return rc;
        TagLib::PropertyMap bareProps;
        if (tl_error_code rc =
                read_bare_properties(tags_msgpack, tags_msgpack_len,
                                     bareProps);
            rc != TL_SUCCESS) return rc;
        // The MP4 atom-edit log is read (and structurally rejected) before any
        // mutation; it replays last, after every property/structured channel.
        std::vector<taglib_wasm::MP4AtomEdit> atom_edits;
        if (tl_error_code rc = read_mp4_atom_edits(tags_msgpack,
                                                   tags_msgpack_len,
                                                   atom_edits);
            rc != TL_SUCCESS) return rc;

        taglib_wasm::PhysicalEffects effects;
        taglib_wasm::FlacNoXiphState flac_state;
        // ID3v1.0 comment preservation (Task 10): the v1.1 renderer truncates
        // a valid 30-byte comment on every save that renders the tag. The
        // restore is only meaningful for a save that RENDERS a physical ID3v1
        // tag: capture from the opened file (not a blind trailing-`TAG` scan)
        // and skip the "keep"/"remove" modes, which never render it.
        const taglib_wasm::Id3SaveOptions id3_options =
            read_id3_save_options(tags_msgpack, tags_msgpack_len);
        taglib_wasm::Id3v1CommentRegion id3v1_region;
        bool restore_id3v1_region = false;
        taglib_wasm::RenderRequest request;
        {
            TagLib::FileRef ref(path);
            if (ref.isNull() || !ref.tag()) return TL_ERROR_IO_WRITE;
            restore_id3v1_region =
                taglib_wasm::has_physical_id3v1(ref.file()) &&
                (!id3_options.explicit_id3v1 ||
                 id3_options.id3v1_mode == 0);
            if (restore_id3v1_region) {
                TagLib::FileStream original(path, true);
                if (original.isOpen()) {
                    id3v1_region =
                        taglib_wasm::capture_id3v1_comment_region(original);
                }
            }

            // The save opens a fresh MP4::File; the read/open genre rule must
            // run here too or a bare save re-renders ©gen from the folded gnre
            // value.
            taglib_wasm::resolve_mp4_genre_precedence(ref.file());

            // FLAC without an on-disk Xiph block: TagLib's save duplicates the
            // union scalars into the new comment and leaks a described COMM as
            // a plain COMMENT. Capture the pre-save state before any mutation
            // (Task 5); the ONE render pipeline captures the physical pair
            // fields immediately before the save (§B7).
            if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(ref.file()))
                flac_state = taglib_wasm::record_flac_no_xiph(flac, delta);

            if (const tl_error_code rc =
                    apply_tag_channels(ref.file(), owners, bareProps, delta,
                                       tags_msgpack, tags_msgpack_len,
                                       effects);
                rc != TL_SUCCESS) {
                return rc;
            }
            auto tags_span =
                std::span<const uint8_t>(tags_msgpack, tags_msgpack_len);
            apply_pictures_from_msgpack(ref.file(), tags_span);
            apply_ratings_from_msgpack(ref.file(), tags_span);
            apply_chapters_from_msgpack(ref.file(), tags_span);
            apply_synchronized_from_msgpack(ref.file(), tags_span);
            apply_bwf_from_msgpack(ref.file(), tags_span);
            apply_id3_strip_from_msgpack(ref.file(), tags_msgpack,
                                        tags_msgpack_len);
            // Raw id3v2Frames apply runs after the property delta/strip so a
            // raw write always wins over a same-save typed write to the same
            // ID (see I3 spec note).
            bool needs_no_duplicate = false;
            apply_id3v2_frames_from_msgpack(ref.file(), tags_msgpack,
                                             tags_msgpack_len,
                                             &needs_no_duplicate);
            // ADR-010 decision 4: the atom-edit log is the LAST mutation, after
            // the property map, the freeform name restore and every structured
            // channel.
            if (!taglib_wasm::replay_mp4_atom_edits(ref.file(), atom_edits)) {
                return TL_ERROR_INVALID_INPUT;
            }

            request.file = ref.file();
            request.id3 = id3_options;
            request.rawFramesWritten = needs_no_duplicate;
            request.effects = &effects;
            request.flac = flac_state;
            request.restoreId3v1Region = restore_id3v1_region;
            request.id3v1Region = id3v1_region;
            if (!taglib_wasm::render_save(request)) {
                return TL_ERROR_IO_WRITE;
            }
        }
        // The writing handle is closed, so the committed bytes are durable:
        // the settle phase may reopen them (ID3v1 survival, FLAC reconcile).
        // `request.file` is stale from here on and render_settle never reads
        // it.
        PathSavedOutput output(path);
        if (!taglib_wasm::render_settle(request, output)) {
            return TL_ERROR_IO_WRITE;
        }
        return TL_SUCCESS;
    } catch (...) {
        // Boundary catch: TagLib can throw from any format's parser; no
        // exception may cross the extern "C" surface (S2738 deliberate).
        return TL_ERROR_PARSE_FAILED;
    }
}

static tl_error_code write_to_buffer(const uint8_t* buf, size_t len,
                                     const uint8_t* tags_msgpack, size_t tags_msgpack_len,
                                     uint8_t** out_buf, size_t* out_size) {
    try {
        taglib_wasm::Delta delta;
        std::vector<taglib_wasm::OwnerDelta> owners;
        if (tl_error_code rc =
                read_owner_deltas(tags_msgpack, tags_msgpack_len, owners);
            rc != TL_SUCCESS) return rc;
        TagLib::PropertyMap bareProps;
        if (tl_error_code rc =
                read_bare_properties(tags_msgpack, tags_msgpack_len,
                                     bareProps);
            rc != TL_SUCCESS) return rc;
        std::vector<taglib_wasm::MP4AtomEdit> atom_edits;
        if (tl_error_code rc = read_mp4_atom_edits(tags_msgpack,
                                                   tags_msgpack_len,
                                                   atom_edits);
            rc != TL_SUCCESS) return rc;

        taglib_wasm::VectorStream stream(
            std::span<const char>(reinterpret_cast<const char*>(buf), len));

        tl_format format = tl_detect_format(buf, len);
        std::unique_ptr<TagLib::File> file(create_file_for_format(format, &stream));
        TagLib::FileRef ref_fallback;
        TagLib::File* f = nullptr;

        if (file && file->isValid() && file->tag()) {
            f = file.get();
        } else {
            file.reset();
            ref_fallback = TagLib::FileRef(&stream);
            if (ref_fallback.isNull() || !ref_fallback.tag()) return TL_ERROR_PARSE_FAILED;
            f = ref_fallback.file();
        }

        // Same open-time genre rule as the read boundary and write_to_path.
        taglib_wasm::resolve_mp4_genre_precedence(f);

        // ID3v1.0 comment preservation (Task 10): the v1.1 renderer truncates
        // a valid 30-byte comment, so capture the untouched region before the
        // save. Only a save that RENDERS a physical ID3v1 tag qualifies, and a
        // stripped tag must not be re-created.
        const taglib_wasm::Id3SaveOptions id3_options =
            read_id3_save_options(tags_msgpack, tags_msgpack_len);
        taglib_wasm::Id3v1CommentRegion id3v1_region;
        const bool restore_id3v1_region =
            taglib_wasm::has_physical_id3v1(f) &&
            (!id3_options.explicit_id3v1 || id3_options.id3v1_mode == 0);
        if (restore_id3v1_region) {
            id3v1_region = taglib_wasm::capture_id3v1_comment_region(stream);
        }

        // FLAC no-Xiph compensation: capture before any mutation (Task 5).
        taglib_wasm::FlacNoXiphState flac_state;
        if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(f))
            flac_state = taglib_wasm::record_flac_no_xiph(flac, delta);

        taglib_wasm::PhysicalEffects effects;
        if (const tl_error_code rc =
                apply_tag_channels(f, owners, bareProps, delta, tags_msgpack,
                                   tags_msgpack_len, effects);
            rc != TL_SUCCESS) {
            return rc;
        }
        auto tags_span = std::span<const uint8_t>(tags_msgpack, tags_msgpack_len);
        apply_pictures_from_msgpack(f, tags_span);
        apply_ratings_from_msgpack(f, tags_span);
        apply_chapters_from_msgpack(f, tags_span);
        apply_synchronized_from_msgpack(f, tags_span);
        apply_bwf_from_msgpack(f, tags_span);
        apply_id3_strip_from_msgpack(f, tags_msgpack, tags_msgpack_len);
        // Raw id3v2Frames apply runs after the property delta/strip so a raw
        // write always wins over a same-save typed write to the same ID.
        bool needs_no_duplicate = false;
        apply_id3v2_frames_from_msgpack(f, tags_msgpack, tags_msgpack_len,
                                         &needs_no_duplicate);

        // ADR-010 decision 4: last mutation, after the property map and every
        // structured channel.
        if (!taglib_wasm::replay_mp4_atom_edits(f, atom_edits)) {
            return TL_ERROR_INVALID_INPUT;
        }

        taglib_wasm::RenderRequest request;
        request.file = f;
        request.id3 = id3_options;
        request.rawFramesWritten = needs_no_duplicate;
        request.effects = &effects;
        request.flac = flac_state;
        request.restoreId3v1Region = restore_id3v1_region;
        request.id3v1Region = id3v1_region;
        BufferSavedOutput output(stream, f);
        if (!taglib_wasm::render_and_save(request, output)) {
            return TL_ERROR_IO_WRITE;
        }

        taglib_wasm::VectorStream& written = output.output();
        *out_size = written.bufSize();
        *out_buf = static_cast<uint8_t*>(malloc(written.bufSize()));
        if (!*out_buf) return TL_ERROR_MEMORY_ALLOCATION;
        memcpy(*out_buf, written.bufData(), written.bufSize());
        return TL_SUCCESS;
    } catch (...) {
        // Boundary catch: same rule as write_to_path (S2738 deliberate).
        return TL_ERROR_PARSE_FAILED;
    }
}

extern "C" {

tl_error_code taglib_write_shim(const char* path, const uint8_t* buf, size_t len,
                                const uint8_t* tags_msgpack, size_t tags_msgpack_len,
                                uint8_t** out_buf, size_t* out_size) {
    if (!tags_msgpack || tags_msgpack_len == 0) {
        return TL_ERROR_INVALID_INPUT;
    }

    if (path && path[0] != '\0') {
        return write_to_path(path, tags_msgpack, tags_msgpack_len);
    } else if (buf && len > 0) {
        if (!out_buf || !out_size) return TL_ERROR_INVALID_INPUT;
        *out_buf = nullptr;
        *out_size = 0;
        return write_to_buffer(buf, len, tags_msgpack, tags_msgpack_len, out_buf, out_size);
    } else {
        return TL_ERROR_INVALID_INPUT;
    }
}

} // extern "C"
