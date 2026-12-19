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
 *
 * `add_picture` appends to one physical picture owner (never the tag union):
 * ID3v2 adds a frame without removing raw APIC UnknownFrames; Xiph/FLAC/APE/
 * Matroska/ASF/MP4 append through their own representation. An unrelated
 * union member (e.g. APEv2 artwork beside ID3v2) is never rewritten. A file
 * with several ID3v2 tags is written through taglib_id3v2_tags.h.
 */

#ifndef TAGLIB_WASM_PICTURES_SUPPORT_H
#define TAGLIB_WASM_PICTURES_SUPPORT_H

#include "taglib_id3v2_property_delta.h"
#include "taglib_id3v2_tags.h"
#include "taglib_picture_mime.h"

#include <apefile.h>
#include <apetag.h>
#include <asfattribute.h>
#include <asffile.h>
#include <asfpicture.h>
#include <asftag.h>
#include <dsdifffile.h>
#include <flacfile.h>
#include <flacpicture.h>
#include <id3v2tag.h>
#include <matroskaattachedfile.h>
#include <matroskaattachments.h>
#include <matroskafile.h>
#include <mp4file.h>
#include <mp4tag.h>
#include <mpcfile.h>
#include <mpeg/id3v2/frames/attachedpictureframe.h>
#include <mpeg/id3v2/id3v2tag.h>
#include <mpegfile.h>
#include <tfile.h>
#include <tpicturetype.h>
#include <tlist.h>
#include <tstring.h>
#include <trueaudiofile.h>
#include <tvariant.h>
#include <wavfile.h>
#include <wavpackfile.h>
#include <xiphcomment.h>

#include <algorithm>
#include <cctype>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace taglib_wasm {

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

namespace picture_append_detail {

inline TagLib::String variant_string(const TagLib::VariantMap& picture,
                                     const char* key) {
    const auto it = picture.find(key);
    return it == picture.end() ? TagLib::String() : it->second.toString();
}

inline TagLib::ByteVector variant_data(const TagLib::VariantMap& picture) {
    const auto it = picture.find("data");
    return it == picture.end() ? TagLib::ByteVector()
                               : it->second.toByteVector();
}

inline TagLib::ID3v2::AttachedPictureFrame* id3v2_picture_frame(
    const TagLib::VariantMap& picture) {
    auto* frame = new TagLib::ID3v2::AttachedPictureFrame;
    frame->setPicture(variant_data(picture));
    frame->setMimeType(variant_string(picture, "mimeType"));
    frame->setDescription(variant_string(picture, "description"));
    frame->setType(TagLib::ID3v2::AttachedPictureFrame::typeFromString(
        variant_string(picture, "pictureType")));
    return frame;
}

inline void append_id3v2_picture(TagLib::ID3v2::Tag* tag,
                                 const TagLib::VariantMap& picture) {
    if (tag == nullptr) return;
    tag->addFrame(id3v2_picture_frame(picture));
}

inline bool replace_id3v2_picture(TagLib::ID3v2::Tag* tag,
                                  const TagLib::VariantMap& picture) {
    if (tag == nullptr) return false;
    const auto targetType =
        TagLib::ID3v2::AttachedPictureFrame::typeFromString(
            variant_string(picture, "pictureType"));
    const TagLib::ID3v2::FrameList frames = tag->frameList("APIC");
    for (auto* frame : frames) {
        if (auto* apic =
                dynamic_cast<TagLib::ID3v2::AttachedPictureFrame*>(frame)) {
            if (apic->type() == targetType) tag->removeFrame(apic, true);
        }
    }
    append_id3v2_picture(tag, picture);
    return true;
}

inline TagLib::FLAC::Picture* flac_picture_from_variant(
    const TagLib::VariantMap& picture) {
    auto* out = new TagLib::FLAC::Picture;
    out->setData(variant_data(picture));
    out->setMimeType(variant_string(picture, "mimeType"));
    out->setDescription(variant_string(picture, "description"));
    out->setType(TagLib::FLAC::Picture::typeFromString(
        variant_string(picture, "pictureType")));
    out->setWidth(picture.value("width").value<int>());
    out->setHeight(picture.value("height").value<int>());
    out->setNumColors(picture.value("numColors").value<int>());
    out->setColorDepth(picture.value("colorDepth").value<int>());
    return out;
}

inline void set_ape_cover(TagLib::APE::Tag* tag, const TagLib::String& key,
                          const TagLib::VariantMap& picture) {
    const TagLib::ByteVector data =
        variant_string(picture, "description")
            .data(TagLib::String::UTF8)
            .append('\0')
            .append(variant_data(picture));
    TagLib::APE::Item item;
    item.setType(TagLib::APE::Item::Binary);
    item.setBinaryData(data);
    item.setKey(key);
    tag->setItem(key, item);
}

inline bool append_ape_tag_picture(TagLib::APE::Tag* tag,
                                   const TagLib::VariantMap& picture) {
    if (tag == nullptr) return false;
    const TagLib::String frontKey("COVER ART (FRONT)");
    const TagLib::String backKey("COVER ART (BACK)");
    const TagLib::String type = variant_string(picture, "pictureType");
    const auto& items = tag->itemListMap();
    if (type == "Back Cover") {
        // Back covers are first-wins; never disturb the front slot.
        if (items.contains(backKey)) return true;
        set_ape_cover(tag, backKey, picture);
        return true;
    }
    if (type != "Front Cover" && items.contains(frontKey)) {
        // Other types fill the front slot only when empty.
        return true;
    }
    set_ape_cover(tag, frontKey, picture);
    return true;
}

inline bool replace_ape_tag_picture(TagLib::APE::Tag* tag,
                                    const TagLib::VariantMap& picture) {
    if (tag == nullptr) return false;
    const TagLib::String frontKey("COVER ART (FRONT)");
    const TagLib::String backKey("COVER ART (BACK)");
    const TagLib::String type = variant_string(picture, "pictureType");
    if (type == "Back Cover") {
        set_ape_cover(tag, backKey, picture);
        return true;
    }
    if (type == "Front Cover") {
        set_ape_cover(tag, frontKey, picture);
        return true;
    }
    // The projection maps both APE slots to Front/Back Cover; a replacement
    // for another type follows the append rule (fills the front slot only
    // when it is empty).
    if (tag->itemListMap().contains(frontKey)) return true;
    set_ape_cover(tag, frontKey, picture);
    return true;
}

inline bool append_mp4_tag_picture(TagLib::MP4::Tag* tag,
                                   const TagLib::VariantMap& picture) {
    if (tag == nullptr) return false;
    TagLib::List<TagLib::VariantMap> pictures =
        tag->complexProperties("PICTURE");
    pictures.append(picture);
    return tag->setComplexProperties("PICTURE", pictures);
}

inline TagLib::ASF::Picture asf_picture_from_variant(
    const TagLib::VariantMap& picture) {
    TagLib::ASF::Picture asfPicture;
    asfPicture.setPicture(variant_data(picture));
    asfPicture.setMimeType(variant_string(picture, "mimeType"));
    asfPicture.setDescription(variant_string(picture, "description"));
    asfPicture.setType(TagLib::ASF::Picture::typeFromString(
        variant_string(picture, "pictureType")));
    return asfPicture;
}

inline void append_asf_picture(TagLib::ASF::Tag* tag,
                               const TagLib::VariantMap& picture) {
    if (tag == nullptr) return;
    tag->addAttribute("WM/Picture",
                      TagLib::ASF::Attribute(asf_picture_from_variant(picture)));
}

inline bool replace_asf_picture(TagLib::ASF::Tag* tag,
                                const TagLib::VariantMap& picture) {
    if (tag == nullptr) return false;
    const auto targetType = TagLib::ASF::Picture::typeFromString(
        variant_string(picture, "pictureType"));
    TagLib::ASF::AttributeList kept;
    for (const auto& attr : tag->attribute("WM/Picture")) {
        const TagLib::ASF::Picture existing = attr.toPicture();
        if (existing.type() != targetType) kept.append(attr);
    }
    kept.append(TagLib::ASF::Attribute(asf_picture_from_variant(picture)));
    tag->setAttribute("WM/Picture", kept);
    return true;
}

inline TagLib::String matroska_file_name(const TagLib::String& mime) {
    const int slash = mime.rfind('/');
    TagLib::String ext =
        slash >= 0 ? mime.substr(slash + 1) : TagLib::String();
    if (ext == "jpeg") ext = "jpg";
    if (ext.isEmpty()) ext = "jpg";
    return "attachment." + ext;
}

inline void append_matroska_picture(TagLib::Matroska::File* file,
                                    const TagLib::VariantMap& picture) {
    TagLib::String mime = variant_string(picture, "mimeType");
    const TagLib::ByteVector data = variant_data(picture);
    if (!mime.startsWith("image/")) {
        mime = data.startsWith("\x89PNG\x0d\x0a\x1a\x0a") ? "image/png"
                                                          : "image/jpeg";
    }
    file->attachments(true)->addAttachedFile(TagLib::Matroska::AttachedFile(
        data, matroska_file_name(mime), mime, 0,
        variant_string(picture, "description")));
}

} // namespace picture_append_detail

/**
 * Whether \a file holds its pictures in several ID3v2 tags. TagLib's own
 * accessors know the first of them only.
 */
inline bool has_pictures_in_several_tags(TagLib::File* file) {
    const bool inId3v2 = dynamic_cast<TagLib::MPEG::File*>(file) != nullptr ||
                         dynamic_cast<TagLib::TrueAudio::File*>(file) != nullptr;
    return inId3v2 && id3v2_tags(file).size() > 1;
}

/** The pictures of \a file, as TagLib's "PICTURE" property describes each. */
inline TagLib::List<TagLib::VariantMap> read_pictures(TagLib::File* file) {
    TagLib::List<TagLib::VariantMap> pictures;
    if (has_pictures_in_several_tags(file)) {
        for (auto* frame : shown_id3v2_frames(file, "APIC")) {
            for (const auto& picture : id3v2_frame_pictures(frame)) {
                pictures.append(picture);
            }
        }
    }
    // Another tag, APEv2, can hold them where no ID3v2 tag does.
    return pictures.isEmpty() ? file->complexProperties("PICTURE") : pictures;
}

/** A picture as a read shows it, and all that TagLib states about it. */
struct ShownPicture {
    TagLib::String mimeType;
    int type = 0;
    TagLib::String description;
    TagLib::ByteVector data;
    TagLib::VariantMap stored;
};

/** The pictures \a file shows. */
inline std::vector<ShownPicture> shown_pictures(TagLib::File* file) {
    using namespace picture_append_detail;
    // An MP4 cover has no type, and is album art by definition.
    const bool isMp4 = dynamic_cast<TagLib::MP4::File*>(file) != nullptr;
    const TagLib::String untyped = isMp4 ? "Front Cover" : "Other";
    std::vector<ShownPicture> shown;
    for (const auto& picture : read_pictures(file)) {
        if (!picture.contains("data")) continue;
        ShownPicture entry;
        entry.mimeType = picture.contains("mimeType")
                             ? variant_string(picture, "mimeType")
                             : TagLib::String("application/octet-stream");
        entry.type = TagLib::Utils::pictureTypeFromString(
            picture.contains("pictureType") ? variant_string(picture, "pictureType")
                                            : untyped);
        entry.description = variant_string(picture, "description");
        entry.data = variant_data(picture);
        // What the tag leaves out is stated when the picture goes to another.
        entry.stored = picture;
        entry.stored["mimeType"] = entry.mimeType;
        entry.stored["pictureType"] =
            TagLib::Utils::pictureTypeToString(entry.type);
        shown.push_back(std::move(entry));
    }
    return shown;
}

/** \a picture from a caller, with its MIME type in the standard spelling. */
inline TagLib::VariantMap normalized_picture(TagLib::VariantMap picture) {
    picture["mimeType"] = normalize_picture_mime(
        picture_append_detail::variant_string(picture, "mimeType"));
    return picture;
}

/**
 * The caller's \a pictures as they are to be stored in \a file. One the file shows
 * already keeps what else is stored with it (ADR-012): a Matroska attachment its
 * name, a FLAC picture its size.
 */
inline TagLib::List<TagLib::VariantMap> pictures_to_store(
    TagLib::File* file, const TagLib::List<TagLib::VariantMap>& pictures) {
    using namespace picture_append_detail;
    auto shown = shown_pictures(file);
    TagLib::List<TagLib::VariantMap> out;
    for (const auto& picture : pictures) {
        const auto same = std::find_if(shown.begin(), shown.end(), [&](const auto& s) {
            return s.mimeType == variant_string(picture, "mimeType") &&
                   s.type == TagLib::Utils::pictureTypeFromString(
                                 variant_string(picture, "pictureType")) &&
                   s.description == variant_string(picture, "description") &&
                   s.data == variant_data(picture);
        });
        if (same == shown.end()) {
            out.append(normalized_picture(picture));
        } else {
            out.append(same->stored);
            shown.erase(same);
        }
    }
    return out;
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
    TagLib::File* file, const TagLib::List<TagLib::VariantMap>& given) {
    if (!file) return false;
    const auto pictures = pictures_to_store(file, given);
    if (auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        if (pictures.isEmpty()) {
            if (auto* tag = mp4->tag()) tag->removeItem("covr");
            return true;
        }
        return file->setComplexProperties("PICTURE", pictures);
    }

    if (has_pictures_in_several_tags(file)) {
        OwnedId3v2Frames frames;
        for (const auto& picture : pictures) {
            frames.emplace_back(picture_append_detail::id3v2_picture_frame(picture));
        }
        set_id3v2_frames(file, "APIC", std::move(frames));
        // As TagUnion::setComplexProperties does, to the tag beside them.
        auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
        if (mpeg != nullptr && mpeg->APETag() != nullptr) {
            mpeg->APETag()->setComplexProperties("PICTURE", pictures);
        }
        return true;
    }

    if (pictures.isEmpty()) {
        file->setComplexProperties("PICTURE", pictures);
        return true;
    }

    ensure_picture_tag(file);
    return file->setComplexProperties("PICTURE", pictures);
}

/** Append one picture to the physical picture-owning tag, without replacing
 * any existing typed or raw records on that tag or any other tag. */
inline bool add_picture(TagLib::File* file, const TagLib::VariantMap& given) {
    using namespace picture_append_detail;
    if (!file) return false;
    const TagLib::VariantMap picture = normalized_picture(given);
    if (has_pictures_in_several_tags(file)) {
        add_id3v2_frame(file, std::unique_ptr<TagLib::ID3v2::Frame>(
                                  id3v2_picture_frame(picture)));
        return true;
    }

    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        flac->addPicture(flac_picture_from_variant(picture));
        return true;
    }
    if (auto* matroska = dynamic_cast<TagLib::Matroska::File*>(file)) {
        append_matroska_picture(matroska, picture);
        return true;
    }
    if (auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file))
        return append_mp4_tag_picture(mp4->tag(), picture);
    if (auto* asf = dynamic_cast<TagLib::ASF::File*>(file)) {
        append_asf_picture(asf->tag(), picture);
        return true;
    }
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file)) {
        // MPEG's picture owner is ID3v2, created when absent; an APEv2 tag
        // beside it is never the write target.
        append_id3v2_picture(mpeg->ID3v2Tag(true), picture);
        return true;
    }
    if (auto* tta = dynamic_cast<TagLib::TrueAudio::File*>(file)) {
        append_id3v2_picture(tta->ID3v2Tag(true), picture);
        return true;
    }
    if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file))
        return append_ape_tag_picture(wv->APETag(true), picture);
    if (auto* ape = dynamic_cast<TagLib::APE::File*>(file))
        return append_ape_tag_picture(ape->APETag(true), picture);
    if (auto* mpc = dynamic_cast<TagLib::MPC::File*>(file))
        return append_ape_tag_picture(mpc->APETag(true), picture);
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        auto* id3 = wav->ID3v2Tag();
        if (id3 == nullptr) return false;
        append_id3v2_picture(id3, picture);
        return true;
    }
    if (auto* dsd = dynamic_cast<TagLib::DSDIFF::File*>(file)) {
        auto* id3 = dsd->ID3v2Tag(true);
        if (id3 == nullptr) return false;
        append_id3v2_picture(id3, picture);
        return true;
    }

    TagLib::Tag* tag = file->tag();
    if (tag == nullptr) return false;
    if (auto* id3 = dynamic_cast<TagLib::ID3v2::Tag*>(tag)) {
        append_id3v2_picture(id3, picture);
        return true;
    }
    if (auto* xiph = dynamic_cast<TagLib::Ogg::XiphComment*>(tag)) {
        xiph->addPicture(flac_picture_from_variant(picture));
        return true;
    }
    if (auto* ape = dynamic_cast<TagLib::APE::Tag*>(tag))
        return append_ape_tag_picture(ape, picture);
    if (auto* mp4 = dynamic_cast<TagLib::MP4::Tag*>(tag))
        return append_mp4_tag_picture(mp4, picture);
    if (auto* asf = dynamic_cast<TagLib::ASF::Tag*>(tag)) {
        append_asf_picture(asf, picture);
        return true;
    }
    return false;
}

/** Replace every picture of the requested type in the physical picture-owning
 * tag, leaving all other native picture entries untouched (FLAC/Xiph geometry
 * and palette fields stay on their existing objects). */
inline bool replace_picture_by_type(TagLib::File* file,
                                    const TagLib::VariantMap& given) {
    using namespace picture_append_detail;
    if (!file) return false;
    const TagLib::VariantMap picture = normalized_picture(given);
    const TagLib::String typeName = variant_string(picture, "pictureType");
    if (has_pictures_in_several_tags(file)) {
        replace_id3v2_field(file, std::unique_ptr<TagLib::ID3v2::Frame>(
                                      id3v2_picture_frame(picture)));
        return true;
    }

    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        const auto targetType =
            TagLib::FLAC::Picture::typeFromString(typeName);
        const TagLib::List<TagLib::FLAC::Picture*> pictures =
            flac->pictureList();
        for (auto* existing : pictures) {
            if (existing->type() == targetType) {
                flac->removePicture(existing, true);
            }
        }
        flac->addPicture(flac_picture_from_variant(picture));
        return true;
    }
    if (auto* matroska = dynamic_cast<TagLib::Matroska::File*>(file)) {
        // Matroska attachments carry no picture type; the projection maps
        // every image attachment to "Other".
        if (typeName == "Other") {
            auto* attachments = matroska->attachments(true);
            std::vector<unsigned long long> imageUids;
            for (const auto& attached : attachments->attachedFileList()) {
                if (attached.mediaType().startsWith("image/")) {
                    imageUids.push_back(attached.uid());
                }
            }
            for (const auto uid : imageUids) {
                attachments->removeAttachedFile(uid);
            }
        }
        append_matroska_picture(matroska, picture);
        return true;
    }
    if (auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        auto* tag = mp4->tag();
        if (tag == nullptr) return false;
        if (typeName == "Front Cover") {
            TagLib::List<TagLib::VariantMap> list;
            list.append(picture);
            return tag->setComplexProperties("PICTURE", list);
        }
        return append_mp4_tag_picture(tag, picture);
    }
    if (auto* asf = dynamic_cast<TagLib::ASF::File*>(file)) {
        return replace_asf_picture(asf->tag(), picture);
    }
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file)) {
        return replace_id3v2_picture(mpeg->ID3v2Tag(true), picture);
    }
    if (auto* tta = dynamic_cast<TagLib::TrueAudio::File*>(file)) {
        return replace_id3v2_picture(tta->ID3v2Tag(true), picture);
    }
    if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file)) {
        return replace_ape_tag_picture(wv->APETag(true), picture);
    }
    if (auto* ape = dynamic_cast<TagLib::APE::File*>(file)) {
        return replace_ape_tag_picture(ape->APETag(true), picture);
    }
    if (auto* mpc = dynamic_cast<TagLib::MPC::File*>(file)) {
        return replace_ape_tag_picture(mpc->APETag(true), picture);
    }
    if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        auto* id3 = wav->ID3v2Tag();
        if (id3 == nullptr) return false;
        return replace_id3v2_picture(id3, picture);
    }
    if (auto* dsd = dynamic_cast<TagLib::DSDIFF::File*>(file)) {
        auto* id3 = dsd->ID3v2Tag(true);
        if (id3 == nullptr) return false;
        return replace_id3v2_picture(id3, picture);
    }

    TagLib::Tag* tag = file->tag();
    if (tag == nullptr) return false;
    if (auto* id3 = dynamic_cast<TagLib::ID3v2::Tag*>(tag)) {
        return replace_id3v2_picture(id3, picture);
    }
    if (auto* xiph = dynamic_cast<TagLib::Ogg::XiphComment*>(tag)) {
        const auto targetType =
            TagLib::FLAC::Picture::typeFromString(typeName);
        // pictureList() returns an implicitly shared copy whose internal list
        // owns the pictures (autoDelete). Collect pointers into an independent
        // non-owning vector and destroy that shared copy BEFORE any mutation:
        // otherwise its destructor deletes removed/untouched pictures still
        // owned by the tag (or the removed pointer again).
        std::vector<TagLib::FLAC::Picture*> matching;
        {
            const TagLib::List<TagLib::FLAC::Picture*> pictures =
                xiph->pictureList();
            for (auto* existing : pictures) {
                if (existing->type() == targetType) {
                    matching.push_back(existing);
                }
            }
        }
        for (auto* existing : matching) {
            xiph->removePicture(existing, true);
        }
        xiph->addPicture(flac_picture_from_variant(picture));
        return true;
    }
    if (auto* ape = dynamic_cast<TagLib::APE::Tag*>(tag)) {
        return replace_ape_tag_picture(ape, picture);
    }
    if (auto* mp4 = dynamic_cast<TagLib::MP4::Tag*>(tag)) {
        if (typeName == "Front Cover") {
            TagLib::List<TagLib::VariantMap> list;
            list.append(picture);
            return mp4->setComplexProperties("PICTURE", list);
        }
        return append_mp4_tag_picture(mp4, picture);
    }
    if (auto* asf = dynamic_cast<TagLib::ASF::Tag*>(tag)) {
        return replace_asf_picture(asf, picture);
    }
    return false;
}

} // namespace taglib_wasm

#endif
