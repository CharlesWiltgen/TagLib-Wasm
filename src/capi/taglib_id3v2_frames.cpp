#include "taglib_id3v2_frames.h"
#include "taglib_shim.h"
#include "core/taglib_msgpack_safe.h"
#include "core/vector_stream.h"

#include <tfile.h>
#include <fileref.h>
#include <tbytevector.h>
#include <mpeg/mpegfile.h>
#include <mpeg/id3v2/id3v2tag.h>
#include <mpeg/id3v2/id3v2frame.h>
#include <mpeg/id3v2/id3v2synchdata.h>
#include <mpeg/id3v2/frames/unknownframe.h>

#include <array>
#include <cstddef>
#include <cstring>
#include <memory>
#include <set>
#include <string>
#include <string_view>
#include <vector>

// taglib-b67: MPEG::File::save()'s default Duplicate mode synchronizes
// ID3v1<->ID3v2 through TagLib::Tag's typed getters/setters (title(),
// artist(), ...), not through raw frame bytes. Each of these getters reads
// exactly one ID3v2 frame ID (see id3v2tag.cpp title()/artist()/album()/
// comment()/genre()/year()/track()). If a raw UnknownFrame is written to one
// of these IDs, the typed getter can't decode it and reads back "" — and if
// the paired ID3v1 field is also empty, the sync calls setTitle("") (etc.),
// which ID3v2::Tag::setTextFrame() treats as "delete this frame" instead of
// leaving the raw bytes alone. A raw write to any OTHER frame ID (PRIV,
// RGAD, SYTC, ...) is invisible to Tag's typed interface and can never
// trigger this, so only these IDs need the DoNotDuplicate escape hatch.
// Twin of ID3V1_MAPPED_FRAME_IDS in build/taglib_embind.cpp — keep in sync.
static const std::set<std::string, std::less<>> ID3V1_MAPPED_FRAME_IDS = {
    "TIT2", "TPE1", "TALB", "COMM", "TCON", "TDRC", "TRCK",
};

// v2.4 frame header layout: bytes 0-3 ID, 4-7 syncsafe size, 8-9 flags.
static uint16_t frame_flags(const TagLib::ByteVector& rendered) {
    if (rendered.size() < 10) return 0;
    return static_cast<uint16_t>(
        (std::to_integer<uint8_t>(static_cast<std::byte>(rendered[8])) << 8) |
        std::to_integer<uint8_t>(static_cast<std::byte>(rendered[9])));
}

static bool frame_matches_filter(const TagLib::ID3v2::Frame* frame,
                                   const char* filter, bool has_filter,
                                   size_t filter_len)
{
    if (!has_filter) return true;
    if (filter_len != 4) return false;
    TagLib::ByteVector id = frame->frameID();
    return id.size() == 4 && std::memcmp(id.data(), filter, 4) == 0;
}

tl_error_code read_id3v2_frames_to_msgpack(
    TagLib::File* file, const char* id_filter,
    uint8_t** out_buf, size_t* out_size)
{
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (!mpeg) return TL_ERROR_UNSUPPORTED_FORMAT;

    size_t filter_len = 0;
    if (id_filter) {
        while (filter_len < 5 && id_filter[filter_len] != '\0') ++filter_len;
    }
    const bool has_filter = filter_len > 0;

    std::vector<TagLib::ID3v2::Frame*> matched;
    if (mpeg->hasID3v2Tag() && (!has_filter || filter_len == 4)) {
        for (const auto& frame : mpeg->ID3v2Tag()->frameList()) {
            if (frame_matches_filter(frame, id_filter, has_filter, filter_len))
                matched.push_back(frame);
        }
    }

    char* buf = nullptr;
    size_t used = 0;
    mpack_writer_t writer;
    mpack_writer_init_growable(&writer, &buf, &used);

    mpack_start_array(&writer, static_cast<uint32_t>(matched.size()));
    for (const auto* frame : matched) {
        TagLib::ByteVector rendered = frame->render();
        TagLib::ByteVector body = rendered.mid(frame->headerSize());
        TagLib::ByteVector id = frame->frameID();

        mpack_start_map(&writer, 3);
        mpack_write_cstr(&writer, "id");
        mpack_write_str(&writer, id.data(), static_cast<uint32_t>(id.size()));
        mpack_write_cstr(&writer, "data");
        mpack_write_bin(&writer, body.data(),
                        static_cast<uint32_t>(body.size()));
        mpack_write_cstr(&writer, "flags");
        mpack_write_u16(&writer, frame_flags(rendered));
        mpack_finish_map(&writer);
    }
    mpack_finish_array(&writer);

    if (mpack_writer_destroy(&writer) != mpack_ok) {
        if (buf) free(buf);
        return TL_ERROR_SERIALIZE_FAILED;
    }
    *out_buf = reinterpret_cast<uint8_t*>(buf);
    *out_size = used;
    return TL_SUCCESS;
}

static void apply_frame_set(TagLib::MPEG::File* mpeg, const char id[4],
                            const std::vector<TagLib::ByteVector>& bodies,
                            bool* out_needs_no_duplicate,
                            std::vector<std::string>* out_touched_mapped_ids)
{
    TagLib::ByteVector idBv(id, 4);
    const bool mapped =
        ID3V1_MAPPED_FRAME_IDS.contains(std::string_view(id, 4));
    // Report every ID3v1-mapped ID this save touched, removal included: the
    // save path must not let the Duplicate pass recreate a raw-removed frame
    // (write-intent Task 10).
    if (out_touched_mapped_ids && mapped) {
        out_touched_mapped_ids->emplace_back(id, 4);
    }
    if (bodies.empty()) {
        // Remove from the in-memory tag, whether or not the file ORIGINALLY
        // had an ID3v2 block: a typed write may have populated it in this same
        // save, and hasID3v2Tag() still reports the original on-disk location
        // (write-intent review #10).
        if (auto* tag = mpeg->ID3v2Tag(false)) tag->removeFrames(idBv);
        return;
    }
    if (mapped && out_needs_no_duplicate) {
        *out_needs_no_duplicate = true;
    }
    TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag(true);
    tag->removeFrames(idBv);
    for (const auto& body : bodies) {
        TagLib::ByteVector full;
        full.append(idBv);
        full.append(TagLib::ID3v2::SynchData::fromUInt(body.size()));
        full.append(TagLib::ByteVector("\0\0", 2));  // zero flags (v1)
        full.append(body);
        tag->addFrame(new TagLib::ID3v2::UnknownFrame(full));
    }
}

// Reads one `{frameId: [bin, ...]}` map entry and applies it (MP3 only; for
// non-MP3 files the entry is still fully parsed so the reader stays in sync,
// but application is skipped, matching the silent-skip idiom of other
// modules). Returns TL_ERROR_PARSE_FAILED on malformed input; the caller is
// responsible for destroying the reader and propagating the failure.
static tl_error_code parse_one_frame_entry(
    mpack_reader_t* reader, TagLib::MPEG::File* mpeg,
    bool* out_needs_no_duplicate,
    std::vector<std::string>* out_touched_mapped_ids,
    std::vector<std::string>* out_ids)
{
    uint32_t idlen = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return TL_SUCCESS;
    std::array<char, 5> frame_id{};
    if (idlen != 4) return TL_ERROR_PARSE_FAILED;
    mpack_read_bytes(reader, frame_id.data(), 4);
    mpack_done_str(reader);
    frame_id[4] = '\0';
    if (out_ids) out_ids->emplace_back(frame_id.data(), 4);

    const uint32_t body_count = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return TL_ERROR_PARSE_FAILED;
    if (body_count > mpack_reader_remaining(reader, nullptr)) {
        taglib_wasm::msgpack_flag_malformed(reader);
        return TL_ERROR_PARSE_FAILED;
    }
    std::vector<TagLib::ByteVector> bodies;
    bodies.reserve(body_count);
    for (uint32_t k = 0; k < body_count; k++) {
        const uint32_t blen = mpack_expect_bin(reader);
        if (mpack_reader_error(reader) != mpack_ok) break;
        if (!taglib_wasm::msgpack_has_remaining(reader, blen)) {
            taglib_wasm::msgpack_flag_malformed(reader);
            return TL_ERROR_PARSE_FAILED;
        }
        std::vector<char> body(blen);
        if (blen > 0) mpack_read_bytes(reader, body.data(), blen);
        mpack_done_bin(reader);
        bodies.emplace_back(body.data(), static_cast<unsigned int>(blen));
    }
    mpack_done_array(reader);

    if (mpeg) {
        apply_frame_set(mpeg, frame_id.data(), bodies, out_needs_no_duplicate,
                        out_touched_mapped_ids);
    }
    return TL_SUCCESS;
}

// Parses the id3v2Frames value (a `{frameId: [bin, ...]}` map) and applies
// each per-ID frame set to file. Non-MP3 files: still parses every entry
// below to keep the reader in sync, but skips application, matching the
// silent-skip idiom of other modules. Returns TL_ERROR_PARSE_FAILED on
// malformed input; the caller is responsible for destroying the reader.
static tl_error_code apply_id3v2_frames_map(
    mpack_reader_t* reader, TagLib::File* file, bool* out_needs_no_duplicate,
    std::vector<std::string>* out_touched_mapped_ids,
    std::vector<std::string>* out_ids = nullptr)
{
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (mpack_tag_t tag = mpack_peek_tag(reader); tag.type != mpack_type_map) {
        taglib_wasm::discard_value(reader);
        return TL_SUCCESS;
    }

    uint32_t id_count = mpack_expect_map(reader);
    for (uint32_t j = 0; j < id_count; j++) {
        if (parse_one_frame_entry(reader, mpeg, out_needs_no_duplicate,
                                  out_touched_mapped_ids, out_ids) !=
            TL_SUCCESS) {
            return TL_ERROR_PARSE_FAILED;
        }
        if (mpack_reader_error(reader) != mpack_ok) break;
    }
    mpack_done_map(reader);
    return TL_SUCCESS;
}

tl_error_code apply_id3v2_frames_from_msgpack(
    TagLib::File* file, const uint8_t* data, size_t len,
    bool* out_needs_no_duplicate,
    std::vector<std::string>* out_touched_mapped_ids)
{
    if (out_needs_no_duplicate) *out_needs_no_duplicate = false;
    if (out_touched_mapped_ids) out_touched_mapped_ids->clear();
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);

    uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    bool found = false;
    for (uint32_t i = 0; i < map_count; i++) {
        uint32_t klen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) break;
        std::array<char, 256> key{};
        if (klen >= key.size()) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
        mpack_read_bytes(&reader, key.data(), klen);
        mpack_done_str(&reader);
        key[klen] = '\0';

        if (std::strcmp(key.data(), "id3v2Frames") != 0) {
            taglib_wasm::discard_value(&reader);
            continue;
        }
        found = true;
        if (apply_id3v2_frames_map(&reader, file, out_needs_no_duplicate,
                                   out_touched_mapped_ids) != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
    }

    mpack_done_map(&reader);
    mpack_error_t error = mpack_reader_destroy(&reader);
    if (!found) return TL_SUCCESS;
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}

tl_error_code read_id3v2_frame_ids_from_msgpack(
    const uint8_t* data, size_t len, std::vector<std::string>* out_ids)
{
    if (!out_ids) return TL_ERROR_INVALID_INPUT;
    out_ids->clear();
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);

    const uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    for (uint32_t i = 0; i < map_count; i++) {
        uint32_t klen = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) break;
        std::array<char, 256> key{};
        if (klen >= key.size()) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
        mpack_read_bytes(&reader, key.data(), klen);
        mpack_done_str(&reader);
        key[klen] = '\0';

        if (std::strcmp(key.data(), "id3v2Frames") != 0) {
            taglib_wasm::discard_value(&reader);
            continue;
        }
        // A null file parses without applying; only the IDs are collected.
        if (apply_id3v2_frames_map(&reader, nullptr, nullptr, nullptr,
                                   out_ids) != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
    }

    mpack_done_map(&reader);
    const mpack_error_t error = mpack_reader_destroy(&reader);
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}

// C entry for taglib_boundary.c — opens the file itself (FileRef handles
// both path and in-memory stream modes), so taglib_write.cpp stays untouched
// on the read side.
extern "C" tl_error_code taglib_read_id3v2_frames_shim(
    const char* path, const uint8_t* buf, size_t len,
    const char* id_filter, uint8_t** out_buf, size_t* out_size)
{
    try {
        if (path) {
            TagLib::FileRef ref(path);
            if (ref.isNull()) return TL_ERROR_IO_READ;
            return read_id3v2_frames_to_msgpack(
                ref.file(), id_filter, out_buf, out_size);
        }
        if (!buf || len == 0) return TL_ERROR_INVALID_INPUT;
        taglib_wasm::VectorStream stream(
            std::span<const char>(reinterpret_cast<const char*>(buf), len));
        TagLib::FileRef ref(&stream);
        if (ref.isNull()) return TL_ERROR_PARSE_FAILED;
        return read_id3v2_frames_to_msgpack(
            ref.file(), id_filter, out_buf, out_size);
    } catch (...) {
        return TL_ERROR_PARSE_FAILED;
    }
}
