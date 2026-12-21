/**
 * @fileoverview Writing a list of chapters, shared by both backends
 * (taglib-mfmy.39).
 *
 * The list is what a file's chapters become. An ID3v2 chapter is more than the
 * list states: it can hold a picture, a link, a subtitle. So a chapter that
 * stays, told by its ID, is edited in place, and the tables of contents
 * (CTOC), which state the list a second time, follow it: entries of chapters
 * that are gone are taken out, a new chapter is entered next to its neighbour,
 * a table that was in the order of time stays so, and everything else in them
 * stays.
 *
 * A file can have several ID3v2 tags (taglib_id3v2_tags.h). The first with
 * chapters is the one shown, and a change of one chapter changes it in every tag
 * that has it (set_id3v2_chapters).
 *
 * An ID is bytes. It is shown as UTF-8 where it is that, else as the Latin-1
 * the standard asks for, and a chapter is found again by what was shown.
 */
#ifndef TAGLIB_CHAPTER_EDIT_H
#define TAGLIB_CHAPTER_EDIT_H

#include "taglib_id3v2_tags.h"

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
#include <map>
#include <optional>
#include <set>
#include <string>
#include <unordered_map>
#include <vector>

namespace taglib_wasm {

struct ChapterEntry {
    /** Nothing for a new chapter. */
    std::optional<std::string> id;
    std::uint64_t startTimeMs = 0;
    std::uint64_t endTimeMs = 0;
    TagLib::String title;

    bool operator==(const ChapterEntry& other) const {
        return id == other.id && startTimeMs == other.startTimeMs &&
               endTimeMs == other.endTimeMs && title == other.title;
    }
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

/**
 * For each chapter of \a after, the one of \a before, in time order, that it is,
 * or nothing for a new one. The ID tells them apart, but chapters can share one,
 * and moving one must not change another (taglib-mfmy.49.2, Charles,
 * 2026-12-19). Of those that share an ID: where all have moved by the same
 * amount, each keeping its length and title, a shift, they pair in order; else
 * one that is unchanged pairs first, then one of the same title where no other
 * of them has that title, and order pairs what is left.
 */
inline std::vector<std::optional<size_t>> pair_chapters(
    const std::vector<ChapterEntry>& before, const std::vector<ChapterEntry>& after) {
    std::vector<std::optional<size_t>> paired(after.size());
    std::map<std::string, std::vector<size_t>> was;
    std::map<std::string, std::vector<size_t>> is;
    for (size_t j = 0; j < before.size(); ++j) {
        if (before[j].id) was[*before[j].id].push_back(j);
    }
    for (size_t i = 0; i < after.size(); ++i) {
        if (after[i].id) is[*after[i].id].push_back(i);
    }
    for (const auto& [id, news] : is) {
        const auto found = was.find(id);
        if (found == was.end()) continue;
        const std::vector<size_t>& olds = found->second;
        const auto by = [](std::uint64_t to, std::uint64_t from) {
            return static_cast<std::int64_t>(to) - static_cast<std::int64_t>(from);
        };
        const auto moved = [&](size_t k) {
            return by(after[news[k]].startTimeMs, before[olds[k]].startTimeMs);
        };
        const auto kept = [&](size_t k) {
            const ChapterEntry& was = before[olds[k]];
            const ChapterEntry& is = after[news[k]];
            return by(is.endTimeMs, was.endTimeMs) == moved(k) && is.title == was.title;
        };
        bool shift = olds.size() == news.size();
        for (size_t k = 0; shift && k < news.size(); ++k) {
            shift = moved(k) == moved(0) && kept(k);
        }
        std::vector<bool> taken(olds.size(), false);
        const auto pass = [&](const auto& same) {
            for (size_t k = 0; k < news.size(); ++k) {
                if (paired[news[k]]) continue;
                for (size_t o = 0; o < olds.size(); ++o) {
                    if (taken[o] || !same(before[olds[o]], after[news[k]], k, o)) continue;
                    paired[news[k]] = olds[o];
                    taken[o] = true;
                    break;
                }
            }
        };
        if (shift) {
            pass([](const auto&, const auto&, size_t k, size_t o) { return k == o; });
            continue;
        }
        pass([](const auto& a, const auto& b, size_t, size_t) { return a == b; });
        // A title that several of them have, or none, tells them not apart.
        const auto alone = [&](const TagLib::String& title) {
            const auto count = [&](const std::vector<size_t>& at, const auto& list) {
                return std::count_if(at.begin(), at.end(),
                                     [&](size_t i) { return list[i].title == title; });
            };
            return count(olds, before) == 1 && count(news, after) == 1;
        };
        pass([&](const auto& a, const auto& b, size_t, size_t) {
            return a.title == b.title && alone(a.title);
        });
        pass([](const auto&, const auto&, size_t, size_t) { return true; });
    }
    return paired;
}

/** The frame stating \a chapter's title, or nullptr. */
inline TextIdentificationFrame* title_frame(const ChapterFrame* chapter) {
    const auto& titles = chapter->embeddedFrameList("TIT2");
    return titles.isEmpty()
               ? nullptr
               : dynamic_cast<TextIdentificationFrame*>(titles.front());
}

inline TagLib::String title_of(const ChapterFrame* chapter) {
    const auto* frame = title_frame(chapter);
    return frame == nullptr ? TagLib::String() : frame->toString();
}

inline void set_title(ChapterFrame* chapter, const TagLib::String& title) {
    if (title_of(chapter) == title) return;
    auto* first = title_frame(chapter);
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

inline std::string id_bytes(const ByteVector& id) {
    return std::string(id.data(), id.size());
}

/** A table of contents, and whether it lists its chapters in order of time. */
struct Contents {
    TableOfContentsFrame* frame = nullptr;
    bool inOrder = false;
};

/** The place of each chapter ID in the list of chapters. */
using Places = std::unordered_map<std::string, size_t>;

/** The places of the chapters \a table lists, in the order it lists them. */
inline std::vector<size_t> listed_places(const TableOfContentsFrame* table,
                                         const Places& places) {
    std::vector<size_t> listed;
    for (const auto& child : table->childElements()) {
        const auto found = places.find(id_bytes(child));
        if (found != places.end()) listed.push_back(found->second);
    }
    return listed;
}

/**
 * Enter \a id beside \a neighbour in the table that lists that; false when
 * none does. A full table takes no more.
 */
inline bool insert_entry(const std::vector<Contents>& tables, const ByteVector& id,
                         const ByteVector& neighbour, bool behind) {
    for (const auto& table : tables) {
        const ByteVectorList listed = table.frame->childElements();
        if (!listed.contains(neighbour)) continue;
        if (listed.size() >= kMaxEntries) return true;
        ByteVectorList children;
        bool entered = false;
        for (const auto& child : listed) {
            const bool here = !entered && child == neighbour;
            if (here && !behind) children.append(id);
            children.append(child);
            if (here && behind) children.append(id);
            entered = entered || here;
        }
        table.frame->setChildElements(children);
        return true;
    }
    return false;
}

/** Put the chapters \a table lists in the order of \a places. */
inline void sort_entries(TableOfContentsFrame* table, const Places& places) {
    std::vector<ByteVector> chapters;
    for (const auto& child : table->childElements()) {
        if (places.contains(id_bytes(child))) chapters.push_back(child);
    }
    std::stable_sort(chapters.begin(), chapters.end(),
                     [&](const auto& a, const auto& b) {
                         return places.at(id_bytes(a)) < places.at(id_bytes(b));
                     });
    ByteVectorList children;
    auto next = chapters.begin();
    for (const auto& child : table->childElements()) {
        children.append(places.contains(id_bytes(child)) ? *next++ : child);
    }
    table->setChildElements(children);
}

/** The IDs of the tables of contents in \a tag, empty ones included. */
inline std::set<std::string> table_ids(const Tag* tag) {
    std::set<std::string> ids;
    for (const auto* table : frames_as<TableOfContentsFrame>(tag, "CTOC")) {
        ids.insert(id_bytes(table->elementID()));
    }
    return ids;
}

/** Take entries out of \a tables that name neither a chapter nor a table. */
inline void remove_dangling(const Tag* tag, const std::vector<Contents>& tables,
                            const Places& places) {
    const std::set<std::string> tableIds = table_ids(tag);
    for (const auto& table : tables) {
        ByteVectorList children;
        for (const auto& child : table.frame->childElements()) {
            const std::string id = id_bytes(child);
            if (places.contains(id) || tableIds.contains(id)) children.append(child);
        }
        table.frame->setChildElements(children);
    }
}

/** Remove the \a tables left without entries, and the entries naming them. */
inline void remove_emptied(Tag* tag, std::vector<Contents> tables,
                           const Places& places) {
    for (;;) {
        const auto empty =
            std::find_if(tables.begin(), tables.end(), [](const auto& table) {
                return table.frame->entryCount() == 0;
            });
        if (empty == tables.end()) return;
        tag->removeFrame(empty->frame);
        tables.erase(empty);
        remove_dangling(tag, tables, places);
    }
}

inline Places places_of(const std::vector<ChapterFrame*>& chapters) {
    Places places;
    for (size_t i = 0; i < chapters.size(); ++i) {
        places.emplace(id_bytes(chapters[i]->elementID()), i);
    }
    return places;
}

/** The tables of contents of \a tag that list something. */
inline std::vector<Contents> tables_of(const Tag* tag,
                                       const std::vector<ChapterFrame*>& inTime) {
    const Places places = places_of(inTime);
    std::vector<Contents> tables;
    for (auto* frame : frames_as<TableOfContentsFrame>(tag, "CTOC")) {
        if (frame->entryCount() == 0) continue;
        const auto listed = listed_places(frame, places);
        tables.push_back({frame, std::is_sorted(listed.begin(), listed.end())});
    }
    return tables;
}

/** Make \a tables list \a chapters; \a isNew says which were not there before. */
inline void update_tables(Tag* tag, const std::vector<Contents>& tables,
                          const std::vector<ChapterFrame*>& chapters,
                          std::vector<bool> isNew, bool wereStale) {
    if (tables.empty()) return;
    const Places places = places_of(chapters);
    remove_dangling(tag, tables, places);
    if (wereStale) {
        // The tables named other chapters: those they miss are entered too.
        std::set<size_t> listed;
        for (const auto& table : tables) {
            for (const size_t place : listed_places(table.frame, places)) {
                listed.insert(place);
            }
        }
        for (size_t i = 0; i < chapters.size(); ++i) {
            if (!listed.contains(i)) isNew[i] = true;
        }
    }
    const auto top = std::find_if(tables.begin(), tables.end(), [](const auto& t) {
        return t.frame->isTopLevel();
    });
    TableOfContentsFrame* main = top != tables.end() ? top->frame : tables.front().frame;
    for (size_t i = 0; i < chapters.size(); ++i) {
        if (!isNew[i]) continue;
        const ByteVector id = chapters[i]->elementID();
        // A chapter that shares its ID is listed once.
        if (places.at(id_bytes(id)) != i) continue;
        bool entered =
            i > 0 && insert_entry(tables, id, chapters[i - 1]->elementID(), true);
        for (size_t next = i + 1; !entered && next < chapters.size(); ++next) {
            if (isNew[next]) continue;
            entered = insert_entry(tables, id, chapters[next]->elementID(), false);
        }
        if (!entered && main->entryCount() < kMaxEntries) main->addChildElement(id);
    }
    for (const auto& table : tables) {
        if (table.inOrder) sort_entries(table.frame, places);
    }
    remove_emptied(tag, tables, places);
}

}  // namespace chapter_edit_detail

/** What the ID of a chapter is shown as; see the file comment. */
inline std::string chapter_id_text(const TagLib::ByteVector& id) {
    const TagLib::String utf8(id, TagLib::String::UTF8);
    if (utf8.data(TagLib::String::UTF8) == id) {
        return std::string(id.data(), id.size());
    }
    return TagLib::String(id, TagLib::String::Latin1).to8Bit(true);
}

/** \a chapter as a list states it. */
inline ChapterEntry chapter_entry(const TagLib::ID3v2::ChapterFrame* chapter) {
    return {chapter_id_text(chapter->elementID()), chapter->startTime(),
            chapter->endTime(), chapter_edit_detail::title_of(chapter)};
}

/**
 * Make \a entries, in their order, the chapters of \a tag. A new chapter gets
 * an ID that is not among \a reserved, those of the file's other tags.
 */
inline void write_id3v2_chapters(TagLib::ID3v2::Tag* tag,
                                 const std::vector<ChapterEntry>& entries,
                                 const std::set<std::string>& reserved = {}) {
    using namespace chapter_edit_detail;
    // A CHAP of another class is encrypted or damaged. It stays, and a save
    // refuses to write it, rather than being dropped without a word.
    std::vector<ChapterFrame*> old = frames_as<ChapterFrame>(tag, "CHAP");
    // TagLib searches its list from the front to remove a frame.
    const std::vector<ChapterFrame*> inTagOrder = old;
    std::stable_sort(old.begin(), old.end(), [](const auto* a, const auto* b) {
        return a->startTime() < b->startTime();
    });
    const std::vector<Contents> tables = tables_of(tag, old);
    const Places before = places_of(old);
    const std::set<std::string> tableIds = table_ids(tag);
    // A new chapter gets none of these IDs: an entry naming a removed chapter
    // would name the new one.
    std::set<std::string> used = reserved;
    used.insert(tableIds.begin(), tableIds.end());
    for (const auto& [id, _] : before) used.insert(id);
    bool wereStale = false;
    for (const auto& table : tables) {
        for (const auto& child : table.frame->childElements()) {
            const std::string id = id_bytes(child);
            wereStale =
                wereStale || (!before.contains(id) && !tableIds.contains(id));
            used.insert(id);
        }
    }

    for (auto* chapter : inTagOrder) tag->removeFrame(chapter, false);
    std::vector<ChapterEntry> was;
    for (const auto* chapter : old) was.push_back(chapter_entry(chapter));
    const auto pairs = pair_chapters(was, entries);
    std::vector<bool> kept(old.size(), false);

    std::vector<ChapterFrame*> chapters;
    std::vector<bool> isNew;
    for (size_t i = 0; i < entries.size(); ++i) {
        ChapterFrame* chapter = pairs[i] ? old[*pairs[i]] : nullptr;
        if (pairs[i]) kept[*pairs[i]] = true;
        chapters.push_back(chapter);
        isNew.push_back(chapter == nullptr);
        if (entries[i].id) used.insert(*entries[i].id);
    }
    size_t next = 0;
    for (size_t i = 0; i < entries.size(); ++i) {
        const ChapterEntry& entry = entries[i];
        if (chapters[i] == nullptr) {
            std::string id = entry.id.value_or("");
            for (next = std::max(next, i); id.empty(); ++next) {
                const std::string free = "chap" + std::to_string(next);
                if (used.insert(free).second) id = free;
            }
            chapters[i] = new ChapterFrame(
                ByteVector(id.data(), static_cast<unsigned int>(id.size())), 0, 0,
                kNoOffset, kNoOffset);
        }
        update_chapter(chapters[i], entry);
        tag->addFrame(chapters[i]);
    }
    for (size_t j = 0; j < old.size(); ++j) {
        if (!kept[j]) delete old[j];
    }
    update_tables(tag, tables, chapters, isNew, wereStale);
}

/** The chapters \a tag holds, in time order, as a list would state them. */
inline std::vector<ChapterEntry> read_id3v2_chapters(const TagLib::ID3v2::Tag* tag) {
    using namespace chapter_edit_detail;
    std::vector<ChapterEntry> entries;
    for (const auto* chapter : frames_as<ChapterFrame>(tag, "CHAP")) {
        entries.push_back(chapter_entry(chapter));
    }
    std::stable_sort(entries.begin(), entries.end(),
                     [](const auto& a, const auto& b) {
                         return a.startTimeMs < b.startTimeMs;
                     });
    return entries;
}

namespace chapter_edit_detail {

using Chapters = std::vector<ChapterEntry>;

/**
 * For each chapter of \a before, what it is in \a after, or nullptr when it is
 * gone, as pair_chapters() tells.
 */
inline std::vector<const ChapterEntry*> successors(const Chapters& before,
                                                   const Chapters& after) {
    std::vector<const ChapterEntry*> found(before.size(), nullptr);
    const auto pairs = pair_chapters(before, after);
    for (size_t i = 0; i < after.size(); ++i) {
        if (pairs[i]) found[*pairs[i]] = &after[i];
    }
    return found;
}

/**
 * For each chapter of \a own, another tag's, the one of \a shown it is a copy
 * of, or nullptr. Programs name the same chapters differently, so a chapter that
 * starts with it counts before one that only has its ID. Each is matched once.
 */
inline std::vector<const ChapterEntry*> counterparts(const Chapters& own,
                                                     const Chapters& shown) {
    std::vector<const ChapterEntry*> matches(own.size(), nullptr);
    std::set<const ChapterEntry*> taken;
    const auto match = [&](const auto& same) {
        for (size_t i = 0; i < own.size(); ++i) {
            for (const auto& entry : shown) {
                if (matches[i] != nullptr) break;
                if (taken.contains(&entry) || !same(own[i], entry)) continue;
                matches[i] = &entry;
                taken.insert(&entry);
            }
        }
    };
    const auto sameStart = [](const ChapterEntry& a, const ChapterEntry& b) {
        return a.startTimeMs == b.startTimeMs;
    };
    const auto sameId = [](const ChapterEntry& a, const ChapterEntry& b) {
        return a.id == b.id;
    };
    match([&](const auto& a, const auto& b) { return sameStart(a, b) && sameId(a, b); });
    match(sameStart);
    match(sameId);
    return matches;
}

/**
 * Carry what changed between \a before and \a after, the file's chapters, into
 * the chapters of \a tag, another tag: a changed title or time changes there too,
 * a removed chapter goes and a new one comes, and the others, and what else a
 * changed one holds, stay. \a after is taken over where no old chapter is left.
 */
inline void carry_chapters(TagLib::ID3v2::Tag* tag, const Chapters& before,
                           const Chapters& after) {
    const auto now = successors(before, after);
    std::set<const ChapterEntry*> carried(now.begin(), now.end());
    if (carried.empty() || (carried.size() == 1 && carried.contains(nullptr))) {
        write_id3v2_chapters(tag, after);
        return;
    }
    const Chapters own = read_id3v2_chapters(tag);
    const auto matches = counterparts(own, before);
    Chapters entries;
    for (size_t i = 0; i < own.size(); ++i) {
        ChapterEntry kept = own[i];
        if (matches[i] != nullptr) {
            const ChapterEntry& was = *matches[i];
            const ChapterEntry* is = now[&was - before.data()];
            if (is == nullptr) continue;
            if (is->startTimeMs != was.startTimeMs || is->endTimeMs != was.endTimeMs) {
                kept.startTimeMs = is->startTimeMs;
                kept.endTimeMs = is->endTimeMs;
            }
            if (is->title != was.title) kept.title = is->title;
        } else {
            // Not shown before, as the shown tag has other chapters: it stays,
            // unless the caller gives a new chapter an ID only it has.
            const auto fresh =
                std::find_if(after.begin(), after.end(), [&](const auto& entry) {
                    return entry.id == kept.id && !carried.contains(&entry);
                });
            const bool known =
                std::any_of(before.begin(), before.end(),
                            [&](const auto& entry) { return entry.id == kept.id; });
            if (fresh != after.end() && !known) {
                carried.insert(&*fresh);
                kept = *fresh;
            }
        }
        entries.push_back(kept);
    }
    for (const auto& entry : after) {
        if (!carried.contains(&entry)) entries.push_back(entry);
    }
    std::stable_sort(entries.begin(), entries.end(),
                     [](const auto& a, const auto& b) {
                         return a.startTimeMs < b.startTimeMs;
                     });
    write_id3v2_chapters(tag, entries);
}

inline bool has_chapters(const TagLib::ID3v2::Tag* tag) {
    return !frames_as<ChapterFrame>(tag, "CHAP").empty();
}

/** The IDs the chapters and tables of contents of \a tags have. */
inline std::set<std::string> chapter_ids(
    const std::vector<TagLib::ID3v2::Tag*>& tags) {
    std::set<std::string> ids;
    for (const auto* tag : tags) {
        ids.merge(table_ids(tag));
        for (const auto* chapter : frames_as<ChapterFrame>(tag, "CHAP")) {
            ids.insert(id_bytes(chapter->elementID()));
        }
    }
    return ids;
}

}  // namespace chapter_edit_detail

/** The chapters \a file shows in ID3v2: those of the first tag that has any. */
inline std::vector<ChapterEntry> shown_id3v2_chapters(TagLib::File* file) {
    for (const auto* tag : id3v2_tags(file)) {
        if (chapter_edit_detail::has_chapters(tag)) return read_id3v2_chapters(tag);
    }
    return {};
}

/** Make \a entries, in their order, the chapters \a file shows in ID3v2. */
inline void set_id3v2_chapters(TagLib::File* file,
                               const std::vector<ChapterEntry>& entries) {
    using namespace chapter_edit_detail;
    TagLib::ID3v2::Tag* first = file_id3v2_tag(file, true);
    const auto tags = id3v2_tags(file);
    const auto owner = std::find_if(tags.begin(), tags.end(), has_chapters);
    if (tags.size() < 2 || owner == tags.end()) {
        write_id3v2_chapters(first, entries);
        return;
    }
    const Chapters before = read_id3v2_chapters(*owner);
    if (*owner != first) {
        // The first tag takes an edit, so it needs what the edit leaves as is.
        for (const char* id : {"CHAP", "CTOC"}) {
            for (auto* frame : (*owner)->frameList(id)) {
                if (auto* clone = id3v2_tags_detail::clone_frame(frame)) {
                    first->addFrame(clone);
                }
            }
        }
    }
    write_id3v2_chapters(first, entries, chapter_ids(tags));
    const Chapters after = read_id3v2_chapters(first);
    for (size_t i = 1; i < tags.size(); ++i) {
        if (has_chapters(tags[i])) carry_chapters(tags[i], before, after);
    }
}

/** The chapters an MP4 file shows, and the structure they are from. */
struct ShownMp4Chapters {
    TagLib::MP4::ChapterList list;
    const char* source = "";
};

/** The QuickTime track wins; the Nero atom is the fallback. */
inline ShownMp4Chapters shown_mp4_chapters(TagLib::MP4::File* mp4) {
    if (auto qt = mp4->qtChapters(); !qt.isEmpty()) return {qt, "quicktime"};
    if (auto nero = mp4->neroChapters(); !nero.isEmpty()) return {nero, "nero"};
    return {};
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
