/**
 * @fileoverview WASI C++ shim - read half.
 *
 * Reads TagLib state into the MessagePack snapshot: properties, derived audio
 * fields, pictures, ratings, chapters, BWF, ID3-strip flags, and numeric
 * mirrors. Split out of taglib_shim.cpp (taglib-1zc.b6d).
 */

#include "taglib_shim.h"
#include "taglib_shim_common.h"
#include "taglib_live_bridge.h"
#include "core/vector_stream.h"
#include "taglib_pictures.h"
#include "taglib_ratings.h"
#include "taglib_chapters.h"
#include "taglib_synchronized.h"
#include "taglib_bwf.h"
#include "taglib_id3_strip.h"
#include "taglib_id3v2_frames.h"
#include "taglib_tag_scalar.h"
#include "taglib_audio_props.h"
#include "taglib_mp4_freeform.h"
#include "taglib_mp4_items.h"
#include "taglib_mp4_genre.h"
#include "core/taglib_core.h"

#include <array>
#include <exception>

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

#include <memory>
#include <cstring>
#include <cstdlib>


#include <string>

static void write_mpack_string(mpack_writer_t* w, const TagLib::String& s) {
    std::string utf8 = s.to8Bit(true);
    mpack_write_str(w, utf8.c_str(), static_cast<uint32_t>(utf8.size()));
}

// The PropertyMap crosses the boundary untouched: TagLib decides how the
// properties are stored. Narrowing a pair into number + total is the typed
// surface's job and happens in src/utils/tag-mapping.ts, additively.

// Legacy raw-read ABI only: the old tl_read_tags MessagePack shape carried
// synthetic numeric mirrors alongside the property map. The live handle reads
// its scalars from `_tag` and must not emit them.
struct NumericMirror {
    const char* prop_key;
    const char* out_key;
    int value = 0;
    bool emit = false;
};

struct PayloadData {
    uint32_t count = 0;
    std::array<NumericMirror, 2> mirrors{{
        {"DATE", "year", 0, false},
        {"TRACKNUMBER", "track", 0, false},
    }};
    std::vector<taglib_wasm::MP4FreeformEntry> freeform_entries;
    std::vector<taglib_wasm::MP4ItemValue> item_values;
    uint32_t pic_count = 0;
    uint32_t rating_count = 0;
    uint32_t chapter_count = 0;
    uint32_t synchronized_keys = 0;
    uint32_t bwf_keys = 0;
    uint32_t id3_strip_keys = 0;
    ExtendedAudioInfo ext_info = {0, "", "", false, 0, 0, false, 0, nullptr};
};

uint32_t count_properties(const TagLib::PropertyMap& props) {
    // Every native entry crosses, including an empty value list: the empty
    // list is a real PropertyMap state (alias precedence decides its meaning
    // above the binding).
    return static_cast<uint32_t>(props.size());
}

void build_numeric_mirrors(const TagLib::PropertyMap& props,
                           std::array<NumericMirror, 2>& mirrors,
                           uint32_t& count) {
    for (auto& mirror : mirrors) {
        auto it = props.find(mirror.prop_key);
        if (it == props.end() || it->second.isEmpty()) continue;
        const int narrowed = it->second.front().toInt();
        if (narrowed <= 0) continue;
        mirror.value = narrowed;
        mirror.emit = true;
        count++;
    }
}

PayloadData collect_payload(TagLib::File* file, const TagLib::PropertyMap& props,
                            TagLib::AudioProperties* audio,
                            bool legacy_mirrors) {
    PayloadData payload;
    payload.count = count_properties(props);
    if (audio) payload.count += 5;

    payload.freeform_entries =
        taglib_wasm::collect_mp4_freeform_entries(file);
    if (!payload.freeform_entries.empty()) payload.count++;

    payload.item_values = taglib_wasm::collect_mp4_item_values(file);
    if (!payload.item_values.empty()) payload.count++;

    payload.pic_count = count_pictures(file);
    if (payload.pic_count > 0) payload.count++;
    payload.rating_count = count_ratings(file);
    if (payload.rating_count > 0) payload.count++;
    payload.chapter_count = count_chapters(file);
    if (payload.chapter_count > 0) payload.count++;
    payload.synchronized_keys = count_synchronized_keys(file);
    payload.count += payload.synchronized_keys;
    payload.bwf_keys = count_bwf_keys(file);
    payload.count += payload.bwf_keys;
    payload.id3_strip_keys = count_id3_strip_keys(file);
    payload.count += payload.id3_strip_keys;

    if (legacy_mirrors) build_numeric_mirrors(props, payload.mirrors,
                                              payload.count);
    if (audio) {
        payload.ext_info = get_extended_audio_info(file, audio);
        payload.count += count_extended_audio_fields(payload.ext_info);
    }
    return payload;
}

void write_string_list(mpack_writer_t* writer,
                       const TagLib::StringList& values) {
    if (values.size() == 1) {
        write_mpack_string(writer, values.front());
        return;
    }
    mpack_start_array(writer, static_cast<uint32_t>(values.size()));
    for (const auto& value : values) write_mpack_string(writer, value);
    mpack_finish_array(writer);
}

void write_property_entry(
    mpack_writer_t* writer,
    const std::pair<const TagLib::String, TagLib::StringList>& entry) {
    const std::string prop_key = entry.first.to8Bit(true);
    // Length-aware and key-verbatim: the native PropertyMap spelling crosses
    // unchanged (alias resolution happens once above both bindings), and a
    // key with an embedded NUL is never truncated to a different property.
    mpack_write_str(writer, prop_key.data(),
                    static_cast<uint32_t>(prop_key.size()));
    // Raw property transport is lossless, including an empty list. Every
    // value and spelling crosses verbatim; interpretation belongs to the
    // typed surface only.
    write_string_list(writer, entry.second);
}

void write_properties(mpack_writer_t* writer,
                      const TagLib::PropertyMap& props) {
    for (const auto& entry : props) write_property_entry(writer, entry);
}

void write_mp4_items(mpack_writer_t* writer,
                     const std::vector<taglib_wasm::MP4ItemValue>& items) {
    if (items.empty()) return;
    mpack_write_cstr(writer, "_mp4Items");
    mpack_start_map(writer, static_cast<uint32_t>(items.size()));
    for (const auto& entry : items) {
        write_mpack_string(writer,
                           TagLib::String(entry.name, TagLib::String::UTF8));
        mpack_start_map(writer, 1);
        mpack_write_cstr(writer, "value");
        write_mpack_string(writer,
                           TagLib::String(entry.value, TagLib::String::UTF8));
        mpack_finish_map(writer);
    }
    mpack_finish_map(writer);
}

void write_freeform(
    mpack_writer_t* writer,
    const std::vector<taglib_wasm::MP4FreeformEntry>& entries) {
    if (entries.empty()) return;
    mpack_write_cstr(writer, "_mp4Freeform");
    mpack_start_array(writer, static_cast<uint32_t>(entries.size()));
    for (const auto& entry : entries) {
        mpack_start_map(writer, 4);
        mpack_write_cstr(writer, "mean");
        write_mpack_string(writer,
                           TagLib::String(entry.mean, TagLib::String::UTF8));
        mpack_write_cstr(writer, "name");
        write_mpack_string(writer,
                           TagLib::String(entry.name, TagLib::String::UTF8));
        mpack_write_cstr(writer, "type");
        mpack_write_uint(writer, static_cast<uint32_t>(entry.type));
        mpack_write_cstr(writer, "value");
        mpack_write_bin(writer, entry.value.data(),
                        static_cast<uint32_t>(entry.value.size()));
        mpack_finish_map(writer);
    }
    mpack_finish_array(writer);
}

void write_mirrors(mpack_writer_t* writer,
                   const std::array<NumericMirror, 2>& mirrors) {
    for (const auto& mirror : mirrors) {
        if (!mirror.emit) continue;
        mpack_write_cstr(writer, mirror.out_key);
        mpack_write_uint(writer, static_cast<uint32_t>(mirror.value));
    }
}

void write_tag_scalars(mpack_writer_t* writer, TagLib::File* file) {
    TagLib::Tag* tag = file->tag();
    if (tag == nullptr) return;
    mpack_write_cstr(writer, "_tag");
    mpack_start_map(writer, 7);
    mpack_write_cstr(writer, "title");
    write_mpack_string(writer, tag->title());
    mpack_write_cstr(writer, "artist");
    write_mpack_string(writer, tag->artist());
    mpack_write_cstr(writer, "album");
    write_mpack_string(writer, tag->album());
    mpack_write_cstr(writer, "comment");
    write_mpack_string(writer, taglib_wasm::read_file_comment(file));
    mpack_write_cstr(writer, "genre");
    write_mpack_string(writer, tag->genre());
    mpack_write_cstr(writer, "year");
    mpack_write_uint(writer, tag->year());
    mpack_write_cstr(writer, "track");
    mpack_write_uint(writer, tag->track());
    mpack_finish_map(writer);
}

void write_audio(mpack_writer_t* writer, const TagLib::AudioProperties* audio,
                 const ExtendedAudioInfo& ext_info) {
    mpack_write_cstr(writer, "bitrate");
    mpack_write_uint(writer, audio->bitrate());
    mpack_write_cstr(writer, "sampleRate");
    mpack_write_uint(writer, audio->sampleRate());
    mpack_write_cstr(writer, "channels");
    mpack_write_uint(writer, audio->channels());
    mpack_write_cstr(writer, "length");
    mpack_write_uint(writer, audio->lengthInSeconds());
    mpack_write_cstr(writer, "lengthMs");
    mpack_write_uint(writer, audio->lengthInMilliseconds());
    encode_extended_audio(writer, ext_info);
}

static tl_error_code encode_file_to_msgpack(TagLib::File* file,
                                            uint8_t** out_buf, size_t* out_size,
                                            bool legacy_mirrors) {
    TagLib::PropertyMap props = file->properties();
    TagLib::AudioProperties* audio = file->audioProperties();

    PayloadData payload = collect_payload(file, props, audio, legacy_mirrors);
    if (file->tag() != nullptr) payload.count++;

    mpack_writer_t writer;
    char* data = nullptr;
    size_t size = 0;
    mpack_writer_init_growable(&writer, &data, &size);
    mpack_start_map(&writer, payload.count);

    write_properties(&writer, props);
    write_tag_scalars(&writer, file);
    write_mp4_items(&writer, payload.item_values);
    write_freeform(&writer, payload.freeform_entries);
    write_mirrors(&writer, payload.mirrors);
    if (audio) write_audio(&writer, audio, payload.ext_info);
    if (payload.pic_count > 0) encode_pictures(&writer, file);
    if (payload.rating_count > 0) encode_ratings(&writer, file);
    if (payload.chapter_count > 0) encode_chapters(&writer, file);
    if (payload.synchronized_keys > 0)
        encode_synchronized_keys(&writer, file);
    encode_bwf(&writer, file);
    encode_id3_strip(&writer, file);

    mpack_finish_map(&writer);
    if (mpack_writer_error(&writer) != mpack_ok) {
        mpack_writer_destroy(&writer);
        return TL_ERROR_SERIALIZE_FAILED;
    }
    mpack_writer_destroy(&writer);
    *out_buf = reinterpret_cast<uint8_t*>(data);
    *out_size = size;
    return TL_SUCCESS;
}

static tl_error_code read_from_buffer(const uint8_t* buf, size_t len,
                                      tl_format format,
                                      uint8_t** out_buf, size_t* out_size) {
    try {
        taglib_wasm::VectorStream stream(
            std::span<const char>(reinterpret_cast<const char*>(buf), len));

        if (format == TL_FORMAT_AUTO) {
            format = tl_detect_format(buf, len);
        }

        std::unique_ptr<TagLib::File> file(create_file_for_format(format, &stream));

        if (file && file->isValid()) {
            // MP4 genre precedence: the string ©gen beats a preceding gnre
            // (taglib-lna2). Reads and the write model share this snapshot, so
            // normalizing at open covers both halves.
            taglib_wasm::resolve_mp4_genre_precedence(file.get());
            return encode_file_to_msgpack(file.get(), out_buf, out_size, true);
        }

        file.reset();
        TagLib::FileRef ref(&stream);
        if (ref.isNull()) return TL_ERROR_PARSE_FAILED;
        taglib_wasm::resolve_mp4_genre_precedence(ref.file());
        return encode_file_to_msgpack(ref.file(), out_buf, out_size, true);
    } catch (const std::exception&) {
        return TL_ERROR_PARSE_FAILED;
    }
}

static tl_error_code read_from_path(const char* path,
                                    uint8_t** out_buf, size_t* out_size) {
    try {
        TagLib::FileRef ref(path);
        if (ref.isNull()) return TL_ERROR_IO_READ;

        // Same rule in path mode (no bytes held by the TS layer here, which is
        // why the fix lives in this boundary rather than above it).
        taglib_wasm::resolve_mp4_genre_precedence(ref.file());
        return encode_file_to_msgpack(ref.file(), out_buf, out_size, true);
    } catch (const std::exception&) {
        return TL_ERROR_PARSE_FAILED;
    }
}

namespace taglib_wasm {

tl_error_code encode_snapshot(TagLib::File* file, uint8_t** out_buf,
                              size_t* out_size) {
    if (file == nullptr || out_buf == nullptr || out_size == nullptr)
        return TL_ERROR_INVALID_INPUT;
    return encode_file_to_msgpack(file, out_buf, out_size, false);
}

} // namespace taglib_wasm

extern "C" {

tl_error_code taglib_read_shim(const char* path, const uint8_t* buf, size_t len,
                               tl_format format, uint8_t** out_buf, size_t* out_size) {
    if (!out_buf || !out_size) {
        return TL_ERROR_INVALID_INPUT;
    }

    *out_buf = nullptr;
    *out_size = 0;

    if (path && path[0] != '\0') {
        return read_from_path(path, out_buf, out_size);
    } else if (buf && len > 0) {
        return read_from_buffer(buf, len, format, out_buf, out_size);
    } else {
        return TL_ERROR_INVALID_INPUT;
    }
}

} // extern "C"
