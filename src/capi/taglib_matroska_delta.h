/**
 * @fileoverview Matroska per-SimpleTag property delta.
 *
 * Matroska::Tag::setProperties() is replace-style: it removes every
 * represented SimpleTag and recreates each one through
 * SimpleTag(name, value, targetTypeValue), whose language defaults to empty
 * (rendered as "und") and default-language flag to true
 * (lib/taglib/taglib/matroska/matroskatag.cpp:460-478, 519-549). An unrelated
 * COMPOSER write therefore destroyed an existing French title's language and
 * default flag.
 *
 * This delta mirrors the pinned projection rules (translateKey/translateTag)
 * and edits only the matching physical SimpleTags in place, preserving their
 * language, default flag, target level and UIDs. A new key creates the same
 * SimpleTag TagLib's setProperties() would; unrepresented (unsupported or
 * unnamed) entries are never touched.
 */
#ifndef TAGLIB_MATROSKA_DELTA_H
#define TAGLIB_MATROSKA_DELTA_H

#include <matroskatag.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <algorithm>
#include <vector>

namespace taglib_wasm {
namespace matroska_delta_detail {

using Target = TagLib::Matroska::SimpleTag::TargetTypeValue;

/** The pinned simpleTagsTranslation table (matroskatag.cpp:392-425). */
struct Translation {
    const char* key;
    const char* name;
    Target target;
    bool strict;
};

inline constexpr Translation kTranslations[] = {
    {"TITLE", "TITLE", Target::Track, false},
    {"ALBUM", "TITLE", Target::Album, true},
    {"ARTIST", "ARTIST", Target::Track, false},
    {"ALBUMARTIST", "ARTIST", Target::Album, true},
    {"TRACKNUMBER", "PART_NUMBER", Target::Track, false},
    {"DISCNUMBER", "PART_NUMBER", Target::Album, true},
    {"TRACKTOTAL", "TOTAL_PARTS", Target::Track, false},
    {"DISCTOTAL", "TOTAL_PARTS", Target::Album, true},
    {"DATE", "DATE_RECORDED", Target::Track, false},
    {"TITLESORT", "TITLESORT", Target::Track, false},
    {"ALBUMSORT", "TITLESORT", Target::Album, true},
    {"ARTISTSORT", "ARTISTSORT", Target::Track, false},
    {"ALBUMARTISTSORT", "ARTISTSORT", Target::Album, true},
    {"MEDIA", "ORIGINAL_MEDIA_TYPE", Target::Track, false},
    {"LABEL", "LABEL_CODE", Target::Track, false},
    {"CATALOGNUMBER", "CATALOG_NUMBER", Target::Track, false},
    {"DJMIXER", "MIXED_BY", Target::Track, false},
    {"REMIXER", "REMIXED_BY", Target::Track, false},
    {"INITIALKEY", "INITIAL_KEY", Target::Track, false},
    {"RELEASEDATE", "DATE_RELEASED", Target::Album, false},
    {"ENCODINGTIME", "DATE_ENCODED", Target::Track, false},
    {"TAGGINGDATE", "DATE_TAGGED", Target::Track, false},
    {"ENCODEDBY", "ENCODER", Target::Track, false},
    {"ENCODING", "ENCODER_SETTINGS", Target::Track, false},
    {"OWNER", "PURCHASE_OWNER", Target::Track, false},
    {"REPLAYGAIN_TRACK_GAIN", "REPLAYGAIN_GAIN", Target::Track, false},
    {"REPLAYGAIN_ALBUM_GAIN", "REPLAYGAIN_GAIN", Target::Album, true},
    {"REPLAYGAIN_TRACK_PEAK", "REPLAYGAIN_PEAK", Target::Track, false},
    {"REPLAYGAIN_ALBUM_PEAK", "REPLAYGAIN_PEAK", Target::Album, true},
    {"MUSICBRAINZ_ALBUMARTISTID", "MUSICBRAINZ_ALBUMARTISTID",
     Target::Album, false},
    {"MUSICBRAINZ_ALBUMID", "MUSICBRAINZ_ALBUMID", Target::Album, false},
    {"MUSICBRAINZ_RELEASEGROUPID", "MUSICBRAINZ_RELEASEGROUPID",
     Target::Album, false},
};

/** translateKey (matroskatag.cpp:427-438), minus the unused strict flag. */
inline TagLib::String expected_name(const TagLib::String& key) {
    for (const auto& entry : kTranslations) {
        if (key == entry.key)
            return TagLib::String(entry.name, TagLib::String::UTF8);
    }
    return key;
}

inline Target expected_target(const TagLib::String& key) {
    for (const auto& entry : kTranslations) {
        if (key == entry.key) return entry.target;
    }
    return Target::Track;
}

/** translateTag (matroskatag.cpp:440-458). */
inline TagLib::String translate_tag(const TagLib::String& name, Target target) {
    for (const auto& entry : kTranslations) {
        if (name == entry.name &&
            (target == entry.target ||
             (target == Target::None && !entry.strict))) {
            return TagLib::String(entry.key, TagLib::String::UTF8);
        }
    }
    if (target == Target::Track || target == Target::None) return name;
    return TagLib::String();
}

/**
 * Whether a SimpleTag is projected into properties() under \a key: the pinned
 * eligibility rules (StringType, zero UIDs) plus translateTag equality.
 */
inline bool projects_to(const TagLib::Matroska::SimpleTag& tag,
                        const TagLib::String& key) {
    if (tag.type() != TagLib::Matroska::SimpleTag::StringType) return false;
    if (tag.trackUid() != 0 || tag.editionUid() != 0 ||
        tag.chapterUid() != 0 || tag.attachmentUid() != 0) {
        return false;
    }
    const TagLib::String projected =
        translate_tag(tag.name(), tag.targetTypeValue());
    return !projected.isEmpty() && projected.upper() == key.upper();
}

/** A copy of \a tag with only its value replaced (all metadata preserved). */
inline TagLib::Matroska::SimpleTag with_value(
    const TagLib::Matroska::SimpleTag& tag, const TagLib::String& value) {
    return TagLib::Matroska::SimpleTag(
        tag.name(), value, tag.targetTypeValue(), tag.language(),
        tag.defaultLanguageFlag(), tag.trackUid(), tag.editionUid(),
        tag.chapterUid(), tag.attachmentUid());
}

} // namespace matroska_delta_detail

/** Apply \a delta to the matching physical SimpleTags of \a tag. */
inline void apply_matroska_delta(TagLib::Matroska::Tag* tag,
                                 const TagLib::PropertyMap& delta) {
    using namespace TagLib;
    using namespace matroska_delta_detail;
    if (tag == nullptr) return;

    for (const auto& [key, values] : delta) {
        if (key.isEmpty()) continue;
        std::vector<unsigned int> matches;
        const Matroska::SimpleTagsList& existing = tag->simpleTagsList();
        for (unsigned int i = 0; i < existing.size(); ++i) {
            if (projects_to(existing[i], key)) matches.push_back(i);
        }
        if (values.isEmpty()) {
            for (unsigned int j = matches.size(); j > 0; --j)
                tag->removeSimpleTag(matches[j - 1]);
            continue;
        }
        const unsigned int reuse =
            std::min<unsigned int>(matches.size(), values.size());
        for (unsigned int j = 0; j < reuse; ++j) {
            const unsigned int index = matches[j];
            const Matroska::SimpleTag old = tag->simpleTagsList()[index];
            tag->removeSimpleTag(index);
            tag->insertSimpleTag(index, with_value(old, values[j]));
        }
        for (unsigned int j = matches.size(); j > reuse; --j)
            tag->removeSimpleTag(matches[j - 1]);
        const String name = expected_name(key);
        if (name.isEmpty()) continue;
        const Matroska::SimpleTag::TargetTypeValue target =
            expected_target(key);
        for (unsigned int j = reuse; j < values.size(); ++j) {
            tag->addSimpleTag(Matroska::SimpleTag(name, values[j], target));
        }
    }
}

/** Apply one basic-tag scalar write (empty value clears) to \a tag. */
inline void apply_matroska_scalar(TagLib::Matroska::Tag* tag,
                                  const char* key,
                                  const TagLib::String& value) {
    using namespace TagLib;
    if (tag == nullptr || key == nullptr || key[0] == '\0') return;
    PropertyMap delta;
    StringList values;
    if (!value.isEmpty()) values.append(value);
    delta[String(key, String::UTF8)] = values;
    apply_matroska_delta(tag, delta);
}

} // namespace taglib_wasm

#endif // TAGLIB_MATROSKA_DELTA_H
