/**
 * @fileoverview The spellings of a field, one table for reads and writes.
 *
 * Programs name some fields differently: an album artist is ALBUMARTIST or
 * ALBUM ARTIST, a track total TRACKTOTAL or TOTALTRACKS. TypeScript owns the
 * table (src/constants/properties.ts PROPERTY_SPELLINGS) and hands it over once,
 * when the module is loaded; this layer applies it.
 *   - A read of a file with several tags takes a field from the first tag that
 *     has it, under any spelling (taglib_property_read.h, and for the frames of
 *     stacked ID3v2 tags, which fold into one, taglib_id3v2_tags.h).
 *   - An edit of a field removes its other spellings from each tag the edit
 *     reaches, whether the caller named the field or the patch layer edits it
 *     itself (a total the pair owner folds or removes, taglib_pair_totals.h).
 */
#pragma once

#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>

#include <algorithm>
#include <vector>

namespace taglib_wasm {

/** Each field with several spellings: its spellings, canonical first. */
using PropertySpellings = std::vector<TagLib::StringList>;

/** The table this module was given; empty until then. */
inline PropertySpellings& property_spellings() {
    static PropertySpellings table;
    return table;
}

/** The spellings of \a key's field, or nullptr when it has only one. */
inline const TagLib::StringList* spellings_of(const PropertySpellings& spellings,
                                              const TagLib::String& key) {
    for (const auto& field : spellings) {
        if (field.contains(key)) return &field;
    }
    return nullptr;
}

/** \a key's field by its canonical spelling; \a key itself when it has one. */
inline TagLib::String canonical_spelling(const TagLib::String& key) {
    const TagLib::StringList* field = spellings_of(property_spellings(), key);
    return field == nullptr ? key : field->front();
}

/** Whether one of \a values is not empty. */
inline bool has_text_value(const TagLib::StringList& values) {
    return std::any_of(values.begin(), values.end(),
                       [](const auto& value) { return !value.isEmpty(); });
}

/**
 * The yes or no a flag's text states, in every format that stores a flag as one
 * (an MP4 boolean atom, an ID3v2 PCST): no for "0", "false" and "no", else yes. A
 * podcast's name in place of the flag says that the file is one.
 */
inline bool flag_value(const TagLib::String& text) {
    const TagLib::String name = text.stripWhiteSpace().upper();
    bool isNumber = false;
    const int number = name.toInt(&isNumber);
    return name != "FALSE" && name != "NO" && !(isNumber && number == 0);
}

/** What JavaScript's parseInt and \\s take for white space, so that both languages agree. */
inline bool is_white_space(wchar_t c) {
    return (c >= L'\t' && c <= L'\r') || c == L' ' || c == 0x00A0 || c == 0x1680 ||
           (c >= 0x2000 && c <= 0x200A) || c == 0x2028 || c == 0x2029 || c == 0x202F ||
           c == 0x205F || c == 0x3000 || c == 0xFEFF;
}

/**
 * The year a date names, 0 for none: its first four digits, or fewer when nothing
 * follows them, white space aside. "199?" and "19xx" name none, where TagLib's year()
 * reads 199 and 19. The same rule is parseYear() in src/utils/mirror-fields.ts; the
 * test "ID3v1 gets the year that the date names, or none" holds the two together.
 */
inline unsigned int date_year(const TagLib::String& date) {
    const auto digit = [](wchar_t c) { return c >= L'0' && c <= L'9'; };
    const auto start = std::find_if_not(date.begin(), date.end(), is_white_space);
    unsigned int year = 0;
    auto at = start;
    for (; at != date.end() && at - start < 4 && digit(*at); ++at) {
        year = year * 10 + static_cast<unsigned int>(*at - L'0');
    }
    const bool complete =
        at - start == 4 || std::all_of(at, date.end(), is_white_space);
    return complete ? year : 0;
}

/** \a props by canonical spelling: of several, the first that has a value. */
inline TagLib::PropertyMap by_field(const TagLib::PropertyMap& props) {
    TagLib::PropertyMap out;
    for (const auto& [key, _] : props) {
        const TagLib::StringList* field = spellings_of(property_spellings(), key);
        if (field == nullptr) {
            out[key] = props[key];
            continue;
        }
        if (out.contains(field->front())) continue;
        TagLib::StringList values = props[key];
        for (const auto& spelling : *field) {
            if (props.contains(spelling) && has_text_value(props[spelling])) {
                values = props[spelling];
                break;
            }
        }
        out[field->front()] = values;
    }
    return out;
}

/** The first non-empty values \a held stores for \a key's field, in spelling order. */
inline TagLib::StringList held_field(const TagLib::PropertyMap& held,
                                     const TagLib::String& key,
                                     const PropertySpellings& spellings) {
    const TagLib::StringList* field = spellings_of(spellings, key);
    if (field == nullptr) return held.value(key);
    for (const auto& spelling : *field) {
        if (const TagLib::StringList values = held.value(spelling); !values.isEmpty()) {
            return values;
        }
    }
    return {};
}

/** \a delta with every other spelling of each field it edits removed. */
inline TagLib::PropertyMap with_spellings_removed(
    const TagLib::PropertyMap& delta, const PropertySpellings& spellings) {
    TagLib::PropertyMap out = delta;
    for (const auto& [key, _] : delta) {
        const TagLib::StringList* field = spellings_of(spellings, key);
        if (field == nullptr) continue;
        for (const auto& spelling : *field) {
            if (!delta.contains(spelling)) out[spelling] = TagLib::StringList();
        }
    }
    return out;
}

}  // namespace taglib_wasm
