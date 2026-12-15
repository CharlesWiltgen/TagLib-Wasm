#include "taglib_ratings.h"
#include "core/taglib_msgpack_safe.h"
#include "taglib_rating_core.h"

#include <tfile.h>
#include <mpack/mpack.h>

#include <array>
#include <cstdint>
#include <cstring>
#include <limits>
#include <string>
#include <utility>
#include <vector>

namespace {

enum class KeyRead { Ok, Failed };

template <size_t N>
KeyRead read_map_key(mpack_reader_t* reader, std::array<char, N>& key) {
    uint32_t len = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return KeyRead::Failed;
    if (len >= N) return KeyRead::Failed;
    if (!taglib_wasm::msgpack_has_remaining(reader, len)) {
        taglib_wasm::msgpack_flag_malformed(reader);
        return KeyRead::Failed;
    }
    mpack_read_bytes(reader, key.data(), len);
    mpack_done_str(reader);
    key[len] = '\0';
    return mpack_reader_error(reader) == mpack_ok ? KeyRead::Ok
                                                  : KeyRead::Failed;
}

bool parse_rating_value(mpack_reader_t* reader,
                        taglib_wasm::RatingEntry& entry) {
    switch (mpack_peek_tag(reader).type) {
    case mpack_type_double:
        entry.rating = mpack_expect_double(reader);
        break;
    case mpack_type_float:
        entry.rating = static_cast<double>(mpack_expect_float(reader));
        break;
    // An integral normalized rating (0 or 1) arrives as a msgpack int, not a
    // raw 0-255 byte: the JS encoder emits integers for whole-number doubles.
    case mpack_type_uint:
        entry.rating = static_cast<double>(mpack_expect_u64(reader));
        break;
    case mpack_type_int:
        entry.rating = static_cast<double>(mpack_expect_i64(reader));
        break;
    default:
        return taglib_wasm::discard_value(reader) &&
               mpack_reader_error(reader) == mpack_ok;
    }
    if (mpack_reader_error(reader) != mpack_ok) return false;
    entry.rating = taglib_wasm::sanitize_rating(entry.rating);
    return true;
}

bool parse_email(mpack_reader_t* reader, taglib_wasm::RatingEntry& entry) {
    const uint32_t len = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (!taglib_wasm::msgpack_has_remaining(reader, len)) {
        taglib_wasm::msgpack_flag_malformed(reader);
        return false;
    }
    entry.email.resize(len);
    if (len > 0) mpack_read_bytes(reader, entry.email.data(), len);
    mpack_done_str(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

bool parse_counter(mpack_reader_t* reader, taglib_wasm::RatingEntry& entry) {
    const mpack_tag_t tag = mpack_peek_tag(reader);
    uint64_t value = 0;
    if (tag.type == mpack_type_uint) {
        value = mpack_expect_u64(reader);
    } else if (tag.type == mpack_type_int) {
        const int64_t signedValue = mpack_expect_i64(reader);
        if (signedValue < 0) return false;
        value = static_cast<uint64_t>(signedValue);
    } else {
        return false;
    }
    if (mpack_reader_error(reader) != mpack_ok ||
        value > std::numeric_limits<uint32_t>::max()) {
        return false;
    }
    entry.counter = static_cast<uint32_t>(value);
    return true;
}

bool parse_rating_field(mpack_reader_t* reader,
                        taglib_wasm::RatingEntry& entry, const char* key) {
    if (std::strcmp(key, "rating") == 0) {
        return parse_rating_value(reader, entry);
    }
    if (std::strcmp(key, "email") == 0) {
        return parse_email(reader, entry);
    }
    if (std::strcmp(key, "counter") == 0) {
        return parse_counter(reader, entry);
    }
    return taglib_wasm::discard_value(reader) &&
           mpack_reader_error(reader) == mpack_ok;
}

bool parse_rating_entry(mpack_reader_t* reader, uint32_t fields,
                        taglib_wasm::RatingEntry& entry) {
    for (uint32_t i = 0; i < fields; i++) {
        std::array<char, 64> key{};
        if (read_map_key(reader, key) != KeyRead::Ok) return false;
        if (!parse_rating_field(reader, entry, key.data())) return false;
    }
    mpack_done_map(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

bool parse_ratings_array(mpack_reader_t* reader,
                         std::vector<taglib_wasm::RatingEntry>& entries) {
    const uint32_t arrayCount = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (arrayCount > mpack_reader_remaining(reader, nullptr)) {
        taglib_wasm::msgpack_flag_malformed(reader);
        return false;
    }
    for (uint32_t i = 0; i < arrayCount; i++) {
        const uint32_t fields = mpack_expect_map(reader);
        if (mpack_reader_error(reader) != mpack_ok) return false;
        taglib_wasm::RatingEntry entry;
        if (!parse_rating_entry(reader, fields, entry)) return false;
        entries.push_back(std::move(entry));
    }
    mpack_done_array(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

}  // namespace

uint32_t count_ratings(TagLib::File* file) {
    std::vector<taglib_wasm::RatingEntry> entries;
    taglib_wasm::collect_ratings(file, entries);
    return static_cast<uint32_t>(entries.size());
}

void encode_ratings(mpack_writer_t* writer, TagLib::File* file) {
    std::vector<taglib_wasm::RatingEntry> entries;
    taglib_wasm::collect_ratings(file, entries);
    if (entries.empty()) return;

    mpack_write_cstr(writer, "ratings");
    mpack_start_array(writer, static_cast<uint32_t>(entries.size()));
    for (const auto& entry : entries) {
        mpack_start_map(writer, 3);

        mpack_write_cstr(writer, "rating");
        mpack_write_double(writer, entry.rating);

        mpack_write_cstr(writer, "email");
        mpack_write_str(writer, entry.email.data(),
                        static_cast<uint32_t>(entry.email.size()));

        mpack_write_cstr(writer, "counter");
        mpack_write_uint(writer, entry.counter);

        mpack_finish_map(writer);
    }
    mpack_finish_array(writer);
}

tl_error_code apply_ratings_from_msgpack(
    TagLib::File* file, std::span<const uint8_t> data,
    const taglib_wasm::Id3v2RawOwnership* rawOwnership) {
    mpack_reader_t reader;
    mpack_reader_init_data(
        &reader, reinterpret_cast<const char*>(data.data()), data.size());

    const uint32_t mapCount = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    bool found = false;
    std::vector<taglib_wasm::RatingEntry> entries;
    for (uint32_t i = 0; i < mapCount; i++) {
        std::array<char, 256> key{};
        if (read_map_key(&reader, key) != KeyRead::Ok) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
        if (std::strcmp(key.data(), "ratings") != 0) {
            if (!taglib_wasm::discard_value(&reader)) {
                mpack_reader_destroy(&reader);
                return TL_ERROR_PARSE_FAILED;
            }
            continue;
        }
        if (mpack_reader_error(&reader) != mpack_ok) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
        if (mpack_peek_tag(&reader).type != mpack_type_array) {
            // A non-array ratings value is ignored, never a clear.
            if (!taglib_wasm::discard_value(&reader)) {
                mpack_reader_destroy(&reader);
                return TL_ERROR_PARSE_FAILED;
            }
            continue;
        }
        found = true;
        entries.clear();
        if (!parse_ratings_array(&reader, entries)) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
    }

    mpack_done_map(&reader);
    const mpack_error_t error = mpack_reader_destroy(&reader);
    if (error != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (found) {
        taglib_wasm::apply_ratings_to_file(file, entries, rawOwnership);
    }
    return TL_SUCCESS;
}
