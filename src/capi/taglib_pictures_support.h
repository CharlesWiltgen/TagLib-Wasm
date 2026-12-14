/**
 * @fileoverview Shared picture-writing boundary for both Wasm backends.
 *
 * TagLib's generic `setComplexProperties("PICTURE", ...)` writes through an
 * existing tag. Two consequences are the boundary's job, not TagLib's:
 *
 * - Formats that can carry both an ID3v1/APE tag and a modern tag (MPEG, TTA,
 *   WavPack, APE, MPC) create the modern tag lazily only when no tag at all
 *   exists. A file with only an ID3v1 tag therefore has nowhere to put a
 *   picture, and the generic setter returns false. Ensure the format's modern
 *   tag first, so a write is not silently dropped.
 * - `MP4::Tag::setComplexProperties` stores an empty cover list as an empty
 *   `covr` atom instead of removing it. Removing the item keeps
 *   `removePictures()` / `clearTags()` from leaving residue in the file.
 */

#ifndef TAGLIB_WASM_PICTURES_SUPPORT_H
#define TAGLIB_WASM_PICTURES_SUPPORT_H

#include <apefile.h>
#include <id3v2tag.h>
#include <mp4file.h>
#include <mp4tag.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <tfile.h>
#include <tlist.h>
#include <tstring.h>
#include <trueaudiofile.h>
#include <tvariant.h>
#include <wavpackfile.h>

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

/** Create the modern tag a picture can live in, for the tag-union formats.
 * The tag union's accessor inserts the new tag into the union, so a following
 * `File::setComplexProperties` reaches it. */
inline void ensure_picture_tag(TagLib::File* file) {
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
        mpeg && !mpeg->hasID3v2Tag()) {
        mpeg->ID3v2Tag(true);
    } else if (auto* tta = dynamic_cast<TagLib::TrueAudio::File*>(file);
               tta && !tta->hasID3v2Tag()) {
        tta->ID3v2Tag(true);
    } else if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file);
               wv && !wv->hasAPETag()) {
        wv->APETag(true);
    } else if (auto* ape = dynamic_cast<TagLib::APE::File*>(file);
               ape && !ape->hasAPETag()) {
        ape->APETag(true);
    } else if (auto* mpc = dynamic_cast<TagLib::MPC::File*>(file);
               mpc && !mpc->hasAPETag()) {
        mpc->APETag(true);
    }
}

/** Replace all pictures on \a file. An empty list clears them.
 *
 * An empty list always succeeds: there is nothing to store, so a format with no
 * picture-capable tag has no work to fail. A non-empty list returns false when
 * no tag accepted it. The public surface rejects those formats with
 * `UnsupportedFormatError` before either backend calls this, so the return is a
 * backstop rather than the user-facing contract.
 *
 * \returns whether the write found a tag that can store pictures. */
inline bool set_pictures(
    TagLib::File* file, const TagLib::List<TagLib::VariantMap>& pictures) {
    if (!file) return false;

    if (auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        if (pictures.isEmpty()) {
            if (auto* tag = mp4->tag()) tag->removeItem("covr");
            return true;
        }
        return file->setComplexProperties("PICTURE", pictures);
    }

    if (pictures.isEmpty()) {
        file->setComplexProperties("PICTURE", pictures);
        return true;
    }

    ensure_picture_tag(file);
    return file->setComplexProperties("PICTURE", pictures);
}

/** Append one picture through the native PICTURE complex-property list.
 *
 * Reading `complexProperties("PICTURE")` carries every format's full native
 * fields (FLAC/Xiph width, height, colorDepth, numColors; APE slot rules;
 * Matroska attachment fileName/uid), then writes them all back with the new
 * entry appended. Rebuilding from the simplified JS Picture would reset those
 * fields to zero on formats that store them. */
inline bool add_picture(TagLib::File* file, const TagLib::VariantMap& picture) {
    if (!file) return false;
    TagLib::List<TagLib::VariantMap> pictures = file->complexProperties("PICTURE");
    pictures.append(picture);
    return set_pictures(file, pictures);
}

}  // namespace taglib_wasm

#endif
