/**
 * @fileoverview Matroska files whose sizes do not go together after a save.
 *
 * A program that records, such as a browser, does not know how long the segment and its
 * clusters, the blocks of audio, will be. It states their size as unknown. A save by TagLib up to
 * 2.3.2, and with it by TagLib-Wasm up to 3.0.3, gave the segment a size and left the clusters
 * without. In such a file, once an index leads to the tags, ffmpeg and Chrome skip the first
 * cluster: the first second of a recording by Firefox is lost. settle_segment_size() has the
 * segment state no size again, as in the file that the program wrote.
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
