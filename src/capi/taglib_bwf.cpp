#include "taglib_bwf.h"
#include "core/taglib_msgpack_safe.h"
#include "taglib_flac_save.h"
#include "taglib_wav_info.h"

#include <tfile.h>
#include <tstring.h>
#include <tbytevector.h>
#include <mpack/mpack.h>

#include <riff/wav/wavfile.h>
#include <flac/flacfile.h>

#include <array>
#include <cstring>
#include <cstdlib>
#include <string>
#include <vector>

namespace {

bool is_bwf_file(TagLib::File* file) {
    return dynamic_cast<TagLib::RIFF::WAV::File*>(file) != nullptr ||
           dynamic_cast<TagLib::FLAC::File*>(file) != nullptr;
}

bool get_bext(TagLib::File* file, TagLib::ByteVector* out) {
    // Read the live data accessor, not hasBEXTData(): the has* flag describes
    // the on-disk chunk and stays stale until save, so a set-then-read returned
    // undefined. Empty data means absent, matching the render/clear behavior.
    if (auto const* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        *out = wav->BEXTData();
        return !out->isEmpty();
    }
    if (auto const* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        *out = flac->BEXTData();
        return !out->isEmpty();
    }
    return false;
}

bool get_ixml(TagLib::File* file, TagLib::String* out) {
    if (auto const* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        *out = wav->iXMLData();
        return !out->isEmpty();
    }
    if (auto const* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        *out = flac->iXMLData();
        return !out->isEmpty();
    }
    return false;
}

void set_bext(TagLib::File* file, const TagLib::ByteVector& data) {
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) { wav->setBEXTData(data); return; }
    if (auto* flac = dynamic_cast<taglib_wasm::FlacFile*>(file)) flac->setBEXTData(data);
}

void set_ixml(TagLib::File* file, const TagLib::String& data) {
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) { wav->setiXMLData(data); return; }
    if (auto* flac = dynamic_cast<taglib_wasm::FlacFile*>(file)) flac->setiXMLData(data);
}

bool read_msgpack_string(mpack_reader_t* reader, std::string& out) {
    const uint32_t len = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (!taglib_wasm::msgpack_has_remaining(reader, len)) {
        taglib_wasm::msgpack_flag_malformed(reader);
        return false;
    }
    out.resize(len);
    if (len > 0) mpack_read_bytes(reader, out.data(), len);
    mpack_done_str(reader);
    return true;
}

enum class KeyRead { Ok, Malformed, ReaderError };
using enum KeyRead;

KeyRead read_bwf_key(mpack_reader_t* reader, std::array<char, 256>& key) {
    uint32_t len = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return ReaderError;
    if (len >= key.size()) return Malformed;
    mpack_read_bytes(reader, key.data(), len);
    mpack_done_str(reader);
    key[len] = '\0';
    return Ok;
}

tl_error_code apply_bext_value(mpack_reader_t* reader, TagLib::File* file) {
    mpack_type_t type = mpack_peek_tag(reader).type;
    if (type == mpack_type_nil) {
        mpack_expect_nil(reader);
        set_bext(file, TagLib::ByteVector());
        return TL_SUCCESS;
    }
    if (type != mpack_type_bin) {
        taglib_wasm::discard_value(reader);
        return TL_SUCCESS;
    }

    const uint32_t len = mpack_expect_bin(reader);
    if (mpack_reader_error(reader) != mpack_ok) return TL_ERROR_INTERNAL;
    if (!taglib_wasm::msgpack_has_remaining(reader, len)) {
        taglib_wasm::msgpack_flag_malformed(reader);
        return TL_ERROR_INTERNAL;
    }
    std::vector<char> buffer(len);
    if (len > 0) mpack_read_bytes(reader, buffer.data(), len);
    mpack_done_bin(reader);
    // A zero-length bin is the documented clear, same as nil.
    set_bext(file, len > 0 ? TagLib::ByteVector(buffer.data(), len)
                           : TagLib::ByteVector());
    return TL_SUCCESS;
}

tl_error_code apply_ixml_value(mpack_reader_t* reader, TagLib::File* file) {
    mpack_type_t type = mpack_peek_tag(reader).type;
    if (type == mpack_type_nil) {
        mpack_expect_nil(reader);
        set_ixml(file, TagLib::String());
        return TL_SUCCESS;
    }
    if (type != mpack_type_str) {
        taglib_wasm::discard_value(reader);
        return TL_SUCCESS;
    }

    std::string value;
    if (!read_msgpack_string(reader, value)) return TL_ERROR_INTERNAL;
    set_ixml(file, TagLib::String(value, TagLib::String::UTF8));
    return TL_SUCCESS;
}

} // namespace

uint32_t count_bwf_keys(TagLib::File* file) {
    if (!is_bwf_file(file)) return 0;
    uint32_t n = 0;
    TagLib::ByteVector bv;
    TagLib::String s;
    if (get_bext(file, &bv)) n++;
    if (get_ixml(file, &s)) n++;
    return n;
}

void encode_bwf(mpack_writer_t* writer, TagLib::File* file) {
    if (!is_bwf_file(file)) return;
    if (TagLib::ByteVector bv; get_bext(file, &bv)) {
        mpack_write_cstr(writer, "bextData");
        mpack_write_bin(writer, bv.data(), static_cast<uint32_t>(bv.size()));
    }
    TagLib::String s;
    if (get_ixml(file, &s)) {
        std::string utf8 = s.to8Bit(true);
        mpack_write_cstr(writer, "ixml");
        mpack_write_str(writer, utf8.c_str(), static_cast<uint32_t>(utf8.size()));
    }
}

tl_error_code apply_bwf_from_msgpack(
    TagLib::File* file, std::span<const uint8_t> data)
{
    if (!is_bwf_file(file)) return TL_SUCCESS;

    mpack_reader_t reader;
    mpack_reader_init_data(
        &reader, reinterpret_cast<const char*>(data.data()), data.size());
    uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_INTERNAL;
    }

    for (uint32_t i = 0; i < map_count; i++) {
        std::array<char, 256> key{};
        KeyRead key_result = read_bwf_key(&reader, key);
        if (key_result == Malformed) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_INTERNAL;
        }
        if (key_result == ReaderError) break;

        tl_error_code result = TL_SUCCESS;
        if (std::strcmp(key.data(), "bextData") == 0) {
            result = apply_bext_value(&reader, file);
        } else if (std::strcmp(key.data(), "ixml") == 0) {
            result = apply_ixml_value(&reader, file);
        } else if (std::strcmp(key.data(), "otherComments") == 0) {
            mpack_expect_nil(&reader);
            taglib_wasm::remove_other_comments(file);
            taglib_wasm::remove_unread_wav_info(file);
        } else {
            taglib_wasm::discard_value(&reader);
        }
        if (result != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return result;
        }
    }

    mpack_done_map(&reader);
    mpack_error_t error = mpack_reader_destroy(&reader);
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_INTERNAL;
}
