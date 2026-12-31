/**
 * @fileoverview The title in the header of a Matroska file (Segment > Info > Title).
 *
 * THE TAGLIB BEHAVIOR. FFmpeg and mkvmerge write the title of a file to its header, and not to
 * its tags. Matroska::Tag::title() falls back to it, but properties() leaves it out, and TagLib
 * has nothing to write it: after an edit, other programs go on showing the old title.
 *
 * WHAT THIS DOES. The title in the header counts like one in a further tag of the file. It is shown
 * where the tags have none (read_header_title(), taglib_matroska_fields.h), and once an edit
 * changes the title, or removes it, so does settle_header_title(). Where the header had no title, it
 * gains none.
 *
 * A longer title takes up the empty space beside the header, which both programs leave there, so
 * nothing else moves. Without enough of it, TagLib saves a field of exactly the size of the new
 * header in its place, and with it moves the other parts and corrects all positions. The header is
 * then written over the field, as the tags are in taglib_matroska_tags.h.
 *
 * DELETE this when tests/matroska-header-title.test.ts passes without it.
 */
#ifndef TAGLIB_MATROSKA_TITLE_H
#define TAGLIB_MATROSKA_TITLE_H

#include "taglib_ebml.h"
#include "taglib_matroska_fields.h"
#include "taglib_matroska_sizes.h"
#include "taglib_matroska_tags.h"

#include <algorithm>
#include <map>
#include <optional>
#include <vector>

namespace taglib_wasm {

namespace matroska_detail {

/** What an Info element holds, but for its title. */
struct HeaderInfo {
    /** What stands in front of the title, and behind it. */
    ByteVector before;
    ByteVector after;
    bool hasTitle = false;

    [[nodiscard]] unsigned int size() const { return before.size() + after.size(); }
};

/** \a whole, an Info element, with \a title in the place of its own. */
inline HeaderInfo info_with_title(const ByteVector& whole, const TagLib::String& title) {
    constexpr unsigned int kTitle = 0x7BA9;
    HeaderInfo info;
    for (const Part& part : parts_of(parts_of(whole).front().body)) {
        if (part.id == kChecksum || part.id == kVoid) continue;
        if (part.id != kTitle) {
            (info.hasTitle ? info.after : info.before).append(part.whole);
            continue;
        }
        if (!info.hasTitle && !title.isEmpty()) {
            info.before.append(element_around(kTitle, title.data(TagLib::String::UTF8)));
        }
        info.hasTitle = true;
    }
    return info;
}

/** \a info as an element of \a size bytes, or nothing where it takes more. */
inline ByteVector rendered_info(const HeaderInfo& info, unsigned int size) {
    constexpr unsigned int kIdSize = 4;
    constexpr unsigned int kWidest = 8;
    const unsigned int least = kIdSize + size_width(info.size()) + info.size();
    if (size < least) return {};
    // Empty space takes two bytes or more. A size can take more bytes than it needs.
    unsigned int width = size - kIdSize - info.size();
    unsigned int empty = 0;
    if (width > kWidest) {
        width = size_width(size);
        empty = size - kIdSize - info.size() - width;
        if (empty == 1) {
            ++width;
            empty = 0;
        }
    }
    const unsigned long long content = info.size() + empty;
    ByteVector bytes = ByteVector::fromUInt(kInfo);
    bytes.append(ByteVector::fromULongLong(content | 1ULL << (7 * width)).mid(kWidest - width));
    bytes.append(info.before);
    if (empty > 0) bytes.append(empty_space(empty));
    bytes.append(info.after);
    return bytes;
}

/** Whether there is nothing in \a space, a Void element: a damaged size can take in other parts. */
inline bool is_empty(TagLib::File* file, const EbmlElement& space) {
    constexpr offset_t kMost = 1 << 20;
    if (space.id != kVoid || !space.end || *space.end > file->length()) return false;
    const offset_t size = *space.end - space.body;
    if (size > kMost) return false;
    const ByteVector bytes = read_at(file, space.body, static_cast<unsigned int>(size));
    return std::all_of(bytes.begin(), bytes.end(), [](char each) { return each == '\0'; });
}

/** Where \a info stands with the empty space in front of it and behind it. */
inline EbmlElement with_space_around(TagLib::File* file, const EbmlElement& segment,
                                     const EbmlElement& info) {
    EbmlHeads heads(file);
    EbmlElement around = info;
    for (offset_t at = segment.body; at < info.start;) {
        const auto part = ebml_element(heads, at);
        if (!part || !part->end || *part->end > info.start) break;
        if (*part->end == info.start && is_empty(file, *part)) around.start = part->start;
        at = *part->end;
    }
    const auto behind = ebml_element(heads, *info.end);
    if (behind && behind->end <= segment.end.value_or(file->length()) && is_empty(file, *behind)) {
        around.end = behind->end;
    }
    return around;
}

/** Call \a visit for each position in the indexes of \a file: its element, and where it leads. */
template <typename Visit>
inline void visit_indexes(TagLib::File* file, const MatroskaLayout& layout, Visit&& visit) {
    constexpr unsigned int kSeek = 0x4DBB;
    constexpr unsigned int kSeekPosition = 0x53AC;
    constexpr offset_t kWidest = 8;
    EbmlHeads heads(file);
    for (const EbmlElement& index : layout.parts) {
        if (index.id != kSeekHead) continue;
        for (offset_t at = index.body; at < *index.end;) {
            const auto part = ebml_element(heads, at);
            if (!part || !part->end || *part->end > *index.end) break;
            // What is in an entry comes next.
            at = part->id == kSeek ? part->body : *part->end;
            const offset_t width = *part->end - part->body;
            if (part->id != kSeekPosition || width > kWidest) continue;
            const ByteVector bytes = read_at(file, part->body, static_cast<unsigned int>(width));
            visit(*part, layout.segment->body + bytes.toLongLong());
        }
    }
}

/** The headers of \a file: those that follow from its parts, and those that an index leads to. */
inline std::vector<EbmlElement> headers_of(TagLib::File* file, const MatroskaLayout& layout) {
    std::map<offset_t, EbmlElement> headers;
    for (const EbmlElement& part : layout.parts) {
        if (part.id == kInfo) headers.emplace(part.start, part);
    }
    EbmlHeads heads(file);
    visit_indexes(file, layout, [&](const EbmlElement&, offset_t to) {
        if (to < layout.segment->body || to >= file->length()) return;
        const auto found = ebml_element(heads, to);
        if (found && found->id == kInfo && found->end && *found->end <= file->length()) {
            headers.emplace(to, *found);
        }
    });
    std::vector<EbmlElement> sorted;
    for (const auto& [at, header] : headers) sorted.push_back(header);
    return sorted;
}

/**
 * The indexes of \a file lead to the header at \a from, which goes to \a to, in front of it. They
 * have no checksum: TagLib has written them.
 */
inline void move_info_in_indexes(TagLib::File* file, const MatroskaLayout& layout, offset_t from,
                                 offset_t to) {
    visit_indexes(file, layout, [&](const EbmlElement& position, offset_t old) {
        // Nothing else stands there.
        if (old != from) return;
        const ByteVector bytes = ByteVector::fromLongLong(to - layout.segment->body);
        const auto width = static_cast<unsigned int>(*position.end - position.body);
        file->seek(position.body);
        file->writeBlock(bytes.mid(bytes.size() - width));
    });
}

/** Put \a header in the place of \a info, where the space around it is enough. */
inline bool fits_info(TagLib::File* file, const MatroskaLayout& layout, const EbmlElement& info,
                      const HeaderInfo& header) {
    const auto length = [](offset_t from, offset_t to) {
        return static_cast<unsigned int>(to - from);
    };
    const auto write = [&](offset_t at, const ByteVector& bytes) {
        file->seek(at);
        file->writeBlock(bytes);
        return true;
    };
    const ByteVector same = rendered_info(header, length(info.start, *info.end));
    if (!same.isEmpty()) return write(info.start, same);

    const EbmlElement around = with_space_around(file, *layout.segment, info);
    const unsigned int least = element_around(kInfo, header.before + header.after).size();
    // It stays where it is, or goes to the front: a position behind can take more bytes.
    const bool stays = least <= length(info.start, *around.end);
    const unsigned int room = length(stays ? info.start : around.start, *around.end);
    if (least > room) return false;
    const unsigned int left = room - least;
    // No empty space takes one byte.
    const ByteVector bytes = rendered_info(header, left == 1 ? room : least);
    const ByteVector space = left > 1 ? empty_space(left) : ByteVector();
    if (stays) return write(info.start, bytes + space);
    write(around.start, space + bytes);
    move_info_in_indexes(file, layout, info.start, around.start + space.size());
    return true;
}

/** Have TagLib save \a file with \a header in the place of \a info, which is smaller. */
inline bool insert_info(TagLib::File* file, const MatroskaLayout& layout, const EbmlElement& info,
                        const HeaderInfo& header) {
    MatroskaPlan plan;
    plan.file = dynamic_cast<TagLib::Matroska::File*>(file);
    plan.layout = layout;
    plan.attachments = plan_attachments(file, layout, plan.file->attachments(false));
    hold_other_parts(plan);
    ByteVector bytes = element_around(kInfo, header.before + header.after);
    // The tags are not written, and move like all that TagLib does not know of.
    auto* tag = plan.file->tag(true);
    const SimpleTag instead = stand_in(bytes);
    tag->clearSimpleTags();
    tag->addSimpleTag(instead);
    auto* element = as_element(tag);
    element->setID(kInfo);
    element->setOffset(info.start);
    element->setSize(*info.end - info.start);
    const bool isSaved = plan.file->save();
    const bool isWritten = write_over(file, element, bytes, isSaved);
    if (!settle_attachments(plan, isSaved) || !isWritten) return false;
    settle_cue_positions(file, layout);
    return true;
}

}  // namespace matroska_detail

/**
 * After the save of \a file with \a plan: where its title was edited, bring the one in the header to
 * it. \a reopened reads the file again, and gives nothing where it cannot.
 */
template <typename Reopened>
inline bool settle_header_title(TagLib::File* file, const MatroskaPlan& plan,
                                Reopened&& reopened) {
    using namespace matroska_detail;
    if (!plan.headerTitle) return true;
    // A file can state its header more than once.
    for (size_t nth = 0; file != nullptr; ++nth) {
        EbmlHeads heads(file);
        const MatroskaLayout layout = matroska_layout(file, heads);
        const std::vector<EbmlElement> infos = headers_of(file, layout);
        if (nth == infos.size()) return true;
        const HeaderInfo header = info_with_title(bytes_of(file, infos[nth]), *plan.headerTitle);
        if (!header.hasTitle) continue;
        if (!fits_info(file, layout, infos[nth], header) &&
            !insert_info(file, layout, infos[nth], header)) {
            return false;
        }
        // TagLib has the old positions of all parts.
        file = reopened();
    }
    return false;
}

}  // namespace taglib_wasm

#endif  // TAGLIB_MATROSKA_TITLE_H
