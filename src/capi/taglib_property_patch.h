/**
 * @fileoverview A property edit applied tag by tag, shared by both backends.
 *
 * THE TAGLIB BEHAVIOR. File::setProperties() is replace-style, and each format
 * fans the whole map out to its tags: MPEG writes it into ID3v1 as well as
 * ID3v2 (mpegfile.cpp:187-195), WAV into RIFF INFO and ID3v2
 * (wavfile.cpp:159-163). A read-modify-write through the file's merged
 * projection therefore rewrites every tag from the others' values: an
 * unrelated COMPOSER write copied ID3v2's artist over ID3v1's, cleared an
 * ID3v1 year "19??" to "19" and genre byte 250 to 255, merged APEv2's TRACK
 * and TRACKNUMBER items and dropped their read-only flags, reset a Matroska
 * title's language to "und", and ID3v2::Tag::setProperties() itself destroys
 * frames (taglib_id3v2_property_delta.h).
 *
 * TagLib-Wasm applies only the named keys, to each tag in TagLib's own fan-out
 * (the per-format File::setProperties, cited in property_targets), and to
 * every other tag that holds a copy of the field (MPEG's APEv2, FLAC's ID3v2
 * and ID3v1, DSDIFF's DIIN): when a property is updated, every representation
 * of it is (owner decision, 2026-12-16). A removal reaches every tag.
 * Track and disc number/total pairs are first rewritten for each tag
 * (taglib_pair_totals.h), then every field the tag's edit touches loses its
 * other spellings (taglib_property_spellings.h). Each tag takes the edit
 * through its own TagLib API:
 *   ID3v2     frame by frame (taglib_id3v2_property_delta.h)
 *   ID3v1     the field setters, for the named basic keys only
 *   APEv2     item by item; TagLib's own APE::Tag decides which items a key
 *             names and which item a write creates
 *   Matroska  SimpleTag by SimpleTag, asked of a scratch Matroska::Tag the
 *             same way, so language, default flag and spelling survive
 *   MP4       atom by atom (taglib_mp4_properties.h)
 *   ASF       attribute by attribute (taglib_asf_properties.h)
 *   others    the tag's own properties(), patched, through that tag's
 *             setProperties() (lossless for Xiph and RIFF INFO)
 *
 * The probes ask TagLib rather than copying its key tables, so they cannot
 * drift. The fan-out list is copied from TagLib: the native drift test
 * tests/capi_property_fanout.test.cpp (tests/run-capi-tests.sh) fails when
 * TagLib's File::setProperties reaches a different set of tags.
 */
#pragma once

#include "taglib_asf_properties.h"
#include "taglib_id3v1_render.h"
#include "taglib_id3v2_property_delta.h"
#include "taglib_id3v2_tags.h"
#include "taglib_mp4_properties.h"
#include "taglib_pair_totals.h"
#include "taglib_property_read.h"
#include "taglib_property_spellings.h"
#include "taglib_xiph_fields.h"

#include <apefile.h>
#include <apeitem.h>
#include <apetag.h>
#include <dsdifffile.h>
#include <dsdiffdiintag.h>
#include <flacfile.h>
#include <id3v1tag.h>
#include <id3v2tag.h>
#include <infotag.h>
#include <itfile.h>
#include <matroskatag.h>
#include <mpcfile.h>
#include <modfile.h>
#include <modtag.h>
#include <mpegfile.h>
#include <s3mfile.h>
#include <shortentag.h>
#include <tag.h>
#include <tbytevectorstream.h>
#include <tagunion.h>
#include <tfile.h>
#include <tpropertymap.h>
#include <trueaudiofile.h>
#include <tstring.h>
#include <uniquefileidentifierframe.h>
#include <urllinkframe.h>
#include <wavfile.h>
#include <wavpackfile.h>
#include <xmfile.h>
#include <xiphcomment.h>

#include <algorithm>
#include <deque>
#include <map>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace taglib_wasm {

/**
 * One caller property edit: empty values removes matching keys. \a mp4Atom
 * is the exact `----:mean:name` spelling a new MP4 atom for this key takes
 * (iTunNORM), when the caller's key table names one. \a id3v2Comment is the
 * description of the ID3v2 comment that holds the key, for a key kept in one.
 */
struct PropertyEdit {
    std::string key;
    TagLib::StringList values;
    std::string mp4Atom;
    std::string id3v2Comment;
};

/** What a property edit did. */
struct PropertyOutcome {
    /** Whether the file changed: a removal alone may find nothing. */
    bool changed = false;
    /** The keys, as the edits spell them, whose values no tag holds in full. */
    std::vector<std::string> notStored;
};

namespace property_patch_detail {

/** The tags an edit reaches: TagLib's fan-out, then other tags. */
struct PropertyTargets {
    std::vector<TagLib::Tag*> fanOut;
    std::vector<TagLib::Tag*> others;
};

inline void add_tag(std::vector<TagLib::Tag*>& tags, TagLib::Tag* tag) {
    if (tag != nullptr) tags.push_back(tag);
}

/**
 * TagLib's per-format File::setProperties() fan-out (a tag it creates is
 * created here too), and the file's other tags. Later ID3v2 tags are not among
 * them: they are folded into the first at open (taglib_later_id3v2.h).
 */
inline PropertyTargets property_targets(TagLib::File* file) {
    PropertyTargets t;
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file)) {
        // mpegfile.cpp:187-195; APEv2 is never written.
        add_tag(t.fanOut, mpeg->ID3v2Tag(true));
        add_tag(t.fanOut, mpeg->ID3v1Tag());
        add_tag(t.others, mpeg->APETag());
    } else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        // flacfile.cpp:158-161.
        add_tag(t.fanOut, flac->xiphComment(true));
        add_tag(t.others, flac->ID3v2Tag());
        add_tag(t.others, flac->ID3v1Tag());
    } else if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        // wavfile.cpp:159-163.
        add_tag(t.fanOut, wav->InfoTag());
        add_tag(t.fanOut, wav->ID3v2Tag());
    } else if (auto* ape = dynamic_cast<TagLib::APE::File*>(file)) {
        // apefile.cpp:118-124, and the same in mpcfile and wavpackfile.
        add_tag(t.fanOut, ape->APETag(true));
        add_tag(t.fanOut, ape->ID3v1Tag());
    } else if (auto* mpc = dynamic_cast<TagLib::MPC::File*>(file)) {
        add_tag(t.fanOut, mpc->APETag(true));
        add_tag(t.fanOut, mpc->ID3v1Tag());
    } else if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file)) {
        add_tag(t.fanOut, wv->APETag(true));
        add_tag(t.fanOut, wv->ID3v1Tag());
    } else if (auto* tta = dynamic_cast<TagLib::TrueAudio::File*>(file)) {
        // trueaudiofile.cpp:138-144.
        add_tag(t.fanOut, tta->ID3v2Tag(true));
        add_tag(t.fanOut, tta->ID3v1Tag());
    } else if (auto* dsd = dynamic_cast<TagLib::DSDIFF::File*>(file)) {
        // dsdifffile.cpp:203-206; DIIN is never written.
        add_tag(t.fanOut, dsd->ID3v2Tag(true));
        add_tag(t.others, dsd->DIINTag());
    } else {
        add_tag(t.fanOut, file->tag());
    }
    return t;
}

/**
 * Whether ID3v1 physically stores \a key. Its properties() reads the typed
 * getters, which narrow some stored values away (a genre byte of 250, a year
 * of "????"); those are still copies of the field.
 */
inline bool id3v1_holds(const TagLib::ID3v1::Tag* v1, const TagLib::String& key) {
    if (key == "TITLE") return !v1->title().isEmpty();
    if (key == "ARTIST") return !v1->artist().isEmpty();
    if (key == "ALBUM") return !v1->album().isEmpty();
    if (key == "COMMENT") return !v1->comment().isEmpty();
    if (key == "GENRE") return v1->genreNumber() != 255;
    if (key == "DATE") return !id3v1_year_is_empty(v1);
    if (key == "TRACKNUMBER") return v1->track() != 0;
    return false;
}

/** Whether \a tag holds a copy of \a key, under any of its spellings. */
inline bool tag_holds(TagLib::Tag* tag, const TagLib::PropertyMap& held,
                      const TagLib::String& key,
                      const PropertySpellings& spellings) {
    if (const auto* v1 = dynamic_cast<const TagLib::ID3v1::Tag*>(tag)) {
        return id3v1_holds(v1, key);
    }
    return !held_field(held, key, spellings).isEmpty() || held.contains(key);
}

/**
 * The edits a tag outside the fan-out takes: every removal, and every set of
 * a field it already holds. All copies of a field change together (owner
 * decision, 2026-12-16): a stale copy is read back by other software, and by
 * TagLib's own tag union when the primary's value narrows (a TRCK of "A1"
 * reads 0 and falls through to APEv2's TRACK). A field held under another
 * spelling (TXXX:ALBUM ARTIST) is held, and takes the edit in the canonical
 * spelling. A tag that never held the field does not gain one.
 */
inline TagLib::PropertyMap delta_for_holder(TagLib::Tag* tag,
                                            const TagLib::PropertyMap& delta,
                                            const PropertySpellings& spellings) {
    // With the fields whose text cannot be decoded.
    const TagLib::PropertyMap held = property_read_detail::tag_properties(tag);
    TagLib::PropertyMap result;
    for (const auto& [key, values] : delta) {
        if (values.isEmpty() || tag_holds(tag, held, key, spellings)) {
            result[key] = values;
        }
    }
    return result;
}

/** The first non-empty value, as TagLib's Tag::setProperties() reads it. */
inline TagLib::String first_value(const TagLib::StringList& values) {
    for (const auto& value : values) {
        if (!value.isEmpty()) return value;
    }
    return {};
}

/**
 * Apply the named basic keys to ID3v1 through its field setters. A whole-map
 * Tag::setProperties() would rewrite every field from typed getters that
 * narrow what is stored ("19??" -> 19, genre byte 250 -> 255). The year is the one
 * the date names (date_year) and the track the number's leading digits, so
 * "2025-05-01" and "3/12" keep 2025 and 3 rather than clearing the field.
 */
inline void apply_id3v1_delta(TagLib::ID3v1::Tag* tag,
                              const TagLib::PropertyMap& delta) {
    for (const auto& [key, values] : delta) {
        const TagLib::String value = first_value(values);
        if (key == "TITLE") tag->setTitle(value);
        else if (key == "ARTIST") tag->setArtist(value);
        else if (key == "ALBUM") tag->setAlbum(value);
        else if (key == "COMMENT") tag->setComment(value);
        else if (key == "GENRE") tag->setGenre(value);
        else if (key == "DATE") {
            tag->setYear(date_year(value));
        } else if (key == "TRACKNUMBER") {
            tag->setTrack(static_cast<unsigned int>(std::max(0, value.toInt())));
        }
    }
}

/** The property key TagLib's APE::Tag projects one item under, or "". */
inline TagLib::String ape_item_key(const TagLib::APE::Item& item) {
    TagLib::APE::Tag scratch;
    scratch.setItem(item.key(), item);
    const TagLib::PropertyMap props = scratch.properties();
    return props.isEmpty() ? TagLib::String() : props.begin()->first;
}

/**
 * The item TagLib's APE::Tag::setProperties() makes of \a values for \a key: none
 * for an empty list, and none for a key that APEv2 does not allow, or for more values
 * than TagLib reads (has_unreadable_values).
 */
inline std::optional<TagLib::APE::Item> ape_created(const TagLib::String& key,
                                                    const TagLib::StringList& values) {
    TagLib::APE::Tag scratch;
    TagLib::PropertyMap one;
    one[key] = values;
    one.removeEmpty();
    if (one.isEmpty() || !scratch.setProperties(one).isEmpty()) return std::nullopt;
    const auto& items = scratch.itemListMap();
    if (items.isEmpty()) return std::nullopt;
    const TagLib::APE::Item& item = items.begin()->second;
    TagLib::APE::Item read;
    read.parse(item.render());
    if (read.isEmpty() && !item.isEmpty()) return std::nullopt;
    return item;
}

/**
 * Whether \a item, made for a key spelled like it, belongs to another field that has
 * a value after \a delta (apply_ape_delta).
 */
inline bool ape_item_is_taken(const TagLib::APE::Item& item, const TagLib::String& key,
                              const TagLib::PropertyMap& delta,
                              const TagLib::PropertyMap& current) {
    const TagLib::String field = ape_item_key(item);
    if (field == key) return false;
    return property_read_detail::has_value(delta.contains(field) ? delta : current,
                                           field);
}

/**
 * Apply \a delta to APEv2 item by item. APE::Tag::setProperties() rebuilds
 * every item, losing read-only flags and collapsing TRACK and TRACKNUMBER into
 * one; here only the items projecting an edited key change. The replacement
 * is the item TagLib's own setProperties() creates, flagged like the item it
 * replaces.
 *
 * TagLib stores some fields in an item of another name (DATE in YEAR,
 * TRACKNUMBER in TRACK; apetag.cpp keyConversions), so a key spelled like the
 * item (a Vorbis YEAR) creates that same item. Other formats keep the two
 * apart; APEv2 has one place, and it belongs to the field the item projects
 * as. Such a key is stored only when the edit leaves the file without that
 * field: it never replaces a DATE the file reports, an ID3v1-only one included
 * (taglib-mfmy.25). \a current is the file's read before the edit.
 */
inline void apply_ape_delta(TagLib::APE::Tag* tag,
                            const TagLib::PropertyMap& delta,
                            const TagLib::PropertyMap& current) {
    using namespace TagLib;
    std::vector<std::pair<String, String>> projected;
    for (const auto& [mapKey, item] : tag->itemListMap()) {
        projected.emplace_back(mapKey, ape_item_key(item));
    }
    std::vector<APE::Item> itemNamed;
    for (const auto& [key, values] : delta) {
        bool readOnly = false;
        bool flagged = false;
        StringList removeKeys;
        for (const auto& [mapKey, itemKey] : projected) {
            if (itemKey != key) continue;
            removeKeys.append(mapKey);
            if (!flagged) {
                readOnly = tag->itemListMap().value(mapKey).isReadOnly();
                flagged = true;
            }
        }
        std::optional<APE::Item> created = ape_created(key, values);
        if (!created && has_text_value(values)) continue;
        if (created && ape_item_key(*created) != key) {
            if (!ape_item_is_taken(*created, key, delta, current)) {
                itemNamed.push_back(*created);
            }
            continue;
        }
        for (const String& mapKey : removeKeys) tag->removeItem(mapKey);
        if (!created) continue;
        created->setReadOnly(readOnly);
        tag->setItem(created->key(), *created);
    }
    for (const auto& item : itemNamed) tag->setItem(item.key(), item);
}

/** Whether TagLib's Matroska::Tag projects \a simple under \a key. */
inline bool matroska_projects(const TagLib::Matroska::SimpleTag& simple,
                              const TagLib::String& key) {
    TagLib::Matroska::Tag scratch;
    scratch.addSimpleTag(simple);
    return scratch.properties().contains(key);
}

/** The SimpleTags TagLib's Matroska::Tag::setProperties() creates. */
inline TagLib::Matroska::SimpleTagsList matroska_created(
    const TagLib::String& key, const TagLib::StringList& values) {
    TagLib::Matroska::Tag scratch;
    TagLib::PropertyMap one;
    one[key] = values;
    scratch.setProperties(one);
    return scratch.simpleTagsList();
}

/** \a simple with only its value replaced (language, flags, UIDs kept). */
inline TagLib::Matroska::SimpleTag matroska_with_value(
    const TagLib::Matroska::SimpleTag& simple, const TagLib::String& value) {
    return TagLib::Matroska::SimpleTag(
        simple.name(), value, simple.targetTypeValue(), simple.language(),
        simple.defaultLanguageFlag(), simple.trackUid(), simple.editionUid(),
        simple.chapterUid(), simple.attachmentUid());
}

/** A new SimpleTag with \a value for what \a simple is for, in no stated language. */
inline TagLib::Matroska::SimpleTag matroska_beside(
    const TagLib::Matroska::SimpleTag& simple, const TagLib::String& value) {
    return TagLib::Matroska::SimpleTag(
        simple.name(), value, simple.targetTypeValue(), "und", true,
        simple.trackUid(), simple.editionUid(), simple.chapterUid(),
        simple.attachmentUid());
}

/**
 * The SimpleTags of \a key with \a values, from those it \a had. A value that is
 * still there keeps its SimpleTag, wherever it stands now. A new value takes over
 * the one in its place, unless that has moved.
 */
inline TagLib::Matroska::SimpleTagsList matroska_edited(
    const TagLib::String& key, const std::vector<TagLib::Matroska::SimpleTag>& had,
    const TagLib::StringList& values) {
    using TagLib::Matroska::SimpleTag;
    std::vector<std::optional<SimpleTag>> edited(values.size());
    std::vector<bool> isUsed(had.size());
    const auto take = [&](size_t to, size_t from) {
        edited[to] = had[from];
        isUsed[from] = true;
    };
    const size_t both = std::min(had.size(), edited.size());
    // A StringList is a linked list, slow to go through by number.
    const std::vector<TagLib::String> wanted(values.begin(), values.end());
    for (size_t at = 0; at < both; ++at) {
        if (had[at].toString() == wanted[at]) take(at, at);
    }
    std::map<TagLib::String, std::deque<size_t>> moved;
    for (size_t from = 0; from < had.size(); ++from) {
        if (!isUsed[from]) moved[had[from].toString()].push_back(from);
    }
    for (size_t at = 0; at < edited.size(); ++at) {
        if (edited[at]) continue;
        const auto found = moved.find(wanted[at]);
        if (found == moved.end() || found->second.empty()) continue;
        take(at, found->second.front());
        found->second.pop_front();
    }
    for (size_t at = 0; at < both; ++at) {
        if (edited[at] || isUsed[at]) continue;
        edited[at] = matroska_with_value(had[at], wanted[at]);
        isUsed[at] = true;
    }
    // One in front of another is for the same as that one, and one behind all as the last.
    size_t behind = edited.size();
    while (behind > 0 && !edited[behind - 1]) --behind;
    for (size_t at = behind; at > 0 && at < edited.size(); ++at) {
        edited[at] = matroska_beside(*edited[at - 1], wanted[at]);
    }
    TagLib::Matroska::SimpleTagsList fields;
    for (size_t at = edited.size(); at-- > 0;) {
        if (edited[at]) {
            fields.prepend(*edited[at]);
        } else if (!fields.isEmpty()) {
            fields.prepend(matroska_beside(fields.front(), wanted[at]));
        } else {
            fields.prepend(matroska_created(key, TagLib::StringList(wanted[at])));
        }
    }
    return fields;
}

/**
 * Apply \a delta to Matroska SimpleTag by SimpleTag. Matroska::Tag::
 * setProperties() recreates every projected SimpleTag with language "und" and
 * the default flag set (matroskatag.cpp:519-549); here a matching SimpleTag
 * keeps its metadata and spelling.
 */
inline void apply_matroska_delta(TagLib::Matroska::Tag* tag,
                                 const TagLib::PropertyMap& delta) {
    for (const auto& [key, values] : delta) {
        std::vector<unsigned int> places;
        std::vector<TagLib::Matroska::SimpleTag> had;
        const TagLib::Matroska::SimpleTagsList& existing = tag->simpleTagsList();
        for (unsigned int i = 0; i < existing.size(); ++i) {
            if (!matroska_projects(existing[i], key)) continue;
            places.push_back(i);
            had.push_back(existing[i]);
        }
        const auto edited = matroska_edited(key, had, values);
        const auto reuse = std::min<size_t>(places.size(), edited.size());
        for (size_t j = 0; j < reuse; ++j) {
            tag->removeSimpleTag(places[j]);
            tag->insertSimpleTag(places[j], edited[static_cast<unsigned int>(j)]);
        }
        for (size_t j = places.size(); j > reuse; --j) tag->removeSimpleTag(places[j - 1]);
        for (size_t j = reuse; j < edited.size(); ++j) {
            tag->addSimpleTag(edited[static_cast<unsigned int>(j)]);
        }
    }
}

/**
 * Apply \a delta to a Vorbis comment field by field. XiphComment::setProperties() would
 * also remove the text without a name, which a PropertyMap cannot carry
 * (taglib_xiph_fields.h).
 */
inline void apply_xiph_delta(TagLib::Ogg::XiphComment* tag,
                             const TagLib::PropertyMap& delta) {
    for (const auto& [key, values] : delta) {
        if (tag->fieldListMap().value(key) == values) continue;
        tag->removeFields(key);
        for (const auto& value : values) tag->addField(key, value, false);
    }
}

/** Patch the tag's own projection and write it back only when it changed. */
inline void apply_tag_map_delta(TagLib::Tag* tag,
                                const TagLib::PropertyMap& delta) {
    const TagLib::PropertyMap before = tag->properties();
    TagLib::PropertyMap merged = before;
    for (const auto& [key, values] : delta) {
        if (values.isEmpty()) merged.erase(key);
        else merged[key] = values;
    }
    if (merged != before) tag->setProperties(merged);
}

/** Where the new values of some keys go, by the names a property edit gives. */
struct EditPlaces {
    Mp4AtomNames mp4Atoms;
    Id3v2CommentNames id3v2Comments;
};

/**
 * Apply \a delta to one tag through that tag's own API. \a current is the
 * file's read before the edit.
 */
inline void apply_tag_delta(TagLib::Tag* tag, const TagLib::PropertyMap& delta,
                            const TagLib::PropertyMap& current,
                            const EditPlaces& places) {
    if (delta.isEmpty()) return;
    if (auto* mp4 = dynamic_cast<TagLib::MP4::Tag*>(tag)) {
        apply_mp4_delta(mp4, delta, places.mp4Atoms);
    } else if (auto* asf = dynamic_cast<TagLib::ASF::Tag*>(tag)) {
        apply_asf_delta(asf, delta);
    } else if (auto* v2 = dynamic_cast<TagLib::ID3v2::Tag*>(tag)) {
        apply_id3v2_delta(v2, delta, places.id3v2Comments);
    } else if (auto* v1 = dynamic_cast<TagLib::ID3v1::Tag*>(tag)) {
        apply_id3v1_delta(v1, delta);
    } else if (auto* ape = dynamic_cast<TagLib::APE::Tag*>(tag)) {
        apply_ape_delta(ape, delta, current);
    } else if (auto* mkv = dynamic_cast<TagLib::Matroska::Tag*>(tag)) {
        apply_matroska_delta(mkv, delta);
    } else if (auto* xiph = dynamic_cast<TagLib::Ogg::XiphComment*>(tag)) {
        apply_xiph_delta(xiph, delta);
    } else {
        apply_tag_map_delta(tag, delta);
    }
}

}  // namespace property_patch_detail

namespace property_patch_detail {

/**
 * An edit, parted by what the file shows. A field written as it was read is no
 * edit (ADR-012): another value the file stores for it stays, be it in another tag
 * or under another name.
 */
struct PartedEdit {
    TagLib::PropertyMap changed;
    TagLib::PropertyMap asShown;
};

/**
 * Whether \a numbers, entry by entry, are the ones in \a held, whatever totals stand
 * beside those. An entry of 0 counts like any other: to drop it is an edit.
 */
inline bool same_entries(const TagLib::StringList& numbers,
                         const TagLib::StringList& held) {
    if (numbers.size() != held.size()) return false;
    for (unsigned int i = 0; i < numbers.size(); ++i) {
        if (numbers[i] != pair_totals_detail::numerator_of(held[i])) return false;
    }
    return true;
}

/**
 * Whether each total that \a numbers state is one that \a current shows for that
 * number: what stands in the number itself, or without that the total field. The
 * first number is read with the total field in any case (own_total).
 */
inline bool states_shown_totals(const TagLib::StringList& numbers,
                                const pair_totals_detail::PairKeys& pair,
                                const TagLib::PropertyMap& current) {
    using namespace pair_totals_detail;
    const TagLib::StringList held = current.value(pair.numberKey);
    const TagLib::StringList separate = by_field(current).value(pair.totalKey);
    const TagLib::String field = stated(first_non_empty(separate));
    for (unsigned int i = 0; i < numbers.size(); ++i) {
        if (!has_slash(numbers[i])) continue;
        const TagLib::String total = stated(denominator_of(numbers[i]));
        const bool own = i < held.size() && has_slash(held[i]);
        if (total == (own ? stated(denominator_of(held[i])) : field)) continue;
        if (i != 0 || !shows_total(separate) || total != field) return false;
    }
    return true;
}

inline PartedEdit part_edit(const TagLib::PropertyMap& delta,
                            const TagLib::PropertyMap& current) {
    const TagLib::PropertyMap asRead = by_field(current);
    const TagLib::PropertyMap shown = stated_fields(current);
    PartedEdit edit;
    for (const auto& [key, values] : delta) {
        // No values is a removal, which every tag takes. A number or total as read
        // ("3/12", "3/", a total of 0) is no edit, whatever the tag shows beside it
        // (own_total), and nor is a total that stands in the number (stated_fields).
        const TagLib::String field = canonical_spelling(key);
        const bool isTotal = property_read_detail::total_pair_of(field) != nullptr;
        if (!values.isEmpty() && (values == asRead.value(field) ||
                                  (isTotal && values == shown.value(field)))) {
            edit.asShown[key] = values;
            continue;
        }
        const auto* pair = property_read_detail::pair_of(key);
        if (pair == nullptr || pair_totals_detail::stated_total(values).isEmpty()) {
            const bool same = pair != nullptr && !values.isEmpty() &&
                              same_entries(values, current.value(key));
            (same ? edit.asShown : edit.changed)[key] = values;
            continue;
        }
        // "n/t" is one value: with either half new, every tag that holds the
        // number takes both.
        TagLib::PropertyMap stated;
        stated[key] = values;
        stated = stated_fields(stated);
        const TagLib::StringList number = stated.value(key);
        TagLib::StringList entries;
        for (const auto& value : values) {
            entries.append(pair_totals_detail::numerator_of(value));
        }
        const TagLib::StringList held = current.value(key);
        // A file can hold a total alone, which "0/12" states too.
        const bool sameNumbers =
            held.isEmpty() ? number.isEmpty() : same_entries(entries, held);
        if (sameNumbers && states_shown_totals(values, *pair, current)) {
            edit.asShown[key] = number;
            edit.asShown[pair->totalKey] = stated.value(pair->totalKey);
        } else {
            edit.changed[key] = values;
        }
    }
    return edit;
}

/**
 * The total that a new number in \a edit is shown with and none of the format's own
 * tags (TagLib's fan-out without ID3v1) has: only another tag of \a file holds it.
 * The own tag gets it with the number.
 */
inline TagLib::PropertyMap missing_totals(TagLib::File* file, const PartedEdit& edit,
                                          const TagLib::PropertyMap& current,
                                          const PropertyTargets& targets) {
    using property_read_detail::has_value;
    TagLib::PropertyMap missing;
    if (dynamic_cast<const TagLib::TagUnion*>(file->tag()) == nullptr) return missing;
    TagLib::PropertyMap wanted;
    const TagLib::PropertyMap shown = stated_fields(current);
    for (const auto& pair : pair_totals_detail::kPairs) {
        const bool newNumber = has_value(edit.changed, pair.numberKey) &&
                               !edit.changed.contains(pair.totalKey);
        if (newNumber && has_value(shown, pair.totalKey)) {
            wanted[pair.totalKey] = shown[pair.totalKey];
        }
    }
    missing = wanted;
    const auto drop_held = [&](const TagLib::Tag* tag) {
        const TagLib::PropertyMap held = stated_fields(text_properties(tag));
        for (const auto& [key, values] : wanted) {
            if (!has_text_value(values) || has_value(held, canonical_spelling(key))) {
                missing.erase(key);
            }
        }
        for (const auto& pair : pair_totals_detail::kPairs) {
            // A tag with a number of its own states the pair itself.
            if (has_value(held, pair.numberKey) &&
                !edit.asShown.contains(pair.totalKey)) {
                missing.erase(pair.totalKey);
            }
        }
    };
    for (const auto* tag : targets.fanOut) {
        if (dynamic_cast<const TagLib::ID3v1::Tag*>(tag) == nullptr) drop_held(tag);
    }
    return missing;
}

/**
 * What \a tag takes of \a edit: the changes and, in TagLib's \a fanOut, the
 * \a missing totals.
 */
inline TagLib::PropertyMap delta_of(TagLib::Tag* tag, bool fanOut,
                                    const PartedEdit& edit,
                                    const TagLib::PropertyMap& missing) {
    using property_read_detail::has_value;
    TagLib::PropertyMap delta = edit.changed;
    if (fanOut && dynamic_cast<const TagLib::ID3v1::Tag*>(tag) == nullptr) {
        for (const auto& [key, values] : missing) delta[key] = values;
    }
    const TagLib::PropertyMap own = stated_fields(text_properties(tag));
    for (const auto& pair : pair_totals_detail::kPairs) {
        // A number that goes takes its total with it, unless the edit states
        // one. Stated as it was read, that is the tag's own.
        const bool numberGoes = delta.contains(pair.numberKey) &&
                                !has_text_value(delta[pair.numberKey]);
        if (numberGoes && has_value(edit.asShown, pair.totalKey) &&
            has_value(own, pair.totalKey)) {
            delta[pair.totalKey] = own[pair.totalKey];
        }
    }
    return delta;
}

/** \a current without a DATE that is ID3v1's "????": it is no year to protect. */
inline TagLib::PropertyMap without_odd_year(TagLib::PropertyMap current,
                                            const PropertyTargets& targets) {
    const TagLib::StringList date = current.value("DATE");
    const auto is_odd = [&](const TagLib::Tag* tag) {
        const TagLib::String year = property_read_detail::odd_id3v1_year(tag);
        return !year.isEmpty() && date == TagLib::StringList(year);
    };
    if (std::any_of(targets.fanOut.begin(), targets.fanOut.end(), is_odd) ||
        std::any_of(targets.others.begin(), targets.others.end(), is_odd)) {
        current.erase("DATE");
    }
    return current;
}

/**
 * All that a removal can take from a tag: the properties it shows and, for what it
 * does not, the number of its items, or the bytes of an ID3v1 tag.
 */
struct TagContent {
    TagLib::PropertyMap properties;
    size_t items = 0;
    TagLib::ByteVector id3v1;

    explicit TagContent(const TagLib::Tag* tag) : properties(tag->properties()) {
        if (const auto* v2 = dynamic_cast<const TagLib::ID3v2::Tag*>(tag)) {
            items = v2->frameList().size();
        } else if (const auto* v1 = dynamic_cast<const TagLib::ID3v1::Tag*>(tag)) {
            id3v1 = v1->render();
        } else if (const auto* mp4 = dynamic_cast<const TagLib::MP4::Tag*>(tag)) {
            items = mp4->itemMap().size();
        } else if (const auto* asf = dynamic_cast<const TagLib::ASF::Tag*>(tag)) {
            items = asf->attributeListMap().size();
        } else if (const auto* ape = dynamic_cast<const TagLib::APE::Tag*>(tag)) {
            items = ape->itemListMap().size();
        } else if (const auto* mkv =
                       dynamic_cast<const TagLib::Matroska::Tag*>(tag)) {
            items = mkv->simpleTagsList().size();
        }
    }
    bool operator==(const TagContent& other) const {
        return properties == other.properties && items == other.items &&
               id3v1 == other.id3v1;
    }
};

/** How much of a field's values a tag can hold. */
enum class Fit { None, Part, All };

/** The same, asked of an empty tag of the kind \a T. */
template <typename T>
Fit scratch_fit(const TagLib::String& key, const TagLib::StringList& values) {
    T scratch;
    TagLib::PropertyMap one;
    one[key] = values;
    scratch.setProperties(one);
    const TagLib::StringList held = scratch.properties().value(key);
    if (held == values) return Fit::All;
    return held.isEmpty() ? Fit::None : Fit::Part;
}

inline bool is_latin1(const TagLib::StringList& values) {
    return std::all_of(values.begin(), values.end(),
                       [](const auto& value) { return value.isLatin1(); });
}

/**
 * The same, asked of an empty ID3v2 tag: there is a place for any text under any name,
 * but TagLib divides a credit at its commas and reads the genre "17" as Rock. A
 * reopened file reads "(17)" as Rock too, which this tag, never saved, does not show.
 */
inline Fit id3v2_fit(const TagLib::String& key, const TagLib::StringList& values) {
    TagLib::ID3v2::Tag scratch;
    TagLib::PropertyMap one;
    one[key] = values;
    apply_id3v2_delta(&scratch, one);
    // A web address and an identifier are Latin-1 in the file.
    const auto isLatin1Frame = [](const TagLib::ID3v2::Frame* frame) {
        using namespace TagLib::ID3v2;
        return dynamic_cast<const UrlLinkFrame*>(frame) != nullptr ||
               dynamic_cast<const UniqueFileIdentifierFrame*>(frame) != nullptr;
    };
    // PCST is a flag, there or not, and a "T" between a date and a time is read as a
    // space. TagLib does that to any "T", which spoils a date like "The 90s".
    if (key == "PODCAST") return values.size() == 1 ? Fit::All : Fit::Part;
    if (key == "GENRE" &&
        std::any_of(values.begin(), values.end(), starts_with_genre_reference)) {
        return Fit::Part;
    }
    TagLib::StringList readAs = values;
    if (key == "DATE") {
        for (auto& date : readAs) {
            const bool isTimestamp = date.find("T") == 10 && date[4] == '-' && date[7] == '-';
            if (isTimestamp) date[10] = ' ';
        }
    }
    const auto& frames = scratch.frameList();
    if (std::any_of(frames.begin(), frames.end(), has_unreadable_values)) {
        return Fit::None;
    }
    if (!is_latin1(values) &&
        std::any_of(frames.begin(), frames.end(), isLatin1Frame)) {
        return Fit::None;
    }
    return text_properties(&scratch).value(key) == readAs ? Fit::All : Fit::Part;
}

/** \a text without the empty lines at its end. */
inline TagLib::String without_last_lines(TagLib::String text) {
    while (!text.isEmpty() && text[text.size() - 1] == '\n') {
        text = text.substr(0, text.size() - 1);
    }
    return text;
}

/**
 * The same for a tracker module, a \a T, whose text goes into fields of a fixed length
 * and number, such as the names of its instruments. Only a save cuts it, so a copy of
 * \a file is saved and read again. \a shown is what the file has now.
 */
template <typename T>
Fit module_fit(TagLib::File* file, const TagLib::String& key,
               const TagLib::StringList& values, const TagLib::StringList& shown) {
    file->seek(0);
    TagLib::ByteVectorStream copy(
        file->readBlock(static_cast<size_t>(file->length())));
    TagLib::PropertyMap one;
    one[key] = values;
    {
        T edited(&copy, false);
        edited.setProperties(one);
        if (!edited.save()) return Fit::None;
    }
    copy.seek(0);
    const TagLib::StringList held = T(&copy, false).properties().value(key);
    if (held.isEmpty() || values.isEmpty()) return Fit::None;
    const TagLib::String text = without_last_lines(held.front());
    if (values.size() == 1 && text == without_last_lines(values.front())) return Fit::All;
    const bool isUnchanged = !shown.isEmpty() && text == without_last_lines(shown.front());
    return text.isEmpty() || isUnchanged ? Fit::None : Fit::Part;
}

/** Call \a use with the class of a \a file that has a Mod::Tag. */
template <typename Use>
auto with_module_class(const TagLib::File* file, Use&& use) {
    if (dynamic_cast<const TagLib::S3M::File*>(file) != nullptr) {
        return use.template operator()<TagLib::S3M::File>();
    }
    if (dynamic_cast<const TagLib::IT::File*>(file) != nullptr) {
        return use.template operator()<TagLib::IT::File>();
    }
    if (dynamic_cast<const TagLib::XM::File*>(file) != nullptr) {
        return use.template operator()<TagLib::XM::File>();
    }
    return use.template operator()<TagLib::Mod::File>();
}

/**
 * Count as changed what a tracker module shows from an edit that is not saved. Its tag
 * keeps such a text whole, and only the save cuts it (module_fit).
 */
inline void change_unsaved(TagLib::File* file, PartedEdit& edit) {
    if (dynamic_cast<const TagLib::Mod::Tag*>(file->tag()) == nullptr) return;
    file->seek(0);
    TagLib::ByteVectorStream copy(
        file->readBlock(static_cast<size_t>(file->length())));
    const TagLib::PropertyMap saved = with_module_class(
        file, [&copy]<typename T>() { return T(&copy, false).properties(); });
    const TagLib::PropertyMap asShown = edit.asShown;
    for (const auto& [key, values] : asShown) {
        if (values == saved.value(key)) continue;
        edit.changed[key] = values;
        edit.asShown.erase(key);
    }
}

/**
 * How much of the value \a delta has for \a key fits in \a tag, one of \a file, by the
 * same functions that write it (apply_tag_delta).
 */
inline Fit fit_of(TagLib::File* file, const TagLib::Tag* tag, const TagLib::String& key,
                  const TagLib::PropertyMap& delta, const TagLib::PropertyMap& current) {
    const TagLib::StringList values = delta.value(key);
    if (dynamic_cast<const TagLib::MP4::Tag*>(tag) != nullptr) {
        const auto made = mp4_properties_detail::property_item(key, values);
        if (!made.item) return Fit::None;
        return made.isText || values.size() == 1 ? Fit::All : Fit::Part;
    }
    if (dynamic_cast<const TagLib::APE::Tag*>(tag) != nullptr) {
        const auto created = ape_created(key, values);
        return created && !ape_item_is_taken(*created, key, delta, current) ? Fit::All
                                                                           : Fit::None;
    }
    if (dynamic_cast<const TagLib::Matroska::Tag*>(tag) != nullptr) {
        // TagLib reads a tag named ENCODER as ENCODEDBY, which is another field.
        TagLib::Matroska::Tag scratch;
        for (const auto& simple : matroska_created(key, values)) {
            scratch.addSimpleTag(simple);
        }
        return scratch.properties().contains(key) ? Fit::All : Fit::None;
    }
    if (dynamic_cast<const TagLib::ID3v1::Tag*>(tag) != nullptr) {
        // Its fields are cut to a fixed length, and seven keys are all it has.
        static const TagLib::StringList fields =
            TagLib::String("TITLE ARTIST ALBUM COMMENT GENRE DATE TRACKNUMBER").split();
        return fields.contains(key) ? Fit::Part : Fit::None;
    }
    if (dynamic_cast<const TagLib::Ogg::XiphComment*>(tag) != nullptr) {
        return xiph_holds(key, values) ? Fit::All : Fit::None;
    }
    if (dynamic_cast<const TagLib::RIFF::Info::Tag*>(tag) != nullptr) {
        return scratch_fit<TagLib::RIFF::Info::Tag>(key, values);
    }
    if (dynamic_cast<const TagLib::DSDIFF::DIIN::Tag*>(tag) != nullptr) {
        if (!is_latin1(values)) return Fit::None;
        return scratch_fit<TagLib::DSDIFF::DIIN::Tag>(key, values);
    }
    if (dynamic_cast<const TagLib::Mod::Tag*>(tag) != nullptr) {
        if (!is_latin1(values)) return Fit::None;
        const Fit fit = scratch_fit<TagLib::Mod::Tag>(key, values);
        return fit == Fit::None ? fit
                                : with_module_class(file, [&]<typename T>() {
                                      return module_fit<T>(file, key, values,
                                                           current.value(key));
                                  });
    }
    if (dynamic_cast<const TagLib::Shorten::Tag*>(tag) != nullptr) {
        return scratch_fit<TagLib::Shorten::Tag>(key, values);
    }
    if (dynamic_cast<const TagLib::ASF::Tag*>(tag) != nullptr) {
        if (!asf_properties_detail::holds_values(key, values)) return Fit::None;
        return key == "RATING" && values.size() > 1 ? Fit::Part : Fit::All;
    }
    return id3v2_fit(key, values);
}

/** One tag and what an edit writes to it. */
struct TagWrite {
    TagLib::Tag* tag = nullptr;
    TagLib::PropertyMap delta;

    /** The key that \a field stands under here: a total can stand in the number. */
    [[nodiscard]] TagLib::String key_of(const TagLib::String& field) const {
        using property_read_detail::has_value;
        const auto* pair = property_read_detail::total_pair_of(field);
        const bool inNumber = pair != nullptr && !has_value(delta, field) &&
                              has_value(delta, pair->numberKey);
        return inNumber ? pair->numberKey : field;
    }

    /** Leave \a field as the tag has it, under all its spellings. */
    void leave(const TagLib::String& field) {
        delta.erase(field);
        const TagLib::StringList* spellings = spellings_of(property_spellings(), field);
        if (spellings == nullptr) return;
        for (const auto& spelling : *spellings) delta.erase(spelling);
    }

    /** Whether the edit gives \a field to this tag. */
    [[nodiscard]] bool gives(const TagLib::String& field) const {
        return property_read_detail::has_value(delta, key_of(field));
    }

    /** How much of \a values, which it is given for \a field, the tag of \a file can hold. */
    [[nodiscard]] Fit fit(TagLib::File* file, const TagLib::String& field,
                          const TagLib::StringList& values,
                          const TagLib::PropertyMap& current) const {
        const TagLib::String key = key_of(field);
        const Fit whole = fit_of(file, tag, key, delta, current);
        // The pair's total is one value, however many numbers stand there.
        if (key == field || whole == Fit::None) return whole;
        return values.size() == 1 ? Fit::All : Fit::Part;
    }
};

/** Where a read of \a file puts \a tag among the tags of the file; 0 comes first. */
inline int read_rank(const TagLib::File* file, const TagLib::Tag* tag) {
    const auto* tags = dynamic_cast<const TagLib::TagUnion*>(file->tag());
    for (int index = 0; tags != nullptr && index < property_read_detail::kUnionSlots;
         ++index) {
        if (tags->tag(index) == tag) return index;
    }
    return 0;
}

/** Whether \a tag has room for one value of a field, and for the start of a long one. */
inline bool holds_one_value(const TagLib::Tag* tag) {
    return dynamic_cast<const TagLib::ID3v1::Tag*>(tag) != nullptr ||
           dynamic_cast<const TagLib::RIFF::Info::Tag*>(tag) != nullptr ||
           dynamic_cast<const TagLib::DSDIFF::DIIN::Tag*>(tag) != nullptr;
}

/**
 * Decide what each of \a writes to \a file, in the order of a read, does with the fields of \a
 * changed. A tag that can hold nothing of a new value loses the old one, which would
 * hide the new one or contradict it; when no other has more than its start, all stay as they
 * are. Returns the fields of which a read will not show the whole value.
 */
inline TagLib::StringList settle_fits(TagLib::File* file, std::vector<TagWrite>& writes,
                                      const TagLib::PropertyMap& changed,
                                      const TagLib::PropertyMap& current) {
    using namespace pair_totals_detail;
    struct Refusal {
        TagWrite* write;
        TagLib::String key;
        bool elsewhere;
    };
    std::vector<Refusal> refusals;
    TagLib::StringList notStored;
    for (const auto& [field, values] : changed) {
        if (!has_text_value(values)) continue;
        // A total of 0 is no total: to write it is to remove one.
        const bool isTotal = property_read_detail::total_pair_of(field) != nullptr;
        if (isTotal && stated(first_non_empty(values)).isEmpty()) continue;
        Fit shown = Fit::None;
        std::vector<TagWrite*> refusing;
        std::vector<TagWrite*> taking;
        bool isCutOnly = true;
        for (auto& write : writes) {
            if (!write.gives(field)) continue;
            const Fit fit = write.fit(file, field, values, current);
            if (fit == Fit::None) refusing.push_back(&write);
            else taking.push_back(&write);
            if (fit == Fit::All || (fit == Fit::Part && !holds_one_value(write.tag))) {
                isCutOnly = false;
            }
            if (shown == Fit::None) shown = fit;
        }
        // One tag refuses the value, and the others have only its start. That would replace the
        // old value.
        if (!refusing.empty() && isCutOnly) {
            refusing.insert(refusing.end(), taking.begin(), taking.end());
            shown = Fit::None;
        }
        if (shown != Fit::All) notStored.append(field);
        for (TagWrite* write : refusing) {
            refusals.push_back({write, write->key_of(field), shown != Fit::None});
        }
    }
    for (const auto& [write, key, elsewhere] : refusals) {
        if (elsewhere) {
            write->delta[key] = TagLib::StringList();
            continue;
        }
        write->leave(key);
        const auto* pair = property_read_detail::pair_of(key);
        if (pair == nullptr) continue;
        write->leave(pair->totalKey);
        if (changed.contains(pair->totalKey) && has_text_value(changed[pair->totalKey]) &&
            !notStored.contains(pair->totalKey)) {
            notStored.append(pair->totalKey);
        }
    }
    return notStored;
}

/** What the tags \a targets names hold. */
inline std::vector<TagContent> contents_of(const PropertyTargets& targets) {
    std::vector<TagContent> contents;
    for (const auto* tag : targets.fanOut) contents.emplace_back(tag);
    for (const auto* tag : targets.others) contents.emplace_back(tag);
    return contents;
}

}  // namespace property_patch_detail

/**
 * Apply \a edits to \a file: each named key changes in TagLib's fan-out and
 * in every other tag holding it, a removed key leaves every tag, and nothing
 * else changes. A key written as the file shows it replaces nothing (part_edit).
 * TagLib::PropertyMap upper-cases each key (String::upper), so the caller's
 * canonical wire spellings arrive as one map; every tag the edit reaches loses
 * a field's other spellings (taglib_property_spellings.h). With \a strict, nothing
 * is written when a field would be in PropertyOutcome::notStored.
 */
inline PropertyOutcome apply_property_patch(TagLib::File* file,
                                            const std::vector<PropertyEdit>& edits,
                                            bool strict = false) {
    using namespace property_patch_detail;
    if (file == nullptr || edits.empty()) return {};
    const PropertySpellings& spellings = property_spellings();
    const TagLib::PropertyMap current = read_properties(file);
    TagLib::PropertyMap delta;
    EditPlaces places;
    std::map<TagLib::String, std::string> spelled;
    for (const auto& edit : edits) {
        if (edit.key.empty()) continue;
        const TagLib::String key(edit.key, TagLib::String::UTF8);
        delta[key] = edit.values;
        spelled[key.upper()] = edit.key;
        if (!edit.mp4Atom.empty()) places.mp4Atoms[key.upper()] = edit.mp4Atom;
        if (!edit.id3v2Comment.empty()) {
            places.id3v2Comments[key.upper()] = edit.id3v2Comment;
        }
    }
    TagLib::StringList notStored = resolve_pair_conflicts(delta, current, spellings);
    PartedEdit edit = part_edit(delta, current);
    change_unsaved(file, edit);
    if (edit.changed.isEmpty()) return {};
    const PropertyTargets targets = property_targets(file);
    const TagLib::PropertyMap missing = missing_totals(file, edit, current, targets);
    const auto tag_delta = [&](TagLib::Tag* tag, bool fanOut) {
        return with_spellings_removed(
            reconcile_pair_totals(tag, text_properties(tag),
                                  delta_of(tag, fanOut, edit, missing), current,
                                  fanOut),
            spellings);
    };
    const TagLib::PropertyMap dated = without_odd_year(current, targets);
    std::vector<TagWrite> writes;
    for (TagLib::Tag* tag : targets.fanOut) {
        writes.push_back({tag, tag_delta(tag, true)});
    }
    for (TagLib::Tag* tag : targets.others) {
        writes.push_back({tag, delta_for_holder(tag, tag_delta(tag, false), spellings)});
    }
    std::stable_sort(writes.begin(), writes.end(), [&](const auto& a, const auto& b) {
        return read_rank(file, a.tag) < read_rank(file, b.tag);
    });
    PropertyOutcome outcome;
    for (const auto& field : settle_fits(file, writes, edit.changed, dated)) {
        if (!notStored.contains(field)) notStored.append(field);
    }
    for (const auto& field : notStored) {
        const auto it = spelled.find(field);
        outcome.notStored.push_back(it == spelled.end() ? field.to8Bit(true)
                                                        : it->second);
    }
    if (strict && !outcome.notStored.empty()) return outcome;
    const bool sets = std::any_of(writes.begin(), writes.end(), [](const auto& write) {
        return std::any_of(write.delta.begin(), write.delta.end(), [](const auto& field) {
            return has_text_value(field.second);
        });
    });
    const auto before = sets ? std::vector<TagContent>() : contents_of(targets);
    for (const auto& [tag, tagDelta] : writes) {
        apply_tag_delta(tag, tagDelta, dated, places);
    }
    outcome.changed = sets || contents_of(targets) != before;
    return outcome;
}

}  // namespace taglib_wasm
