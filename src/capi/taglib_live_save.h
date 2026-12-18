/**
 * @fileoverview Save support for the live TagLib handle.
 *
 * A save calls TagLib's own File::save() (or, for MPEG, the TagLib save mask
 * selected by SaveOptions) and reparses the rendered bytes so the handle
 * reflects what a reopen would read. Two TagLib behaviors that lose data are
 * corrected: MPEG's ID3v1 <-> ID3v2 duplicate pass deletes values it cannot
 * read, so the lossless pass in taglib_id3_duplicate.h runs instead; and the
 * ID3v1 rendering of every format drops a v1.0 comment's last two bytes and
 * a footer TagLib reads as empty, which taglib_id3v1_render.h settles.
 *
 * A save is refused, before any byte is written, when an ID3v2 frame carries
 * a header flag TagLib's renderer cannot reproduce: Frame::Header::render()
 * writes every flag as zero, so an encrypted frame (TagLib never decrypts) or
 * a frame with a grouping byte (TagLib reads it as content) would come back
 * as ordinary text with a different meaning. A compressed frame is not
 * refused: both builds link zlib, so TagLib decodes it and renders it plain.
 */
#pragma once

#include "taglib_id3_duplicate.h"
#include "taglib_id3v2_frames.h"

#include <apefooter.h>
#include <apeitem.h>
#include <apetag.h>
#include <fileref.h>
#include <id3v2tag.h>
#include <mpegfile.h>
#include <tfile.h>

#include <memory>
#include <string>
#include <typeinfo>

namespace taglib_live {

/** Save controls (MP3/ID3 only; ignored by every other format). */
struct SaveOptions {
    int id3v2Version = 4;   // 3 or 4
    int id3v1Mode = 0;      // 0=write, 1=keep, 2=remove
};

enum class LiveSaveStatus {
    Saved,
    Failed,
    /** Nothing was written; the handle stays valid. */
    Refused,
};

struct LiveSaveOutcome {
    LiveSaveStatus status = LiveSaveStatus::Failed;
    /** Why a Refused save wrote nothing. */
    std::string message;
};

/** The ID of the first frame whose meaning a render would change, or "". */
inline std::string unpreservable_id3v2_frame(const TagLib::ID3v2::Tag* tag) {
    if (tag == nullptr) return {};
    for (const auto* frame : tag->frameList()) {
        const auto* header = frame != nullptr ? frame->header() : nullptr;
        if (header == nullptr) continue;
        if (header->encryption() || header->groupingIdentity()) {
            const TagLib::ByteVector id = frame->frameID();
            return std::string(id.data(), id.size());
        }
    }
    return {};
}

/** Whether two APEv2 tags hold the same items, flags included. */
inline bool same_ape_items(const TagLib::APE::Tag& a, const TagLib::APE::Tag& b) {
    const auto& left = a.itemListMap();
    const auto& right = b.itemListMap();
    if (left.size() != right.size()) return false;
    for (const auto& [key, item] : left) {
        const auto found = right.find(key);
        if (found == right.end()) return false;
        const TagLib::APE::Item& other = found->second;
        if (item.key() != other.key() || item.type() != other.type() ||
            item.isReadOnly() != other.isReadOnly()) {
            return false;
        }
        const bool same = item.type() == TagLib::APE::Item::Text
                              ? item.values() == other.values()
                              : item.binaryData() == other.binaryData();
        if (!same) return false;
    }
    return true;
}

/**
 * Whether \a mpeg's APEv2 tag holds an edit the file does not: its items are
 * not the ones TagLib reads from the file now.
 *
 * TagLib rewrites the tag on every save from the items it could read, over
 * the size the footer claims. A footer that claims too much reads as an empty
 * tag, which the save strips, audio included; an item TagLib cannot represent
 * (a Latin-1 value, a repeated or invalid key) is dropped. An unedited tag is
 * therefore never written.
 */
inline bool ape_tag_is_edited(TagLib::MPEG::File& mpeg) {
    const TagLib::APE::Tag* tag = mpeg.APETag();
    if (tag == nullptr) return false;
    // Where TagLib looks for the footer (tagutils.cpp Utils::findAPE).
    constexpr TagLib::offset_t kId3v1Size = 128;
    const TagLib::offset_t footer = mpeg.length() -
                                    (mpeg.hasID3v1Tag() ? kId3v1Size : 0) -
                                    TagLib::APE::Footer::size();
    if (footer < 0) return !tag->isEmpty();
    mpeg.seek(footer);
    const TagLib::ByteVector id = TagLib::APE::Tag::fileIdentifier();
    if (mpeg.readBlock(id.size()) != id) return !tag->isEmpty();
    return !same_ape_items(*tag, TagLib::APE::Tag(&mpeg, footer));
}

/**
 * Save an MPEG file: SaveOptions choose TagLib's save mask, and the duplicate
 * pass is the lossless one (taglib_id3_duplicate.h) followed by a
 * DoNotDuplicate save, for every option combination. The options choose what
 * happens to ID3v1 alone. ID3v2 is always saved, and APEv2 whenever the edit
 * changed it, so an edit reaches every copy of its field (taglib-mfmy.30).
 */
inline bool save_mpeg(TagLib::MPEG::File& mpeg, const SaveOptions& options,
                      bool keepComment30) {
    const auto version = options.id3v2Version == 3 ? TagLib::ID3v2::v3
                                                   : TagLib::ID3v2::v4;
    const int otherTags =
        TagLib::MPEG::File::ID3v2 |
        (ape_tag_is_edited(mpeg) ? TagLib::MPEG::File::APE : 0);
    if (options.id3v1Mode == 2) {
        // Nothing is copied when ID3v1 is removed. TagLib's own pass is skipped
        // too, but only when an ID3v1 tag is on disk: strip() keeps the
        // in-memory tag otherwise (mpegfile.cpp:361-367), whose values would
        // fill ID3v2 back in, a removed frame included.
        mpeg.strip(TagLib::MPEG::File::ID3v1);
        return mpeg.save(otherTags, TagLib::File::StripNone, version,
                         TagLib::File::DoNotDuplicate);
    }
    const int tags = options.id3v1Mode == 0
                         ? otherTags | TagLib::MPEG::File::ID3v1
                         : otherTags;
    taglib_wasm::duplicate_id3_tags_losslessly(
        &mpeg, tags, TagLib::File::StripNone, keepComment30);
    return mpeg.save(tags, TagLib::File::StripNone, version,
                     TagLib::File::DoNotDuplicate);
}

/**
 * Save through TagLib, mapping SaveOptions onto MPEG::File::save().
 * \a keepComment30 is capture_id3v1's verdict for this save.
 */
inline bool save_with_options(TagLib::FileRef& ref, const SaveOptions& options,
                              bool keepComment30) {
    TagLib::File* file = ref.file();
    if (file == nullptr) return false;
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (mpeg == nullptr) return ref.save();
    return save_mpeg(*mpeg, options, keepComment30);
}

/**
 * Save \a ref and reparse the rendered bytes through \a reparse.
 */
template <typename Reparse>
inline LiveSaveOutcome save_live_file(std::unique_ptr<TagLib::FileRef>& ref,
                                      const SaveOptions& options,
                                      Reparse&& reparse) {
    LiveSaveOutcome outcome;
    if (ref == nullptr) return outcome;
    TagLib::File* established = ref->file();
    if (established == nullptr) return outcome;
    const std::type_info& establishedClass = typeid(*established);
    if (const std::string opaque =
            unpreservable_id3v2_frame(
                taglib_wasm::file_id3v2_tag(established, false));
        !opaque.empty()) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "Cannot save: ID3v2 frame " + opaque +
            " has flags that cannot be preserved (encrypted or grouped). "
            "Remove it with removeId3v2Frames() or replace it before saving";
        return outcome;
    }
    const taglib_wasm::Id3v1Capture id3v1 =
        taglib_wasm::capture_id3v1(established);
    if (!save_with_options(*ref, options, !id3v1.comment30.isEmpty())) {
        return outcome;
    }
    taglib_wasm::settle_id3v1(established, id3v1);
    if (!reparse()) return outcome;
    if (ref == nullptr) return outcome;
    TagLib::File* reparsed = ref->file();
    if (reparsed == nullptr || !reparsed->isValid()) return outcome;
    // A metadata edit must never change the native class that owns the
    // writer: an ambiguous reparse is a failed save, not a silent switch.
    if (typeid(*reparsed) != establishedClass) return outcome;
    outcome.status = LiveSaveStatus::Saved;
    return outcome;
}

}  // namespace taglib_live
