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

#include "taglib_flac_save.h"
#include "taglib_id3v2_file.h"
#include "taglib_id3v2_layout.h"

#include <asffile.h>
#include <flacfile.h>
#include <id3v2header.h>
#include <matroskaattachedfile.h>
#include <matroskaattachments.h>
#include <matroskafile.h>
#include <matroskasimpletag.h>
#include <matroskatag.h>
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
#include <set>
#include <vector>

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

struct EbmlElement {
    unsigned int id = 0;
    offset_t body = 0;
    /** Its stated end, or nothing where it states that it is unknown. */
    std::optional<offset_t> end;
};

/** Reads \a file in pieces: a live recording has tens of thousands of elements. */
class EbmlHeads {
public:
    explicit EbmlHeads(TagLib::File* file) : file_(file) {}

    /** What stands at \a at, enough for the ID and the size of an element. */
    ByteVector at(offset_t at) {
        constexpr unsigned int kHead = 12;
        constexpr unsigned int kPiece = 4096;
        if (at < start_ || at + kHead > start_ + piece_.size()) {
            piece_ = read_at(file_, at, kPiece);
            start_ = at;
        }
        return piece_.mid(static_cast<unsigned int>(at - start_), kHead);
    }

private:
    TagLib::File* file_;
    ByteVector piece_;
    offset_t start_ = 0;
};

/** The EBML element at \a at; nothing where none can stand. */
inline std::optional<EbmlElement> ebml_element(EbmlHeads& heads, offset_t at) {
    const ByteVector head = heads.at(at);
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
constexpr unsigned int kAttachments = 0x1941A469;
constexpr unsigned int kTags = 0x1254C367;

/** The parts of a Matroska segment that TagLib writes. */
inline bool is_written_ebml(unsigned int id) {
    constexpr std::array<unsigned int, 5> kWritten = {
        0x114D9B74 /* SeekHead */, 0x1C53BB6B /* Cues */, kAttachments,
        0x1043A770 /* Chapters */, kTags};
    return std::find(kWritten.begin(), kWritten.end(), id) != kWritten.end();
}

/** An element that no part of a segment can hold: such a part itself, or another file. */
inline bool is_top_ebml(unsigned int id) {
    return is_written_ebml(id) || id == kCluster || id == kSegment ||
           id == 0x1549A966 /* Info */ || id == 0x1654AE6B /* Tracks */ ||
           id == 0x1A45DFA3 /* EBML */;
}

/** The parts of the segment of \a file that TagLib reads, each with the end that it goes by. */
inline std::vector<EbmlElement> matroska_parts(TagLib::File* file, EbmlHeads& heads) {
    std::vector<EbmlElement> parts;
    std::optional<EbmlElement> segment;
    for (offset_t at = 0; at < file->length();) {
        segment = ebml_element(heads, at);
        if (!segment) return parts;
        if (segment->id == kSegment) break;
        if (!segment->end) return parts;
        at = *segment->end;
    }
    if (!segment || segment->id != kSegment) return parts;
    const offset_t end = std::min(segment->end.value_or(file->length()), file->length());
    for (offset_t at = segment->body; at < end;) {
        auto part = ebml_element(heads, at);
        if (!part) return parts;
        // A cluster of unknown size: go on with what it holds.
        at = part->end.value_or(part->body);
        if (part->id == kCluster || !is_top_ebml(part->id)) continue;
        part->end = std::min(part->end.value_or(end), end);
        parts.push_back(*part);
    }
    return parts;
}

/**
 * Each part that a save writes has to end in front of the next. TagLib takes one that
 * states no size to go on to the end of the segment, which is right for the last.
 */
inline bool matroska_out_of_bounds(TagLib::File* file) {
    EbmlHeads heads(file);
    for (const EbmlElement& part : matroska_parts(file, heads)) {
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

/** Whether TagLib looks for others in an element of a part (ebmlelement.h). */
inline bool holds_ebml(unsigned int id) {
    constexpr std::array<unsigned int, 13> kHolding = {
        0x4DBB /* Seek */, 0xAE /* TrackEntry */, 0xE1 /* Audio */, 0xBB /* CuePoint */,
        0xB7 /* CueTrackPositions */, 0xDB /* CueReference */, 0x61A7 /* AttachedFile */,
        0x45B9 /* EditionEntry */, 0xB6 /* ChapterAtom */, 0x80 /* ChapterDisplay */,
        0x7373 /* Tag */, 0x63C0 /* Targets */, 0x67C8 /* SimpleTag */};
    return std::find(kHolding.begin(), kHolding.end(), id) != kHolding.end();
}

/** How many elements \a parent holds, on all levels. */
inline unsigned long long count_ebml(EbmlHeads& heads, const EbmlElement& parent, int depth = 0) {
    constexpr int kMaxDepth = 64;
    unsigned long long count = 0;
    for (offset_t at = parent.body; at < *parent.end;) {
        auto child = ebml_element(heads, at);
        if (!child) break;
        ++count;
        child->end = std::min(child->end.value_or(*parent.end), *parent.end);
        if (holds_ebml(child->id) && depth < kMaxDepth) {
            count += count_ebml(heads, *child, depth + 1);
        }
        at = *child->end;
    }
    return count;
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
 * Whether \a file is a Matroska file with more elements than TagLib reads, or would be by a
 * save: one for each 32 bytes, and at least 1,024 (ebmlmasterelement.cpp, read()). It takes
 * a file with more for one without tags, or does not open it.
 */
inline bool exceeds_matroska_limits(TagLib::File* file) {
    using namespace tag_bounds_detail;
    const auto* mkv = dynamic_cast<const TagLib::Matroska::File*>(file);
    if (mkv == nullptr) return false;
    constexpr unsigned int kMaxInOne = 50000;
    const auto most_in = [](offset_t length) {
        return static_cast<unsigned long long>(std::clamp<offset_t>(length / 32, 1024, 1000000));
    };
    EbmlHeads heads(file);
    unsigned long long now = 0;
    unsigned long long after = 0;
    // What is left of the file at least, without what stands around the data.
    offset_t length = file->length();
    for (const EbmlElement& part : matroska_parts(file, heads)) {
        const auto count = count_ebml(heads, part);
        now += count;
        if (part.id == kTags || part.id == kAttachments) length -= *part.end - part.body;
        else after += count;
    }
    if (now > most_in(file->length())) return true;
    // As TagLib writes them: a field is five elements, a group of them up to seven more, and
    // a picture six.
    if (const auto* tag = mkv->tag(false)) {
        std::set<std::array<unsigned long long, 5>> groups;
        for (const auto& field : tag->simpleTagsList()) {
            constexpr unsigned int kAround = 16;
            length += kAround + field.name().to8Bit(true).size() +
                      (field.type() == TagLib::Matroska::SimpleTag::StringType
                           ? field.toString().to8Bit(true).size()
                           : field.toByteVector().size());
            groups.insert({static_cast<unsigned long long>(field.targetTypeValue()),
                           field.trackUid(), field.editionUid(), field.chapterUid(),
                           field.attachmentUid()});
        }
        if (tag->simpleTagsList().size() >= kMaxInOne) return true;
        after += 5ULL * tag->simpleTagsList().size() + 7ULL * groups.size();
    }
    // The places of these two, which the file may not have stated.
    after += 6;
    const auto* attachments = mkv->attachments(false);
    if (attachments == nullptr) return after > most_in(length);
    after += 6ULL * attachments->attachedFileList().size();
    if (after <= most_in(length)) return false;
    for (const auto& attached : attachments->attachedFileList()) length += attached.data().size();
    return after > most_in(length);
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
