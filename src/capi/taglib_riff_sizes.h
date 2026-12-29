/**
 * @fileoverview Which chunks a WAV or AIFF file has, and where its audio ends.
 *
 * THE TAGLIB BEHAVIOR. A program that writes to a pipe (ffmpeg), or a recording that
 * broke off, leaves a size that was never filled in, or what was planned. The first is 0,
 * 0xFFFFFFFF, or with SoX 0x7FFFF000 (AIFF: 0x7F000000) cut to whole samples.
 *   - TagLib takes a size at its word where the file has as much. The chunk then ends inside
 *     the audio, and save() puts the tag there.
 *   - Where the size of the audio is more than the file has, TagLib reads it up to the end of
 *     the file (rifffile.cpp, read()). Any other chunk like that ends the chunks.
 *   - An ID3v1 tag behind the last chunk is a part of it to TagLib where the size of that chunk
 *     says so.
 *   - A name with other bytes than ASCII text ends the chunks. In front of all others, save()
 *     then writes nothing and returns true.
 *
 * WHERE THE AUDIO ENDS. At the size that it states, unless that is more than the file has, or
 * is doubtful and not borne out by what is behind it. Otherwise at the size in "ds64", which an
 * RF64 file has, and without one at the end of the file. A size is doubtful that programs
 * state before they know it, that is not the one in "ds64", or that has 4 GB and more behind
 * it: 32 bits hold no more, so what they state is short by that. It is borne out by a tag
 * behind it, or by chunks that go up to the end of the file, or to the one that the file
 * states for itself, all of them whole. A chunk alone does not do, as samples can look like one.
 *
 * WHAT IS A CHUNK. All that is whole and in front of any ID3v1 tag, whatever its name if it
 * is in front of the audio. A tag can be cut off. Any other last chunk counts if it states up
 * to 8 bytes more than there are: a writer can count its header, or the file lacks its end.
 * With more than that it is as likely text. What is no chunk stays as it is, behind the tag.
 *
 * TagLib reads the file as if it stated that (riff_readings), while its bytes stay as they
 * are. A save then makes the file state the size of the audio that TagLib goes by, in every
 * place that has it, and that of a last chunk that is cut off (state_riff_size).
 *
 * The size of the whole file is written by TagLib, which lets it wrap where a tag takes a
 * file past 4 GB. Apple's software then plays only the start of a WAV, and ffmpeg does not
 * find the tag of an AIFF. state_whole_size corrects it.
 *
 * PADDING. A chunk of odd size has one byte behind it that it does not count, and some
 * programs leave it out. TagLib reads that, but adds the byte to each chunk it writes, and
 * its list of the chunks behind is then wrong by one: the save fails, or puts the tag where
 * no program finds it. pad_chunks gives every chunk its byte before TagLib writes any.
 * TagLib takes the "L" of a "LIST" for that byte if "IST" and the next one could be a name,
 * which depends on the size of the LIST. missed_chunk goes by which of the two leads on. It
 * takes the "T" of an ID3v1 "TAG" behind the last chunk for one too, and a save makes it a 0.
 *
 * DELETE this file when tests/riff-sizes.test.ts passes without it.
 */
#pragma once

#include "core/live_stream.h"
#include "taglib_id3v1_render.h"

#include <aifffile.h>
#include <riff/riffutils.h>
#include <rifffile.h>
#include <tbytevector.h>
#include <tfile.h>

#include <algorithm>
#include <array>
#include <optional>
#include <utility>
#include <vector>

namespace taglib_wasm {

/** The chunk list that RIFF::File keeps for its own formats. */
struct RiffChunks : TagLib::RIFF::File {
    using Size = unsigned long long;
    using Readings = std::vector<LiveStream::Reading>;

    struct Audio {
        unsigned int chunk;
        Size size;
    };

    /** The names and contents of the chunks that hold an ID3v2 tag. */
    using Chunks = std::vector<std::pair<TagLib::ByteVector, TagLib::ByteVector>>;

    static Chunks id3v2_chunks(TagLib::RIFF::File& file) {
        Chunks chunks;
        for (unsigned int i = 0; i < count_of(file); i++) {
            const TagLib::ByteVector name = (file.*&RiffChunks::chunkName)(i);
            if (name == "ID3 " || name == "id3 ") chunks.emplace_back(name, data_of(file, i));
        }
        return chunks;
    }

    /** Write \a chunks in place of all that id3v2_chunks() gives. */
    static void write_id3v2_chunks(TagLib::RIFF::File& file, const Chunks& chunks) {
        constexpr void (TagLib::RIFF::File::*remove)(const TagLib::ByteVector&) =
            &RiffChunks::removeChunk;
        for (const char* name : {"ID3 ", "id3 "}) (file.*remove)(name);
        for (const auto& [name, data] : chunks) add_chunk(file, name, data);
    }

    /**
     * Add a chunk at the end. TagLib adds none of a name that the file has, so this one is
     * written with a name that is free, and gets its own in the file. TagLib does not find
     * it by that until the file is read again.
     */
    static void add_chunk(TagLib::RIFF::File& file, const TagLib::ByteVector& name,
                          const TagLib::ByteVector& data) {
        constexpr void (TagLib::RIFF::File::*add)(const TagLib::ByteVector&,
                                                  const TagLib::ByteVector&, bool) =
            &RiffChunks::setChunkData;
        unsigned int number = count_of(file);
        while (has_name(file, TagLib::ByteVector::fromUInt(number))) ++number;
        (file.*add)(TagLib::ByteVector::fromUInt(number), data, false);
        file.insert(name, offset_of(file, count_of(file) - 1) - 8, 4);
    }

    using Contents = std::vector<TagLib::ByteVector>;

    /** The chunks that taglib_wav_file.h writes after TagLib's save, as the file had them. */
    static constexpr std::array kWavKept = {"bext", "iXML", "CSET"};
    static constexpr std::array kAiffKept = {"NAME", "AUTH", "(c) ", "ANNO"};

    static Contents chunks_named(TagLib::RIFF::File& file, const char* name) {
        Contents contents;
        for (unsigned int i = 0; i < count_of(file); ++i) {
            if ((file.*&RiffChunks::chunkName)(i) == name) contents.push_back(data_of(file, i));
        }
        return contents;
    }

    /** After TagLib's save: make \a contents the chunks \a name of \a file, as it had them. */
    static void put_back(TagLib::RIFF::File& file, const char* name, const Contents& contents) {
        if (chunks_named(file, name) == contents) return;
        constexpr void (TagLib::RIFF::File::*remove)(const TagLib::ByteVector&) =
            &RiffChunks::removeChunk;
        (file.*remove)(name);
        for (const auto& content : contents) add_chunk(file, name, content);
    }

    /** What TagLib has to read, beside what it does already, to come to the rules above. */
    static Readings next_readings(TagLib::RIFF::File& file) {
        const auto audio = first_audio(file);
        const auto unstated = unstated_audio(file);
        // Samples can look like chunks: none is looked for until the end of the audio is known.
        if (auto missed = missed_chunk(file, unstated ? unstated->chunk : count_of(file));
            !missed.empty()) {
            return missed;
        }
        if (!audio) {
            if (auto skipped = unnamed_chunks(file); !skipped.empty()) return skipped;
        } else if (unstated) {
            return size_fields(file, *unstated);
        }
        if (auto cut = cut_chunk(file); !cut.empty()) return cut;
        return no_chunk_behind(file, audio);
    }

    /** The audio that TagLib does not end where it ends, and the size that it has. */
    static std::optional<Audio> unstated_audio(TagLib::RIFF::File& file) {
        const auto i = first_audio(file);
        if (!i) return {};
        const Size size = audio_size(file, *i);
        return size == size_of(file, *i) ? std::nullopt : std::optional(Audio{*i, size});
    }

    /** What \a file has to hold so that \a audio states its size; nothing where it cannot. */
    static Readings size_fields(TagLib::RIFF::File& file, const Audio& audio) {
        Readings fields;
        bool isInDs64 = false;
        if (has_ds64(file) && first_audio(file) == audio.chunk) {
            fields.push_back(
                {ds64_size_at(file), TagLib::ByteVector::fromULongLong(audio.size, false)});
            // TagLib reads no ds64 that is shorter, and takes a 0 in it for no size.
            isInDs64 = size_of(file, 0) >= 28 && audio.size > 0 &&
                       stated_size(file, audio.chunk) != audio.size;
        }
        if (!isInDs64 && audio.size >= kUnknown) return {};
        const auto beside = static_cast<unsigned int>(isInDs64 ? kUnknown : audio.size);
        fields.push_back({offset_of(file, audio.chunk) - 4,
                          TagLib::ByteVector::fromUInt(beside, is_big(file))});
        return fields;
    }

    /** Make the audio, and a last chunk that is cut off, state the size that TagLib goes by. */
    static void state_sizes(TagLib::RIFF::File& file) {
        if (has_no_chunk(file)) return;
        if (const auto audio = first_audio(file)) state_size(file, *audio);
        const unsigned int last = count_of(file) - 1;
        if (stated_size(file, last) > size_of(file, last)) state_size(file, last);
    }

    /** Have each chunk stand behind the padding that the one in front of it needs. */
    static void pad_chunks(TagLib::RIFF::File& file) {
        const auto audio = first_audio(file);
        // The audio can be too large to be written anew. It stays, and those behind it move.
        if (audio && is_padded_wrong(file, *audio)) return pad_around(file, *audio);
        pad_up_to(file, count_of(file), audio);
    }

    /** Whether TagLib finds no chunk in \a file, and so writes nothing to it. */
    static bool has_no_chunk(const TagLib::RIFF::File& file) { return count_of(file) == 0; }

    /** Have a file of more than 4 GB state the largest size, and not what is left of it. */
    static void state_whole_size(TagLib::RIFF::File& file) {
        // Apple's software adds the 8 bytes in front of what is counted, in 32 bits.
        constexpr Size kLargest = kUnknown - 8;
        if (is_long_form(file) || chunks_end(file) - 8 <= kLargest) return;
        file.insert(
            TagLib::ByteVector::fromUInt(static_cast<unsigned int>(kLargest), is_big(file)), 4,
            4);
    }

private:
    static constexpr Size kUnknown = 0xFFFFFFFF;

    /** How many chunks with other names can stand in a row in front of the audio. */
    static constexpr int kMaxUnnamed = 1000;

    /** How many bytes a last chunk behind the audio can lack, and still be one. */
    static constexpr Size kMaxLack = 8;

    /** How much more than its audio a size 4 GB too small can count, as the file's header. */
    static constexpr Size kMaxOver = 1 << 20;

    static void state_size(TagLib::RIFF::File& file, unsigned int i) {
        for (const auto& field : size_fields(file, Audio{i, size_of(file, i)})) {
            file.insert(field.bytes, field.at, field.bytes.size());
        }
    }

    /** Not of the last chunk: TagLib pads that one itself when it adds another. */
    static bool is_padded_wrong(const TagLib::RIFF::File& file, unsigned int i) {
        return i + 1 < count_of(file) &&
               (file.*&RiffChunks::chunkPadding)(i) != size_of(file, i) % 2;
    }

    static void pad_up_to(TagLib::RIFF::File& file, unsigned int end,
                          std::optional<unsigned int> audio) {
        constexpr void (TagLib::RIFF::File::*write)(unsigned int, const TagLib::ByteVector&) =
            &RiffChunks::setChunkData;
        for (unsigned int i = 0; i < end; i++) {
            if (i != audio && is_padded_wrong(file, i)) (file.*write)(i, data_of(file, i));
        }
    }

    /** Take the chunks behind the \a audio off, and add them again with TagLib's padding. */
    static void pad_around(TagLib::RIFF::File& file, unsigned int audio) {
        constexpr void (TagLib::RIFF::File::*add)(const TagLib::ByteVector&,
                                                  const TagLib::ByteVector&, bool) =
            &RiffChunks::setChunkData;
        constexpr void (TagLib::RIFF::File::*remove)(unsigned int) = &RiffChunks::removeChunk;
        pad_up_to(file, audio, audio);
        Chunks behind;
        for (unsigned int i = audio + 1; i < count_of(file); i++) {
            behind.emplace_back((file.*&RiffChunks::chunkName)(i), data_of(file, i));
        }
        while (count_of(file) > audio + 1) (file.*remove)(count_of(file) - 1);
        for (const auto& [name, data] : behind) {
            if (name == "LIST" || !has_name(file, name)) {
                (file.*add)(name, data, name == "LIST");
            } else if (!is_put_back(file, name)) {
                add_chunk(file, name, data);
            }
        }
    }

    static bool has_name(const TagLib::RIFF::File& file, const TagLib::ByteVector& name) {
        for (unsigned int i = 0; i < count_of(file); i++) {
            if ((file.*&RiffChunks::chunkName)(i) == name) return true;
        }
        return false;
    }

    /**
     * Whether all chunks \a name are written after TagLib's save, from what was noted when
     * the file was opened (taglib_wav_file.h, taglib_later_id3v2.h).
     */
    static bool is_put_back(const TagLib::RIFF::File& file, const TagLib::ByteVector& name) {
        const auto is_name = [&name](const char* kept) { return name == kept; };
        if (name == "ID3 " || name == "id3 ") return true;
        return is_big(file) ? std::any_of(kAiffKept.begin(), kAiffKept.end(), is_name)
                            : std::any_of(kWavKept.begin(), kWavKept.end(), is_name);
    }

    static TagLib::ByteVector data_of(TagLib::RIFF::File& file, unsigned int i) {
        return (file.*&RiffChunks::chunkData)(i);
    }
    static unsigned int count_of(const TagLib::RIFF::File& file) {
        return (file.*&RiffChunks::chunkCount)();
    }
    static const char* audio_name(const TagLib::RIFF::File& file) {
        return is_big(file) ? "SSND" : "data";
    }
    static std::optional<unsigned int> first_audio(const TagLib::RIFF::File& file) {
        for (unsigned int i = 0; i < count_of(file); i++) {
            if (is_chunk(file, i, audio_name(file))) return i;
        }
        return {};
    }

    /** Where a chunk at \a at ends, or nothing if none is there or the file has much less. */
    static std::optional<Size> chunk_end(TagLib::RIFF::File& file, Size at) {
        file.seek(static_cast<TagLib::offset_t>(at));
        const TagLib::ByteVector name = file.readBlock(4);
        const TagLib::ByteVector size = file.readBlock(4);
        if (size.size() < 4 || !TagLib::RIFF::isValidChunkName(name)) return {};
        const Size end = at + 8 + size.toUInt(is_big(file));
        const Size length = file.length();
        return end <= length + kMaxLack ? std::optional(end) : std::nullopt;
    }

    /** Whether the audio or a tag stands at \a at, of which the file can have less. */
    static bool can_be_cut(TagLib::RIFF::File& file, Size at) {
        file.seek(static_cast<TagLib::offset_t>(at));
        const TagLib::ByteVector name = file.readBlock(4);
        const TagLib::ByteVector size = file.readBlock(4);
        return name == audio_name(file) ||
               (size.size() == 4 &&
                begins_tag(file, name, size.toUInt(is_big(file)), file.readBlock(4)));
    }

    /** The size of a chunk that TagLib stops at, as it is cut off. */
    static Readings cut_chunk(TagLib::RIFF::File& file) {
        const Size at = chunks_end(file);
        const Size length = file.length();
        if (at + 8 >= length) return {};
        file.seek(static_cast<TagLib::offset_t>(at));
        const TagLib::ByteVector name = file.readBlock(4);
        const Size stated = file.readBlock(4).toUInt(is_big(file));
        const Size there = length - at - 8;
        if (!TagLib::RIFF::isValidChunkName(name) || stated <= there) return {};
        const bool isShort =
            stated <= there + kMaxLack && trailing_id3v1_block(&file).isEmpty();
        if (!isShort && !can_be_cut(file, at)) return {};
        return {{static_cast<TagLib::offset_t>(at) + 4,
                 TagLib::ByteVector::fromUInt(static_cast<unsigned int>(there), is_big(file))}};
    }

    /** Whether the last chunk is followed by a byte that TagLib took for its padding. */
    static bool is_tail_at(TagLib::RIFF::File& file, unsigned int i) {
        file.seek(static_cast<TagLib::offset_t>(end_of(file, i)));
        return i + 1 == count_of(file) && file.readBlock(1) != TagLib::ByteVector(1, '\0');
    }

    /** Whether a whole chunk stands at \a at, and the end of the file or another behind it. */
    static bool leads_on(TagLib::RIFF::File& file, Size at) {
        const auto end = chunk_end(file, at);
        if (!end) return false;
        const Size length = file.length();
        return *end + *end % 2 >= length || chunk_end(file, *end) ||
               chunk_end(file, *end + *end % 2);
    }

    /** One of the first \a end chunks has no padding, but TagLib took what is next for it. */
    static Readings missed_chunk(TagLib::RIFF::File& file, unsigned int end) {
        for (unsigned int i = 0; i < end; i++) {
            const Size at = end_of(file, i);
            if ((file.*&RiffChunks::chunkPadding)(i) == 0 ||
                !(chunk_end(file, at) || can_be_cut(file, at) || is_tail_at(file, i)) ||
                leads_on(file, at + 1)) {
                continue;
            }
            // TagLib reads these four alone to tell whether the byte before them is padding.
            return {{static_cast<TagLib::offset_t>(at) + 1, TagLib::ByteVector(4, '\0'), true}};
        }
        return {};
    }

    /** The chunks that TagLib stops at for their names, as one with a name that it takes. */
    static Readings unnamed_chunks(TagLib::RIFF::File& file) {
        const Size start = chunks_end(file);
        const Size length = file.length();
        Size at = start;
        for (int i = 0; i <= kMaxUnnamed; i++) {
            file.seek(at);
            const TagLib::ByteVector name = file.readBlock(4);
            const TagLib::ByteVector size = file.readBlock(4);
            if (size.size() < 4) return {};
            const Size end = at + 8 + size.toUInt(is_big(file));
            if (!TagLib::RIFF::isValidChunkName(name)) {
                if (end > length) return {};
                at = end + end % 2;
                continue;
            }
            if (at == start || (end > length && name != audio_name(file))) return {};
            TagLib::ByteVector header("junk");
            header.append(TagLib::ByteVector::fromUInt(
                static_cast<unsigned int>(at - start - 8), is_big(file)));
            return {{static_cast<TagLib::offset_t>(start), header}};
        }
        return {};
    }

    /** No name for a last chunk that takes in an ID3v1 tag: it is none. */
    static Readings no_chunk_behind(TagLib::RIFF::File& file,
                                    std::optional<unsigned int> audio) {
        const unsigned int first = audio ? *audio + 1 : 0;
        unsigned int next = count_of(file);
        if (next <= first || fills_file(file)) return {};
        const Size end =
            file.length() - (trailing_id3v1_block(&file).isEmpty() ? 0 : kId3v1BlockSize);
        while (next > first && !is_tag(file, next - 1) &&
               end_of(file, next - 1) > end) {
            next--;
        }
        if (next == count_of(file)) return {};
        // Not a 0, which TagLib would take for padding.
        return {{offset_of(file, next) - 8, TagLib::ByteVector(1, '\xff')}};
    }

    /** The size of the audio by the rule above. */
    static Size audio_size(TagLib::RIFF::File& file, unsigned int audio) {
        const Size rest = file.length() - offset_of(file, audio);
        const Size stated = stated_size(file, audio);
        const Size inDs64 = ds64_size(file);
        const bool hasInDs64 = inDs64 > 0 && inDs64 <= rest;
        // SoX cuts its size to whole samples of all channels. An SSND chunk has 8 bytes more.
        const Size sox = is_big(file) ? 0x7F000008 : 0x7FFFF000;
        const bool isDoubtful = stated == 0 || stated == kUnknown ||
                                (stated <= sox && stated > sox - 4096) ||
                                (hasInDs64 && stated != inDs64) || rest + kMaxOver > stated + kUnknown;
        if (size_of(file, audio) == stated &&
            (!isDoubtful || is_followed_by_chunks(file, audio))) {
            return stated;
        }
        return hasInDs64 ? inDs64 : rest;
    }

    static bool is_followed_by_chunks(TagLib::RIFF::File& file, unsigned int audio) {
        const Size stated = stated_end(file);
        for (unsigned int i = audio + 1; i < count_of(file); i++) {
            const Size end = end_of(file, i);
            if (is_whole(file, i) &&
                (is_tag(file, i) || end == stated || end + end % 2 == stated)) {
                return true;
            }
        }
        return fills_file(file);
    }

    /** Whether the last chunk ends where \a file does, with or without a byte of padding. */
    static bool fills_file(TagLib::RIFF::File& file) {
        const unsigned int last = count_of(file) - 1;
        const Size end = end_of(file, last);
        const Size length = file.length();
        return is_whole(file, last) && (end == length || end + end % 2 == length);
    }

    /** Whether the chunk is one that TagLib writes, going by how such a chunk begins. */
    static bool is_tag(TagLib::RIFF::File& file, unsigned int i) {
        file.seek(offset_of(file, i));
        const TagLib::ByteVector start = file.readBlock(4);
        return begins_tag(file, (file.*&RiffChunks::chunkName)(i), stated_size(file, i), start);
    }
    static bool begins_tag(const TagLib::RIFF::File& file, const TagLib::ByteVector& name,
                           Size stated, const TagLib::ByteVector& start) {
        if (name == "ID3 " || name == "id3 ") return start.startsWith("ID3");
        if (is_big(file)) return false;
        return (name == "LIST" && start == "INFO") ||
               (name == "iXML" && start.startsWith("<")) || (name == "bext" && stated >= 602);
    }

    static bool is_long_form(TagLib::RIFF::File& file) {
        file.seek(0);
        const TagLib::ByteVector magic = file.readBlock(4);
        return magic == "RF64" || magic == "BW64";
    }

    /** Whether \a file has a chunk "ds64": its own size, then that of the audio, in 8 bytes each. */
    static bool has_ds64(TagLib::RIFF::File& file) {
        return is_long_form(file) && count_of(file) > 0 && is_chunk(file, 0, "ds64") &&
               size_of(file, 0) >= 16;
    }
    static TagLib::offset_t ds64_size_at(const TagLib::RIFF::File& file) {
        return offset_of(file, 0) + 8;
    }
    /** The size of the audio that "ds64" states, or 0. */
    static Size ds64_size(TagLib::RIFF::File& file) {
        if (!has_ds64(file)) return 0;
        file.seek(ds64_size_at(file));
        return file.readBlock(8).toULongLong(false);
    }
    /** Where the chunks end by the size that \a file states for itself; 0 if it has less. */
    static Size stated_end(TagLib::RIFF::File& file) {
        const bool isInDs64 = has_ds64(file);
        file.seek(isInDs64 ? offset_of(file, 0) : 4);
        const Size size = isInDs64 ? file.readBlock(8).toULongLong(false)
                                   : file.readBlock(4).toUInt(is_big(file));
        return size <= static_cast<Size>(file.length()) - 8 ? size + 8 : 0;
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
    static Size end_of(const TagLib::RIFF::File& file, unsigned int i) {
        return offset_of(file, i) + size_of(file, i);
    }
    /** Where TagLib puts the next chunk. */
    static Size chunks_end(const TagLib::RIFF::File& file) {
        const unsigned int count = count_of(file);
        return count == 0 ? 12
                          : end_of(file, count - 1) +
                                (file.*&RiffChunks::chunkPadding)(count - 1);
    }
    static bool is_whole(TagLib::RIFF::File& file, unsigned int i) {
        return stated_size(file, i) <= size_of(file, i);
    }
    /** The size that stands in the chunk's header. */
    static Size stated_size(TagLib::RIFF::File& file, unsigned int i) {
        file.seek(offset_of(file, i) - 4);
        return file.readBlock(4).toUInt(is_big(file));
    }
};

/**
 * What TagLib has to read of \a file, a WAV or AIFF just opened, beside what it was given to
 * read already. Nothing where it finds the chunks as they are, and for any other file.
 */
inline std::vector<LiveStream::Reading> riff_readings(TagLib::File* file) {
    auto* riff = dynamic_cast<TagLib::RIFF::File*>(file);
    return riff == nullptr ? RiffChunks::Readings() : RiffChunks::next_readings(*riff);
}

/** Whether \a file is a WAV or AIFF without any chunk: TagLib cannot put a tag in it. */
inline bool has_no_riff_chunk(TagLib::File* file) {
    const auto* riff = dynamic_cast<const TagLib::RIFF::File*>(file);
    return riff != nullptr && RiffChunks::has_no_chunk(*riff);
}

/**
 * Whether \a file has audio of unknown size that it cannot state: a WAV or AIFF has 32 bits
 * for it. TagLib still ends such audio too early, so a tag would be put inside.
 */
inline bool has_unstatable_audio(TagLib::File* file) {
    auto* riff = dynamic_cast<TagLib::RIFF::File*>(file);
    if (riff == nullptr) return false;
    const auto audio = RiffChunks::unstated_audio(*riff);
    return audio && RiffChunks::size_fields(*riff, *audio).empty();
}

/** Correct the size of all of \a file, if it is a WAV or AIFF that TagLib has just saved. */
inline void state_whole_riff_size(TagLib::File* file) {
    if (auto* riff = dynamic_cast<TagLib::RIFF::File*>(file)) {
        RiffChunks::state_whole_size(*riff);
    }
}

/** Make the chunks of \a file, if it is a WAV or AIFF, state the size that they have, and pad them. */
inline void state_riff_size(TagLib::File* file) {
    if (auto* riff = dynamic_cast<TagLib::RIFF::File*>(file)) {
        RiffChunks::state_sizes(*riff);
        RiffChunks::pad_chunks(*riff);
    }
}

}  // namespace taglib_wasm
