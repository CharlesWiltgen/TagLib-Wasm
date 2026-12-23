/**
 * @fileoverview The spelling of a picture's MIME type, which a write stores and
 * two pictures are compared in.
 */
#ifndef TAGLIB_WASM_PICTURE_MIME_H
#define TAGLIB_WASM_PICTURE_MIME_H

#include <tstring.h>

#include <algorithm>
#include <cctype>
#include <string>

namespace taglib_wasm {

/** Canonical MIME spelling for a picture write.
 *
 * MIME types are case-insensitive, so the value is trimmed and lower-cased;
 * `image/jpg` is folded to the canonical `image/jpeg`. MP4 stores four exact
 * strings as an enum (`image/jpeg`, png, gif, bmp) and maps everything else to
 * `Unknown`, which reads back as `"image/"`; the alias fold is what keeps the
 * common spelling representable. Matroska replaces a MIME that does not start
 * with lower-case `image/` by one guessed from the bytes, so lower-casing also
 * preserves an upper-case `IMAGE/PNG` there.
 */
inline TagLib::String normalize_picture_mime(const TagLib::String& mime) {
    std::string lower = mime.stripWhiteSpace().to8Bit(true);
    std::transform(
        lower.begin(), lower.end(), lower.begin(), [](unsigned char c) {
            return static_cast<char>(std::tolower(c));
        });
    if (lower == "image/jpg") return "image/jpeg";
    return TagLib::String(lower, TagLib::String::UTF8);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_WASM_PICTURE_MIME_H
