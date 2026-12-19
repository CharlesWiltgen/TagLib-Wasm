/**
 * @fileoverview Save support for the live TagLib handle.
 *
 * A save calls TagLib's own File::save() (or, for MPEG, the TagLib save mask
 * selected by SaveOptions) and reparses the rendered bytes so the handle
 * reflects what a reopen would read. It runs only for a file that was edited, or
 * when a change was asked for (runRender, src/taglib/persistence.ts). TagLib
 * behaviors that lose data are corrected: the ID3v1 rendering of every format drops a v1.0 comment's last two bytes and
 * a footer TagLib reads as empty, which taglib_id3v1_render.h settles; and
 * the APEv2 tag is rewritten over whatever size its footer claims, which
 * taglib_ape_tag.h settles. ID3v2 tags behind the first are kept by
 * taglib_later_id3v2.h.
 *
 * A save is refused, before any byte is written, when an edited APEv2 tag's
 * start cannot be proven (taglib_ape_tag.h), or when an ID3v2 frame carries
 * a header flag TagLib's renderer cannot reproduce (opaque_id3v2_frame in
 * taglib_id3v2_frames.h). A compressed frame is inflated when it is read and
 * written plain, so only one that cannot be inflated is refused.
 */
#pragma once

#include "taglib_ape_tag.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v2_frames.h"
#include "taglib_id3v23_text.h"
#include "taglib_later_id3v2.h"
#include "taglib_tag_removal.h"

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
    /** 3 or 4; 0 leaves the ID3v2 tag as it is. */
    int id3v2Version = 4;
    /** 0=write, 1=keep, 2=remove; 3 writes the one on disk, and makes none. */
    int id3v1Mode = 3;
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

/** The ID of the first frame in \a tag that a save cannot preserve, or "". */
inline std::string unpreservable_id3v2_frame(const TagLib::ID3v2::Tag* tag) {
    if (tag == nullptr) return {};
    for (const auto* frame : tag->frameList()) {
        const TagLib::ByteVector id = taglib_wasm::opaque_id3v2_frame(frame);
        if (!id.isEmpty()) return std::string(id.data(), id.size());
    }
    return {};
}

/**
 * Save an MPEG file: SaveOptions choose TagLib's save mask, without TagLib's copies
 * between the tags (taglib_id3_duplicate.h). The options choose what happens to
 * ID3v1 alone. APEv2 is never in the mask: settle_ape_tag writes
 * it after the save, when an edit changed it, in every mode (taglib-mfmy.30,
 * taglib-mfmy.32).
 */
inline bool save_mpeg(TagLib::MPEG::File& mpeg, SaveOptions& options,
                      bool keepComment30) {
    using TagLib::MPEG::File;
    int tags = 0;
    if (options.id3v1Mode == 2) {
        const bool moved = taglib_wasm::strip_mpeg_id3v1_tag(&mpeg);
        if (moved && options.id3v2Version == 0) options.id3v2Version = 4;
    } else if (options.id3v1Mode == 0 ||
               (options.id3v1Mode == 3 && mpeg.hasID3v1Tag())) {
        tags = File::ID3v1;
    }
    if (options.id3v1Mode == 0) taglib_wasm::fill_id3v1(&mpeg, keepComment30);
    const bool asV23 = options.id3v2Version == 3;
    if (options.id3v2Version != 0) {
        tags |= File::ID3v2;
        taglib_wasm::exclude_later_id3v2_size(&mpeg);
        if (asV23) taglib_wasm::keep_id3v23_text(mpeg.ID3v2Tag());
    }
    return tags == 0 ||
           mpeg.save(tags, File::StripNone,
                     asV23 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4,
                     File::DoNotDuplicate);
}

/**
 * Save through TagLib, mapping SaveOptions onto MPEG::File::save().
 * \a keepComment30 is capture_id3v1's verdict for this save.
 */
inline bool save_with_options(TagLib::FileRef& ref, SaveOptions& options,
                              bool keepComment30) {
    TagLib::File* file = ref.file();
    if (file == nullptr) return false;
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (mpeg == nullptr) {
        taglib_wasm::exclude_later_id3v2_size(file);
        return ref.save();
    }
    return save_mpeg(*mpeg, options, keepComment30);
}

/**
 * Save \a ref and reparse the rendered bytes through \a reparse.
 */
template <typename Reparse>
inline LiveSaveOutcome save_live_file(std::unique_ptr<TagLib::FileRef>& ref,
                                      SaveOptions options, Reparse&& reparse) {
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
            " cannot be preserved (encrypted, grouped, damaged and "
            "compressed, or from ID3v2.2 without a newer name). "
            "Remove it with removeId3v2Frames() or replace it before saving";
        return outcome;
    }
    const bool asV23 =
        options.id3v2Version == 3 &&
        dynamic_cast<TagLib::MPEG::File*>(established) != nullptr;
    const auto later = taglib_wasm::later_id3v2_bytes(
        established, asV23 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4);
    if (!later) {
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
    if (options.id3v2Version != 0) {
        taglib_wasm::append_later_id3v2_bytes(established, *later);
    }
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
