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

namespace taglib_wasm {

/** Canonical MIME spellings for the formats TagLib stores as an enum.
 *
 * MP4 maps the exact string `image/jpeg` (plus png/gif/bmp) to `CoverArt::Format`
 * and stores every other spelling as `Unknown`, which reads back as `"image/"`.
 * `image/jpg` is the common alias, and MIME types are case-insensitive, so both
 * are folded to the canonical lower-case spelling before the write. Other MIME
 * types are left untouched: Xiph/Matroska store the string verbatim, and
 * rewriting an unrecognised type would be a guess.
 */
inline TagLib::String normalize_picture_mime(const TagLib::String& mime) {
    const TagLib::String stripped = mime.stripWhiteSpace();
    const TagLib::String upper = stripped.upper();
    if (upper == "IMAGE/JPG" || upper == "IMAGE/JPEG") return "image/jpeg";
    if (upper == "IMAGE/PNG") return "image/png";
    if (upper == "IMAGE/GIF") return "image/gif";
    if (upper == "IMAGE/BMP") return "image/bmp";
    return stripped;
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
 * picture-capable tag has no work to fail. A non-empty list returns false only
 * when no tag accepted it, which is exactly the unsupported-format signal both
 * backends turn into a `MetadataError`.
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

}  // namespace taglib_wasm

#endif
