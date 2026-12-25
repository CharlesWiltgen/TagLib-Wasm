/**
 * @fileoverview A FLAC save that changes only what was edited.
 *
 * THE TAGLIB BEHAVIOR. In a file without a Vorbis comment, save() fills the new one from
 * the other tags with Tag::duplicate (flacfile.cpp:245), as short text and plain
 * numbers: it copies an ID3v1 title of 30 characters, turns "3/12" into 3, and removes a
 * track of "A1" that an edit has just written, which it reads as missing. And a metadata
 * block states its size in 24 bits: save() leaves out one that is larger
 * (flacfile.cpp:331), so that a long text takes every other field with it.
 *
 * A FLAC in Ogg keeps its pictures in the comment, and save() leaves out all of them when
 * the comment is larger (oggflacfile.cpp:130). It can have picture blocks too, as the flac
 * program writes them; TagLib passes over these (oggflacfile.cpp:321), so they were not
 * shown, and removePictures() left them.
 *
 * save() also writes only the blocks that scan() took in, as it read them. A second Vorbis
 * comment, iXML or bext, and a picture whose lengths do not fit, are passed over
 * (flacfile.cpp:690-757), so any edit deleted them. A picture or iXML that is not UTF-8 lost
 * its text, and a picture block what stands behind the image.
 *
 * TagLib-Wasm writes the comment as the edits left it, and refuses the save of a block
 * that does not fit. After TagLib's save, FlacFile puts back the bytes of every block that
 * no edit concerns. An edit of pictures, iXML or bext concerns all blocks of that kind,
 * also those that TagLib cannot read; an edit of a text field only the first comment. The
 * other comments lose their pictures when pictures are removed or replaced, and go only
 * with remove_other_comments(), when all text is cleared.
 *
 * libFLAC and mutagen read a picture by the lengths it states, not by its block's size. Where
 * the two differ, they do not find the next block, and cannot open the file, unless the
 * picture is the last block. So such a block goes behind the padding, with all its bytes.
 *
 * ffmpeg and other programs wrote a picture of more than 16 MB as a block that states only the
 * last 24 bits of its size. TagLib took what stands inside the image for the next blocks, or
 * did not open the file. FlacBlockSearch finds the size there, or that it is not certain: one
 * wrong bit in the length of an ordinary image looks the same. Then a save is refused. TagLib
 * reads such a block as padding (flac_readings). A save keeps it as it is.
 *
 * OggFlacFile reads the picture blocks of a FLAC in Ogg. They are a second place for its
 * pictures (picture_copies): each keeps its bytes until an edit concerns its pictures. The
 * comment takes these, as most programs look there, and the block becomes empty padding, so
 * that the number of blocks, which the first packet states, stays right.
 */
#pragma once

#include "core/live_stream.h"
#include "taglib_id3v2_file.h"

#include <flacfile.h>
#include <flacmetadatablock.h>
#include <flacpicture.h>
#include <oggflacfile.h>
#include <tstring.h>
#include <tvariant.h>
#include <xiphcomment.h>

#include <algorithm>
#include <array>
#include <map>
#include <optional>
#include <queue>
#include <string>
#include <utility>
#include <set>
#include <vector>

namespace taglib_wasm {

/** The largest size that the 24 bits in the header of a FLAC metadata block can state. */
inline constexpr unsigned int kMaxFlacBlock = 0xFFFFFF;

/** What of \a saved a FLAC metadata block cannot hold, in words, or "". */
inline std::string oversized_flac_block(TagLib::File* saved) {
    constexpr unsigned int kMaxBlock = kMaxFlacBlock;
    if (const auto* ogg = dynamic_cast<TagLib::Ogg::FLAC::File*>(saved)) {
        return ogg->tag()->render(false).size() > kMaxBlock ? "text fields and pictures"
                                                            : "";
    }
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(saved);
    if (flac == nullptr) return "";
    TagLib::FLAC::File& file = *flac;
    if (const auto* comment = file.xiphComment(false);
        comment != nullptr && comment->render(false).size() > kMaxBlock) {
        return "text fields";
    }
    for (const auto* picture : file.pictureList()) {
        if (picture->render().size() > kMaxBlock) return "picture";
    }
    // "riff", the name of the chunk and its size stand before the data.
    constexpr unsigned int kMaxChunk = kMaxBlock - 12;
    if (file.BEXTData().size() > kMaxChunk) return "bext chunk";
    if (file.iXMLData().data(TagLib::String::UTF8).size() > kMaxChunk) {
        return "iXML chunk";
    }
    return "";
}

/** Where a metadata block of a FLAC is, without its header of 4 bytes. */
struct FlacBlock {
    int type = 0;
    TagLib::offset_t at = 0;
    unsigned int length = 0;
};

/**
 * Where the picture in a block ends, by the lengths that it states. \a read gives a number of
 * bytes from a place in the block.
 */
template <typename Read>
unsigned long long end_of_flac_picture(Read&& read) {
    // The MIME type stands behind the picture type, the image behind four numbers.
    unsigned long long end = 4;
    for (const unsigned int between : {0U, 0U, 16U}) {
        end += between + 4;
        const TagLib::ByteVector length = read(end - 4, 4U);
        if (length.size() < 4) break;
        end += length.toUInt();
    }
    return end;
}

/** Whether a Vorbis comment holds \a key as a picture. */
inline bool is_xiph_picture_key(const TagLib::String& key) {
    return key == "METADATA_BLOCK_PICTURE" || key == "COVERART";
}

/**
 * Give \a each the name of every whole field in the \a data of a Vorbis comment, in capitals,
 * and its bytes with its length. Returns where the fields end, by the lengths that they state.
 * A number of fields that is too large does no harm.
 */
template <typename Each>
unsigned long long each_flac_comment_field(const TagLib::ByteVector& data, Each&& each) {
    const auto number = [&data](unsigned long long at) -> unsigned long long {
        return at + 4 <= data.size() ? data.toUInt(static_cast<unsigned int>(at), false)
                                     : data.size() + 1ULL;
    };
    // The name of the program, the number of fields, and the fields.
    unsigned long long end = 4 + number(0);
    const unsigned long long fields = number(end);
    end += 4;
    for (unsigned long long i = 0; i < fields && end < data.size(); ++i) {
        const unsigned long long start = end;
        end += 4 + number(end);
        if (end > data.size()) break;
        const TagLib::ByteVector field = data.mid(static_cast<unsigned int>(start),
                                                  static_cast<unsigned int>(end - start));
        const int equals = field.find('=', 4);
        const auto name = field.mid(4, equals < 0 ? 0U : static_cast<unsigned int>(equals) - 4U);
        each(TagLib::String(name, TagLib::String::Latin1).upper(), field);
    }
    return end;
}

inline unsigned long long end_of_flac_comment(const TagLib::ByteVector& data) {
    return each_flac_comment_field(data, [](const TagLib::String&, const TagLib::ByteVector&) {});
}

/** The \a data of a Vorbis comment without its pictures. */
inline TagLib::ByteVector flac_comment_without_pictures(const TagLib::ByteVector& data) {
    TagLib::ByteVector fields;
    unsigned int count = 0;
    bool holdsPictures = false;
    each_flac_comment_field(data, [&](const TagLib::String& name, const TagLib::ByteVector& field) {
        holdsPictures = holdsPictures || is_xiph_picture_key(name);
        // The type of the image in a COVERART.
        if (is_xiph_picture_key(name) || name == "COVERARTMIME") return;
        fields.append(field);
        ++count;
    });
    if (!holdsPictures) return data;
    return data.mid(0, 4 + data.toUInt(0U, false)) + TagLib::ByteVector::fromUInt(count, false) +
           fields;
}

inline bool is_zeros(const TagLib::ByteVector& data, unsigned long long from) {
    return from >= data.size() ||
           std::all_of(data.begin() + static_cast<std::ptrdiff_t>(from), data.end(),
                       [](char byte) { return byte == 0; });
}

/** Where the content of a block ends, by the lengths in its \a data, if its type has these. */
inline std::optional<unsigned long long> end_of_flac_content(int type,
                                                             const TagLib::ByteVector& data) {
    using Type = TagLib::FLAC::MetadataBlock;
    if (type == Type::VorbisComment) return end_of_flac_comment(data);
    if (type == Type::Picture) {
        return end_of_flac_picture([&data](unsigned long long from, unsigned int count) {
            return from + count <= data.size() ? data.mid(static_cast<unsigned int>(from), count)
                                               : TagLib::ByteVector();
        });
    }
    if (type == Type::Application && data.size() >= 12 && data.startsWith("riff")) {
        return 12ULL + data.toUInt(8U, false);
    }
    return std::nullopt;
}

/**
 * Whether an edit would drop what a wrong type or size in the header of \a block hides:
 * something else than text in a comment, text in a picture block, or whole blocks behind the
 * content of a picture or a RIFF chunk. A save keeps the bytes of all other blocks, but for
 * iXML or bext without a RIFF chunk, which states no length, when that is edited.
 */
inline bool hides_flac_blocks(TagLib::File* file, const FlacBlock& block) {
    using Type = TagLib::FLAC::MetadataBlock;
    constexpr unsigned int kHeader = 4;
    if (block.length > kMaxFlacBlock) return false;
    const TagLib::ByteVector data = read_at(file, block.at, block.length);
    const auto content = end_of_flac_content(block.type, data);
    const unsigned long long size = data.size();
    if (!content || *content == size) return false;
    if (block.type == Type::VorbisComment) {
        return *content > size || (size - *content >= kHeader && !is_zeros(data, *content));
    }
    // More than the size of a comment without a program or fields.
    if (block.type == Type::Picture && size > 8 && end_of_flac_comment(data) == size) return true;
    if (*content > size) return false;
    unsigned long long end = *content;
    while (end + kHeader <= size) {
        const auto at = static_cast<unsigned int>(end);
        const int type = static_cast<unsigned char>(data[static_cast<int>(at)]) & 0x7F;
        if (type == Type::StreamInfo || type > Type::Picture) return false;
        end += kHeader + data.toUInt(at + 1, 3U);
    }
    return end == size;
}

/**
 * Whether the header of a frame of the FLAC that \a info, its STREAMINFO block, describes
 * stands at \a at in \a bytes. A checksum of 8 bits alone is often right by chance.
 */
inline bool is_flac_frame(const TagLib::ByteVector& bytes, unsigned int at, const TagLib::ByteVector& info) {
    const auto byte = [&bytes, at](unsigned int i) -> unsigned int {
        return at + i < bytes.size() ? static_cast<unsigned char>(bytes[static_cast<int>(at + i)])
                                     : 0U;
    };
    if (byte(0) != 0xFF || (byte(1) & 0xFE) != 0xF8) return false;
    const unsigned int blockSize = byte(2) >> 4;
    const unsigned int sampleRate = byte(2) & 0x0F;
    const unsigned int channels = byte(3) >> 4;
    if (blockSize == 0 || sampleRate == 15 || channels > 10 || (byte(3) & 1) != 0) return false;
    if (info.size() >= 14) {
        // From bit 80: 20 bits of sample rate, 3 of channels less 1, 5 of sample size less 1.
        const unsigned int stream = info.toUInt(10U);
        const unsigned int rate = stream >> 12;
        const unsigned int bits = (stream >> 4 & 0x1F) + 1;
        constexpr std::array<unsigned int, 12> kRates = {0,     88200, 176400, 192000, 8000,  16000,
                                                         22050, 24000, 32000,  44100,  48000, 96000};
        constexpr std::array<unsigned int, 8> kBits = {0, 8, 12, 0, 16, 20, 24, 32};
        const unsigned int statedBits = kBits[byte(3) >> 1 & 7];
        if ((channels < 8 ? channels : 1) != (stream >> 9 & 7)) return false;
        if (statedBits != 0 && statedBits != bits) return false;
        if (sampleRate > 0 && sampleRate < 12 && kRates[sampleRate] != rate) return false;
    }
    // The number of the frame has as many bytes as its first byte starts with ones.
    unsigned int length = 5;
    for (unsigned int bit = 0x40; (byte(4) & 0x80) != 0 && (byte(4) & bit) != 0; bit >>= 1) {
        ++length;
    }
    length += blockSize == 6 ? 1 : blockSize == 7 ? 2 : 0;
    length += sampleRate == 12 ? 1 : sampleRate == 13 || sampleRate == 14 ? 2 : 0;
    if (at + length >= bytes.size()) return false;
    unsigned int sum = 0;
    for (unsigned int i = 0; i < length; ++i) {
        sum ^= byte(i);
        for (int bit = 0; bit < 8; ++bit) sum = (sum << 1 ^ ((sum & 0x80) != 0 ? 0x07 : 0)) & 0xFF;
    }
    return sum == byte(length);
}

/** The longest header of a frame. */
inline constexpr unsigned int kFlacFrameHeader = 16;

/** What describes the audio in the STREAMINFO block, which is the first of \a blocks. */
inline TagLib::ByteVector flac_stream_info(TagLib::File* file,
                                           const std::vector<FlacBlock>& blocks) {
    return blocks.empty() || blocks.front().type != TagLib::FLAC::MetadataBlock::StreamInfo
               ? TagLib::ByteVector()
               : read_at(file, blocks.front().at, 18);
}

/** The metadata blocks of a FLAC file. */
struct FlacChain {
    std::vector<FlacBlock> blocks;
    /** Whether a picture can be larger than its header states, and the file does not show its
     *  size for certain. Then \a blocks goes by the headers. */
    bool isUnclear = false;
};

/** Finds the blocks of a FLAC file in which a picture can be larger than its header states. */
class FlacBlockSearch {
public:
    explicit FlacBlockSearch(TagLib::File* file) : file_(file), limit_(file->length()) {}

    /**
     * A header holds the last 24 bits of a size, so a picture can be larger than it states by any
     * multiple of 16 MB. The right blocks are those that reach a frame first, as the audio starts
     * with its first frame. They are taken if they are the only ones that end there, if no other
     * frame stands in front of it, and if each picture among them states its size. A wrong length
     * in a picture, or a damaged first frame, does not make others meet all of this:
     *   - where the right blocks are found, others do not come first or alone;
     *   - where they are not, others end at a frame that is not the first, or give a picture a
     *     size that its lengths do not state.
     * In all other cases it is not certain which blocks are right.
     */
    FlacChain find(TagLib::offset_t start) {
        FlacChain chain;
        bool hasRoom = false;
        TagLib::offset_t at = start;
        for (bool last = false; !last && chain.blocks.size() < kMaxBlocks;) {
            const auto header = header_at(at);
            if (!header) break;
            last = header->isLast;
            chain.blocks.push_back(header->block);
            at = header->block.at + header->block.length;
            hasRoom = hasRoom || has_room(header->block);
        }
        if (!hasRoom) return chain;
        info_ = flac_stream_info(file_, chain.blocks);
        if (is_frame(at)) limit_ = at;
        const Ways found = first_ways_to_audio(start);
        chain.isUnclear = found.count != 1 || !is_first_frame(found.audio) ||
                          !std::ranges::all_of(found.blocks, [this](const FlacBlock& block) {
                              return states_size(block);
                          });
        if (!chain.isUnclear) chain.blocks = found.blocks;
        return chain;
    }

private:
    /** TagLib opens no file with more. So a longer way is not the right one; an image of one
     *  dark color can look like millions of small blocks. */
    static constexpr unsigned int kMaxBlocks = 50000;
    /** On all ways together, for a cover of about 300 MB in one dark color. More take too long. */
    static constexpr unsigned int kMaxTried = 20 * kMaxBlocks;
    static constexpr TagLib::offset_t k16MB = kMaxFlacBlock + 1;

    struct Header {
        FlacBlock block;
        bool isLast = false;
    };

    struct Ways {
        /** None, one, or more. */
        unsigned int count = 0;
        /** The frame that they reach. */
        TagLib::offset_t audio = 0;
        /** The blocks on the only one. */
        std::vector<FlacBlock> blocks;
    };

    struct Step {
        std::optional<Header> header;
        /** The blocks in front of this one, on the shortest way. */
        unsigned int before = kMaxBlocks;
        /** The first frame that a way from here reaches, and the ways to it: none, one, or more. */
        TagLib::offset_t audio = 0;
        unsigned int ways = 0;
        /** The size of this block on the last way found. */
        unsigned int length = 0;
    };

    std::optional<Header> header_at(TagLib::offset_t at) const {
        const TagLib::ByteVector bytes = read_at(file_, at, 4);
        if (bytes.size() < 4) return std::nullopt;
        return Header{{bytes[0] & 0x7f, at + 4, bytes.toUInt(1U, 3U)}, (bytes[0] & 0x80) != 0};
    }

    /** The end of the picture in \a block, by the lengths in it. */
    unsigned long long stated_end(const FlacBlock& block) const {
        return end_of_flac_picture([&](unsigned long long from, unsigned int size) {
            return read_at(file_, block.at + static_cast<TagLib::offset_t>(from), size);
        });
    }

    static bool is_picture(const FlacBlock& block) {
        return block.type == TagLib::FLAC::MetadataBlock::Picture;
    }

    /** Whether \a block, a block by its header, can be larger. */
    bool has_room(const FlacBlock& block) const {
        return is_picture(block) && block.at + block.length + k16MB <= file_->length();
    }

    /** Whether the lengths in \a block, a block by its header, say that it is larger. */
    bool states_larger(const FlacBlock& block) const {
        if (!has_room(block)) return false;
        const unsigned long long end = stated_end(block);
        return end > block.length && (end & kMaxFlacBlock) == block.length;
    }

    /** Whether the size of \a block is the one in its header, and its lengths do not say that it
     *  is larger, or the one that its lengths say. */
    bool states_size(const FlacBlock& block) const {
        return block.length <= kMaxFlacBlock ? !states_larger(block)
                                             : stated_end(block) == block.length;
    }

    /** Give \a each every place where \a block can end. TagLib opens no file with an empty block
     *  other than padding and seek tables, so one is not right. Zeros look like many. */
    template <typename Each>
    void each_end(const FlacBlock& block, Each&& each) const {
        using Type = TagLib::FLAC::MetadataBlock;
        TagLib::offset_t end = block.at + block.length;
        if (block.length > 0 || block.type == Type::Padding || block.type == Type::SeekTable) {
            each(end);
        }
        if (!is_picture(block)) return;
        while ((end += k16MB) <= limit_) each(end);
    }

    /** The ways from \a start to the first frame that any reaches. */
    Ways first_ways_to_audio(TagLib::offset_t start) const {
        // A block ends behind its start, so a step comes after all that lead to it.
        std::map<TagLib::offset_t, Step> steps;
        steps[start].before = 0;
        unsigned int tried = 0;
        for (auto& [at, step] : steps) {
            if (step.before < kMaxBlocks) step.header = header_at(at);
            if (!step.header) continue;
            each_end(step.header->block, [&, &step = step](TagLib::offset_t end) {
                if (++tried > kMaxTried || step.header->isLast) return;
                Step& next = steps[end];
                next.before = std::min(next.before, step.before + 1);
            });
            if (tried > kMaxTried) return {2, 0, {}};
        }
        for (auto it = steps.rbegin(); it != steps.rend(); ++it) {
            Step& step = it->second;
            if (!step.header) continue;
            const FlacBlock& block = step.header->block;
            each_end(block, [&](TagLib::offset_t end) {
                const bool isLast = step.header->isLast;
                const unsigned int ways = isLast ? is_frame(end) : steps.at(end).ways;
                const TagLib::offset_t audio = isLast ? end : steps.at(end).audio;
                if (ways == 0 || (step.ways > 0 && audio > step.audio)) return;
                step.ways = std::min(step.ways > 0 && audio == step.audio ? step.ways + ways : ways, 2U);
                step.audio = audio;
                step.length = static_cast<unsigned int>(end - block.at);
            });
        }
        Ways found{steps.at(start).ways, steps.at(start).audio, {}};
        TagLib::offset_t at = start;
        for (bool last = found.count != 1; !last;) {
            const Step& step = steps.at(at);
            last = step.header->isLast;
            found.blocks.push_back({step.header->block.type, step.header->block.at, step.length});
            at = found.blocks.back().at + step.length;
        }
        return found;
    }

    bool is_frame(TagLib::offset_t at) const {
        return is_flac_frame(read_at(file_, at, kFlacFrameHeader), 0, info_);
    }

    /** Whether the frame at \a at is the first. It has the number 0, but not in a file that was
     *  cut out of another, where no frame stands in front of it. */
    bool is_first_frame(TagLib::offset_t at) const {
        if (read_at(file_, at + 4, 1) == TagLib::ByteVector(1, '\0')) return true;
        // More than 65,535 samples of 32 bits in 8 channels take.
        constexpr TagLib::offset_t kMaxFrame = 0x210000;
        const auto size = static_cast<unsigned int>(std::min(at, kMaxFrame));
        const TagLib::ByteVector before = read_at(file_, at - size, size);
        for (unsigned int i = 0; i < before.size(); ++i) {
            if (is_flac_frame(before, i, info_)) return false;
        }
        return true;
    }

    TagLib::File* file_;
    /** A way that ends behind this place does not end at the first frame. */
    TagLib::offset_t limit_;
    TagLib::ByteVector info_;
};

inline FlacChain flac_chain(TagLib::File* file) {
    const TagLib::offset_t start = file->find(
        "fLaC", end_of_id3v2_tags([file](TagLib::offset_t from, unsigned int size) {
            return read_at(file, from, size);
        }));
    return start < 0 ? FlacChain() : FlacBlockSearch(file).find(start + 4);
}

/** The metadata blocks of a FLAC \a file as it is stored. */
inline std::vector<FlacBlock> flac_blocks(TagLib::File* file) {
    return flac_chain(file).blocks;
}

/** Padding for each picture that is larger than its header can state, so that TagLib finds the
 *  blocks and the audio behind it. */
inline std::vector<LiveStream::Reading> flac_readings(TagLib::File* file) {
    std::vector<LiveStream::Reading> readings;
    if (dynamic_cast<TagLib::FLAC::File*>(file) == nullptr) return readings;
    constexpr char kPadding = TagLib::FLAC::MetadataBlock::Padding;
    constexpr char kLast = '\x80';
    for (const auto& [type, at, length] : flac_blocks(file)) {
        if (length <= kMaxFlacBlock) continue;
        const bool isLast = (read_at(file, at - 4, 1)[0] & kLast) != 0;
        readings.push_back({at - 4, TagLib::ByteVector(1, kPadding)});
        const TagLib::offset_t end = at + length;
        // What the header leaves out is a multiple of 16 MB: that much padding, header and all.
        constexpr unsigned int kLeftOut = kMaxFlacBlock + 1;
        for (TagLib::offset_t next = at + (length & kMaxFlacBlock); next < end; next += kLeftOut) {
            auto header = TagLib::ByteVector::fromUInt(kLeftOut - 4);
            header[0] = static_cast<char>(
                kPadding | (isLast && next + kLeftOut == end ? kLast : 0));
            readings.push_back({next, header});
        }
    }
    return readings;
}

/** A FLAC file whose save keeps the bytes of every block that no edit concerns. */
class FlacFile : public TagLib::FLAC::File {
public:
    using TagLib::FLAC::File::File;

    /** Once the file is read: what it holds before any edit. */
    void note_opened() {
        const auto stored = flac_blocks(this);
        const auto count = [&stored](int type) {
            return static_cast<size_t>(
                std::count_if(stored.begin(), stored.end(),
                              [type](const FlacBlock& block) { return block.type == type; }));
        };
        holdsOtherComments_ = count(Type::VorbisComment) > 1;
        holdsUnreadPictures_ =
            count(Type::Picture) > pictureList().size() ||
            (holdsOtherComments_ && other_comments_hold_pictures(read_blocks(stored)));
        openedComment_ = xiphComment(true)->render(false);
    }

    /** Whether it has pictures that TagLib does not read: in blocks, or in other comments. */
    bool holds_unread_pictures() const { return holdsUnreadPictures_; }
    void remove_unread_pictures() { holdsUnreadPictures_ = false; }

    /** Whether it has Vorbis comments behind the first, the one that is read. */
    bool holds_other_comments() const { return holdsOtherComments_; }
    void remove_other_comments() { holdsOtherComments_ = false; }

    // These hide TagLib's, which are not virtual.
    void setBEXTData(const TagLib::ByteVector& data) {
        if (!data.isEmpty() && data == BEXTData()) return;
        editsBext_ = true;
        TagLib::FLAC::File::setBEXTData(data);
    }
    void setiXMLData(const TagLib::String& data) {
        if (!data.isEmpty() && data == iXMLData()) return;
        editsIxml_ = true;
        TagLib::FLAC::File::setiXMLData(data);
    }

    bool save() override {
        const std::vector<Block> kept = blocks_after_edits();
        return write() && put_back(kept);
    }

private:
    using Type = TagLib::FLAC::MetadataBlock::BlockType;
    struct Block {
        int type = 0;
        TagLib::ByteVector data;
    };

    /** "iXML" or "bext" when TagLib reads an application block's \a data as that. */
    static TagLib::ByteVector broadcast_id(const Block& block) {
        if (block.type != Type::Application) return {};
        const bool isChunk = block.data.startsWith("riff") && block.data.size() >= 12;
        const TagLib::ByteVector id = block.data.mid(isChunk ? 4 : 0, 4);
        return id == "iXML" || id == "bext" ? id : TagLib::ByteVector();
    }

    /** Whether a Vorbis comment behind the first of \a blocks holds a picture. */
    static bool other_comments_hold_pictures(const std::vector<Block>& blocks) {
        bool isFirst = true;
        return std::any_of(blocks.begin(), blocks.end(), [&isFirst](const Block& block) {
            if (block.type != Type::VorbisComment || std::exchange(isFirst, false)) return false;
            return flac_comment_without_pictures(block.data) != block.data;
        });
    }

    static bool is_readable_picture(const Block& block) {
        return block.type == Type::Picture && block.data.size() <= kMaxFlacBlock &&
               TagLib::FLAC::Picture().parse(block.data);
    }

    /** Where the picture in a block's \a data ends, by the lengths that it states. */
    static unsigned long long end_of_picture(const TagLib::ByteVector& data) {
        return end_of_flac_picture([&data](unsigned long long from, unsigned int size) {
            return from + size <= data.size() ? data.mid(static_cast<unsigned int>(from), size)
                                              : TagLib::ByteVector();
        });
    }

    /** Whether the lengths that a picture states do not fit its block. */
    static bool is_misfit_picture(const Block& block) {
        return block.type == Type::Picture && end_of_picture(block.data) != block.data.size();
    }

    /** What is the same in a stored \a block and in the one TagLib writes for it. */
    static std::pair<int, TagLib::ByteVector> identity(const Block& block) {
        if (block.type == Type::VorbisComment) return {block.type, {}};
        if (TagLib::FLAC::Picture picture;
            block.type == Type::Picture && picture.parse(block.data)) {
            return {block.type, picture.render()};
        }
        const TagLib::ByteVector id = broadcast_id(block);
        return {block.type, id.isEmpty() ? block.data : id};
    }

    /** The blocks of the file as it is stored, but for padding. Of that, what is not zeros is
     *  kept: a damaged type or size can make padding of other blocks. */
    std::vector<Block> read_blocks(const std::vector<FlacBlock>& places) {
        std::vector<Block> blocks;
        for (const auto& [type, at, length] : places) {
            const TagLib::ByteVector data = read_at(this, at, length);
            if (type == Type::Padding && is_zeros(data, 0)) continue;
            blocks.push_back({type, data});
        }
        return blocks;
    }

    /**
     * The stored blocks as the edits leave them, without those that one replaces or
     * removes. A picture that TagLib read is among them; whether it was removed shows in what TagLib writes.
     */
    std::vector<Block> blocks_after_edits() {
        std::vector<Block> kept = read_blocks(flac_blocks(this));
        const auto first = std::find_if(kept.begin(), kept.end(), [](const Block& block) {
            return block.type == Type::VorbisComment;
        });
        if (first != kept.end()) {
            // An edited one is kept as TagLib writes it, or the second would take its place.
            const TagLib::ByteVector comment = xiphComment(true)->render(false);
            if (comment != openedComment_) first->data = comment;
            if (!holdsOtherComments_) {
                kept.erase(std::remove_if(first + 1, kept.end(),
                                          [](const Block& block) {
                                              return block.type == Type::VorbisComment;
                                          }),
                           kept.end());
            }
            if (!holdsUnreadPictures_) {
                std::for_each(first + 1, kept.end(), [](Block& block) {
                    if (block.type != Type::VorbisComment) return;
                    block.data = flac_comment_without_pictures(block.data);
                });
            }
        }
        std::erase_if(kept, [this](const Block& block) {
            const TagLib::ByteVector id = broadcast_id(block);
            return (editsIxml_ && id == "iXML") || (editsBext_ && id == "bext") ||
                   (!holdsUnreadPictures_ && block.type == Type::Picture &&
                    !is_readable_picture(block));
        });
        return kept;
    }

    /** TagLib's save; the Vorbis comment holds what it held before, and nothing else. */
    bool write() {
        if (hasXiphComment()) return TagLib::FLAC::File::save();
        // From the first save on the file has a comment, which the second one keeps.
        TagLib::Ogg::XiphComment* comment = xiphComment(true);
        const TagLib::Ogg::FieldListMap fields = comment->fieldListMap();
        if (!TagLib::FLAC::File::save()) return false;
        comment->removeAllFields();
        for (const auto& [name, values] : fields) {
            for (const auto& value : values) comment->addField(name, value, false);
        }
        return TagLib::FLAC::File::save();
    }

    /** Give the file that TagLib wrote the bytes of the \a kept blocks. */
    bool put_back(const std::vector<Block>& kept) {
        const std::vector<FlacBlock> places = flac_blocks(this);
        if (places.empty()) return false;
        std::vector<Block> blocks = read_blocks(places);
        std::map<std::pair<int, TagLib::ByteVector>, std::queue<size_t>> written;
        for (size_t i = 0; i < blocks.size(); ++i) written[identity(blocks[i])].push(i);
        bool changed = false;
        for (const Block& block : kept) {
            if (auto& same = written[identity(block)]; !same.empty()) {
                changed = changed || blocks[same.front()].data != block.data;
                blocks[same.front()] = block;
                same.pop();
            } else if (!is_readable_picture(block)) {
                blocks.push_back(block);
                changed = true;
            }
        }
        return !changed || replace_blocks(places, blocks);
    }

    /** Write \a blocks over those at \a places, in the same room where they fit. */
    bool replace_blocks(const std::vector<FlacBlock>& places, std::vector<Block>& blocks) {
        constexpr TagLib::offset_t kNewPadding = 4096;
        const TagLib::offset_t start = places.front().at - 4;
        const TagLib::offset_t room = places.back().at + places.back().length - start;
        TagLib::offset_t left = room - 4;
        for (const Block& block : blocks) left -= 4 + block.data.size();
        const auto padding = static_cast<unsigned int>(left >= 0 ? left : kNewPadding);
        // Other programs read a picture by its lengths, and find no next block behind such a one.
        const auto misfit = std::stable_partition(
            blocks.begin(), blocks.end(),
            [](const Block& block) { return !is_misfit_picture(block); });
        blocks.insert(misfit, {Type::Padding, TagLib::ByteVector(padding, '\0')});
        TagLib::ByteVector data;
        for (const Block& block : blocks) {
            // Of a picture with more than 16 MB, the last 24 bits, as it had them.
            TagLib::ByteVector header = TagLib::ByteVector::fromUInt(block.data.size());
            header[0] = static_cast<char>(block.type | (&block == &blocks.back() ? 0x80 : 0));
            data.append(header);
            data.append(block.data);
        }
        insert(data, start, static_cast<size_t>(room));
        return true;
    }

    bool holdsUnreadPictures_ = false;
    bool holdsOtherComments_ = false;
    bool editsBext_ = false;
    bool editsIxml_ = false;
    /** The Vorbis comment as TagLib would have written it when the file was opened. */
    TagLib::ByteVector openedComment_;
};

/** Call \a visit with the number and the bytes of each metadata packet behind the first. */
template <typename Visit>
void each_ogg_flac_block(TagLib::Ogg::FLAC::File* file, Visit&& visit) {
    // More than TagLib reads.
    constexpr unsigned int kMaxBlocks = 50000;
    for (unsigned int i = 1; i < kMaxBlocks; ++i) {
        const TagLib::ByteVector packet = file->packet(i);
        if (packet.size() < 4) break;
        visit(i, packet);
        if ((packet[0] & 0x80) != 0) break;
    }
}

/** A FLAC file in Ogg that has its picture blocks too. */
class OggFlacFile : public TagLib::Ogg::FLAC::File {
public:
    explicit OggFlacFile(TagLib::IOStream* stream) : TagLib::Ogg::FLAC::File(stream) {}

    /** Once the file is read: the picture blocks it holds. */
    void note_opened() {
        blocks_.clear();
        commentPacket_ = 0;
        each_ogg_flac_block(this, [this](unsigned int packet, const TagLib::ByteVector& data) {
            const int type = data[0] & 0x7f;
            // Of several, TagLib takes the last.
            if (type == TagLib::FLAC::MetadataBlock::VorbisComment) commentPacket_ = packet;
            if (type != TagLib::FLAC::MetadataBlock::Picture) return;
            Block block{packet, (data[0] & 0x80) != 0, false, {}};
            if (auto* picture = new TagLib::FLAC::Picture; picture->parse(data.mid(4))) {
                // As TagLib describes a picture of the comment, which takes it over.
                TagLib::Ogg::XiphComment comment;
                comment.addPicture(picture);
                block.picture = comment.complexProperties("PICTURE").front();
            } else {
                delete picture;
            }
            blocks_.push_back(std::move(block));
        });
    }

    /** The pictures of the blocks, as TagLib's "PICTURE" property describes each. */
    TagLib::List<TagLib::VariantMap> block_pictures() const {
        TagLib::List<TagLib::VariantMap> pictures;
        for (const Block& block : blocks_) {
            if (!block.isRemoved && !block.picture.isEmpty()) pictures.append(block.picture);
        }
        return pictures;
    }

    /** Remove the blocks whose picture \a matches. */
    template <typename Matches>
    void remove_block_pictures(Matches&& matches) {
        for (Block& block : blocks_) {
            if (!block.picture.isEmpty() && matches(block.picture)) block.isRemoved = true;
        }
    }

    /** Whether it has picture blocks that cannot be read. */
    bool holds_unread_pictures() const {
        return std::any_of(blocks_.begin(), blocks_.end(), [](const Block& block) {
            return !block.isRemoved && block.picture.isEmpty();
        });
    }
    void remove_unread_pictures() {
        for (Block& block : blocks_) {
            if (block.picture.isEmpty()) block.isRemoved = true;
        }
    }

    /** The packets that save() writes. */
    std::set<unsigned int> written_packets() const {
        std::set<unsigned int> packets{commentPacket_};
        for (const Block& block : blocks_) {
            if (block.isRemoved) packets.insert(block.packet);
        }
        return packets;
    }

    bool save() override {
        for (const Block& block : blocks_) {
            if (!block.isRemoved) continue;
            TagLib::ByteVector padding(4, '\0');
            padding[0] = static_cast<char>(TagLib::FLAC::MetadataBlock::Padding |
                                           (block.isLast ? 0x80 : 0));
            setPacket(block.packet, padding);
        }
        // TagLib saves no file without a Vorbis comment, nor can it add one.
        const bool hasNoText = tag()->fieldCount() == 0 && tag()->pictureList().isEmpty();
        return commentPacket_ == 0 && hasNoText ? TagLib::Ogg::File::save()
                                                : TagLib::Ogg::FLAC::File::save();
    }

private:
    struct Block {
        unsigned int packet = 0;
        bool isLast = false;
        bool isRemoved = false;
        /** Empty when the block cannot be read. */
        TagLib::VariantMap picture;
    };
    std::vector<Block> blocks_;
    /** 0 when there is none. */
    unsigned int commentPacket_ = 0;
};

/** Remove the Vorbis comments of a FLAC \a file that are not read. */
inline void remove_other_comments(TagLib::File* file) {
    if (auto* flac = dynamic_cast<FlacFile*>(file)) flac->remove_other_comments();
}

/** Once a freshly opened \a file is read: note what a FLAC holds before any edit. */
inline void note_opened_flac(TagLib::File* file) {
    if (auto* flac = dynamic_cast<FlacFile*>(file)) flac->note_opened();
    if (auto* ogg = dynamic_cast<OggFlacFile*>(file)) ogg->note_opened();
}

}  // namespace taglib_wasm
