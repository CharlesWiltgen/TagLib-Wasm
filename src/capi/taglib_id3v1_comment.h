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
#include <vector>

namespace taglib_wasm {

/** ID3v1's 30-byte v1.0 comment occupies offsets 97..126 of the TAG block. */
inline constexpr size_t kId3v1CommentOffset = 97;
inline constexpr size_t kId3v1CommentSize = 30;
inline constexpr size_t kId3v1BlockSize = 128;

/**
 * Return the 30-byte region when the trailing block is a TAG whose comment has
 * no NUL before the track byte (a v1.0 comment). A v1.1 comment returns
 * nullopt: its layout survives render() unchanged.
 */
inline std::optional<std::array<char, kId3v1CommentSize>> capture_id3v1_comment(
    std::span<const char> bytes) {
    if (bytes.size() < kId3v1BlockSize) return std::nullopt;
    const char* block = bytes.data() + bytes.size() - kId3v1BlockSize;
    if (std::memcmp(block, "TAG", 3) != 0) return std::nullopt;
    if (block[kId3v1CommentOffset + 28] == 0) return std::nullopt;
    std::array<char, kId3v1CommentSize> region{};
    std::memcpy(region.data(), block + kId3v1CommentOffset,
                kId3v1CommentSize);
    return region;
}

/** Copy the captured region back into a saved file's trailing TAG block. */
inline void patch_id3v1_comment(
    std::vector<char>& bytes,
    const std::array<char, kId3v1CommentSize>& region) {
    if (bytes.size() < kId3v1BlockSize) return;
    char* block = bytes.data() + bytes.size() - kId3v1BlockSize;
    if (std::memcmp(block, "TAG", 3) != 0) return;
    std::memcpy(block + kId3v1CommentOffset, region.data(), kId3v1CommentSize);
}

} // namespace taglib_wasm

#endif // TAGLIB_ID3V1_COMMENT_H
