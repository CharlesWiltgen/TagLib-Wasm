/**
 * @fileoverview Whether a file's tag ends where the file says it does.
 *
 * THE TAGLIB BEHAVIOR. A save replaces as many bytes as the file states for its tag, and
 * writes where the file states the tag is. One wrong bit in such a number, and the save
 * deletes the audio behind the tag, or puts the tag inside it. All of the audio is still in
 * the file, and many players find it another way: of 40 such files, ffmpeg decodes 17
 * right, 10 in part and 13 not at all. So they open for reading, and only a save is refused.
 *
 * tag_out_of_bounds() is the one check of that, made before anything is written. The tag
 * must not reach into the audio. Where the bytes do not
 * show that it does, the save goes ahead. state_mp4_sizes() is for an MP4 file whose last
 * atom rightly states 0, "up to the end of the file": TagLib adds what the tag grew by to
 * that 0 (mp4tag.cpp, updateParents()), and the atom then ends too early.
 *
 * Not checked here: APEv2 (taglib_ape_tag.h), WAV and AIFF (taglib_riff_sizes.h).
 *
 * DELETE a format here when its cases in tests/tag-bounds.test.ts pass without it.
 */
#ifndef TAGLIB_TAG_BOUNDS_H
#define TAGLIB_TAG_BOUNDS_H

#include "taglib_flac_save.h"
#include "taglib_id3v2_file.h"
#include "taglib_id3v2_layout.h"

#include <asffile.h>
#include <dsffile.h>
#include <flacfile.h>
#include <id3v2header.h>
#include <matroskafile.h>
#include <mp4atom.h>
#include <mp4file.h>
#include <mpegfile.h>
#include <mpegheader.h>
#include <tbytevector.h>
#include <tfile.h>
#include <trueaudiofile.h>

#include <algorithm>
#include <array>
#include <optional>

namespace taglib_wasm {

namespace tag_bounds_detail {

using TagLib::ByteVector;
using TagLib::offset_t;

/** Whether three MPEG or AAC frames of one kind stand at \a at, each behind the other. */
inline bool frames_stand(TagLib::File* file, offset_t at) {
    // A valid header is one that leads to a second one like it.
    const TagLib::MPEG::Header first(file, at, true);
    if (!first.isValid() || first.frameLength() <= 0) return false;
    return TagLib::MPEG::Header(file, at + first.frameLength(), true).isValid();
}

/** Whether the first thing at \a at is the start of a file, or three frames of audio. */
inline bool audio_starts(TagLib::File* file, offset_t at) {
    const ByteVector mark = read_at(file, at, 4);
    for (const char* known :
         {"fLaC", "TTA1", "TTA2", "MAC ", "OggS", "wvpk", "MPCK", "RIFF", "FORM"}) {
        if (mark == known) return true;
    }
    return mark.startsWith("MP+") || frames_stand(file, at);
}

inline unsigned int skip_zeros(const ByteVector& raw, unsigned int from) {
    while (from < raw.size() && raw[static_cast<int>(from)] == 0) ++from;
    return from;
}

/** Whether audio or another tag starts at \a at. */
inline bool leads_on(TagLib::File* file, offset_t at) {
    return id3v2_layout::is_tag_header(read_at(file, at, TagLib::ID3v2::Header::size())) ||
           audio_starts(file, at);
}

/** How many zeros stand at \a at, as far as a stray padding goes. */
inline unsigned int zeros_at(TagLib::File* file, offset_t at) {
    constexpr unsigned int kMost = 1 << 16;
    return skip_zeros(read_at(file, at, kMost), 0);
}

/** The position in \a raw that decodes to \a decoded bytes, its unsynchronisation undone. */
inline unsigned int raw_position(const ByteVector& raw, unsigned int start,
                                 unsigned int decoded) {
    unsigned int at = start;
    for (; decoded > 0 && at < raw.size(); --decoded) {
        const bool stuffed = raw[static_cast<int>(at)] == '\xFF' &&
                             at + 1 < raw.size() && raw[static_cast<int>(at) + 1] == 0;
        at += stuffed ? 2 : 1;
    }
    return std::min(at, raw.size());
}

/** Where the frames end in \a raw, a tag as far as the file has it. */
inline unsigned int id3v2_frames_end(ByteVector raw) {
    using namespace id3v2_layout;
    constexpr unsigned int kHeader = 10;
    // More frames than real tags hold.
    constexpr int kMaxFrames = 2000;
    const char flags = defined_flags(raw);
    const unsigned int size = raw.size() - kHeader;
    for (unsigned int i = 0; i < 4; ++i) {
        raw[static_cast<int>(6 + i)] = static_cast<char>((size >> (7 * (3 - i))) & 0x7F);
    }
    raw[5] = static_cast<char>(raw[5] & ~kFooter);
    const auto body = tag_body(raw);
    if (!body) return kHeader;
    unsigned int at = 0;
    for (int count = 0; count < kMaxFrames && !body->frames.ends(at); ++count) {
        auto end = frame_end(body->frames, at);
        // The last frame leads nowhere, with audio behind the padding.
        if (const auto stated = stated_ends(body->frames, at); !end && !stated.empty()) {
            end = stated.front();
        }
        if (!end) break;
        at = *end;
    }
    const bool decoded = (flags & kUnsynchronised) != 0 && body->frames.version < 4;
    const ByteVector data = raw.mid(kHeader);
    const unsigned int before =
        (decoded ? TagLib::ID3v2::SynchData::decode(data) : data).size() -
        body->frames.size();
    return decoded ? raw_position(raw, kHeader, before + at) : kHeader + before + at;
}

/**
 * Whether the ID3v2 tag at \a location states a size that takes in audio, or a part of the
 * next tag. It does the first if,
 * behind the tag's own frames and zeros, the first thing is the start of a file or three
 * frames of audio in a row, or if three such frames in a row stand elsewhere in there and
 * go on up to the stated end or past it.
 */
inline bool id3v2_tag_takes_audio(TagLib::File* file, offset_t location,
                                  unsigned int stated) {
    // With the bytes behind the stated end that a header standing across it needs.
    const unsigned int kAcross = TagLib::ID3v2::Header::size() - 1;
    const ByteVector bytes = read_at(file, location, stated + kAcross);
    const ByteVector raw = bytes.mid(0, stated);
    if (raw.size() <= TagLib::ID3v2::Header::size()) return false;
    unsigned int at = skip_zeros(raw, id3v2_frames_end(raw));
    const bool isWhole = raw.size() == stated;
    // An older tag that this one took in; the audio may be in there too, or not.
    while (at < raw.size()) {
        const ByteVector head = bytes.mid(at, TagLib::ID3v2::Header::size());
        if (!id3v2_layout::is_tag_header(head)) break;
        const unsigned int size = TagLib::ID3v2::Header(head).completeTagSize();
        if (size >= raw.size() - at) {
            // One that goes on behind this one was not taken in: this one ends inside it.
            // But a damaged footer can be a copy of the header.
            const bool isFooter = TagLib::ID3v2::Header(raw).footerPresent() &&
                                  raw.size() - at == TagLib::ID3v2::Header::size();
            // What an older, larger tag left in the padding leads to no audio itself.
            const offset_t end = location + stated;
            const bool isRight = leads_on(file, end) ||
                                 (!leads_on(file, location + at + size) &&
                                  leads_on(file, end + zeros_at(file, end)));
            return isWhole && !isFooter && !isRight && size > raw.size() - at;
        }
        at = skip_zeros(raw, at + size);
    }
    if (at >= raw.size()) return false;
    if (audio_starts(file, location + at)) return true;
    // The longest frame there is: MPEG-2.5 layer II, or AAC, whose size has 13 bits.
    constexpr unsigned int kLongest = 8191;
    if (isWhole && raw.size() - at > kLongest) at = raw.size() - kLongest;
    for (; at < raw.size() && at + 1 < bytes.size(); ++at) {
        const auto second = static_cast<unsigned char>(bytes[static_cast<int>(at) + 1]);
        if (raw[static_cast<int>(at)] != '\xFF' || (second & 0xE0) != 0xE0) continue;
        if (!frames_stand(file, location + at)) continue;
        const TagLib::MPEG::Header frame(file, location + at, true);
        const TagLib::MPEG::Header next(file, location + at + frame.frameLength(), true);
        const auto end = static_cast<unsigned int>(frame.frameLength() + next.frameLength());
        if (!isWhole || at + end >= stated) return true;
    }
    return false;
}

inline bool id3v2_out_of_bounds(TagLib::File* file) {
    using TagLib::ID3v2::Header;
    // Also of a tag that the end of the file cuts short, unlike id3v2_tag_place().
    const auto* owner = dynamic_cast<const OwnsFrameFactory*>(file);
    const auto* tag = file_id3v2_tag(*file, false);
    if (owner == nullptr || tag == nullptr) return false;
    const auto place = owner->frameFactory.place_of(tag);
    // The bytes of later tags that were not read are kept (taglib_later_id3v2.h).
    const offset_t location = place ? std::max<offset_t>(place->location, 0) : 0;
    const ByteVector head = read_at(file, location, Header::size());
    return id3v2_layout::is_tag_header(head) &&
           id3v2_tag_takes_audio(file, location, Header(head).completeTagSize());
}

/**
 * Whether the header of a frame of the FLAC that \a info, its STREAMINFO block, describes
 * stands at \a at in \a bytes. A checksum of 8 bits alone is often right by chance.
 */
inline bool is_flac_frame(const ByteVector& bytes, unsigned int at, const ByteVector& info) {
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

/**
 * Whether the last metadata block of a FLAC states a size that takes in audio: no frame
 * stands behind it, and one stands in it. Players look for the first frame.
 */
inline bool flac_block_takes_audio(TagLib::File* file) {
    // The longest header of a frame.
    constexpr unsigned int kHeader = 16;
    const std::vector<FlacBlock> blocks = flac_blocks(file);
    if (blocks.empty()) return false;
    const FlacBlock& last = blocks.back();
    const ByteVector bytes = read_at(file, last.at, last.length + kHeader);
    const ByteVector info = blocks.front().type == 0 ? read_at(file, blocks.front().at, 18) : ByteVector();
    if (is_flac_frame(bytes, last.length, info)) return false;
    for (int at = bytes.find('\xFF'); at >= 0 && static_cast<unsigned int>(at) < last.length;
         at = bytes.find('\xFF', static_cast<unsigned int>(at) + 1)) {
        if (is_flac_frame(bytes, static_cast<unsigned int>(at), info)) return true;
    }
    return false;
}

/** The header of a WMA file has to end where its audio, the data object, starts. */
inline bool asf_header_out_of_bounds(TagLib::File* file) {
    const ByteVector dataObject(
        "\x36\x26\xB2\x75\x8E\x66\xCF\x11\xA6\xD9\x00\xAA\x00\x62\xCE\x6C", 16);
    constexpr offset_t kObject = 24;
    constexpr int kMaxObjects = 50000;
    const auto stated = read_at(file, 16, 8).toLongLong(false);
    offset_t at = 30;
    for (int count = 0; count < kMaxObjects; ++count) {
        const ByteVector head = read_at(file, at, kObject);
        if (head.size() < kObject) return false;
        if (head.startsWith(dataObject)) return stated != at;
        const auto size = head.toLongLong(16U, false);
        if (size < kObject || size > file->length() - at) return false;
        at += size;
    }
    return false;
}

/**
 * The tag of a DSF file has to be behind the audio. It is where one stands already, or at
 * the end of the file; anywhere else the size of the audio decides.
 */
inline bool dsf_tag_out_of_bounds(TagLib::File* file) {
    const ByteVector head = read_at(file, 0, 28);
    const auto total = head.toLongLong(12U, false);
    const auto pointer = head.toLongLong(20U, false);
    const bool isRight = pointer == 0
                             ? total == file->length()
                             : pointer <= total && read_at(file, pointer, 3) == "ID3";
    if (isRight) return false;
    offset_t at = 28;
    for (int count = 0; count < 16; ++count) {
        const ByteVector chunk = read_at(file, at, 12);
        if (chunk.size() < 12) return false;
        const auto size = chunk.toLongLong(4U, false);
        if (chunk.startsWith("data")) {
            const offset_t tag = pointer != 0 ? pointer : total;
            return size > file->length() - at || tag < at + size;
        }
        if (size < 12 || size > file->length() - at) return false;
        at += size;
    }
    return false;
}

struct EbmlElement {
    unsigned int id = 0;
    offset_t body = 0;
    /** Its stated end, or nothing where it states that it is unknown. */
    std::optional<offset_t> end;
};

/** The EBML element at \a at; nothing where none can stand. */
inline std::optional<EbmlElement> ebml_element(TagLib::File* file, offset_t at) {
    const ByteVector head = read_at(file, at, 12);
    if (head.isEmpty()) return std::nullopt;
    const auto width = [](unsigned char first) {
        unsigned int bytes = 1;
        while (bytes <= 8 && (first & (0x80 >> (bytes - 1))) == 0) ++bytes;
        return bytes;
    };
    const unsigned int idWidth = width(static_cast<unsigned char>(head[0]));
    if (idWidth > 4 || head.size() <= idWidth) return std::nullopt;
    EbmlElement element;
    element.id = head.mid(0, idWidth).toUInt();
    const auto first = static_cast<unsigned char>(head[static_cast<int>(idWidth)]);
    const unsigned int sizeWidth = width(first);
    if (sizeWidth > 8 || head.size() < idWidth + sizeWidth) return std::nullopt;
    unsigned long long size = first & ((0x80U >> (sizeWidth - 1)) - 1);
    for (unsigned int i = 1; i < sizeWidth; ++i) {
        size = size << 8 | static_cast<unsigned char>(head[static_cast<int>(idWidth + i)]);
    }
    element.body = at + idWidth + sizeWidth;
    if (size != (1ULL << (7 * sizeWidth)) - 1) {
        element.end = element.body + static_cast<offset_t>(size);
    }
    return element;
}

constexpr unsigned int kSegment = 0x18538067;
constexpr unsigned int kCluster = 0x1F43B675;

/** The parts of a Matroska segment that TagLib writes. */
inline bool is_written_ebml(unsigned int id) {
    constexpr std::array<unsigned int, 5> kWritten = {
        0x114D9B74 /* SeekHead */, 0x1C53BB6B /* Cues */, 0x1941A469 /* Attachments */,
        0x1043A770 /* Chapters */, 0x1254C367 /* Tags */};
    return std::find(kWritten.begin(), kWritten.end(), id) != kWritten.end();
}

/** An element that no part of a segment can hold: such a part itself, or another file. */
inline bool is_top_ebml(unsigned int id) {
    return is_written_ebml(id) || id == kCluster || id == kSegment ||
           id == 0x1549A966 /* Info */ || id == 0x1654AE6B /* Tracks */ ||
           id == 0x1A45DFA3 /* EBML */;
}

/**
 * Each part that a save writes has to end in front of the next. TagLib takes one that
 * states no size to go on to the end of the segment, which is right for the last.
 */
inline bool matroska_out_of_bounds(TagLib::File* file) {
    std::optional<EbmlElement> segment;
    for (offset_t at = 0; at < file->length();) {
        segment = ebml_element(file, at);
        if (!segment) return false;
        if (segment->id == kSegment) break;
        if (!segment->end) return false;
        at = *segment->end;
    }
    if (!segment || segment->id != kSegment) return false;
    const offset_t end = std::min(segment->end.value_or(file->length()), file->length());
    for (offset_t at = segment->body; at < end;) {
        const auto part = ebml_element(file, at);
        if (!part) return false;
        if (is_written_ebml(part->id)) {
            const offset_t partEnd = std::min(part->end.value_or(end), end);
            for (offset_t inner = part->body; inner < partEnd;) {
                const auto child = ebml_element(file, inner);
                if (!child) break;
                if (is_top_ebml(child->id)) return true;
                if (!child->end) break;
                inner = *child->end;
            }
        }
        // A cluster of unknown size: go on with what it holds.
        at = part->end.value_or(part->body);
    }
    return false;
}

inline offset_t atom_end(const TagLib::MP4::Atom* atom) {
    return atom->offset() + atom->length();
}

/**
 * Whether the tags in \a ilst, one behind the other, end where it does. Then its size is
 * right, and it is what holds it that states too little: nothing else is taken in.
 */
inline bool is_filled_by_tags(const TagLib::MP4::Atom* ilst) {
    offset_t at = ilst->offset() + 8;
    for (const auto* tag : ilst->children()) {
        for (const char* other : {"free", "skip", "mdat", "moov", "moof", "mfra", "trak"}) {
            if (tag->name() == other) return false;
        }
        if (tag->length() == 0 || tag->offset() != at) return false;
        at = atom_end(tag);
    }
    return at == atom_end(ilst);
}

/**
 * What a save of an MP4 file writes over has to end inside the atom that holds it. A udta
 * or meta that states too much is harmless: a save changes its size, not what is behind.
 */
inline bool mp4_tag_out_of_bounds(TagLib::File* file) {
    const TagLib::MP4::Atoms atoms(file);
    const auto* moov = atoms.find("moov");
    const auto* meta = atoms.find("moov", "udta", "meta");
    if (moov == nullptr) return false;
    // These stand beside a moov, never in it.
    if (std::any_of(moov->children().begin(), moov->children().end(),
                    [](const TagLib::MP4::Atom* atom) {
                        return atom->name() == "mdat" || atom->name() == "moof";
                    })) {
        return true;
    }
    if (meta == nullptr) return false;
    // The free atom beside the list is written over with it.
    return std::any_of(meta->children().begin(), meta->children().end(),
                       [meta](const TagLib::MP4::Atom* atom) {
                           if (atom_end(atom) <= atom_end(meta)) return false;
                           return atom->name() == "free" ||
                                  (atom->name() == "ilst" && !is_filled_by_tags(atom));
                       });
}

template <typename Format>
bool is_a(const TagLib::File* file) {
    return dynamic_cast<const Format*>(file) != nullptr;
}

}  // namespace tag_bounds_detail

/**
 * The part of \a file whose stated size or position would make a save delete or split
 * what is not its tag, or "".
 */
inline const char* tag_out_of_bounds(TagLib::File* file) {
    using namespace tag_bounds_detail;
    if (is_a<TagLib::FLAC::File>(file) && flac_block_takes_audio(file)) {
        return "FLAC metadata";
    }
    if (is_a<TagLib::MPEG::File>(file) || is_a<TagLib::FLAC::File>(file) ||
        is_a<TagLib::TrueAudio::File>(file)) {
        return id3v2_out_of_bounds(file) ? "ID3v2 tag" : "";
    }
    if (is_a<TagLib::ASF::File>(file)) {
        return asf_header_out_of_bounds(file) ? "WMA header" : "";
    }
    if (is_a<TagLib::DSF::File>(file)) {
        return dsf_tag_out_of_bounds(file) ? "DSF tag" : "";
    }
    if (is_a<TagLib::Matroska::File>(file)) {
        return matroska_out_of_bounds(file) ? "Matroska tags or index" : "";
    }
    if (is_a<TagLib::MP4::File>(file)) {
        return mp4_tag_out_of_bounds(file) ? "MP4 tags" : "";
    }
    return "";
}

/**
 * Before TagLib writes \a file: have the atoms around its tags state their size where they
 * state 0, which TagLib has read as up to the end of the file.
 */
inline void state_mp4_sizes(TagLib::MP4::File* file) {
    const TagLib::MP4::Atoms atoms(file);
    for (const auto* atom : {atoms.find("moov"), atoms.find("moov", "udta"),
                             atoms.find("moov", "udta", "meta")}) {
        if (atom == nullptr || read_at(file, atom->offset(), 4).toUInt() != 0) continue;
        file->seek(atom->offset());
        file->writeBlock(
            TagLib::ByteVector::fromUInt(static_cast<unsigned int>(atom->length())));
    }
}

}  // namespace taglib_wasm

#endif  // TAGLIB_TAG_BOUNDS_H
