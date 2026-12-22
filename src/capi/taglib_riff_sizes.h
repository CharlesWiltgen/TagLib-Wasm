/**
 * @fileoverview The size that the audio of a WAV or AIFF file states.
 *
 * THE TAGLIB BEHAVIOR. A program that writes to a pipe (ffmpeg), or a recording that
 * broke off, leaves a size that was never filled in, or what was planned. The first is 0,
 * 0xFFFFFFFF, or with SoX 0x7FFFF000 (AIFF: 0x7F000000) cut to whole samples.
 *   - TagLib takes a size at its word where the file has as much. The chunk then ends inside
 *     the audio, and save() puts the tag there.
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
 * The size of the whole file is written by TagLib, which lets it wrap where a tag takes a
 * WAV past 4 GB. Apple's software then plays only the start. state_whole_size corrects it.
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
     * that it has. A size below 0xFFFFFFFF is a real one where another whole chunk follows.
     */
    static std::optional<Audio> unstated_audio(TagLib::RIFF::File& file) {
        const unsigned int count = (file.*&RiffChunks::chunkCount)();
        for (unsigned int i = 0; i < count; i++) {
            if (!is_chunk(file, i, "data") && !is_chunk(file, i, "SSND")) continue;
            const Size size = size_of(file, i);
            const Size rest = file.length() - offset_of(file, i);
            const bool isUnstated =
                size == kUnknown ||
                (is_placeholder(size, is_big(file)) &&
                 (i + 1 == count ||
                  stated_size(file, i + 1) >
                      static_cast<Size>(file.length() - offset_of(file, i + 1))));
            if (!isUnstated || size >= rest) return {};
            const Size inDs64 = ds64_size(file);
            return Audio{i, inDs64 > 0 && inDs64 < rest ? inDs64 : rest};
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
        if (has_ds64(file) && is_chunk(file, audio.chunk, "data")) {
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

    /** Have a WAV of more than 4 GB state the largest size, and not what is left of it. */
    static void state_whole_size(TagLib::RIFF::File& file) {
        if (is_big(file) || is_long_form(file) ||
            static_cast<Size>(file.length()) - 8 <= kUnknown) {
            return;
        }
        file.insert(TagLib::ByteVector::fromUInt(static_cast<unsigned int>(kUnknown), false),
                    4, 4);
    }

private:
    static constexpr Size kUnknown = 0xFFFFFFFF;

    /** What a program states that does not know the size, apart from kUnknown. */
    static bool is_placeholder(Size size, bool isBig) {
        // SoX cuts it to whole samples of all channels. An SSND chunk has 8 bytes more.
        const Size sox = isBig ? 0x7F000008 : 0x7FFFF000;
        return size == 0 || (size <= sox && size > sox - 4096);
    }
    static bool is_long_form(TagLib::RIFF::File& file) {
        file.seek(0);
        const TagLib::ByteVector magic = file.readBlock(4);
        return magic == "RF64" || magic == "BW64";
    }

    static bool has_ds64(TagLib::RIFF::File& file) {
        return is_long_form(file) && is_chunk(file, 0, "ds64");
    }
    /** The size of the audio that "ds64" states, or 0. */
    static Size ds64_size(TagLib::RIFF::File& file) {
        if (!has_ds64(file)) return 0;
        file.seek(offset_of(file, 0) + 8);
        return file.readBlock(8).toULongLong(false);
    }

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

/** Correct the size of all of \a file, if it is a WAV that TagLib has just saved. */
inline void state_whole_riff_size(TagLib::File* file) {
    if (auto* riff = dynamic_cast<TagLib::RIFF::File*>(file)) {
        RiffChunks::state_whole_size(*riff);
    }
}

/** Make the last chunk of \a file, if it is a WAV or AIFF, state the size that it has. */
inline void state_riff_size(TagLib::File* file) {
    if (auto* riff = dynamic_cast<TagLib::RIFF::File*>(file)) {
        RiffChunks::state_last_size(*riff);
    }
}

}  // namespace taglib_wasm
