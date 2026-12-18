/**
 * @fileoverview A field's spellings, as a property patch carries them.
 *
 * Some fields have more than one native spelling: TRACKTOTAL and TOTALTRACKS,
 * BARCODE and UPC. TypeScript owns that table (src/constants/properties.ts
 * PROPERTY_SPELLINGS) and sends it with every patch; this layer applies it.
 * An edit of a field removes its other spellings from each tag the edit
 * reaches, whether the caller named the field or the patch layer edits it
 * itself (a total the pair owner folds or removes, taglib_pair_totals.h).
 */
#pragma once

#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>

#include <vector>

namespace taglib_wasm {

/** Each field with several spellings: its spellings, canonical first. */
using PropertySpellings = std::vector<TagLib::StringList>;

/**
 * A file that applies property edits again when it is saved
 * (taglib_later_id3v2.h) and needs the spellings its last edit came with.
 */
class HoldsPropertySpellings {
public:
    virtual ~HoldsPropertySpellings() = default;
    PropertySpellings spellings;
};

/** The spellings of \a key's field, or nullptr when it has only one. */
inline const TagLib::StringList* spellings_of(const PropertySpellings& spellings,
                                              const TagLib::String& key) {
    for (const auto& field : spellings) {
        if (field.contains(key)) return &field;
    }
    return nullptr;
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
