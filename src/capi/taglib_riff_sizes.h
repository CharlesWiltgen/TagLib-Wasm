/**
 * @fileoverview The size that the audio of a WAV or AIFF file states.
 *
 * THE TAGLIB BEHAVIOR. A program that writes to a pipe (ffmpeg), or a recording that
 * broke off, leaves a size that was never filled in, 0 or 0xFFFFFFFF, or what was planned.
 *   - TagLib takes a size of 0 as it is, and 0xFFFFFFFF where the file has more than that.
 *     The chunk then ends inside the audio, and save() puts the tag there.
 *   - Where the size is more than the file has, TagLib reads the chunk up to the end of the
 *     file (rifffile.cpp, read()), and save() adds the tag behind it. But the chunk goes on
 *     to state the old size, so the tag is part of the audio.
 * In both cases no other reader finds the tag, and players play it as noise.
 *
 * Audio whose size was never filled in goes to the end of the file. TagLib reads the file
 * as if it stated that (read_unstated_audio), while its bytes stay as they are. A save then
 * makes the file state the size that TagLib goes by (state_riff_size). In an RF64 file, the
 * audio states 0xFFFFFFFF, and the chunk "ds64" has the size.
 *
 * DELETE this file when tests/riff-sizes.test.ts passes without it.
 */
#pragma once

#include "core/live_stream.h"

#include <aifffile.h>
#include <rifffile.h>
#include <tbytevector.h>
#include <tfile.h>

#include <optional>
#include <vector>

namespace taglib_wasm {

/** The chunk list that RIFF::File keeps for its own formats. */
struct RiffChunks : TagLib::RIFF::File {
    using Size = unsigned long long;

    struct Audio {
        unsigned int chunk;
        Size size;
    };

    /**
     * The audio that TagLib ends too early, for its size was never filled in, and the size
     * that it has. Audio of size 0 is empty where another whole chunk follows it.
     */
    static std::optional<Audio> unstated_audio(TagLib::RIFF::File& file) {
        const unsigned int count = (file.*&RiffChunks::chunkCount)();
        for (unsigned int i = 0; i < count; i++) {
            if (!is_chunk(file, i, "data") && !is_chunk(file, i, "SSND")) continue;
            const Size size = size_of(file, i);
            const Size rest = file.length() - offset_of(file, i);
            const bool isUnstated =
                size == kUnknown ||
                (size == 0 &&
                 (i + 1 == count ||
                  stated_size(file, i + 1) >
                      static_cast<Size>(file.length() - offset_of(file, i + 1))));
            if (isUnstated && size < rest) return Audio{i, rest};
            return {};
        }
        return {};
    }

    /** What \a file has to hold so that \a audio states its size; nothing where it cannot. */
    static std::vector<LiveStream::Reading> size_fields(TagLib::RIFF::File& file,
                                                        const Audio& audio) {
        const bool isBig = is_big(file);
        const TagLib::offset_t sizeAt = offset_of(file, audio.chunk) - 4;
        const auto field = [&](Size size) {
            return LiveStream::Reading{
                sizeAt, TagLib::ByteVector::fromUInt(static_cast<unsigned int>(size), isBig)};
        };
        const Size stated = stated_size(file, audio.chunk);
        if (is_chunk(file, 0, "ds64") && is_chunk(file, audio.chunk, "data") &&
            (stated == kUnknown || audio.size >= kUnknown)) {
            // ds64: the size of the file, then that of the audio, in 8 bytes each.
            return {{offset_of(file, 0) + 8,
                     TagLib::ByteVector::fromULongLong(audio.size, false)},
                    field(kUnknown)};
        }
        if (audio.size < kUnknown) return {field(audio.size)};
        return {};
    }

    /** Make the last chunk of \a file state the size that it has. */
    static void state_last_size(TagLib::RIFF::File& file) {
        const unsigned int count = (file.*&RiffChunks::chunkCount)();
        if (count == 0) return;
        const Audio last{count - 1, size_of(file, count - 1)};
        if (stated_size(file, last.chunk) == last.size) return;
        for (const auto& field : size_fields(file, last)) {
            file.insert(field.bytes, field.at, field.bytes.size());
        }
    }

private:
    static constexpr Size kUnknown = 0xFFFFFFFF;

    static bool is_big(const TagLib::RIFF::File& file) {
        return dynamic_cast<const TagLib::RIFF::AIFF::File*>(&file) != nullptr;
    }
    static TagLib::offset_t offset_of(const TagLib::RIFF::File& file, unsigned int i) {
        return (file.*&RiffChunks::chunkOffset)(i);
    }
    static bool is_chunk(const TagLib::RIFF::File& file, unsigned int i, const char* name) {
        return (file.*&RiffChunks::chunkName)(i) == name;
    }
    /** The size that TagLib goes by. */
    static Size size_of(const TagLib::RIFF::File& file, unsigned int i) {
        return static_cast<Size>((file.*&RiffChunks::chunkDataSize64)(i));
    }
    /** The size that stands in the chunk's header. */
    static Size stated_size(TagLib::RIFF::File& file, unsigned int i) {
        file.seek(offset_of(file, i) - 4);
        return file.readBlock(4).toUInt(is_big(file));
    }
};

/**
 * What TagLib has to read of \a file, a WAV or AIFF just opened, so that audio whose size
 * was never filled in goes to its end. Nothing for any other file.
 */
inline std::vector<LiveStream::Reading> read_unstated_audio(TagLib::File* file) {
    auto* riff = dynamic_cast<TagLib::RIFF::File*>(file);
    if (riff == nullptr) return {};
    const auto audio = RiffChunks::unstated_audio(*riff);
    return audio ? RiffChunks::size_fields(*riff, *audio)
                 : std::vector<LiveStream::Reading>();
}

/**
 * Whether \a file has audio of unknown size that it cannot state: a WAV or AIFF has 32 bits
 * for it. TagLib still ends such audio too early, so a tag would be put inside.
 */
inline bool has_unstatable_audio(TagLib::File* file) {
    auto* riff = dynamic_cast<TagLib::RIFF::File*>(file);
    return riff != nullptr && RiffChunks::unstated_audio(*riff).has_value();
}

/** Make the last chunk of \a file, if it is a WAV or AIFF, state the size that it has. */
inline void state_riff_size(TagLib::File* file) {
    if (auto* riff = dynamic_cast<TagLib::RIFF::File*>(file)) {
        RiffChunks::state_last_size(*riff);
    }
}

}  // namespace taglib_wasm
