/**
 * @fileoverview Matroska files whose sizes and positions do not go together after a save.
 *
 * A program that records, such as a browser, does not know how long the segment and its
 * clusters, the blocks of audio, will be. It states their size as unknown. A save by TagLib up to
 * 2.3.2, and with it by TagLib-Wasm up to 3.0.3, gave the segment a size and left the clusters
 * without. In such a file, once an index leads to the tags, ffmpeg and Chrome skip the first
 * cluster: the first second of a recording by Firefox is lost. settle_segment_size() has the
 * segment state no size again, as in the file that the program wrote.
 *
 * TagLib widens the size of a segment that has no room for a new one, and adds as much to the
 * positions in the index for seeking (Matroska::Cues::sizeChanged). They are counted from behind
 * that size, so settle_cue_positions() takes it away again. It leaves CueCodecState, which
 * TagLib raises too: no program is known to write it.
 *
 * DELETE settle_cue_positions() when tests/matroska-live-recordings.test.ts passes without it.
 */
#ifndef TAGLIB_MATROSKA_SIZES_H
#define TAGLIB_MATROSKA_SIZES_H

#include "taglib_ebml.h"

#include <matroskafile.h>

#include <algorithm>

namespace taglib_wasm {

namespace matroska_sizes_detail {

using namespace ebml_detail;

/** The ID of a segment has four bytes. */
constexpr unsigned int kSegmentIdSize = 4;

}  // namespace matroska_sizes_detail

/** What \a file is made of as far as TagLib reads it, if it is a Matroska file. */
inline ebml_detail::MatroskaLayout matroska_opening_layout(TagLib::File* file) {
    if (dynamic_cast<TagLib::Matroska::File*>(file) == nullptr) return {};
    ebml_detail::EbmlHeads heads(file);
    return ebml_detail::matroska_layout(file, heads, true);
}

/**
 * TagLib has moved the clusters of \a segment, and added \a added too much to the positions that
 * it read from \a parent: Cues, or a part of them. Take that away where it leads to what the
 * position is for. TagLib does not read each index, so others are right as they are.
 */
inline void settle_cue_positions(TagLib::File* file, ebml_detail::EbmlHeads& heads,
                                 const ebml_detail::EbmlElement& segment,
                                 const ebml_detail::EbmlElement& parent, TagLib::offset_t added) {
    using namespace matroska_sizes_detail;
    constexpr unsigned int kCuePoint = 0xBB;
    constexpr unsigned int kCueTrackPositions = 0xB7;
    constexpr unsigned int kCueClusterPosition = 0xF1;
    constexpr offset_t kWidest = 8;
    const unsigned int inside = parent.id == kCues       ? kCuePoint
                                : parent.id == kCuePoint ? kCueTrackPositions
                                                         : kCueClusterPosition;
    for (offset_t at = parent.body; at < *parent.end;) {
        const auto child = ebml_element(heads, at);
        if (!child || !child->end || *child->end > *parent.end) return;
        at = *child->end;
        if (child->id != inside) continue;
        if (inside != kCueClusterPosition) {
            settle_cue_positions(file, heads, segment, *child, added);
            continue;
        }
        const offset_t width = at - child->body;
        if (width > kWidest) continue;
        const auto bytes = static_cast<unsigned int>(width);
        const auto position = read_at(file, child->body, bytes).toLongLong() - added;
        if (position < 0) continue;
        const auto there = ebml_element(heads, segment.body + position);
        if (!there || there->id != kCluster) continue;
        file->seek(child->body);
        file->writeBlock(ByteVector::fromLongLong(position).mid(kWidest - bytes));
    }
}

/** After the save of \a file, which had this \a layout: put its index for seeking right. */
inline void settle_cue_positions(TagLib::File* file, const ebml_detail::MatroskaLayout& layout) {
    using namespace matroska_sizes_detail;
    if (!layout.segment) return;
    EbmlHeads heads(file);
    const auto segment = ebml_element(heads, layout.segment->start);
    if (!segment || segment->body == layout.segment->body) return;
    for (const EbmlElement& part : matroska_layout(file, heads).parts) {
        if (part.id != kCues) continue;
        settle_cue_positions(file, heads, *segment, part, segment->body - layout.segment->body);
    }
}

/**
 * After the save of \a file, which had this \a layout: the segment states no size while one of
 * its clusters does not.
 */
inline void settle_segment_size(TagLib::File* file, const ebml_detail::MatroskaLayout& layout) {
    using namespace matroska_sizes_detail;
    if (std::all_of(layout.clusters.begin(), layout.clusters.end(),
                    [](const MatroskaCluster& cluster) { return cluster.statesSize; })) {
        return;
    }
    EbmlHeads heads(file);
    const auto segment = ebml_element(heads, layout.segment->start);
    // What stands behind the segment would become a part of it.
    if (!segment || segment->end != file->length()) return;
    const offset_t at = segment->start + kSegmentIdSize;
    ByteVector unknown(static_cast<unsigned int>(segment->body - at), '\xFF');
    unknown[0] = static_cast<char>(0xFF >> (unknown.size() - 1));
    file->seek(at);
    file->writeBlock(unknown);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_MATROSKA_SIZES_H
