/**
 * @fileoverview Scalar-accessor fallbacks for the read property map.
 *
 * Split out of taglib_id3_duplicate.h because these are format-agnostic: the
 * same gap exists for MPEG (APEv2), RIFF WAV (INFO) and Matroska (segment
 * title), and every reader that exposes a PropertyMap needs the merge.
 */

#ifndef TAGLIB_WASM_TAGLIB_READ_FALLBACKS_H
#define TAGLIB_WASM_TAGLIB_READ_FALLBACKS_H

#include <flacfile.h>
#include <mpegfile.h>
#include <tag.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <wavfile.h>

namespace taglib_wasm {

/*!
 * Surface values that only a secondary tag carries (taglib-fs46).
 *
 * Tag-union files hold several tags (MPEG: ID3v2/APEv2/ID3v1; WAV: ID3v2/
 * INFO; FLAC: Xiph/ID3v2), and `File::properties()` reports only the FIRST
 * non-empty tag's map. Their scalar accessors fall back per field instead
 * (`TagUnion::title()` walks the union in priority order). A file whose
 * ID3v2 tag is non-empty but has no TIT2, with the title in a RIFF INFO
 * chunk or an APEv2 tag, therefore reads the title through the accessor and
 * not through the map. `tag()` is a projection of the map
 * (taglib-6ubi.14), so without this merge it reads "" and a read-back save
 * erases the secondary value (taglib-fs46).
 *
 * Only tag-union formats are merged. A single-tag file's map already equals
 * its accessors, and Matroska's `Tag::title()` segment-title fallback is
 * deliberately excluded: a segment title is container metadata, not a tag
 * field (TagLib's own `properties()` omits it), and nothing in the tag API
 * can clear it, so exposing it would leave `setProperties({ title: [] })`
 * unable to remove the key.
 *
 * Only absent keys are filled: a key that is present — including `[""]`, an
 * empty frame — is the file's authoritative state. GENRE is filled the same
 * way, which is what keeps a hidden numeric TCON (`GENRE: [""]`) from being
 * replaced by another tag's genre and then written over the frame
 * (taglib-6ubi.2). COMMENT is deliberately not merged: ID3v2::Tag::comment()
 * falls back to a DESCRIBED COMM frame, which the map keeps out of COMMENT
 * (taglib-o3sl).
 */
inline void merge_secondary_tag_fallbacks(TagLib::File* file,
                                          TagLib::PropertyMap& props) {
    if (!file) return;
    // The formats whose tag() is a TagUnion (the only ones with a first-tag
    // map plus per-field accessor fallback). tagunion.h is not installed, so
    // the format list is the type test; the union's behavior comes from the
    // virtual Tag accessors below.
    const bool hasTagUnion =
        dynamic_cast<TagLib::MPEG::File*>(file) != nullptr ||
        dynamic_cast<TagLib::FLAC::File*>(file) != nullptr ||
        dynamic_cast<TagLib::RIFF::WAV::File*>(file) != nullptr;
    if (!hasTagUnion) return;
    TagLib::Tag* tag = file->tag();
    if (!tag) return;
    auto fill = [&props](const char* key, const TagLib::String& value) {
        if (value.isEmpty()) return;
        if (props.find(key) != props.end()) return;
        props[key] = TagLib::StringList(value);
    };
    fill("TITLE", tag->title());
    fill("ARTIST", tag->artist());
    fill("ALBUM", tag->album());
    fill("GENRE", tag->genre());
}

}  // namespace taglib_wasm

#endif
