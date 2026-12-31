/**
 * @fileoverview The parts of a Matroska file, found by their stated sizes.
 *
 * TagLib keeps only what it can read of each part. What its checks and its writer leave open
 * (taglib_tag_bounds.h, taglib_matroska_tags.h) needs the bytes themselves.
 */
#ifndef TAGLIB_EBML_H
#define TAGLIB_EBML_H

#include "taglib_id3v2_file.h"

#include <tbytevector.h>
#include <tfile.h>

#include <algorithm>
#include <array>
#include <optional>
#include <vector>

namespace taglib_wasm {

namespace ebml_detail {

using TagLib::ByteVector;
using TagLib::offset_t;

struct EbmlElement {
    unsigned int id = 0;
    offset_t start = 0;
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
        const offset_t end = start_ + piece_.size();
        if (at < start_ || at + kHead > end) {
            // Behind a large block, such as one of video, the next one is as far away.
            const bool isNear = at >= start_ && at < end + kPiece;
            piece_ = read_at(file_, at, isNear ? kPiece : kHead);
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
    element.start = at;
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
constexpr unsigned int kSeekHead = 0x114D9B74;
constexpr unsigned int kInfo = 0x1549A966;
constexpr unsigned int kCluster = 0x1F43B675;
constexpr unsigned int kCues = 0x1C53BB6B;
constexpr unsigned int kAttachments = 0x1941A469;
constexpr unsigned int kTags = 0x1254C367;

/** The parts of a Matroska segment that TagLib writes. */
inline bool is_written_ebml(unsigned int id) {
    constexpr std::array<unsigned int, 5> kWritten = {
        kSeekHead, kCues, kAttachments,
        0x1043A770 /* Chapters */, kTags};
    return std::find(kWritten.begin(), kWritten.end(), id) != kWritten.end();
}

/** An element that no part of a segment can hold: such a part itself, or another file. */
inline bool is_top_ebml(unsigned int id) {
    return is_written_ebml(id) || id == kCluster || id == kSegment ||
           id == kInfo || id == 0x1654AE6B /* Tracks */ ||
           id == 0x1A45DFA3 /* EBML */;
}

/** A block of audio and video. */
struct MatroskaCluster {
    offset_t start = 0;
    /** Where the next part starts; nothing where damage hides that. */
    std::optional<offset_t> end;
    bool statesSize = false;
};

struct MatroskaLayout {
    std::optional<EbmlElement> segment;
    /** What TagLib reads of the segment, each part with the end that it goes by. */
    std::vector<EbmlElement> parts;
    std::vector<MatroskaCluster> clusters;
    /** Whether all of the segment could be read, up to its end. */
    bool isWhole = false;
};

/**
 * What the segment of \a file is made of. A cluster that states no size ends in front of the
 * next part, so all that it holds is stepped over. With \a isOpening, the walk ends at an index:
 * TagLib goes by that when it opens a file, and steps over no clusters.
 */
inline MatroskaLayout matroska_layout(TagLib::File* file, EbmlHeads& heads,
                                      bool isOpening = false) {
    MatroskaLayout layout;
    std::optional<EbmlElement> segment;
    for (offset_t at = 0; at < file->length();) {
        segment = ebml_element(heads, at);
        if (!segment) return layout;
        if (segment->id == kSegment) break;
        if (!segment->end) return layout;
        at = *segment->end;
    }
    if (!segment || segment->id != kSegment) return layout;
    layout.segment = segment;
    const offset_t end = std::min(segment->end.value_or(file->length()), file->length());
    // Whether the last cluster goes on.
    bool isOpen = false;
    offset_t at = segment->body;
    while (at < end) {
        auto part = ebml_element(heads, at);
        if (!part) return layout;
        const bool isTop = is_top_ebml(part->id);
        if (isOpen && isTop) layout.clusters.back().end = at;
        if (isTop) isOpen = false;
        if (!part->end) isOpen = false;
        at = part->end.value_or(part->body);
        if (part->id == kCluster) {
            layout.clusters.push_back({part->start, part->end, part->end.has_value()});
            isOpen = !part->end;
        } else if (isTop) {
            part->end = std::min(part->end.value_or(end), end);
            layout.parts.push_back(*part);
            if (isOpening && part->id == kSeekHead) return layout;
        }
    }
    layout.isWhole = at == end;
    if (isOpen && layout.isWhole) layout.clusters.back().end = end;
    return layout;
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

}  // namespace ebml_detail

}  // namespace taglib_wasm

#endif  // TAGLIB_EBML_H
