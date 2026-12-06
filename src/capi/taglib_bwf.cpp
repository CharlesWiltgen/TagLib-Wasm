#include "taglib_bwf.h"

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

namespace {

bool is_bwf_file(TagLib::File* file) {
    return dynamic_cast<TagLib::RIFF::WAV::File*>(file) != nullptr ||
           dynamic_cast<TagLib::FLAC::File*>(file) != nullptr;
}

bool get_bext(TagLib::File* file, TagLib::ByteVector* out) {
    if (auto const* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        if (!wav->hasBEXTData()) return false;
        *out = wav->BEXTData();
        return true;
    }
    if (auto const* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        if (!flac->hasBEXTData()) return false;
        *out = flac->BEXTData();
        return true;
    }
    return false;
}

bool get_ixml(TagLib::File* file, TagLib::String* out) {
    if (auto const* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        if (!wav->hasiXMLData()) return false;
        *out = wav->iXMLData();
        return true;
    }
    if (auto const* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        if (!flac->hasiXMLData()) return false;
        *out = flac->iXMLData();
        return true;
    }
    return false;
}

void set_bext(TagLib::File* file, const TagLib::ByteVector& data) {
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) { wav->setBEXTData(data); return; }
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) flac->setBEXTData(data);
}

void set_ixml(TagLib::File* file, const TagLib::String& data) {
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) { wav->setiXMLData(data); return; }
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) flac->setiXMLData(data);
}

// Reads a msgpack str into a heap buffer (caller frees). nullptr on OOM/error.
char* read_owned_str(mpack_reader_t* reader, uint32_t* out_len) {
    uint32_t vlen = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return nullptr;
    auto* buf = static_cast<char*>(malloc(vlen + 1));
    if (!buf) return nullptr;
    mpack_read_bytes(reader, buf, vlen);
    mpack_done_str(reader);
    buf[vlen] = '\0';
    if (out_len) *out_len = vlen;
    return buf;
}

tl_error_code apply_bext_value(mpack_reader_t* reader, TagLib::File* file) {
    mpack_type_t type = mpack_peek_tag(reader).type;
    if (type == mpack_type_nil) {
        mpack_expect_nil(reader);
        set_bext(file, TagLib::ByteVector());
        return TL_SUCCESS;
    }
    if (type != mpack_type_bin) {
        mpack_discard(reader);
        return TL_SUCCESS;
    }

    uint32_t len = mpack_expect_bin(reader);
    auto* buffer = static_cast<char*>(malloc(len ? len : 1));
    if (!buffer) return TL_ERROR_MEMORY_ALLOCATION;
    mpack_read_bytes(reader, buffer, len);
    mpack_done_bin(reader);
    set_bext(file, TagLib::ByteVector(buffer, len));
    free(buffer);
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
        mpack_discard(reader);
        return TL_SUCCESS;
    }

    uint32_t len = 0;
    char* buffer = read_owned_str(reader, &len);
    if (!buffer) return TL_ERROR_MEMORY_ALLOCATION;
    set_ixml(file, TagLib::String(std::string(buffer, len), TagLib::String::UTF8));
    free(buffer);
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
    TagLib::File* file, const uint8_t* data, size_t len)
{
    if (!is_bwf_file(file)) return TL_SUCCESS;

    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    for (uint32_t i = 0; i < map_count; i++) {
        std::array<char, 256> key{};
        uint32_t klen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) break;
        if (klen >= key.size()) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
        mpack_read_bytes(&reader, key.data(), klen);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) break;
        key[klen] = '\0';

        tl_error_code result = TL_SUCCESS;
        if (std::strcmp(key.data(), "bextData") == 0) {
            result = apply_bext_value(&reader, file);
        } else if (std::strcmp(key.data(), "ixml") == 0) {
            result = apply_ixml_value(&reader, file);
        } else {
            mpack_discard(&reader);
        }
        if (result != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return result;
        }
    }

    mpack_done_map(&reader);
    mpack_error_t error = mpack_reader_destroy(&reader);
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}
