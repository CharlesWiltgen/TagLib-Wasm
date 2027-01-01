/**
 * @fileoverview The level of Matroska tags: a TITLE at level 50 is that of the album, and one at
 * level 30 that of the song.
 *
 * THE TAGLIB BEHAVIOR. TagLib goes by the number of the level alone (TargetTypeValue). The format
 * has 50 as its default (RFC 9559, 5.1.8.1.1.1), so mkvmerge and mkvpropedit leave that out, and
 * TagLib then takes the album for a second title, which an edit of the title deletes. FFmpeg goes
 * by the name of the level alone (TargetType), which TagLib does not write, and takes the album
 * for the title.
 *
 * WHAT THIS DOES. with_levels() states the number where a tag has the name alone, or neither. It
 * cannot always do the latter: FFmpeg writes all fields of a file to one tag without a level. That
 * has no title, which goes to the header. So a tag is the album's where it has a title, and that of
 * the song has one too. read_matroska_levels() reads a file so, and a save starts from the same
 * bytes. Tags that a save writes have the name too, and are not left to be told apart so
 * (settled_levels()).
 *
 * A copy of a file by FFmpeg has all fields in one tag, those of a level with a name as NAME/FIELD,
 * such as ALBUM/TITLE. uncopied_levels() makes the tags of them that the file had. Only the fields
 * of a movie stay as they are where a song could have the same (is_clear()).
 *
 * DELETE this when tests/matroska-album.test.ts passes without it.
 */
#ifndef TAGLIB_MATROSKA_LEVELS_H
#define TAGLIB_MATROSKA_LEVELS_H

#include "taglib_ebml.h"
#include "taglib_matroska_fields.h"
#include "taglib_matroska_several.h"

#include <matroskafile.h>
#include <matroskasimpletag.h>
#include <matroskatag.h>

#include <algorithm>
#include <iterator>
#include <map>
#include <optional>
#include <set>
#include <vector>

namespace taglib_wasm {

namespace matroska_detail {

constexpr unsigned int kLevel = 0x68CA;
constexpr unsigned int kLevelName = 0x63CA;

/** What a field with this \a name is shown as at \a level. */
inline TagLib::String key_at(const TagLib::String& name, SimpleTag::TargetTypeValue level) {
    return shown_key(SimpleTag(name, TagLib::String("X"), level));
}

/** Whether a field with this \a name is one thing for an album, and another without a level. */
inline bool goes_by_level(const TagLib::String& name) {
    const TagLib::String key = key_at(name, SimpleTag::TargetTypeValue::Album);
    return !key.isEmpty() && key != key_at(name, SimpleTag::TargetTypeValue::None);
}

/** The level of a Tag element that is for the whole file, and the names of its fields. */
struct LevelOfTag {
    bool isForAll = false;
    /** The number, or 0 where it states none. */
    unsigned int level = 0;
    TagLib::String name;
    std::set<TagLib::String> fields;

    [[nodiscard]] bool has(const char* field) const { return fields.count(field) != 0; }
};

inline TagLib::String text_of(const std::vector<Part>& parts, unsigned int id) {
    const auto found = std::find_if(parts.begin(), parts.end(),
                                    [id](const Part& part) { return part.id == id; });
    return found != parts.end() ? TagLib::String(found->body, TagLib::String::UTF8)
                                : TagLib::String();
}

/** Whether a field has text, which can be empty, by what is \a inside of it. */
inline bool has_text(const std::vector<Part>& inside) {
    return std::any_of(inside.begin(), inside.end(),
                       [](const Part& part) { return part.id == kTagString; });
}

inline LevelOfTag level_of(const Part& tag) {
    LevelOfTag of;
    unsigned int targets = 0;
    of.isForAll = tag.id == kTag;
    for (const Part& part : parts_of(tag.body)) {
        if (part.id == kSimpleTag) {
            const std::vector<Part> inside = parts_of(part.body);
            if (has_text(inside)) of.fields.insert(text_of(inside, kTagName));
        }
        if (part.id != kTargets) continue;
        const std::vector<Part> inside = parts_of(part.body);
        of.name = text_of(inside, kLevelName).upper();
        for (const Part& each : inside) {
            if (each.id == kLevel) {
                for (const char byte : each.body) {
                    of.level = of.level << 8 | static_cast<unsigned char>(byte);
                }
            }
            // What else there is states a track, a chapter or the like.
            const bool isKnown = each.id == kLevelName || each.id == kChecksum ||
                                 each.id == kVoid || (each.id == kLevel && of.level != 0);
            of.isForAll = of.isForAll && isKnown;
        }
        ++targets;
    }
    of.isForAll = of.isForAll && targets <= 1;
    return of;
}

/** A Tag element with \a fields for what \a tag is for, and \a added to state that. */
inline ByteVector tag_for(const Part& tag, const ByteVector& added, const ByteVector& fields) {
    ByteVector targets;
    for (const Part& part : parts_of(tag.body)) {
        if (part.id != kTargets) continue;
        for (const Part& each : parts_of(part.body)) {
            if (each.id != kChecksum) targets.append(each.whole);
        }
    }
    return element_around(kTag, element_around(kTargets, added + targets) + fields);
}

/** \a tag with the number of \a level; without it, what would not be shown there as it should. */
inline ByteVector with_level(const Part& tag, SimpleTag::TargetTypeValue level) {
    ByteVector fields;
    ByteVector others;
    for (const Part& part : parts_of(tag.body)) {
        if (part.id == kChecksum || part.id == kTargets) continue;
        const std::vector<Part> inside = parts_of(part.body);
        const TagLib::String name = text_of(inside, kTagName);
        const TagLib::String key = key_at(name, level);
        // For an album some become another property, as they should; for a song none may.
        const bool isOther = key.isEmpty() || (level == SimpleTag::TargetTypeValue::Track &&
                                               key != key_at(name, SimpleTag::TargetTypeValue::None));
        const bool isShown = part.id == kSimpleTag && has_text(inside);
        (isShown && isOther ? others : fields).append(part.whole);
    }
    const ByteVector number(1, static_cast<char>(level));
    const ByteVector leveled = tag_for(tag, element_around(kLevel, number), fields);
    return others.isEmpty() ? leveled : leveled + tag_for(tag, {}, others);
}

/** The tags in a Tags element, each beside its level. */
struct LeveledTags {
    std::vector<Part> parts;
    std::vector<LevelOfTag> levels;

    explicit LeveledTags(const ByteVector& body) : parts(parts_of(body)) {
        std::transform(parts.begin(), parts.end(), std::back_inserter(levels), level_of);
    }

    /** Whether \a tag has a title, and one for the song has its own. */
    [[nodiscard]] bool is_beside_song(const LevelOfTag& tag) const {
        return tag.has("TITLE") &&
               std::any_of(levels.begin(), levels.end(), [](const LevelOfTag& each) {
                   return each.isForAll && each.level == SimpleTag::TargetTypeValue::Track &&
                          each.has("TITLE");
               });
    }

    /** Whether \a tag is for the album by its name alone. */
    [[nodiscard]] static bool is_named_album(const LevelOfTag& tag) {
        const bool isNamed = tag.name == "ALBUM" || tag.name == "OPERA" || tag.name == "CONCERT";
        return tag.isForAll && tag.level == 0 && isNamed &&
               std::any_of(tag.fields.begin(), tag.fields.end(), goes_by_level);
    }

    /** Whether \a tag is for the album as the song has another. */
    [[nodiscard]] bool is_implied_album(const LevelOfTag& tag) const {
        // With ALBUM as a field, the title beside that is another.
        const bool canBe = tag.name.isEmpty() || tag.name == "MOVIE" || tag.name == "EPISODE";
        return tag.isForAll && tag.level == 0 && canBe && !tag.has("ALBUM") && is_beside_song(tag);
    }

    /** All with \a change made to those that \a isMeant tells; nothing where it tells none. */
    template <typename IsMeant, typename Change>
    [[nodiscard]] ByteVector changed(IsMeant isMeant, Change change) const {
        ByteVector body;
        bool isChanged = false;
        for (size_t at = 0; at < parts.size(); ++at) {
            const bool isThis = isMeant(levels[at]);
            isChanged = isChanged || isThis;
            if (parts[at].id != kChecksum) {
                body.append(isThis ? change(parts[at]) : parts[at].whole);
            }
        }
        return isChanged ? body : ByteVector();
    }
};

/** What FFmpeg makes one name of: that of a level, and that of a field. */
struct CopiedName {
    TagLib::String level;
    TagLib::String field;
};

inline std::optional<CopiedName> copied_name(const TagLib::String& name) {
    static const char* const kLevels[] = {"ALBUM",   "OPERA", "CONCERT", "MOVIE",
                                          "EPISODE", "TRACK", "SONG"};
    const int at = name.find("/");
    // With another one behind, it was a field inside of a field.
    if (at < 0 || at + 1 == static_cast<int>(name.size()) || name.find("/", at + 1) >= 0) return {};
    const TagLib::String level = name.substr(0, at);
    const bool isLevel = std::any_of(std::begin(kLevels), std::end(kLevels),
                                     [&](const char* each) { return level == each; });
    if (!isLevel) return {};
    return CopiedName{level, name.substr(at + 1)};
}

/** A field, by what is \a inside of it, with another \a name. */
inline ByteVector renamed(const std::vector<Part>& inside, const TagLib::String& name) {
    ByteVector body;
    for (const Part& part : inside) {
        if (part.id == kChecksum) continue;
        const bool isName = part.id == kTagName;
        body.append(isName ? element_around(kTagName, name.data(TagLib::String::UTF8)) : part.whole);
    }
    return element_around(kSimpleTag, body);
}

/** Whether a tag as FFmpeg writes them can have names of levels in front of its fields. */
inline bool can_be_copy(const LevelOfTag& tag) {
    return tag.isForAll && tag.level == 0 && tag.name.isEmpty();
}

/**
 * \a body, the content of a Tags element, with a tag for each level that \a isMeant tells of those
 * FFmpeg made one of, behind the others: what was set after the copy comes first.
 */
template <typename IsMeant>
inline ByteVector uncopied(const ByteVector& body, IsMeant isMeant) {
    ByteVector kept;
    std::map<TagLib::String, ByteVector> levels;
    for (const Part& tag : parts_of(body)) {
        if (tag.id == kChecksum) continue;
        ByteVector fields;
        bool isCopy = false;
        if (can_be_copy(level_of(tag))) {
            for (const Part& part : parts_of(tag.body)) {
                if (part.id == kChecksum || part.id == kTargets) continue;
                const std::vector<Part> inside = parts_of(part.body);
                const auto copied = part.id == kSimpleTag && has_text(inside)
                                        ? copied_name(text_of(inside, kTagName))
                                        : std::nullopt;
                const bool isThis = copied && isMeant(copied->level);
                if (isThis) levels[copied->level].append(renamed(inside, copied->field));
                else fields.append(part.whole);
                isCopy = isCopy || isThis;
            }
        }
        if (!isCopy) kept.append(tag.whole);
        else if (!fields.isEmpty()) kept.append(tag_for(tag, {}, fields));
    }
    if (levels.empty()) return body;
    for (const auto& [name, fields] : levels) {
        ByteVector level = element_around(kLevelName, name.data(TagLib::String::UTF8));
        if (name == "TRACK" || name == "SONG") {
            const ByteVector number(1, static_cast<char>(SimpleTag::TargetTypeValue::Track));
            level = element_around(kLevel, number) + level;
        }
        kept.append(element_around(kTag, element_around(kTargets, level) + fields));
    }
    return kept;
}

/**
 * Whether the fields that \a body has for the \a movie, a level, can only be meant for the file.
 * FFmpeg leaves out which level had no name, and has its title in the \a header. So where a song has
 * a title or an artist of its own, those of its movie would be taken for more of them.
 */
inline bool is_clear(const ByteVector& body, const char* movie, const TagLib::String& header) {
    const LeveledTags tags(body);
    std::set<TagLib::String> ofMovie;
    std::set<TagLib::String> others;
    bool hasSongTitle = false;
    for (const LevelOfTag& tag : tags.levels) {
        const bool isAlbum = tag.level == SimpleTag::TargetTypeValue::Album ||
                             LeveledTags::is_named_album(tag);
        const bool isMovie = tag.level == 0 && (tag.name == "MOVIE" || tag.name == "EPISODE");
        if (!tag.isForAll || isAlbum || isMovie) continue;
        hasSongTitle = hasSongTitle ||
                       (tag.level == SimpleTag::TargetTypeValue::Track && tag.has("TITLE"));
        for (const TagLib::String& name : tag.fields) {
            const auto copied = can_be_copy(tag) ? copied_name(name) : std::nullopt;
            if (!copied) others.insert(name);
            else if (copied->level == movie) ofMovie.insert(copied->field);
        }
    }
    // It is then told from the song as an album is.
    if (hasSongTitle && ofMovie.count("TITLE") != 0) return true;
    if (std::any_of(ofMovie.begin(), ofMovie.end(), [&](const TagLib::String& name) {
            return goes_by_level(name) && others.count(name) != 0;
        })) {
        return false;
    }
    if (header.isEmpty() || ofMovie.count("TITLE") == 0) return true;
    const ByteVector own = uncopied(body, [&](const TagLib::String& level) {
        return level == movie;
    });
    return titles_of(read_tags(own)).contains(header);
}

/** \a body, the content of a Tags element, with the tags that FFmpeg made one of. */
inline ByteVector uncopied_levels(const ByteVector& body, const TagLib::String& header) {
    ByteVector changed = uncopied(body, [](const TagLib::String& level) {
        return level != "MOVIE" && level != "EPISODE";
    });
    for (const char* movie : {"MOVIE", "EPISODE"}) {
        if (!is_clear(changed, movie, header)) continue;
        changed = uncopied(changed, [&](const TagLib::String& level) { return level == movie; });
    }
    return changed;
}

/**
 * \a body, the content of a Tags element after an edit, where the names that uncopied_levels() left
 * alone stay so: another title could make them clear, and they would become other fields.
 */
inline ByteVector with_names_kept(const ByteVector& body) {
    const ByteVector changed = LeveledTags(body).changed(
        [](const LevelOfTag& tag) {
            return can_be_copy(tag) &&
                   std::any_of(tag.fields.begin(), tag.fields.end(),
                               [](const TagLib::String& name) { return copied_name(name); });
        },
        [](const Part& tag) { return with_level(tag, SimpleTag::TargetTypeValue::Track); });
    return changed.isEmpty() ? body : changed;
}

/**
 * \a body, the content of a Tags element, with the number of each level that it implies. As it is
 * where TagLib would read more fields then, or less, as damage can have it. The \a header is the title
 * in that of the file.
 */
inline ByteVector with_levels(const ByteVector& body, const TagLib::String& header) {
    const ByteVector parted = uncopied_levels(body, header);
    const LeveledTags tags(parted);
    const ByteVector leveled = tags.changed(
        [&](const LevelOfTag& tag) {
            return LeveledTags::is_named_album(tag) || tags.is_implied_album(tag);
        },
        [](const Part& tag) { return with_level(tag, SimpleTag::TargetTypeValue::Album); });
    const ByteVector& changed = leveled.isEmpty() ? parted : leveled;
    const bool isSame = changed == body || read_tags(changed).size() != read_tags(body).size();
    return isSame ? body : changed;
}

/**
 * \a body, the content of a Tags element, with the name of the album's level where it has the
 * number alone. Where the tag \a canBeMovie, only if the song has a title beside that.
 */
inline ByteVector named_levels(const ByteVector& body, bool canBeMovie) {
    const LeveledTags tags(body);
    const ByteVector changed = tags.changed(
        [&](const LevelOfTag& tag) {
            return tag.isForAll && tag.level == SimpleTag::TargetTypeValue::Album &&
                   tag.name.isEmpty() && (!canBeMovie || tags.is_beside_song(tag));
        },
        [](const Part& tag) {
            ByteVector fields;
            for (const Part& part : parts_of(tag.body)) {
                if (part.id != kChecksum && part.id != kTargets) fields.append(part.whole);
            }
            return tag_for(tag, element_around(kLevelName, "ALBUM"), fields);
        });
    return changed.isEmpty() ? body : changed;
}

/** \a edited, the content of a Tags element, with its levels as they are read now. */
inline ByteVector settled_levels(const ByteVector& edited, bool canBeMovie) {
    const ByteVector body = with_names_kept(edited);
    const LeveledTags tags(body);
    const ByteVector songs = tags.changed(
        [&](const LevelOfTag& tag) { return tags.is_implied_album(tag); },
        [](const Part& tag) { return with_level(tag, SimpleTag::TargetTypeValue::Track); });
    return named_levels(songs.isEmpty() ? body : songs, canBeMovie);
}

/** Whether \a file has a track for video. */
inline bool has_video(TagLib::File* file, const MatroskaLayout& layout) {
    constexpr unsigned int kTracks = 0x1654AE6B;
    constexpr unsigned int kTrackEntry = 0xAE;
    constexpr unsigned int kTrackType = 0x83;
    const auto is_video = [](const Part& part) {
        return part.id == kTrackType && part.body.endsWith(ByteVector(1, 1));
    };
    const auto shows = [&](const Part& track) {
        const std::vector<Part> inside = parts_of(track.body);
        return track.id == kTrackEntry && std::any_of(inside.begin(), inside.end(), is_video);
    };
    return std::any_of(layout.parts.begin(), layout.parts.end(), [&](const EbmlElement& part) {
        if (part.id != kTracks || !part.end) return false;
        const std::vector<Part> tracks = parts_of(parts_of(bytes_of(file, part)).front().body);
        return std::any_of(tracks.begin(), tracks.end(), shows);
    });
}

/** The bytes of new tags with \a fields. */
inline ByteVector new_tags(const SimpleTagsList& fields) {
    const ByteVector bytes = rendered(fields);
    if (bytes.isEmpty()) return bytes;
    return element_around(kTags, named_levels(parts_of(bytes).front().body, false));
}

}  // namespace matroska_detail

/** Once \a file is read with its tags: tell an album from a song where TagLib does not. */
inline void read_matroska_levels(TagLib::File* file, const ebml_detail::MatroskaLayout& layout) {
    using namespace matroska_detail;
    auto* matroska = dynamic_cast<TagLib::Matroska::File*>(file);
    auto* tag = matroska != nullptr ? matroska->tag(false) : nullptr;
    if (tag == nullptr || as_element(tag)->size() == 0) return;
    const SimpleTagsList fields = tag->simpleTagsList();
    const bool isOpen = std::any_of(fields.begin(), fields.end(), [](const SimpleTag& field) {
        return field.targetTypeValue() == SimpleTag::TargetTypeValue::None &&
               (goes_by_level(field.name()) || copied_name(field.name()));
    });
    if (!isOpen) return;
    const ByteVector body = whole_tags(file, layout, tag);
    const ByteVector leveled = with_levels(body, header_title(*matroska));
    if (leveled == body) return;
    const SimpleTagsList read = read_tags(leveled);
    if (read.size() != fields.size()) return;
    tag->clearSimpleTags();
    tag->addSimpleTags(read);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_MATROSKA_LEVELS_H
