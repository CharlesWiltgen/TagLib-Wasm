#include "taglib_pictures.h"
#include "taglib_pictures_support.h"
#include "core/taglib_msgpack_safe.h"

#include <tfile.h>
#include <tvariant.h>
#include <tbytevector.h>
#include <tstring.h>
#include <tlist.h>
#include <tmap.h>
#include <mp4file.h>
#include <mpack/mpack.h>

#include <array>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

struct PictureTypeEntry {
    const char* name;
    uint32_t value;
};

static const std::array<PictureTypeEntry, 21> PICTURE_TYPES = {{
    {"Artist",             8},
    {"Back Cover",         4},
    {"Band",               10},
    {"Band Logo",          19},
    {"Coloured Fish",      17},
    {"Composer",           11},
    {"Conductor",          9},
    {"During Performance", 15},
    {"During Recording",   14},
    {"File Icon",          1},
    {"Front Cover",        3},
    {"Illustration",       18},
    {"Lead Artist",        7},
    {"Leaflet Page",       5},
    {"Lyricist",           12},
    {"Media",              6},
    {"Movie Screen Capture", 16},
    {"Other",              0},
    {"Other File Icon",    2},
    {"Publisher Logo",     20},
    {"Recording Location", 13},
}};

static uint32_t picture_type_to_int(const TagLib::String& name) {
    std::string utf8 = name.to8Bit(true);
    for (const auto& entry : PICTURE_TYPES) {
        if (utf8 == entry.name) return entry.value;
    }
    return 0;
}

static const char* picture_type_to_string(uint32_t value) {
    for (const auto& entry : PICTURE_TYPES) {
        if (entry.value == value) return entry.name;
    }
    return "Other";
}

uint32_t count_pictures(const TagLib::File* file) {
    auto pictures = file->complexProperties("PICTURE");
    return static_cast<uint32_t>(pictures.size());
}

void encode_pictures(mpack_writer_t* writer, TagLib::File* file) {
    auto pictures = file->complexProperties("PICTURE");
    if (pictures.isEmpty()) return;

    mpack_write_cstr(writer, "pictures");
    mpack_start_array(writer, static_cast<uint32_t>(pictures.size()));

    for (const auto& pic : pictures) {
        mpack_start_map(writer, 4);

        // mimeType
        mpack_write_cstr(writer, "mimeType");
        if (auto mimeIt = pic.find("mimeType"); mimeIt != pic.end()) {
            std::string mime = mimeIt->second.toString().to8Bit(true);
            mpack_write_str(writer, mime.c_str(),
                            static_cast<uint32_t>(mime.size()));
        } else {
            mpack_write_cstr(writer, "application/octet-stream");
        }

        // data
        mpack_write_cstr(writer, "data");
        if (auto dataIt = pic.find("data"); dataIt != pic.end()) {
            TagLib::ByteVector bv = dataIt->second.toByteVector();
            mpack_write_bin(writer, bv.data(),
                            static_cast<uint32_t>(bv.size()));
        } else {
            mpack_write_bin(writer, "", 0);
        }

        // type
        mpack_write_cstr(writer, "type");
        if (auto typeIt = pic.find("pictureType"); typeIt != pic.end()) {
            mpack_write_uint(writer, picture_type_to_int(
                typeIt->second.toString()));
        } else if (dynamic_cast<TagLib::MP4::File*>(file) != nullptr) {
            // taglib-cvr: an MP4 covr atom has no per-atom picture type, so
            // TagLib's MP4::Tag::complexProperties("PICTURE") emits no
            // "pictureType" key. covr is album art by definition; read it back
            // as Front Cover to match the Emscripten backend's getPictures()
            // (type 3, "FrontCover" for MP4) and every other format's
            // convention (ID3v2/FLAC/Xiph/ASF/APE all emit a real type).
            mpack_write_uint(writer, picture_type_to_int("Front Cover"));
        } else {
            mpack_write_uint(writer, 0);
        }

        // description
        mpack_write_cstr(writer, "description");
        if (auto descIt = pic.find("description"); descIt != pic.end()) {
            std::string desc = descIt->second.toString().to8Bit(true);
            mpack_write_str(writer, desc.c_str(),
                            static_cast<uint32_t>(desc.size()));
        } else {
            mpack_write_cstr(writer, "");
        }

        mpack_finish_map(writer);
    }

    mpack_finish_array(writer);
}

struct ParsedPicture {
    TagLib::String mimeType;
    TagLib::ByteVector data;
    uint32_t type = 0;
    TagLib::String description;
};

/** Read a msgpack str, preserving whatever length the payload carries.
 *
 * The declared length is checked against the bytes actually left in the reader
 * before allocating, so a truncated or hostile snapshot cannot force a large
 * allocation; a valid description is no longer silently erased at a fixed cap.
 */
static TagLib::String read_string(mpack_reader_t* reader) {
    const uint32_t len = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return {};

    if (!taglib_wasm::msgpack_has_remaining(reader, len)) {
        taglib_wasm::msgpack_flag_malformed(reader);
        return {};
    }
    std::string value(len, '\0');
    if (len > 0) {
        mpack_read_bytes(reader, value.data(), len);
    }
    mpack_done_str(reader);
    return TagLib::String(value, TagLib::String::UTF8);
}

static void read_picture_data(mpack_reader_t* reader,
                              TagLib::ByteVector& out) {
    const uint32_t len = mpack_expect_bin(reader);
    if (mpack_reader_error(reader) != mpack_ok) return;
    if (len > 0) {
        if (!taglib_wasm::msgpack_has_remaining(reader, len)) {
            taglib_wasm::msgpack_flag_malformed(reader);
            return;
        }
        std::vector<char> buffer(len);
        mpack_read_bytes(reader, buffer.data(), len);
        out = TagLib::ByteVector(buffer.data(), len);
    }
    mpack_done_bin(reader);
}

static void parse_picture_field(mpack_reader_t* reader,
                                ParsedPicture& picture,
                                const char* key) {
    if (std::strcmp(key, "mimeType") == 0) {
        picture.mimeType = read_string(reader);
    } else if (std::strcmp(key, "data") == 0) {
        read_picture_data(reader, picture.data);
    } else if (std::strcmp(key, "type") == 0) {
        picture.type = static_cast<uint32_t>(mpack_expect_u64(reader));
    } else if (std::strcmp(key, "description") == 0) {
        picture.description = read_string(reader);
    } else {
        taglib_wasm::discard_value(reader);
    }
}

enum class PictureParse { Ok, Malformed, ReaderError };
using enum PictureParse;

static PictureParse parse_picture_entry(mpack_reader_t* reader,
                                        uint32_t fields,
                                        ParsedPicture& picture) {
    for (uint32_t i = 0; i < fields; i++) {
        std::array<char, 64> key{};
        uint32_t len = mpack_expect_str(reader);
        if (mpack_reader_error(reader) != mpack_ok) {
            return ReaderError;
        }
        if (len >= key.size()) return Malformed;
        mpack_read_bytes(reader, key.data(), len);
        mpack_done_str(reader);
        if (mpack_reader_error(reader) != mpack_ok) {
            return ReaderError;
        }
        key[len] = '\0';

        parse_picture_field(reader, picture, key.data());
        if (mpack_reader_error(reader) != mpack_ok) {
            return ReaderError;
        }
    }

    mpack_done_map(reader);
    return Ok;
}

static TagLib::VariantMap picture_variant(const ParsedPicture& parsed) {
    TagLib::VariantMap picture;
    picture["data"] = parsed.data;
    picture["mimeType"] =
        taglib_wasm::normalize_picture_mime(parsed.mimeType);
    picture["pictureType"] = TagLib::String(
        picture_type_to_string(parsed.type), TagLib::String::UTF8);
    picture["description"] = parsed.description;
    return picture;
}

static void append_picture(TagLib::List<TagLib::VariantMap>& pictures,
                           const ParsedPicture& parsed) {
    pictures.append(picture_variant(parsed));
}

static tl_error_code parse_add_picture(mpack_reader_t* reader,
                                       TagLib::File* file) {
    if (mpack_peek_tag(reader).type != mpack_type_map) {
        taglib_wasm::discard_value(reader);
        return TL_SUCCESS;
    }
    const uint32_t fields = mpack_expect_map(reader);
    if (mpack_reader_error(reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;

    ParsedPicture parsed;
    if (parse_picture_entry(reader, fields, parsed) != Ok) {
        return TL_ERROR_PARSE_FAILED;
    }
    taglib_wasm::add_picture(file, picture_variant(parsed));
    return TL_SUCCESS;
}

static tl_error_code parse_picture_array(
    mpack_reader_t* reader, TagLib::File* file,
    const taglib_wasm::Id3v2RawOwnership* rawOwnership) {
    uint32_t count = mpack_expect_array(reader);
    TagLib::List<TagLib::VariantMap> pictures;

    for (uint32_t i = 0; i < count; i++) {
        uint32_t fields = mpack_expect_map(reader);
        if (mpack_reader_error(reader) != mpack_ok) {
            taglib_wasm::set_pictures(file, pictures, rawOwnership);
            return TL_ERROR_PARSE_FAILED;
        }

        ParsedPicture parsed;
        PictureParse result = parse_picture_entry(reader, fields, parsed);
        if (result == Malformed) {
            return TL_ERROR_PARSE_FAILED;
        }
        append_picture(pictures, parsed);
        if (result == ReaderError) {
            // Match the old parser: apply the completed list plus the partial
            // entry, then fail.
            taglib_wasm::set_pictures(file, pictures, rawOwnership);
            return TL_ERROR_PARSE_FAILED;
        }
    }

    mpack_done_array(reader);
    taglib_wasm::set_pictures(file, pictures, rawOwnership);
    return TL_SUCCESS;
}

tl_error_code apply_pictures_from_msgpack(
    TagLib::File* file, std::span<const uint8_t> data,
    const taglib_wasm::Id3v2RawOwnership* rawOwnership)
{
    mpack_reader_t reader;
    mpack_reader_init_data(
        &reader, reinterpret_cast<const char*>(data.data()), data.size());

    uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    bool found = false;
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
        key[klen] = '\0';

        if (std::strcmp(key.data(), "_addPicture") == 0) {
            found = true;
            if (tl_error_code result = parse_add_picture(&reader, file);
                result != TL_SUCCESS) {
                mpack_reader_destroy(&reader);
                return result;
            }
            continue;
        }
        if (std::strcmp(key.data(), "pictures") != 0) {
            taglib_wasm::discard_value(&reader);
            continue;
        }

        found = true;
        if (mpack_tag_t tag = mpack_peek_tag(&reader);
            tag.type != mpack_type_array) {
            taglib_wasm::discard_value(&reader);
            continue;
        }

        if (tl_error_code result =
                parse_picture_array(&reader, file, rawOwnership);
            result != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return result;
        }
    }

    mpack_done_map(&reader);
    mpack_error_t error = mpack_reader_destroy(&reader);

    if (!found) return TL_SUCCESS;
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}
