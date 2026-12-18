/**
 * @fileoverview Save support for the live TagLib handle.
 *
 * A save calls TagLib's own File::save() (or, for MPEG, the TagLib save mask
 * selected by SaveOptions) and reparses the rendered bytes so the handle
 * reflects what a reopen would read. Three TagLib behaviors that lose data are
 * corrected: MPEG's ID3v1 <-> ID3v2 duplicate pass deletes values it cannot
 * read, so the lossless pass in taglib_id3_duplicate.h runs instead; and the
 * ID3v1 rendering of every format drops a v1.0 comment's last two bytes and
 * a footer TagLib reads as empty, which taglib_id3v1_render.h settles; and
 * the APEv2 tag is rewritten over whatever size its footer claims, which
 * taglib_ape_tag.h settles. ID3v2 tags behind the first are kept by
 * taglib_later_id3v2.h.
 *
 * A save is refused, before any byte is written, when an edited APEv2 tag's
 * start cannot be proven (taglib_ape_tag.h), or when an ID3v2 frame carries
 * a header flag TagLib's renderer cannot reproduce: Frame::Header::render()
 * writes every flag as zero, so an encrypted frame (TagLib never decrypts) or
 * a frame with a grouping byte (TagLib reads it as content) would come back
 * as ordinary text with a different meaning. A compressed frame is not
 * refused: both builds link zlib, so TagLib decodes it and renders it plain.
 */
#pragma once

#include "taglib_ape_tag.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v2_frames.h"
#include "taglib_id3v23_text.h"
#include "taglib_later_id3v2.h"

#include <fileref.h>
#include <id3v2tag.h>
#include <mpeg/id3v2/frames/chapterframe.h>
#include <mpeg/id3v2/frames/tableofcontentsframe.h>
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
inline std::string unpreservable_id3v2_frame(
    const TagLib::ID3v2::FrameList& frames) {
    for (const auto* frame : frames) {
        const auto* header = frame != nullptr ? frame->header() : nullptr;
        if (header == nullptr) continue;
        if (header->encryption() || header->groupingIdentity()) {
            const TagLib::ByteVector id = frame->frameID();
            return std::string(id.data(), id.size());
        }
        std::string inside;
        if (const auto* chapter =
                dynamic_cast<const TagLib::ID3v2::ChapterFrame*>(frame)) {
            inside = unpreservable_id3v2_frame(chapter->embeddedFrameList());
        } else if (const auto* contents = dynamic_cast<
                       const TagLib::ID3v2::TableOfContentsFrame*>(frame)) {
            inside = unpreservable_id3v2_frame(contents->embeddedFrameList());
        }
        if (!inside.empty()) return inside;
    }
    return {};
}

/**
 * Save an MPEG file: SaveOptions choose TagLib's save mask, and the duplicate
 * pass is the lossless one (taglib_id3_duplicate.h) followed by a
 * DoNotDuplicate save, for every option combination. The options choose what
 * happens to ID3v1 alone. APEv2 is never in the mask: settle_ape_tag writes
 * it after the save, when an edit changed it, in every mode (taglib-mfmy.30,
 * taglib-mfmy.32).
 */
inline bool save_mpeg(TagLib::MPEG::File& mpeg, const SaveOptions& options,
                      bool keepComment30) {
    const auto version = options.id3v2Version == 3 ? TagLib::ID3v2::v3
                                                   : TagLib::ID3v2::v4;
    if (options.id3v1Mode == 2) {
        // Nothing is copied when ID3v1 is removed. TagLib's own pass is skipped
        // too, but only when an ID3v1 tag is on disk: strip() keeps the
        // in-memory tag otherwise (mpegfile.cpp:361-367), whose values would
        // fill ID3v2 back in, a removed frame included.
        mpeg.strip(TagLib::MPEG::File::ID3v1);
        taglib_wasm::split_later_id3v2_tags(&mpeg);
        if (version == TagLib::ID3v2::v3) {
            taglib_wasm::keep_id3v23_text(mpeg.ID3v2Tag());
        }
        return mpeg.save(TagLib::MPEG::File::ID3v2, TagLib::File::StripNone,
                         version, TagLib::File::DoNotDuplicate);
    }
    const int tags = options.id3v1Mode == 0
                         ? TagLib::MPEG::File::ID3v2 | TagLib::MPEG::File::ID3v1
                         : TagLib::MPEG::File::ID3v2;
    taglib_wasm::duplicate_id3_tags_losslessly(
        &mpeg, tags, TagLib::File::StripNone, keepComment30);
    taglib_wasm::split_later_id3v2_tags(&mpeg);
    if (version == TagLib::ID3v2::v3) {
        taglib_wasm::keep_id3v23_text(mpeg.ID3v2Tag());
    }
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
    if (mpeg == nullptr) {
        taglib_wasm::split_later_id3v2_tags(file);
        return ref.save();
    }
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
    const TagLib::ID3v2::Tag* id3v2 =
        taglib_wasm::file_id3v2_tag(established, false);
    if (const std::string opaque =
            id3v2 == nullptr ? std::string()
                             : unpreservable_id3v2_frame(id3v2->frameList());
        !opaque.empty()) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "Cannot save: ID3v2 frame " + opaque +
            " has flags that cannot be preserved (encrypted or grouped). "
            "Remove it with removeId3v2Frames() or replace it before saving";
        return outcome;
    }
    const bool asV23 =
        options.id3v2Version == 3 &&
        dynamic_cast<TagLib::MPEG::File*>(established) != nullptr;
    if (!taglib_wasm::plan_later_id3v2_tags(
            established, asV23 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4)) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "Cannot save: The edit changes a field in a second ID3v2 tag that "
            "is damaged or has an unusual form, so rewriting that tag could "
            "lose data. Nothing was written";
        return outcome;
    }
    const taglib_wasm::ApeTagPlan ape = taglib_wasm::plan_ape_tag(established);
    if (ape.refused) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "Cannot save: The APEv2 tag's start cannot be determined from its "
            "footer or its items, so rewriting the tag could delete audio. "
            "Nothing was written";
        return outcome;
    }
    const taglib_wasm::Id3v1Capture id3v1 =
        taglib_wasm::capture_id3v1(established);
    if (!save_with_options(*ref, options, !id3v1.comment30.isEmpty())) {
        return outcome;
    }
    taglib_wasm::append_later_id3v2_tags(established);
    taglib_wasm::settle_ape_tag(established, ape);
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
