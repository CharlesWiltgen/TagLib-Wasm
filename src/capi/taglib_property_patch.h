/**
 * @fileoverview Native property patch merge shared by both backends.
 *
 * Caller property edits are applied to the live TagLib::File::properties()
 * map, never to a JavaScript reconstruction of it, so fields the edit does not
 * name (including valid `----:` keys) survive the replace-style
 * File::setProperties() that each format implements. Unknown keys pass through
 * without length truncation; embedded-NUL keys are rejected at the public JS
 * boundary before either backend mutates.
 */
#pragma once

#include <tfile.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <string>
#include <utility>
#include <vector>

namespace taglib_wasm {

/** One caller property edit: empty values removes matching keys. */
struct PropertyEdit {
    std::string key;
    TagLib::StringList values;
};

/**
 * Apply \a edits to \a file's actual property map and write the full map back
 * through TagLib::File::setProperties(). Each edit removes its key or replaces
 * its values; TagLib::PropertyMap normalizes ASCII-uppercase keys itself
 * (String::upper + ordered map), so one length-preserving TagLib::String per
 * edit is the only identity operation. The caller supplies canonical wire
 * spellings plus any alias removals.
 */
inline void apply_property_patch(TagLib::File* file,
                                 const std::vector<PropertyEdit>& edits) {
    if (file == nullptr || edits.empty()) return;
    TagLib::PropertyMap native = file->properties();
    for (const auto& edit : edits) {
        if (edit.key.empty()) continue;
        const TagLib::String key(edit.key, TagLib::String::UTF8);
        if (edit.values.isEmpty()) {
            native.erase(key);
        } else {
            native[key] = edit.values;
        }
    }
    // Always write the patched map when the caller supplied an edit, even if
    // the TagUnion projection did not name the key: MPEG::File::setProperties
    // also commits the map to its secondary tags (an explicit COMMENT clear
    // clears the ID3v1 comment this way).
    file->setProperties(native);
}

}  // namespace taglib_wasm
