/**
 * @fileoverview Native property patch merge shared by both backends.
 *
 * Caller property edits are applied to the live TagLib::File::properties()
 * map, never to a JavaScript reconstruction of it, so fields the edit does not
 * name (including valid `----:` keys) survive the replace-style
 * File::setProperties() that each format implements. Unknown keys pass through
 * without length truncation, including keys with embedded NULs.
 */
#pragma once

#include <tfile.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <string>
#include <vector>

namespace taglib_wasm {

/** One caller property edit: empty values removes matching keys. */
struct PropertyEdit {
    std::string key;
    TagLib::StringList values;
};

/** ASCII-only uppercase, matching TagLib::String::upper(). */
inline std::string ascii_upper(std::string value) {
    for (char& c : value) {
        if (c >= 'a' && c <= 'z') {
            c = static_cast<char>(c - 'a' + 'A');
        }
    }
    return value;
}

/**
 * Apply \a edits to \a file's actual property map and write the full map back
 * through TagLib::File::setProperties(). Each edit removes every native key
 * with the same ASCII-folded identity (the caller supplies canonical wire
 * spellings plus any alias removals), then writes non-empty values under the
 * edit key. Native property keys are already ASCII-uppercased by PropertyMap;
 * comparing folded UTF-8 bytes matches TagLib's ASCII-only String::upper.
 */
inline void apply_property_patch(TagLib::File* file,
                                 const std::vector<PropertyEdit>& edits) {
    if (file == nullptr || edits.empty()) return;
    TagLib::PropertyMap native = file->properties();
    for (const auto& edit : edits) {
        if (edit.key.empty()) continue;
        const std::string identity = ascii_upper(edit.key);
        std::vector<TagLib::String> matches;
        for (const auto& [nativeKey, _] : native) {
            if (ascii_upper(nativeKey.to8Bit(true)) == identity) {
                matches.push_back(nativeKey);
            }
        }
        for (const auto& key : matches) native.erase(key);
        if (!edit.values.isEmpty()) {
            native[TagLib::String(edit.key, TagLib::String::UTF8)] = edit.values;
        }
    }
    // Always write the patched map when the caller supplied an edit, even if
    // the TagUnion projection did not name the key: MPEG::File::setProperties
    // also commits the map to its secondary tags (an explicit COMMENT clear
    // clears the ID3v1 comment this way).
    file->setProperties(native);
}

}  // namespace taglib_wasm
