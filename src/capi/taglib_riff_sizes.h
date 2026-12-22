/**
 * @fileoverview The size that the last chunk of a WAV or AIFF file states.
 *
 * THE TAGLIB BEHAVIOR. The audio can state more bytes than the file has: 0xFFFFFFFF where
 * a program wrote to a pipe (ffmpeg), or what was planned where a recording broke off.
 * TagLib reads such a chunk up to the end of the file (rifffile.cpp, read()), and save()
 * adds the tag behind it, but the chunk goes on to state the old size. The tag is then
 * part of the audio: no reader finds it, and players play it as noise.
 *
 * Before a save, the chunk is made to state the size that TagLib goes by. In an RF64
 * file, the audio states 0xFFFFFFFF, and the chunk "ds64" has the size.
 *
 * DELETE this file when tests/riff-sizes.test.ts passes without it.
 */
#pragma once

#include <aifffile.h>
#include <rifffile.h>
#include <tbytevector.h>
#include <tfile.h>

namespace taglib_wasm {

/** The chunk list that RIFF::File keeps for its own formats. */
struct RiffChunks : TagLib::RIFF::File {
    static void state_last_size(TagLib::RIFF::File& file) {
        const unsigned int count = (file.*&RiffChunks::chunkCount)();
        if (count == 0) return;
        const auto offset_of = [&](unsigned int i) {
            return (file.*&RiffChunks::chunkOffset)(i);
        };
        const auto is_chunk = [&](unsigned int i, const char* name) {
            return (file.*&RiffChunks::chunkName)(i) == name;
        };
        const unsigned int last = count - 1;
        const auto size =
            static_cast<unsigned long long>((file.*&RiffChunks::chunkDataSize64)(last));
        const bool isBig = dynamic_cast<TagLib::RIFF::AIFF::File*>(&file) != nullptr;
        const TagLib::offset_t sizeAt = offset_of(last) - 4;
        file.seek(sizeAt);
        const unsigned int stated = file.readBlock(4).toUInt(isBig);
        if (stated == size) return;
        // ds64: the size of the file, then that of the audio, in 8 bytes each.
        if (stated == kInDs64 && is_chunk(0, "ds64") && is_chunk(last, "data")) {
            file.insert(TagLib::ByteVector::fromULongLong(size, false), offset_of(0) + 8, 8);
        } else if (size < kInDs64) {
            file.insert(
                TagLib::ByteVector::fromUInt(static_cast<unsigned int>(size), isBig),
                sizeAt, 4);
        }
    }

private:
    static constexpr unsigned int kInDs64 = 0xFFFFFFFF;
};

/** Make the last chunk of \a file, if it is a WAV or AIFF, state the size that it has. */
inline void state_riff_size(TagLib::File* file) {
    if (auto* riff = dynamic_cast<TagLib::RIFF::File*>(file)) {
        RiffChunks::state_last_size(*riff);
    }
}

}  // namespace taglib_wasm
