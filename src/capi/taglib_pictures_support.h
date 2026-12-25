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
 * THE TAGLIB BEHAVIOR. A file's pictures can stand in more than one tag: a FLAC's
 * in its picture blocks, its Vorbis comment and its ID3v2 tag, an MP3's in ID3v2
 * and APEv2. TagLib reads and writes one of them (FLAC::File::complexProperties
 * gives the blocks alone), so a cover in another was not shown, and an edit or a
 * removal left it in the file.
 *
 * TagLib-Wasm treats each picture type as one field, as it treats a text field
 * (taglib-mfmy.49.1, owner decision 2026-12-19). The file's own pictures, where
 * TagLib's picture write puts them, come first; the other tags hold copies.
 *   - A read shows, of each type, the pictures of the first that holds it.
 *   - An edit of a type reaches the file's own pictures and every copy that holds
 *     that type. A copy that holds none gains none. A removal reaches every tag.
 *   - Within the file's own pictures, `add_picture` appends to the format's own
 *     representation (Xiph/FLAC/APE/Matroska/ASF/MP4), and ID3v2 pictures are
 *     written through taglib_id3v2_tags.h.
 */

#ifndef TAGLIB_WASM_PICTURES_SUPPORT_H
#define TAGLIB_WASM_PICTURES_SUPPORT_H

#include "taglib_id3v2_property_delta.h"
#include "taglib_id3v2_tags.h"
#include "taglib_picture_mime.h"
#include "taglib_property_read.h"
#include "taglib_xiph_fields.h"

#include <apefile.h>
#include <apetag.h>
#include <asfattribute.h>
#include <asffile.h>
#include <asfpicture.h>
#include <asftag.h>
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
#include <mpegfile.h>
#include <tfile.h>
#include <tpicturetype.h>
#include <tagunion.h>
#include <tlist.h>
#include <tstring.h>
#include <tvariant.h>
#include <wavpackfile.h>
#include <xiphcomment.h>

#include <algorithm>
#include <iterator>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <vector>

namespace taglib_wasm {

/** Create the modern tag a picture can live in, for the tag-union formats.
 * The tag union's accessor inserts the new tag into the union, so a following
 * `File::setComplexProperties` reaches it. */
inline void ensure_picture_tag(TagLib::File* file) {
    if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file);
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

/**
 * Put \a picture in one of the two slots APEv2 has. A front cover replaces the one
 * there, and so does a back cover if told to \a replace. A picture of another type
 * takes the front slot when that is free.
 */
inline bool set_ape_tag_picture(TagLib::APE::Tag* tag,
                                const TagLib::VariantMap& picture, bool replace) {
    if (tag == nullptr) return false;
    const TagLib::String type = variant_string(picture, "pictureType");
    const bool back = type == "Back Cover";
    const TagLib::String key = back ? "COVER ART (BACK)" : "COVER ART (FRONT)";
    const bool overwrite = back ? replace : type == "Front Cover";
    if (overwrite || !tag->itemListMap().contains(key)) {
        set_ape_cover(tag, key, picture);
    }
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

/** The MIME type \a data shows by its signature, or "" for none of these. */
inline TagLib::String image_mime_of(const TagLib::ByteVector& data) {
    if (data.startsWith("\x89PNG\x0d\x0a\x1a\x0a")) return "image/png";
    if (data.startsWith("\xff\xd8\xff")) return "image/jpeg";
    if (data.startsWith("GIF8")) return "image/gif";
    if (data.startsWith("BM")) return "image/bmp";
    if (data.startsWith("RIFF") && data.containsAt("WEBP", 8)) return "image/webp";
    return "";
}

inline void append_matroska_picture(TagLib::Matroska::File* file,
                                    const TagLib::VariantMap& picture) {
    TagLib::String mime = variant_string(picture, "mimeType");
    const TagLib::ByteVector data = variant_data(picture);
    if (!mime.startsWith("image/")) {
        const TagLib::String shown = image_mime_of(data);
        mime = shown.isEmpty() ? TagLib::String("image/jpeg") : shown;
    }
    file->attachments(true)->addAttachedFile(TagLib::Matroska::AttachedFile(
        data, matroska_file_name(mime), mime, 0,
        variant_string(picture, "description")));
}

} // namespace picture_append_detail

/** The pictures in \a file's ID3v2 tags, as TagLib's "PICTURE" property describes each. */
inline TagLib::List<TagLib::VariantMap> id3v2_pictures(TagLib::File* file) {
    TagLib::List<TagLib::VariantMap> pictures;
    for (auto* frame : shown_id3v2_frames(file, "APIC")) {
        for (const auto& picture : id3v2_frame_pictures(frame)) {
            pictures.append(picture);
        }
    }
    return pictures;
}

/** \a file's own pictures. */
inline TagLib::List<TagLib::VariantMap> own_pictures(TagLib::File* file) {
    return id3v2_is_own_tag(*file) ? id3v2_pictures(file)
                                     : file->complexProperties("PICTURE");
}

/**
 * Where beside \a file's own pictures copies of them can stand: its ID3v2 tags
 * (a FLAC's), another tag, a FLAC's Vorbis comment or an MP3's APEv2 tag, or the
 * picture blocks of a FLAC in Ogg, whose own pictures are in its comment.
 */
struct PictureCopy {
    bool id3v2 = false;
    TagLib::Tag* tag = nullptr;
    OggFlacFile* blocks = nullptr;
};

/**
 * The places of \a file that can hold copies of its pictures, in TagLib's order
 * of reading its tags (TagUnion::tag(index)). Only a FLAC in Ogg and a file that
 * carries ID3v2 have their own pictures apart from them: the latter in its ID3v2
 * tags, or a FLAC's blocks.
 */
inline std::vector<PictureCopy> picture_copies(TagLib::File* file) {
    const auto* tagUnion = dynamic_cast<const TagLib::TagUnion*>(file->tag());
    std::vector<PictureCopy> copies;
    if (auto* ogg = dynamic_cast<OggFlacFile*>(file)) {
        copies.push_back({false, nullptr, ogg});
    }
    if (tagUnion == nullptr || !file_carries_id3v2(*file)) return copies;
    for (int index = 0; index < property_read_detail::kUnionSlots; ++index) {
        TagLib::Tag* tag = tagUnion->tag(index);
        if (tag == nullptr) continue;
        if (dynamic_cast<TagLib::ID3v2::Tag*>(tag) == nullptr) {
            copies.push_back({false, tag, nullptr});
        } else if (!id3v2_is_own_tag(*file)) {
            copies.push_back({true, nullptr, nullptr});
        }
    }
    return copies;
}

inline TagLib::List<TagLib::VariantMap> copy_pictures(TagLib::File* file,
                                                      const PictureCopy& copy) {
    if (copy.blocks != nullptr) return copy.blocks->block_pictures();
    return copy.id3v2 ? id3v2_pictures(file) : copy.tag->complexProperties("PICTURE");
}

/** A picture as a read shows it, and all that TagLib states about it. */
struct ShownPicture {
    TagLib::String mimeType;
    int type = 0;
    TagLib::String description;
    TagLib::ByteVector data;
    TagLib::VariantMap stored;
    /** Whether the file's own pictures hold it, not a copy. */
    bool own = false;
};

namespace picture_append_detail {

/** The type of a \a picture to be stored, as a number. */
inline int picture_type(const TagLib::VariantMap& picture) {
    return TagLib::Utils::pictureTypeFromString(variant_string(picture, "pictureType"));
}

/** \a picture as a read shows it; \a untyped is the type of one that has none. */
inline ShownPicture shown_picture(const TagLib::VariantMap& picture,
                                  const TagLib::String& untyped) {
    ShownPicture entry;
    entry.data = variant_data(picture);
    // APEv2 has no field for it, so there the bytes tell.
    entry.mimeType = picture.contains("mimeType") ? variant_string(picture, "mimeType")
                                                  : image_mime_of(entry.data);
    if (entry.mimeType.isEmpty() && !picture.contains("mimeType")) {
        entry.mimeType = "application/octet-stream";
    }
    entry.type = TagLib::Utils::pictureTypeFromString(
        picture.contains("pictureType") ? variant_string(picture, "pictureType")
                                        : untyped);
    entry.description = variant_string(picture, "description");
    // What the tag leaves out is stated when the picture goes to another.
    entry.stored = picture;
    entry.stored["mimeType"] = entry.mimeType;
    entry.stored["pictureType"] = TagLib::Utils::pictureTypeToString(entry.type);
    return entry;
}

/** Whether a caller's \a picture is the one \a shown, by all that a read shows. */
inline bool same_picture(const ShownPicture& shown, const TagLib::VariantMap& picture) {
    return shown.mimeType == variant_string(picture, "mimeType") &&
           shown.type == picture_type(picture) &&
           shown.description == variant_string(picture, "description") &&
           shown.data == variant_data(picture);
}

}  // namespace picture_append_detail

/**
 * The pictures \a file shows: its own, then from each copy, in turn, those of a
 * type not shown yet. Of one type, the first that holds it is shown, as for a
 * text field (taglib_property_read.h).
 */
inline std::vector<ShownPicture> shown_pictures(TagLib::File* file) {
    using namespace picture_append_detail;
    // An MP4 cover has no type, and is album art by definition.
    const bool isMp4 = dynamic_cast<TagLib::MP4::File*>(file) != nullptr;
    const TagLib::String untyped = isMp4 ? "Front Cover" : "Other";
    std::vector<ShownPicture> shown;
    std::set<int> types;
    const auto show = [&](const TagLib::List<TagLib::VariantMap>& pictures, bool own) {
        std::set<int> held;
        for (const auto& picture : pictures) {
            if (!picture.contains("data")) continue;
            ShownPicture entry = shown_picture(picture, untyped);
            if (types.contains(entry.type)) continue;
            entry.own = own;
            held.insert(entry.type);
            shown.push_back(std::move(entry));
        }
        types.merge(held);
    };
    show(own_pictures(file), true);
    for (const auto& copy : picture_copies(file)) show(copy_pictures(file, copy), false);
    return shown;
}

/** \a picture from a caller, with its MIME type in the standard spelling. */
inline TagLib::VariantMap normalized_picture(TagLib::VariantMap picture) {
    picture["mimeType"] = normalize_picture_mime(
        picture_append_detail::variant_string(picture, "mimeType"));
    return picture;
}

/**
 * The caller's \a pictures as they are to be stored. One the file shows already,
 * of those \a shown, keeps what else is stored with it (ADR-012): a Matroska
 * attachment its name, a FLAC picture its size.
 */
inline TagLib::List<TagLib::VariantMap> pictures_to_store(
    std::vector<ShownPicture> shown, const TagLib::List<TagLib::VariantMap>& pictures) {
    using namespace picture_append_detail;
    TagLib::List<TagLib::VariantMap> out;
    for (const auto& picture : pictures) {
        const auto same = std::find_if(shown.begin(), shown.end(), [&](const auto& s) {
            return same_picture(s, picture);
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

/**
 * Make \a fresh the pictures of \a type in \a xiph; every other picture keeps its
 * object. With \a heldOnly, a comment that holds none of that type gains none.
 */
inline void set_xiph_pictures(TagLib::Ogg::XiphComment* xiph, int type,
                              const TagLib::List<TagLib::VariantMap>& fresh,
                              bool heldOnly) {
    // pictureList() returns an implicitly shared copy whose internal list owns
    // the pictures (autoDelete). Collect pointers into an independent non-owning
    // vector and destroy that shared copy BEFORE any mutation: otherwise its
    // destructor deletes removed/untouched pictures still owned by the tag (or
    // the removed pointer again).
    std::vector<TagLib::FLAC::Picture*> matching;
    {
        const TagLib::List<TagLib::FLAC::Picture*> pictures = xiph->pictureList();
        for (auto* existing : pictures) {
            // A type without a name is shown as another (shown_picture).
            if (TagLib::Utils::pictureTypeFromString(TagLib::FLAC::Picture::typeToString(
                    existing->type())) == type) {
                matching.push_back(existing);
            }
        }
    }
    if (heldOnly && matching.empty()) return;
    for (auto* existing : matching) xiph->removePicture(existing, true);
    for (const auto& picture : fresh) {
        xiph->addPicture(picture_append_detail::flac_picture_from_variant(picture));
    }
}

/**
 * Make the first of \a fresh the picture of \a type in \a tag, an APEv2 tag beside
 * the file's own pictures, where it holds one and not that image already. The tag
 * has one front and one back slot (APE::Tag::complexProperties); the other slot is
 * not touched.
 */
inline void set_ape_copy_slot(TagLib::APE::Tag* tag, int type,
                              const TagLib::List<TagLib::VariantMap>& fresh) {
    using namespace picture_append_detail;
    const bool back = type == TagLib::FLAC::Picture::BackCover;
    if (!back && type != TagLib::FLAC::Picture::FrontCover) return;
    const TagLib::String key = back ? "COVER ART (BACK)" : "COVER ART (FRONT)";
    TagLib::List<TagLib::VariantMap> held;
    for (const auto& picture : tag->complexProperties("PICTURE")) {
        if (picture_type(picture) == type) held.append(picture);
    }
    if (held.isEmpty()) return;
    if (fresh.isEmpty()) {
        tag->removeItem(key);
        return;
    }
    // The same image stays as it is, with the file name some taggers put
    // before it, which TagLib reads as a description.
    if (variant_data(held.front()) == variant_data(fresh.front())) return;
    set_ape_cover(tag, key, fresh.front());
}

/**
 * Make \a fresh what \a copy holds of the pictures of \a type, through the tag's
 * own API, so that what else it holds keeps its bytes. A copy that holds none of
 * that type gains none.
 */
inline void set_copy_pictures(TagLib::File* file, const PictureCopy& copy, int type,
                              const TagLib::List<TagLib::VariantMap>& fresh) {
    using namespace picture_append_detail;
    if (copy.blocks != nullptr) {
        // The comment has them now.
        copy.blocks->remove_block_pictures([type](const auto& picture) {
            return picture_type(picture) == type;
        });
    } else if (copy.id3v2) {
        TagLib::VariantMap ofType;
        ofType["pictureType"] = TagLib::Utils::pictureTypeToString(type);
        const std::unique_ptr<TagLib::ID3v2::Frame> probe(id3v2_picture_frame(ofType));
        OwnedId3v2Frames frames;
        for (const auto& picture : fresh) {
            frames.emplace_back(id3v2_picture_frame(picture));
        }
        set_held_id3v2_field(file, probe.get(), frames);
    } else if (auto* xiph = dynamic_cast<TagLib::Ogg::XiphComment*>(copy.tag)) {
        set_xiph_pictures(xiph, type, fresh, true);
    } else if (auto* ape = dynamic_cast<TagLib::APE::Tag*>(copy.tag)) {
        set_ape_copy_slot(ape, type, fresh);
    }
}

/** Remove every picture \a copy holds. */
inline void clear_copy_pictures(TagLib::File* file, const PictureCopy& copy) {
    if (copy.blocks != nullptr) {
        copy.blocks->remove_block_pictures([](const auto&) { return true; });
    } else if (copy.id3v2) {
        set_id3v2_frames(file, "APIC", {});
    } else {
        copy.tag->setComplexProperties("PICTURE", {});
    }
}

/** Replace all of \a file's own pictures with \a pictures; see set_pictures(). */
inline bool set_own_pictures(TagLib::File* file,
                             const TagLib::List<TagLib::VariantMap>& pictures) {
    if (auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        if (pictures.isEmpty()) {
            if (auto* tag = mp4->tag()) tag->removeItem("covr");
            return true;
        }
        return file->setComplexProperties("PICTURE", pictures);
    }

    if (id3v2_is_own_tag(*file)) {
        OwnedId3v2Frames frames;
        for (const auto& picture : pictures) {
            frames.emplace_back(picture_append_detail::id3v2_picture_frame(picture));
        }
        set_id3v2_frames(file, "APIC", std::move(frames));
        return true;
    }

    if (!pictures.isEmpty()) ensure_picture_tag(file);
    return file->setComplexProperties("PICTURE", pictures) || pictures.isEmpty();
}

/** Whether set_pictures() with an empty list finds a picture to remove. */
inline bool holds_pictures(TagLib::File* file) {
    const auto holds = [&](const PictureCopy& copy) {
        if (copy.blocks != nullptr) return !copy.blocks->block_pictures().isEmpty();
        return copy.id3v2 ? !shown_id3v2_frames(file, "APIC").empty()
                          : copy.tag->complexPropertyKeys().contains("PICTURE");
    };
    const auto copies = picture_copies(file);
    const bool own = id3v2_is_own_tag(*file)
                         ? !shown_id3v2_frames(file, "APIC").empty()
                         : file->complexPropertyKeys().contains("PICTURE");
    return own || holds_unread_pictures(file) ||
           std::any_of(copies.begin(), copies.end(), holds);
}

/**
 * Everything \a file stores of its pictures, as TagLib reports each, every field
 * included (a FLAC picture's size, a Matroska attachment's UID): its own, then
 * each copy's. More than a caller can set, so where it is the same after a write,
 * the write changed nothing a caller asked for (taglib-mfmy.81).
 */
inline std::vector<TagLib::List<TagLib::VariantMap>> stored_pictures(
    TagLib::File* file) {
    std::vector<TagLib::List<TagLib::VariantMap>> stored{own_pictures(file)};
    for (const auto& copy : picture_copies(file)) {
        stored.push_back(copy_pictures(file, copy));
    }
    return stored;
}

/** Replace all pictures on \a file. An empty list clears them, in every tag.
 *
 * A copy takes the types whose pictures change, where it holds that type. The
 * file's own pictures take those types and keep the others they hold, in the
 * caller's order (taglib-mfmy.49.1). \a changed, if given, tells whether that
 * changed what the file stores (stored_pictures()): a list that only reorders
 * pictures across tags does not, since the file's own are shown first
 * (taglib-mfmy.80), nor one the format stores as it was (taglib-mfmy.81).
 *
 * An empty list always succeeds: there is nothing to store, so a format with no
 * picture-capable tag has no work to fail. A non-empty list returns false when
 * no tag accepted it. The public surface rejects those formats with
 * `UNSUPPORTED_OPERATION` before either backend calls this, so the return is a
 * backstop rather than the user-facing contract.
 *
 * \returns whether the write found a tag that can store pictures. */
inline bool set_pictures(TagLib::File* file,
                         const TagLib::List<TagLib::VariantMap>& given,
                         bool* changed = nullptr) {
    using namespace picture_append_detail;
    if (!file) return false;
    const auto shown = shown_pictures(file);
    const auto pictures = pictures_to_store(shown, given);
    const auto copies = picture_copies(file);
    if (pictures.isEmpty()) {
        if (changed != nullptr) *changed = holds_pictures(file);
        for (const auto& copy : copies) clear_copy_pictures(file, copy);
        remove_unread_pictures(file);
        return set_own_pictures(file, pictures);
    }
    const auto stored = changed != nullptr ? stored_pictures(file)
                                           : std::vector<TagLib::List<TagLib::VariantMap>>();
    std::map<int, std::vector<ShownPicture>> before;
    std::map<int, TagLib::List<TagLib::VariantMap>> after;
    std::set<int> own;
    for (const auto& entry : shown) {
        before[entry.type].push_back(entry);
        if (entry.own) own.insert(entry.type);
    }
    for (const auto& picture : pictures) after[picture_type(picture)].append(picture);
    std::set<int> changedTypes;
    for (const auto& [type, list] : before) {
        if (!after.contains(type)) changedTypes.insert(type);
    }
    for (const auto& [type, list] : after) {
        const auto was = before.find(type);
        if (was == before.end() || was->second.size() != list.size() ||
            !std::equal(list.begin(), list.end(), was->second.begin(),
                        [](const auto& picture, const auto& entry) {
                            return same_picture(entry, picture);
                        })) {
            changedTypes.insert(type);
        }
    }
    TagLib::List<TagLib::VariantMap> ownPictures;
    for (const auto& picture : pictures) {
        const int type = picture_type(picture);
        if (changedTypes.contains(type) || own.contains(type)) ownPictures.append(picture);
    }
    for (const auto& copy : copies) {
        for (const int type : changedTypes) set_copy_pictures(file, copy, type, after[type]);
    }
    // The file's own pictures change also when only their order does.
    std::vector<ShownPicture> shownOwn;
    std::copy_if(shown.begin(), shown.end(), std::back_inserter(shownOwn),
                 [](const auto& entry) { return entry.own; });
    const bool ownChanges =
        ownPictures.size() != shownOwn.size() ||
        !std::equal(ownPictures.begin(), ownPictures.end(), shownOwn.begin(),
                    [](const auto& picture, const auto& entry) {
                        return same_picture(entry, picture);
                    });
    if (!changedTypes.empty()) remove_unread_pictures(file);
    const bool written = !ownChanges || set_own_pictures(file, ownPictures);
    if (changed != nullptr) *changed = stored_pictures(file) != stored;
    return written;
}


/** Append one \a picture to \a file's own pictures, without replacing any
 * existing typed or raw records there. */
inline bool add_own_picture(TagLib::File* file, const TagLib::VariantMap& picture) {
    using namespace picture_append_detail;
    if (id3v2_is_own_tag(*file)) {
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
    if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file))
        return set_ape_tag_picture(wv->APETag(true), picture, false);
    if (auto* ape = dynamic_cast<TagLib::APE::File*>(file))
        return set_ape_tag_picture(ape->APETag(true), picture, false);
    if (auto* mpc = dynamic_cast<TagLib::MPC::File*>(file))
        return set_ape_tag_picture(mpc->APETag(true), picture, false);

    if (auto* xiph = dynamic_cast<TagLib::Ogg::XiphComment*>(file->tag())) {
        xiph->addPicture(flac_picture_from_variant(picture));
        return true;
    }
    return false;
}

/** Replace every picture of \a picture's type in \a file's own pictures,
 * leaving all other native picture entries untouched (FLAC/Xiph geometry and
 * palette fields stay on their existing objects). */
inline bool replace_own_picture(TagLib::File* file, const TagLib::VariantMap& picture) {
    using namespace picture_append_detail;
    const TagLib::String typeName = variant_string(picture, "pictureType");
    if (id3v2_is_own_tag(*file)) {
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
    if (auto* wv = dynamic_cast<TagLib::WavPack::File*>(file)) {
        return set_ape_tag_picture(wv->APETag(true), picture, true);
    }
    if (auto* ape = dynamic_cast<TagLib::APE::File*>(file)) {
        return set_ape_tag_picture(ape->APETag(true), picture, true);
    }
    if (auto* mpc = dynamic_cast<TagLib::MPC::File*>(file)) {
        return set_ape_tag_picture(mpc->APETag(true), picture, true);
    }

    if (auto* xiph = dynamic_cast<TagLib::Ogg::XiphComment*>(file->tag())) {
        set_xiph_pictures(xiph, picture_type(picture), {picture}, false);
        return true;
    }
    return false;
}

/**
 * Append \a given to the pictures of its type: in \a file's own pictures, and in
 * each copy that holds that type. Where only a copy holds it, the file's own
 * pictures take the copy's first, or the new one would hide them.
 */
inline bool add_picture(TagLib::File* file, const TagLib::VariantMap& given) {
    using namespace picture_append_detail;
    if (!file) return false;
    const TagLib::VariantMap picture = normalized_picture(given);
    const int type = picture_type(picture);
    TagLib::List<TagLib::VariantMap> ofType;
    bool own = false;
    for (const auto& entry : shown_pictures(file)) {
        if (entry.type != type) continue;
        ofType.append(entry.stored);
        own = own || entry.own;
    }
    if (!own) {
        for (const auto& shown : ofType) add_own_picture(file, shown);
    }
    ofType.append(picture);
    for (const auto& copy : picture_copies(file)) {
        set_copy_pictures(file, copy, type, ofType);
    }
    return add_own_picture(file, picture);
}

/**
 * Make \a given the one picture of its type: in \a file's own pictures, and in
 * each copy that holds that type.
 */
inline bool replace_picture_by_type(TagLib::File* file,
                                    const TagLib::VariantMap& given) {
    using namespace picture_append_detail;
    if (!file) return false;
    const TagLib::VariantMap picture = normalized_picture(given);
    for (const auto& copy : picture_copies(file)) {
        set_copy_pictures(file, copy, picture_type(picture), {picture});
    }
    remove_unread_pictures(file);
    return replace_own_picture(file, picture);
}

/**
 * Give the pictures that TagLib reads from legacy COVERART fields of \a file's
 * Vorbis comment their MIME type (taglib-mfmy.79). TagLib reads each as
 * "image/" and keeps COVERARTMIME as text (xiphcomment.cpp:518-527); its next
 * save writes them as METADATA_BLOCK_PICTURE. The k-th COVERARTMIME names the
 * k-th such picture; one without, or with an empty one, is named by its bytes
 * where they show a known type, and keeps "image/" where not. Where every
 * COVERARTMIME has found its picture, the field goes: its fact has moved.
 */
inline void settle_legacy_cover_art(TagLib::File* file) {
    auto* xiph = xiph_of(file);
    if (xiph == nullptr) return;
    std::vector<TagLib::FLAC::Picture*> legacy;
    {
        // An independent copy of the pointers; see set_xiph_pictures.
        const TagLib::List<TagLib::FLAC::Picture*> pictures = xiph->pictureList();
        for (auto* picture : pictures) {
            if (picture->mimeType() == "image/") legacy.push_back(picture);
        }
    }
    if (legacy.empty()) return;
    const TagLib::StringList named = xiph->fieldListMap().value("COVERARTMIME");
    for (size_t i = 0; i < legacy.size(); ++i) {
        TagLib::String mime =
            i < named.size() ? named[static_cast<unsigned int>(i)] : TagLib::String();
        if (mime.isEmpty()) mime = picture_append_detail::image_mime_of(legacy[i]->data());
        if (!mime.isEmpty()) legacy[i]->setMimeType(mime);
    }
    if (named.size() <= legacy.size()) xiph->removeFields("COVERARTMIME");
}

} // namespace taglib_wasm

#endif
