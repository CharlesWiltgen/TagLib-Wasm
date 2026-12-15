/**
 * @fileoverview Shared native save policy for both live-handle backends.
 *
 * The WASI live handle and the Embind handle both save a TagLib::FileRef with
 * the same project policy:
 *
 * - MPEG save-mode switch (ID3v2 version / ID3v1 keep, remove, write / strip)
 *   and the non-destructive ID3v1<->ID3v2 duplicate decision;
 * - ID3v1 v1.0 30-byte comment capture/restore, eligible only while the parsed
 *   file actually owns an ID3v1 tag and the tag survives the save;
 * - ASF multi-value rotation compensation, with an unrepresentable order
 *   refused before any byte is written;
 * - settlement: release the parsed file, restore checked bytes, and reparse.
 *
 * Save options are MPEG-only; non-MPEG files ignore them.
 */
#pragma once

#include "taglib_asf_multi_value.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v1_comment.h"
#include "taglib_id3v2_raw_ownership.h"

#include <fileref.h>
#include <id3v2tag.h>
#include <mpegfile.h>
#include <tfile.h>

#include <memory>
#include <optional>
#include <span>
#include <string>

namespace taglib_live {

/** Save controls (ID3 only; ignored by every other format). */
struct SaveOptions {
    int id3v2Version = 4;   // 3 or 4
    int id3v1Mode = 0;      // 0=write, 1=keep, 2=remove
    bool explicitVersion = false;
    bool explicitId3v1 = false;

    bool explicitAny() const { return explicitVersion || explicitId3v1; }
};

enum class LiveSaveStatus {
    Saved,
    Refused,  // pre-write refusal; the parsed file and backing bytes are intact
    Failed,   // render failed; the parsed object may be partial and must be dropped
};

struct LiveSaveOutcome {
    LiveSaveStatus status = LiveSaveStatus::Failed;
    std::string message;
};

namespace live_save_detail {

inline bool save_with_policy(TagLib::FileRef& ref, const SaveOptions& options,
                             bool hasRawMappedFrames) {
    TagLib::File* file = ref.file();
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    // Save options are MP3-only: every other format keeps its normal save.
    if (mpeg == nullptr) return ref.save();

    if (options.explicitAny()) {
        const auto version = options.id3v2Version == 3 ? TagLib::ID3v2::v3
                                                       : TagLib::ID3v2::v4;
        switch (options.id3v1Mode) {
        case 2:  // remove: strip ID3v1, then write ID3v2 only
            mpeg->strip(TagLib::MPEG::File::ID3v1);
            return mpeg->save(TagLib::MPEG::File::ID3v2,
                              TagLib::File::StripNone, version,
                              TagLib::File::DoNotDuplicate);
        case 1:  // keep: write ID3v2 only, leaving ID3v1/APE untouched
            return mpeg->save(TagLib::MPEG::File::ID3v2,
                              TagLib::File::StripNone, version,
                              TagLib::File::DoNotDuplicate);
        case 0:
        default:  // write: sync ID3v1 from ID3v2
            if (hasRawMappedFrames) {
                return mpeg->save(TagLib::MPEG::File::AllTags,
                                  TagLib::File::StripOthers, version,
                                  TagLib::File::DoNotDuplicate);
            }
            if (taglib_wasm::id3_duplicate_would_destroy(mpeg)) {
                taglib_wasm::duplicate_id3_tags_losslessly(mpeg);
                return mpeg->save(TagLib::MPEG::File::AllTags,
                                  TagLib::File::StripOthers, version,
                                  TagLib::File::DoNotDuplicate);
            }
            return mpeg->save(TagLib::MPEG::File::AllTags,
                              TagLib::File::StripOthers, version,
                              TagLib::File::Duplicate);
        }
    }

    // taglib-b67: a raw write to an ID3v1-mapped frame is unreadable to the
    // typed getters, so ANY sync would clobber it; taglib-9m0w: a hidden
    // numeric value is deleted by the pass, so run the sync losslessly.
    if (hasRawMappedFrames ||
        taglib_wasm::id3_duplicate_would_destroy(mpeg)) {
        if (!hasRawMappedFrames) {
            taglib_wasm::duplicate_id3_tags_losslessly(mpeg);
        }
        return mpeg->save(TagLib::MPEG::File::AllTags,
                          TagLib::File::StripOthers, TagLib::ID3v2::v4,
                          TagLib::File::DoNotDuplicate);
    }
    return ref.save();
}

}  // namespace live_save_detail

/**
 * Save \a ref with the shared policy, restoring the ID3v1 v1.0 comment and
 * reparsing through the supplied accessors/callbacks.
 *
 * \a residentBytes and \a mutableResidentBytes must return the current backing
 * bytes on demand (after save the buffer may have moved). \a reparse replaces
 * the parsed object with a fresh parse of the saved bytes, after the old
 * parsed file has been released.
 */
template <typename ResidentBytes, typename MutableResidentBytes, typename Reparse>
inline LiveSaveOutcome save_live_file(
    std::unique_ptr<TagLib::FileRef>& ref, const SaveOptions& options,
    const taglib_wasm::Id3v1MutationTracker& id3v1Tracker,
    const taglib_wasm::Id3v2RawOwnership& rawOwnership,
    ResidentBytes&& residentBytes, MutableResidentBytes&& mutableResidentBytes,
    Reparse&& reparse) {
    LiveSaveOutcome outcome;
    if (ref == nullptr || ref->file() == nullptr) return outcome;
    TagLib::File* file = ref->file();
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    // Explicit ID3v1 removal applies to MPEG only; non-MPEG ignores options.
    const bool removingId3v1 =
        mpeg != nullptr && options.explicitAny() && options.id3v1Mode == 2;

    std::optional<taglib_wasm::Id3v1Comment> comment30;
    if (taglib_wasm::has_live_id3v1_tag(file) &&
        !id3v1Tracker.commentOrTrackMutated() && !removingId3v1) {
        const std::span<const char> resident = residentBytes();
        if (resident.empty()) {
            // An unreadable footer is never a reason to save blind: the v1.0
            // comment would be silently truncated by the render.
            return outcome;
        }
        comment30 = taglib_wasm::capture_id3v1_comment(resident);
    }

    bool saved = false;
    {
        // ASF multi-value attributes are left-rotated by TagLib's render+parse
        // (taglib-ilrg); restore the caller's order after the save. The guard
        // must destruct before the reparse frees the file it references.
        taglib_wasm::ASFMultiValueRotationGuard asfGuard(file);
        if (asfGuard.failed()) {
            // No bytes were written: refuse rather than silently reorder.
            outcome.status = LiveSaveStatus::Refused;
            outcome.message = asfGuard.error();
            return outcome;
        }
        saved = live_save_detail::save_with_policy(
            *ref, options, rawOwnership.ownsMapped());
    }
    if (!saved) return outcome;

    // Restore eligibility is the ACTUAL surviving ID3v1 tag: the live pointer
    // before save and the on-disk block after it, never a format class or the
    // three-byte "TAG" signature alone.
    const bool survivingId3v1 = taglib_wasm::has_live_id3v1_tag(file) &&
                                taglib_wasm::has_saved_id3v1_tag(file);

    // Drop the parsed file before touching the stream it reads from.
    ref.reset();

    if (comment30.has_value() && survivingId3v1) {
        const std::span<char> mutableResident = mutableResidentBytes();
        if (mutableResident.empty()) return outcome;
        // The checked primitive writes only when the saved bytes still end
        // with a TAG block; a mismatch leaves the bytes untouched.
        taglib_wasm::restore_id3v1_comment(mutableResident, *comment30);
    }

    // Upstream MP4::Tag::saveExisting leaves the ilst offset stale, so a
    // second save on the same object writes at the old location. Reparsing
    // after every save also gives the handle the state a reopen would.
    if (!reparse()) return outcome;

    outcome.status = LiveSaveStatus::Saved;
    return outcome;
}

}  // namespace taglib_live
