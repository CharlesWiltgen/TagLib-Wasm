/**
 * @fileoverview WASI C++ shim - read half.
 *
 * Reads TagLib state into the MessagePack snapshot: properties, derived audio
 * fields, pictures, ratings, chapters, BWF, ID3-strip flags, and numeric
 * mirrors. Split out of taglib_shim.cpp (taglib-1zc.b6d).
 */

#include "taglib_shim.h"
#include "taglib_shim_common.h"
#include "core/vector_stream.h"
#include "taglib_pictures.h"
#include "taglib_ratings.h"
#include "taglib_chapters.h"
#include "taglib_synchronized.h"
#include "taglib_bwf.h"
#include "taglib_id3_strip.h"
#include "taglib_id3v2_frames.h"
#include "taglib_audio_props.h"
#include "taglib_mp4_atoms.h"
#include "taglib_mp4_freeform.h"
#include "taglib_mp4_items.h"
#include "taglib_id3_duplicate.h"
#include "taglib_union_read.h"
#include "taglib_owner_table.h"
#include "taglib_asf_multi_value.h"
#include "taglib_asf_properties.h"
#include "taglib_mp4_advisory.h"
#include "taglib_mp4_genre.h"
#include "core/taglib_core.h"

#include <array>
#include <exception>
#include <dsffile.h>
#include <dsdifffile.h>
#include <fileref.h>
#include <mpegfile.h>
#include <trueaudiofile.h>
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

// NOTE: there is deliberately no int-pair SPLIT here any more. (The
// write-side fold lives in taglib_intpair.h and runs before the save.)
//
// The shim used to rewrite an "n/total" TRACKNUMBER into TRACKNUMBER + TRACKTOTAL
// on read for MPEG/MP4 and merge it back on write. Emscripten never did, so the
// SAME FILE reported trackNumber "3" + totalTracks 12 on one backend and "3/12"
// on the other — and once the raw string became a public typed field, the same
// input produced different FILES per backend (taglib-asg, taglib-febo).
//
// The raw string is now canonical everywhere: the PropertyMap crosses this layer
// untouched and TagLib decides how to store it, so both backends agree by
// construction rather than by us keeping two transformations in sync. Narrowing
// a pair into number + total is the typed surface's job and happens in
// src/utils/tag-mapping.ts, where it is additive and cannot destroy the raw value.

struct NumericMirror {
    const char* prop_key;
    const char* out_key;
    int value = 0;
    bool emit = false;
};

struct PayloadData {
    uint32_t count = 0;
    // The property-surface mirrors: the primary map's DATE/TRACKNUMBER, which
    // `getProperties()` reports as those keys.
    std::array<NumericMirror, 2> mirrors{{
        {"DATE", "year", 0, false},
        {"TRACKNUMBER", "track", 0, false},
    }};
    // The union's numeric SCALARS (`tag().year`/`tag().track`): internal keys,
    // never properties. A value living in a secondary tag (ID3v1 under ID3v2)
    // must not masquerade as the primary map's TRACKNUMBER.
    std::array<NumericMirror, 2> scalar_mirrors{{
        {"DATE", "_scalarYear", 0, false},
        {"TRACKNUMBER", "_scalarTrack", 0, false},
    }};
    std::vector<std::pair<std::string, TagLib::StringList>> foreign_items;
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
    uint32_t count = 0;
    for (const auto& [key, values] : props) {
        if (!values.isEmpty()) count++;
    }
    return count;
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

/** The union's numeric scalars under their internal keys. */
void build_scalar_mirrors(
    const TagLib::PropertyMap& props,
    const taglib_wasm::UnionNumericSurface& numeric,
    std::array<NumericMirror, 2>& mirrors, uint32_t& count) {
    for (auto& mirror : mirrors) {
        // TagUnion::numberUnion semantics; the merged DATE fallback keeps an
        // ASF lowercase "date" visible to `tag().year` (TagWrapper parity).
        int narrowed = mirror.prop_key[0] == 'D'
                           ? static_cast<int>(numeric.year)
                           : static_cast<int>(numeric.track);
        if (narrowed <= 0) {
            auto it = props.find(mirror.prop_key);
            if (it != props.end() && !it->second.isEmpty())
                narrowed = it->second.front().toInt();
        }
        if (narrowed <= 0) continue;
        mirror.value = narrowed;
        mirror.emit = true;
        count++;
    }
}

/**
 * The LOADED owner class's intrinsic pair-validation capability (plan §C).
 * Emitted in the snapshot so the WASI adapter answers from the file it opened,
 * never from a fixed-window byte re-classification. The classification itself
 * lives in taglib_write_delta.h's single owner taxonomy, which the Embind
 * capability classifier consumes too.
 */
const char* pair_validation_name(TagLib::File* file) {
    return taglib_wasm::pair_validation_name(file);
}

PayloadData collect_payload(TagLib::File* file, const TagLib::PropertyMap& props,
                            TagLib::AudioProperties* audio) {
    PayloadData payload;
    payload.count = count_properties(props);
    payload.count += 1;  // _basicSurface
    payload.count += 1;  // _basicSurfaceMulti
    payload.count += 1;  // _pairValidation
    payload.count += 2;  // _ownerInfo, _tags
    if (audio) payload.count += 5;

    payload.foreign_items = collect_mp4_foreign_items(file);
    payload.count += static_cast<uint32_t>(payload.foreign_items.size());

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

    build_numeric_mirrors(props, payload.mirrors, payload.count);
    build_scalar_mirrors(props, taglib_wasm::union_numeric_projection(file),
                         payload.scalar_mirrors, payload.count);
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
    if (entry.second.isEmpty()) return;
    std::string prop_key = entry.first.to8Bit(true);
    const FieldMapping* mapping = find_by_prop(prop_key.c_str());
    const char* out_key = mapping ? mapping->camel : prop_key.c_str();
    mpack_write_cstr(writer, out_key);

    if (mapping && mapping->type == FieldType::Boolean) {
        TagLib::String raw = entry.second.front();
        write_mpack_string(writer, raw == "1" || raw == "true" ? "1" : "0");
        return;
    }
    write_string_list(writer, entry.second);
}

void write_properties(mpack_writer_t* writer,
                      const TagLib::PropertyMap& props) {
    for (const auto& entry : props) write_property_entry(writer, entry);
}

/**
 * The multiplicity provenance of the scalar surface: the wire keys whose
 * selected owner entry holds more than one value, under the same camel-case
 * mapping write_basic_surface uses.
 */
void write_basic_surface_multi(mpack_writer_t* writer,
                               const TagLib::StringList& multiValueKeys) {
    mpack_write_cstr(writer, "_basicSurfaceMulti");
    mpack_start_array(writer, static_cast<uint32_t>(multiValueKeys.size()));
    for (const auto& key : multiValueKeys) {
        const std::string prop_key = key.to8Bit(true);
        const FieldMapping* mapping = find_by_prop(prop_key.c_str());
        mpack_write_cstr(writer, mapping ? mapping->camel : prop_key.c_str());
    }
    mpack_finish_array(writer);
}

void write_basic_surface(mpack_writer_t* writer,
                         const TagLib::PropertyMap& scalars) {
    uint32_t entries = 0;
    for (const auto& [key, values] : scalars) {
        (void)key;
        if (!values.isEmpty()) entries++;
    }
    mpack_write_cstr(writer, "_basicSurface");
    mpack_start_map(writer, entries);
    for (const auto& [key, values] : scalars) {
        if (values.isEmpty()) continue;
        const std::string prop_key = key.to8Bit(true);
        const FieldMapping* mapping = find_by_prop(prop_key.c_str());
        mpack_write_cstr(writer, mapping ? mapping->camel : prop_key.c_str());
        write_mpack_string(writer, values.front());
    }
    mpack_finish_map(writer);
}

/** The loaded file's physical owners: one entry per tag, union order. */
void write_owner_info(mpack_writer_t* writer, TagLib::File* file) {
    const std::vector<taglib_wasm::OwnerInfo> owners =
        taglib_wasm::owner_infos(file);
    mpack_write_cstr(writer, "_ownerInfo");
    mpack_start_array(writer, static_cast<uint32_t>(owners.size()));
    for (const auto& owner : owners) {
        mpack_start_map(writer, 4);
        mpack_write_cstr(writer, "name");
        mpack_write_cstr(writer, owner.name);
        mpack_write_cstr(writer, "kind");
        mpack_write_cstr(writer, taglib_wasm::owner_name(owner.kind));
        mpack_write_cstr(writer, "property");
        mpack_write_bool(writer, owner.propertyOwner);
        mpack_write_cstr(writer, "primary");
        mpack_write_bool(writer, owner.primary);
        mpack_finish_map(writer);
    }
    mpack_finish_array(writer);
}

/** One raw PropertyMap: exact wire keys, never the camel-case read surface. */
void write_raw_properties(mpack_writer_t* writer,
                          const TagLib::PropertyMap& props) {
    uint32_t entries = 0;
    for (const auto& entry : props) {
        if (!entry.second.isEmpty()) entries++;
    }
    mpack_start_map(writer, entries);
    for (const auto& [key, values] : props) {
        if (values.isEmpty()) continue;
        write_mpack_string(writer, key);
        write_string_list(writer, values);
    }
    mpack_finish_map(writer);
}

/** Each owner's own PropertyMap, the faithful per-tag structure (§1). */
void write_owner_tags(mpack_writer_t* writer, TagLib::File* file,
                      const TagLib::PropertyMap& primaryProps) {
    const std::vector<taglib_wasm::OwnerInfo> owners =
        taglib_wasm::owner_infos(file);
    uint32_t present = 0;
    for (const auto& owner : owners) {
        if (owner.present) present++;
    }
    mpack_write_cstr(writer, "_tags");
    mpack_start_map(writer, present);
    for (const auto& owner : owners) {
        if (!owner.present) continue;
        mpack_write_cstr(writer, owner.name);
        const TagLib::PropertyMap props =
            owner.primary ? primaryProps : owner.tag->properties();
        write_raw_properties(writer, props);
    }
    mpack_finish_map(writer);
}

void write_foreign_items(
    mpack_writer_t* writer,
    const std::vector<std::pair<std::string, TagLib::StringList>>& items) {
    for (const auto& [name, values] : items) {
        mpack_write_cstr(writer, name.c_str());
        write_string_list(writer, values);
    }
}

void write_mp4_items(mpack_writer_t* writer,
                     const std::vector<taglib_wasm::MP4ItemValue>& items) {
    if (items.empty()) return;
    mpack_write_cstr(writer, "_mp4Items");
    mpack_start_map(writer, static_cast<uint32_t>(items.size()));
    for (const auto& entry : items) {
        write_mpack_string(writer,
                           TagLib::String(entry.name, TagLib::String::UTF8));
        mpack_start_map(writer, entry.property.empty() ? 1 : 2);
        mpack_write_cstr(writer, "value");
        write_mpack_string(writer,
                           TagLib::String(entry.value, TagLib::String::UTF8));
        if (!entry.property.empty()) {
            mpack_write_cstr(writer, "property");
            write_mpack_string(
                writer,
                TagLib::String(entry.property, TagLib::String::UTF8));
        }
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
                                            uint8_t** out_buf, size_t* out_size) {
    // properties() is the owning tag's own map (TagLib semantics); the scalar
    // surface below is a separate, per-tag read and neither one feeds a write.
    TagLib::PropertyMap props = file->properties();
    taglib_wasm::merge_asf_unsupported_properties(file, props);
    taglib_wasm::merge_mp4_rtng_advisory(file, props);
    const taglib_wasm::UnionScalarSurface scalars =
        taglib_wasm::union_read_surface(file, taglib_wasm::kScalarReadFields,
                                        taglib_wasm::kScalarReadFieldCount);
    TagLib::AudioProperties* audio = file->audioProperties();

    PayloadData payload = collect_payload(file, props, audio);

    mpack_writer_t writer;
    char* data = nullptr;
    size_t size = 0;
    mpack_writer_init_growable(&writer, &data, &size);
    mpack_start_map(&writer, payload.count);

    write_properties(&writer, props);
    write_owner_info(&writer, file);
    write_owner_tags(&writer, file, props);
    write_basic_surface(&writer, scalars.values);
    write_basic_surface_multi(&writer, scalars.multiValueKeys);
    mpack_write_cstr(&writer, "_pairValidation");
    write_mpack_string(&writer, TagLib::String(pair_validation_name(file)));
    write_foreign_items(&writer, payload.foreign_items);
    write_mp4_items(&writer, payload.item_values);
    write_freeform(&writer, payload.freeform_entries);
    write_mirrors(&writer, payload.mirrors);
    write_mirrors(&writer, payload.scalar_mirrors);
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
            return encode_file_to_msgpack(file.get(), out_buf, out_size);
        }

        file.reset();
        TagLib::FileRef ref(&stream);
        if (ref.isNull()) return TL_ERROR_PARSE_FAILED;
        taglib_wasm::resolve_mp4_genre_precedence(ref.file());
        return encode_file_to_msgpack(ref.file(), out_buf, out_size);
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
        return encode_file_to_msgpack(ref.file(), out_buf, out_size);
    } catch (const std::exception&) {
        return TL_ERROR_PARSE_FAILED;
    }
}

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
