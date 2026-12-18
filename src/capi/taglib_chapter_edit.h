/**
 * @fileoverview Writing a list of chapters, shared by both backends
 * (taglib-mfmy.39).
 *
 * The list is what a file's chapters become. An ID3v2 chapter is more than the
 * list states: it can hold a picture, a link, a subtitle. So a chapter that
 * stays, told by its ID, is edited in place, and the tables of contents
 * (CTOC), which state the list a second time, follow it: a new chapter is
 * entered next to its neighbour, a removed one is taken out, and everything
 * else in them stays.
 */
#ifndef TAGLIB_CHAPTER_EDIT_H
#define TAGLIB_CHAPTER_EDIT_H

#include <mp4/mp4chapter.h>
#include <mp4/mp4file.h>
#include <mpeg/id3v2/frames/chapterframe.h>
#include <mpeg/id3v2/frames/tableofcontentsframe.h>
#include <mpeg/id3v2/frames/textidentificationframe.h>
#include <mpeg/id3v2/id3v2tag.h>
#include <tbytevector.h>
#include <tstring.h>

#include <algorithm>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace taglib_wasm {

struct ChapterEntry {
    /** Nothing for a new chapter. */
    std::optional<std::string> id;
    std::uint64_t startTimeMs = 0;
    std::uint64_t endTimeMs = 0;
    TagLib::String title;
};

enum class Mp4ChapterStyle { QuickTime, Nero, Both };

inline Mp4ChapterStyle mp4_chapter_style(const std::string& name) {
    if (name == "nero") return Mp4ChapterStyle::Nero;
    if (name == "both") return Mp4ChapterStyle::Both;
    return Mp4ChapterStyle::QuickTime;
}

namespace chapter_edit_detail {

using TagLib::ByteVector;
using TagLib::ByteVectorList;
using TagLib::ID3v2::ChapterFrame;
using TagLib::ID3v2::TableOfContentsFrame;
using TagLib::ID3v2::Tag;
using TagLib::ID3v2::TextIdentificationFrame;

/** An offset that states nothing: the time counts. */
inline constexpr unsigned int kNoOffset = 0xFFFFFFFF;
/** A CTOC states its number of entries in one byte. */
inline constexpr unsigned int kMaxEntries = 255;

template <typename Frame>
std::vector<Frame*> frames_as(const Tag* tag, const char* id) {
    std::vector<Frame*> frames;
    for (auto* frame : tag->frameList(id)) {
        if (auto* typed = dynamic_cast<Frame*>(frame)) frames.push_back(typed);
    }
    return frames;
}

/** Take the chapter \a entry names out of \a old; chapters can share an ID. */
inline ChapterFrame* take_chapter(std::vector<ChapterFrame*>& old,
                                  const ChapterEntry& entry) {
    if (!entry.id) return nullptr;
    const ByteVector id(entry.id->data(),
                        static_cast<unsigned int>(entry.id->size()));
    const auto named = [&](const ChapterFrame* chapter) {
        return chapter->elementID() == id;
    };
    auto found = std::find_if(old.begin(), old.end(), [&](const auto* chapter) {
        return named(chapter) && chapter->startTime() == entry.startTimeMs;
    });
    if (found == old.end()) found = std::find_if(old.begin(), old.end(), named);
    if (found == old.end()) return nullptr;
    ChapterFrame* chapter = *found;
    old.erase(found);
    return chapter;
}

inline void set_title(ChapterFrame* chapter, const TagLib::String& title) {
    const auto& titles = chapter->embeddedFrameList("TIT2");
    auto* first = titles.isEmpty()
                      ? nullptr
                      : dynamic_cast<TextIdentificationFrame*>(titles.front());
    if ((first != nullptr ? first->toString() : TagLib::String()) == title) return;
    if (first != nullptr && !title.isEmpty()) {
        first->setText(title);
        return;
    }
    chapter->removeEmbeddedFrames("TIT2");
    if (title.isEmpty()) return;
    auto* frame = new TextIdentificationFrame("TIT2", TagLib::String::UTF8);
    frame->setText(title);
    chapter->addEmbeddedFrame(frame);
}

/** Make \a chapter state \a entry; its other frames stay. */
inline void update_chapter(ChapterFrame* chapter, const ChapterEntry& entry) {
    const auto start = static_cast<unsigned int>(entry.startTimeMs);
    const auto end = static_cast<unsigned int>(entry.endTimeMs);
    if (chapter->startTime() != start) {
        chapter->setStartTime(start);
        chapter->setStartOffset(kNoOffset);
    }
    if (chapter->endTime() != end) {
        chapter->setEndTime(end);
        chapter->setEndOffset(kNoOffset);
    }
    set_title(chapter, entry.title);
}

/** "chapN", counting from \a index, the first that is not in \a used. */
inline ByteVector unused_id(const ByteVectorList& used, size_t index) {
    for (;; ++index) {
        const ByteVector id(("chap" + std::to_string(index)).c_str());
        if (!used.contains(id)) return id;
    }
}

inline void remove_entry(const std::vector<TableOfContentsFrame*>& tables,
                         const ByteVector& id) {
    for (auto* table : tables) {
        ByteVectorList children;
        for (const auto& child : table->childElements()) {
            if (child != id) children.append(child);
        }
        table->setChildElements(children);
    }
}

/** Enter \a id beside \a neighbour where that stands; false when it does not. */
inline bool insert_entry(const std::vector<TableOfContentsFrame*>& tables,
                         const ByteVector& id, const ByteVector& neighbour,
                         bool behind) {
    for (auto* table : tables) {
        if (!table->childElements().contains(neighbour)) continue;
        if (table->entryCount() >= kMaxEntries) return true;
        ByteVectorList children;
        bool entered = false;
        for (const auto& child : table->childElements()) {
            const bool here = !entered && child == neighbour;
            if (here && !behind) children.append(id);
            children.append(child);
            if (here && behind) children.append(id);
            entered = entered || here;
        }
        table->setChildElements(children);
        return true;
    }
    return false;
}

/** Remove the tables that \a filled held entries and are now empty. */
inline void remove_emptied(Tag* tag, std::vector<TableOfContentsFrame*> filled) {
    for (size_t i = 0; i < filled.size();) {
        TableOfContentsFrame* table = filled[i];
        if (table->entryCount() > 0) {
            ++i;
            continue;
        }
        filled.erase(filled.begin() + static_cast<std::ptrdiff_t>(i));
        remove_entry(filled, table->elementID());
        tag->removeFrame(table);
        i = 0;
    }
}

}  // namespace chapter_edit_detail

/** Make \a entries, in their order, the chapters of \a tag. */
inline void write_id3v2_chapters(TagLib::ID3v2::Tag* tag,
                                 const std::vector<ChapterEntry>& entries) {
    using namespace chapter_edit_detail;
    std::vector<TableOfContentsFrame*> tables =
        frames_as<TableOfContentsFrame>(tag, "CTOC");
    std::erase_if(tables, [](const auto* table) { return table->entryCount() == 0; });
    ByteVectorList used;
    for (const auto* table : tables) used.append(table->elementID());
    for (const auto& entry : entries) {
        if (entry.id && !entry.id->empty()) {
            used.append(ByteVector(entry.id->data(),
                                   static_cast<unsigned int>(entry.id->size())));
        }
    }

    std::vector<ChapterFrame*> old = frames_as<ChapterFrame>(tag, "CHAP");
    for (auto* chapter : old) tag->removeFrame(chapter, false);
    tag->removeFrames("CHAP");
    std::vector<ChapterFrame*> chapters;
    std::vector<bool> isNew;
    for (size_t i = 0; i < entries.size(); ++i) {
        const ChapterEntry& entry = entries[i];
        ChapterFrame* chapter = take_chapter(old, entry);
        isNew.push_back(chapter == nullptr);
        if (chapter == nullptr) {
            const bool named = entry.id && !entry.id->empty();
            const ByteVector id =
                named ? ByteVector(entry.id->data(),
                                   static_cast<unsigned int>(entry.id->size()))
                      : unused_id(used, i);
            if (!named) used.append(id);
            chapter = new ChapterFrame(id, 0, 0, kNoOffset, kNoOffset);
        }
        update_chapter(chapter, entry);
        tag->addFrame(chapter);
        chapters.push_back(chapter);
    }

    // New entries first: their neighbours may be among the removed.
    for (size_t i = 0; i < chapters.size(); ++i) {
        if (!isNew[i]) continue;
        const ByteVector id = chapters[i]->elementID();
        bool entered = i > 0 && insert_entry(tables, id,
                                             chapters[i - 1]->elementID(), true);
        for (size_t next = i + 1; !entered && next < chapters.size(); ++next) {
            entered = !isNew[next] &&
                      insert_entry(tables, id, chapters[next]->elementID(), false);
        }
        if (!entered && !tables.empty()) {
            const auto top =
                std::find_if(tables.begin(), tables.end(),
                             [](const auto* table) { return table->isTopLevel(); });
            auto* table = top != tables.end() ? *top : tables.front();
            if (table->entryCount() < kMaxEntries) table->addChildElement(id);
        }
    }
    for (auto* chapter : old) {
        const bool stays = std::any_of(
            chapters.begin(), chapters.end(), [&](const auto* other) {
                return other->elementID() == chapter->elementID();
            });
        if (!stays) remove_entry(tables, chapter->elementID());
        delete chapter;
    }
    remove_emptied(tag, tables);
}

/** Make \a entries the chapters of \a mp4, in the structures \a style names. */
inline void write_mp4_chapters(TagLib::MP4::File* mp4,
                               const std::vector<ChapterEntry>& entries,
                               Mp4ChapterStyle style) {
    // The Nero atom's count is one byte.
    constexpr unsigned int kMaxNero = 255;
    TagLib::MP4::ChapterList all;
    TagLib::MP4::ChapterList nero;
    for (const auto& entry : entries) {
        const TagLib::MP4::Chapter chapter(
            entry.title, static_cast<long long>(entry.startTimeMs));
        all.append(chapter);
        if (nero.size() < kMaxNero) nero.append(chapter);
    }
    const TagLib::MP4::ChapterList none;
    mp4->setQtChapters(style == Mp4ChapterStyle::Nero ? none : all);
    mp4->setNeroChapters(style == Mp4ChapterStyle::QuickTime ? none : nero);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_CHAPTER_EDIT_H
