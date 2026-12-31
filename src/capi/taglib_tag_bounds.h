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
 * Not checked here: APEv2 (taglib_ape_tag.h), WAV and AIFF (taglib_riff_sizes.h), and what
 * TagLib does not open at all: a DSF whose tag stands in the audio (#1507), and an MP4 atom
 * that is longer than the one that holds it (#1508).
 *
 * DELETE a format here when its cases in tests/tag-bounds.test.ts pass without it.
 */
#ifndef TAGLIB_TAG_BOUNDS_H
#define TAGLIB_TAG_BOUNDS_H

#include "taglib_ebml.h"
#include "taglib_flac_save.h"
#include "taglib_id3v2_file.h"
#include "taglib_id3v2_layout.h"

#include <asffile.h>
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
#include <vector>

namespace taglib_wasm {

namespace tag_bounds_detail {

using namespace ebml_detail;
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
 * Whether the last metadata block of a FLAC states a size that takes in audio: the first
 * frame does not stand behind it, and one stands in it. Players look for the first frame. Or
 * whether something else than audio is behind it, a block hides others, or the end of the
 * blocks is unclear (flac_chain).
 */
inline bool flac_block_takes_audio(TagLib::File* file) {
    const auto [blocks, isUnclear] = flac_chain(file);
    if (isUnclear) return true;
    if (blocks.empty()) return false;
    if (std::any_of(blocks.begin(), blocks.end(), [file](const FlacBlock& block) {
            return hides_flac_blocks(file, block);
        })) {
        return true;
    }
    const FlacBlock& last = blocks.back();
    const ByteVector bytes = read_at(file, last.at, last.length + kFlacFrameHeader);
    // The audio starts elsewhere where no frame starts, not even a damaged one.
    const ByteVector behind = bytes.mid(last.length);
    if (behind.size() >= 2 && (behind[0] != '\xFF' || (behind[1] & 0xFE) != 0xF8)) {
        return true;
    }
    // Bytes of an image can look like a frame.
    if (end_of_flac_content(last.type, bytes.mid(0, last.length)) == last.length) return false;
    const ByteVector info = flac_stream_info(file, blocks);
    // A later frame, with a number other than 0, can stand behind a size that takes in others.
    if (is_flac_frame(bytes, last.length, info) && bytes[last.length + 4] == 0) return false;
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
 * Each part that a save writes has to end in front of the next. TagLib takes one that
 * states no size to go on to the end of the segment, which is right for the last.
 */
inline bool matroska_out_of_bounds(TagLib::File* file) {
    EbmlHeads heads(file);
    for (const EbmlElement& part : matroska_layout(file, heads).parts) {
        if (!is_written_ebml(part.id)) continue;
        for (offset_t inner = part.body; inner < *part.end;) {
            const auto child = ebml_element(heads, inner);
            if (!child) break;
            if (is_top_ebml(child->id)) return true;
            if (!child->end) break;
            inner = *child->end;
        }
    }
    return false;
}

/** A moov that states too much takes in audio, which stands beside it, never in it. */
inline bool mp4_tag_out_of_bounds(TagLib::File* file) {
    const TagLib::MP4::Atoms atoms(file);
    const auto* moov = atoms.find("moov");
    return moov != nullptr &&
           std::any_of(moov->children().begin(), moov->children().end(),
                       [](const TagLib::MP4::Atom* atom) {
                           return atom->name() == "mdat" || atom->name() == "moof";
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
