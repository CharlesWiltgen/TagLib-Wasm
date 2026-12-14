/**
 * @fileoverview ID3v1 v1.0 30-byte comment preservation.
 *
 * ID3v1::Tag::render() always writes a v1.1 comment (28 bytes + NUL + track),
 * so a file whose comment fills all 30 bytes (a v1.0 tag, no track byte) is
 * truncated by any save that re-renders the tag — including a save that only
 * changed the title. The whole 30-byte region is captured before the save and
 * patched back afterwards, but only when the caller did not change the comment
 * or the track (both legitimately reshape the tag).
 *
 * The restore is checked, never blind: a save that strips ID3v1 (an explicit
 * `id3v1: "remove"`, or a family of tags TagLib drops) leaves the trailing
 * block gone or replaced, and writing the captured bytes at the old offset
 * would overwrite audio or an APE footer. Both backends therefore restore
 * through `restore_id3v1_comment`, which verifies the saved bytes still end
 * with a TAG block first.
 *
 * Shared by the WASI live handle and the Emscripten handle so the rule cannot
 * drift between backends.
 */
#ifndef TAGLIB_ID3V1_COMMENT_H
#define TAGLIB_ID3V1_COMMENT_H

#include <array>
#include <cstddef>
#include <cstring>
#include <optional>
#include <span>
#include <string>

#include <apefile.h>
#include <flacfile.h>
#include <id3v2tag.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <tfile.h>
#include <trueaudiofile.h>
#include <wavpackfile.h>

namespace taglib_wasm {

/**
 * Whether \a file is one of the containers that owns and re-renders an ID3v1
 * tag. MPEG is the historical case; APEv2/MPC/WavPack (and FLAC/TTA) re-render
 * an existing trailing TAG block through the same 28-byte v1.1 layout, so an
 * untouched v1.0 comment would be truncated on any save without the guard.
 */
inline bool owns_id3v1(TagLib::File* file) {
    return dynamic_cast<TagLib::MPEG::File*>(file) != nullptr ||
           dynamic_cast<TagLib::APE::File*>(file) != nullptr ||
           dynamic_cast<TagLib::MPC::File*>(file) != nullptr ||
           dynamic_cast<TagLib::WavPack::File*>(file) != nullptr ||
           dynamic_cast<TagLib::TrueAudio::File*>(file) != nullptr ||
           dynamic_cast<TagLib::FLAC::File*>(file) != nullptr;
}

/** ID3v1's 30-byte v1.0 comment occupies offsets 97..126 of the TAG block. */
inline constexpr size_t kId3v1CommentOffset = 97;
inline constexpr size_t kId3v1CommentSize = 30;
inline constexpr size_t kId3v1BlockSize = 128;

using Id3v1Comment = std::array<char, kId3v1CommentSize>;

/** The ID3v2 comment/track as last observed, for the v1.0 restore decision. */
struct Id3CommentTrack {
    std::string comment;
    unsigned int track = 0;

    bool operator==(const Id3CommentTrack& other) const {
        return comment == other.comment && track == other.track;
    }
};

/**
 * The live ID3v2 comment/track pair. A comment or track change legitimately
 * re-renders ID3v1's 30-byte comment as the v1.1 28+NUL+track layout, so the
 * restore must stand down when either value moved since it was recorded. A
 * title/artist/album/genre edit leaves both alone.
 */
inline Id3CommentTrack read_id3v2_comment_track(TagLib::File* file) {
    Id3CommentTrack out;
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    TagLib::ID3v2::Tag* v2 = mpeg ? mpeg->ID3v2Tag() : nullptr;
    if (v2 == nullptr) return out;
    out.comment = v2->comment().to8Bit(true);
    out.track = v2->track();
    return out;
}

/**
 * Return the 30-byte comment region when `block` is a 128-byte TAG block whose
 * comment has no NUL before the track byte (a v1.0 comment). A v1.1 comment
 * returns nullopt: its layout survives render() unchanged.
 */
inline std::optional<Id3v1Comment> parse_id3v1_comment(
    std::span<const char> block) {
    if (block.size() < kId3v1BlockSize) return std::nullopt;
    const char* at = block.data() + block.size() - kId3v1BlockSize;
    if (std::memcmp(at, "TAG", 3) != 0) return std::nullopt;
    if (at[kId3v1CommentOffset + 28] == 0) return std::nullopt;
    Id3v1Comment region{};
    std::memcpy(region.data(), at + kId3v1CommentOffset, kId3v1CommentSize);
    return region;
}

/** Capture from the trailing 128 bytes of a saved file image. */
inline std::optional<Id3v1Comment> capture_id3v1_comment(
    std::span<const char> bytes) {
    return parse_id3v1_comment(bytes);
}

/**
 * The one checked restore primitive shared by both buffer backends. Writes the
 * captured comment region only when the saved bytes STILL end with a TAG
 * block; returns false (writing nothing) when the save removed ID3v1 or ended
 * the file elsewhere (e.g. an APE footer), so audio is never overwritten.
 */
inline bool restore_id3v1_comment(std::span<char> saved,
                                  const Id3v1Comment& region) {
    if (saved.size() < kId3v1BlockSize) return false;
    char* block = saved.data() + saved.size() - kId3v1BlockSize;
    if (std::memcmp(block, "TAG", 3) != 0) return false;
    std::memcpy(block + kId3v1CommentOffset, region.data(), kId3v1CommentSize);
    return true;
}

} // namespace taglib_wasm

#endif // TAGLIB_ID3V1_COMMENT_H
