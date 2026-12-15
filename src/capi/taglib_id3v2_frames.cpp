#include "taglib_id3v2_frames.h"
#include "core/taglib_msgpack_safe.h"

#include <tfile.h>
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

    // The live tag, not hasID3v2Tag(): that tests the on-disk location
    // (mpegfile.cpp:462-465), while read() ends with ID3v2Tag(true)
    // (mpegfile.cpp:510-512). On a tagless file the live tag is where a
    // pending raw write lives, and where a pending removal must apply.
    std::vector<TagLib::ID3v2::Frame*> matched;
    TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag();
    if (tag && (!has_filter || filter_len == 4)) {
        for (const auto& frame : tag->frameList()) {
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
        // Frame::render() always emits the 10-byte v2.3/v2.4 header (the
        // frame's current header version may still be the source tag's 2.2
        // while headerSize() reports 6). The rendered field data is frame->size().
        TagLib::ByteVector body = rendered.mid(rendered.size() - frame->size());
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

static tl_error_code apply_frame_set(
    TagLib::MPEG::File* mpeg, const char id[4],
    const std::vector<TagLib::ByteVector>& bodies)
{
    TagLib::ByteVector idBv(id, 4);
    if (bodies.empty()) {
        // Same live-tag rule as the reader above: a removal must reach a frame
        // that only exists on the in-memory tag.
        if (TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag()) {
            tag->removeFrames(idBv);
        }
        return TL_SUCCESS;
    }
    // Construct every frame before replacing anything: a failed construction
    // must leave the tag untouched (and must not create an empty ID3v2 tag).
    std::vector<TagLib::ID3v2::Frame*> frames;
    frames.reserve(bodies.size());
    for (const auto& body : bodies) {
        TagLib::ID3v2::Frame* frame = create_id3v2_frame(idBv, body);
        if (frame == nullptr) {
            for (TagLib::ID3v2::Frame* built : frames) delete built;
            return TL_ERROR_INVALID_INPUT;
        }
        frames.push_back(frame);
    }
    TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag(true);
    tag->removeFrames(idBv);
    for (TagLib::ID3v2::Frame* frame : frames) tag->addFrame(frame);
    return TL_SUCCESS;
}

// Reads one `{frameId: [bin, ...]}` map entry and applies it (MP3 only; for
// non-MP3 files the entry is still fully parsed so the reader stays in sync,
// but application is skipped, matching the silent-skip idiom of other
// modules). Returns TL_ERROR_PARSE_FAILED on malformed input; the caller is
// responsible for destroying the reader and propagating the failure.
static tl_error_code parse_one_frame_entry(
    mpack_reader_t* reader, TagLib::MPEG::File* mpeg)
{
    uint32_t idlen = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return TL_SUCCESS;
    std::array<char, 5> frame_id{};
    if (idlen != 4) return TL_ERROR_PARSE_FAILED;
    mpack_read_bytes(reader, frame_id.data(), 4);
    mpack_done_str(reader);
    frame_id[4] = '\0';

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

    if (mpeg) return apply_frame_set(mpeg, frame_id.data(), bodies);
    return TL_SUCCESS;
}

// Parses the id3v2Frames value (a `{frameId: [bin, ...]}` map) and applies
// each per-ID frame set to file. Non-MP3 files: still parses every entry
// below to keep the reader in sync, but skips application, matching the
// silent-skip idiom of other modules. Returns TL_ERROR_PARSE_FAILED on
// malformed input; the caller is responsible for destroying the reader.
static tl_error_code apply_id3v2_frames_map(
    mpack_reader_t* reader, TagLib::File* file)
{
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (mpack_tag_t tag = mpack_peek_tag(reader); tag.type != mpack_type_map) {
        taglib_wasm::discard_value(reader);
        return TL_SUCCESS;
    }

    uint32_t id_count = mpack_expect_map(reader);
    for (uint32_t j = 0; j < id_count; j++) {
        if (const tl_error_code rc = parse_one_frame_entry(reader, mpeg);
            rc != TL_SUCCESS) {
            return rc;
        }
        if (mpack_reader_error(reader) != mpack_ok) break;
    }
    mpack_done_map(reader);
    return TL_SUCCESS;
}

tl_error_code apply_id3v2_frames_from_msgpack(
    TagLib::File* file, const uint8_t* data, size_t len)
{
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
        if (const tl_error_code rc = apply_id3v2_frames_map(&reader, file);
            rc != TL_SUCCESS) {
            mpack_reader_destroy(&reader);
            return rc;
        }
    }

    mpack_done_map(&reader);
    mpack_error_t error = mpack_reader_destroy(&reader);
    if (!found) return TL_SUCCESS;
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}
