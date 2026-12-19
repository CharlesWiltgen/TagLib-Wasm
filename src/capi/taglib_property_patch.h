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

#include <apefile.h>
#include <apeitem.h>
#include <apetag.h>
#include <dsdifffile.h>
#include <dsdiffdiintag.h>
#include <flacfile.h>
#include <id3v1tag.h>
#include <id3v2tag.h>
#include <infotag.h>
#include <matroskatag.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <tag.h>
#include <tfile.h>
#include <tpropertymap.h>
#include <trueaudiofile.h>
#include <tstring.h>
#include <wavfile.h>
#include <wavpackfile.h>
#include <xiphcomment.h>

#include <algorithm>
#include <string>
#include <utility>
#include <vector>

namespace taglib_wasm {

/**
 * One caller property edit: empty values removes matching keys. \a mp4Atom
 * is the exact `----:mean:name` spelling a new MP4 atom for this key takes
 * (iTunNORM), when the caller's key table names one.
 */
struct PropertyEdit {
    std::string key;
    TagLib::StringList values;
    std::string mp4Atom;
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
 * created here too), and the file's other tags, later ID3v2 tags among them.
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
    const auto id3v2 = id3v2_tags(file);
    for (size_t i = 1; i < id3v2.size(); ++i) t.others.push_back(id3v2[i]);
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
    const auto* v2 = dynamic_cast<const TagLib::ID3v2::Tag*>(tag);
    const TagLib::PropertyMap held =
        v2 == nullptr ? tag->properties() : id3v2_tags_detail::readable_properties(v2);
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
 * narrow what is stored ("19??" -> 19, genre byte 250 -> 255). Year and track
 * are read the way the typed getters read them (leading digits), so "2025-05-01"
 * and "3/12" keep 2025 and 3 rather than clearing the field.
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
            tag->setYear(static_cast<unsigned int>(
                std::max(0, value.substr(0, 4).toInt())));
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
    std::vector<std::pair<String, APE::Item>> itemNamed;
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
        APE::Tag created;
        PropertyMap one;
        one[key] = values;
        one.removeEmpty();
        if (!one.isEmpty() && !created.setProperties(one).isEmpty()) continue;
        if (!created.isEmpty()) {
            const APE::Item& item = created.itemListMap().begin()->second;
            if (const String field = ape_item_key(item); field != key) {
                itemNamed.emplace_back(field, item);
                continue;
            }
        }
        for (const String& mapKey : removeKeys) tag->removeItem(mapKey);
        for (const auto& [_, item] : created.itemListMap()) {
            APE::Item copy = item;
            copy.setReadOnly(readOnly);
            tag->setItem(copy.key(), copy);
        }
    }
    for (const auto& [field, item] : itemNamed) {
        const PropertyMap& after = delta.contains(field) ? delta : current;
        if (!property_read_detail::has_value(after, field)) {
            tag->setItem(item.key(), item);
        }
    }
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

/**
 * Apply \a delta to Matroska SimpleTag by SimpleTag. Matroska::Tag::
 * setProperties() recreates every projected SimpleTag with language "und" and
 * the default flag set (matroskatag.cpp:519-549); here a matching SimpleTag
 * keeps its metadata and spelling and takes the new value in place.
 */
inline void apply_matroska_delta(TagLib::Matroska::Tag* tag,
                                 const TagLib::PropertyMap& delta) {
    for (const auto& [key, values] : delta) {
        std::vector<unsigned int> matches;
        const TagLib::Matroska::SimpleTagsList& existing = tag->simpleTagsList();
        for (unsigned int i = 0; i < existing.size(); ++i) {
            if (matroska_projects(existing[i], key)) matches.push_back(i);
        }
        const auto reuse = static_cast<unsigned int>(
            std::min<size_t>(matches.size(), values.size()));
        for (unsigned int j = 0; j < reuse; ++j) {
            const TagLib::Matroska::SimpleTag old =
                tag->simpleTagsList()[matches[j]];
            tag->removeSimpleTag(matches[j]);
            tag->insertSimpleTag(matches[j], matroska_with_value(old, values[j]));
        }
        for (auto j = static_cast<unsigned int>(matches.size()); j > reuse; --j) {
            tag->removeSimpleTag(matches[j - 1]);
        }
        if (values.size() <= reuse) continue;
        TagLib::StringList extra;
        for (unsigned int j = reuse; j < values.size(); ++j) {
            extra.append(values[j]);
        }
        for (const auto& simple : matroska_created(key, extra)) {
            tag->addSimpleTag(simple);
        }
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

/**
 * Apply \a delta to one tag through that tag's own API. \a current is the
 * file's read before the edit.
 */
inline void apply_tag_delta(TagLib::Tag* tag, const TagLib::PropertyMap& delta,
                            const TagLib::PropertyMap& current,
                            const Mp4AtomNames& mp4Atoms) {
    if (delta.isEmpty()) return;
    if (auto* mp4 = dynamic_cast<TagLib::MP4::Tag*>(tag)) {
        apply_mp4_delta(mp4, delta, mp4Atoms);
    } else if (auto* asf = dynamic_cast<TagLib::ASF::Tag*>(tag)) {
        apply_asf_delta(asf, delta);
    } else if (auto* v2 = dynamic_cast<TagLib::ID3v2::Tag*>(tag)) {
        apply_id3v2_delta(v2, delta);
    } else if (auto* v1 = dynamic_cast<TagLib::ID3v1::Tag*>(tag)) {
        apply_id3v1_delta(v1, delta);
    } else if (auto* ape = dynamic_cast<TagLib::APE::Tag*>(tag)) {
        apply_ape_delta(ape, delta, current);
    } else if (auto* mkv = dynamic_cast<TagLib::Matroska::Tag*>(tag)) {
        apply_matroska_delta(mkv, delta);
    } else {
        apply_tag_map_delta(tag, delta);
    }
}

/**
 * Whether \a values is an empty value ([""], ...) that the read, \a current by
 * field, already reports: a round-trip echo, not an edit (ADR-006 R1). Writing it
 * would clear what the projection narrows to empty: a TCON of "200" reads as
 * GENRE [""], and ID3v1 would take "" as "no genre".
 */
inline bool is_empty_echo(const TagLib::PropertyMap& current,
                          const TagLib::String& key,
                          const TagLib::StringList& values) {
    if (values.isEmpty()) return false;
    for (const auto& value : values) {
        if (!value.isEmpty()) return false;
    }
    const TagLib::String field = canonical_spelling(key);
    return current.contains(field) && current[field] == values;
}

}  // namespace property_patch_detail

namespace property_patch_detail {

/**
 * An edit of a file with several ID3v2 tags, parted by what those tags show: a
 * field written back as it was read is no edit of them. A file with one ID3v2 tag
 * takes such a write, as TagLib does: it can move a value ID3v1 alone holds there,
 * and one field's other spelling to the standard one.
 */
struct Id3v2Edit {
    TagLib::PropertyMap changed;
    TagLib::PropertyMap asShown;
};

inline Id3v2Edit id3v2_edit(const TagLib::PropertyMap& delta,
                            const std::vector<TagLib::ID3v2::Tag*>& tags) {
    using pair_totals_detail::first_non_empty;
    const TagLib::PropertyMap shown =
        stated_fields(merged_properties({tags.begin(), tags.end()}));
    Id3v2Edit edit;
    const auto part = [&](const TagLib::String& key, const TagLib::StringList& values) {
        // No values is a removal, which every tag takes.
        const bool same = !values.isEmpty() && shown.value(key) == values;
        (same ? edit.asShown : edit.changed)[key] = values;
    };
    for (const auto& [key, values] : delta) {
        const auto* pair = property_read_detail::pair_of(key);
        if (pair == nullptr || pair_totals_detail::stated_total(values).isEmpty()) {
            part(key, values);
            continue;
        }
        // "n/t": each half is a field, and may be the only one that changes.
        TagLib::PropertyMap stated;
        stated[key] = values;
        stated = stated_fields(stated);
        const TagLib::StringList number = stated.value(key);
        const TagLib::StringList total = stated.value(pair->totalKey);
        const bool sameNumber = number == shown.value(key);
        // "3/0" states no total, and neither does a separate "0".
        const bool sameTotal =
            first_non_empty(total) ==
            pair_totals_detail::stated(first_non_empty(shown.value(pair->totalKey)));
        if (!sameNumber && (!sameTotal || values.size() > 1)) {
            edit.changed[key] = values;
            continue;
        }
        (sameNumber ? edit.asShown : edit.changed)[key] = number;
        (sameTotal ? edit.asShown : edit.changed)[pair->totalKey] = total;
    }
    return edit;
}

/** What \a tag, one of several, takes of \a edit. */
inline TagLib::PropertyMap id3v2_delta(const TagLib::ID3v2::Tag* tag,
                                       const Id3v2Edit& edit) {
    TagLib::PropertyMap delta = edit.changed;
    const TagLib::PropertyMap own = stated_fields(tag->properties());
    for (const auto& pair : pair_totals_detail::kPairs) {
        // A number that goes takes its total with it, unless the edit states
        // one. Stated as it was read, that is the tag's own.
        const bool numberGoes = delta.contains(pair.numberKey) &&
                                !has_text_value(delta[pair.numberKey]);
        if (numberGoes && property_read_detail::has_value(edit.asShown, pair.totalKey) &&
            property_read_detail::has_value(own, pair.totalKey)) {
            delta[pair.totalKey] = own[pair.totalKey];
        }
    }
    return delta;
}

}  // namespace property_patch_detail

/**
 * Apply \a edits to \a file: each named key changes in TagLib's fan-out and
 * in every other tag holding it, a removed key leaves every tag, and nothing
 * else changes.
 * TagLib::PropertyMap upper-cases each key (String::upper), so the caller's
 * canonical wire spellings arrive as one map; every tag the edit reaches loses
 * a field's other spellings (taglib_property_spellings.h).
 */
inline void apply_property_patch(TagLib::File* file,
                                 const std::vector<PropertyEdit>& edits) {
    using namespace property_patch_detail;
    if (file == nullptr || edits.empty()) return;
    const PropertySpellings& spellings = property_spellings();
    const TagLib::PropertyMap current = read_properties(file);
    const TagLib::PropertyMap currentFields = by_field(current);
    TagLib::PropertyMap delta;
    Mp4AtomNames mp4Atoms;
    for (const auto& edit : edits) {
        if (edit.key.empty()) continue;
        const TagLib::String key(edit.key, TagLib::String::UTF8);
        if (is_empty_echo(currentFields, key, edit.values)) continue;
        delta[key] = edit.values;
        if (!edit.mp4Atom.empty()) mp4Atoms[key.upper()] = edit.mp4Atom;
    }
    delta = resolve_pair_conflicts(delta, current, spellings);
    if (delta.isEmpty()) return;
    const PropertyTargets targets = property_targets(file);
    const std::vector<TagLib::ID3v2::Tag*> id3v2 = id3v2_tags(file);
    const bool several = id3v2.size() > 1;
    const Id3v2Edit edit = several ? id3v2_edit(delta, id3v2) : Id3v2Edit();
    const auto tag_delta = [&](TagLib::Tag* tag, bool fanOut) {
        const auto* v2 = dynamic_cast<TagLib::ID3v2::Tag*>(tag);
        const TagLib::PropertyMap own =
            several && v2 != nullptr ? id3v2_delta(v2, edit) : delta;
        return with_spellings_removed(
            reconcile_pair_totals(tag, own, current, fanOut, spellings), spellings);
    };
    for (TagLib::Tag* tag : targets.fanOut) {
        apply_tag_delta(tag, tag_delta(tag, true), current, mp4Atoms);
    }
    for (TagLib::Tag* tag : targets.others) {
        apply_tag_delta(tag, delta_for_holder(tag, tag_delta(tag, false), spellings),
                        current, mp4Atoms);
    }
}

}  // namespace taglib_wasm
