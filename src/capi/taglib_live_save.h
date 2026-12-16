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
 */
#pragma once

#include "taglib_id3_duplicate.h"

#include <fileref.h>
#include <mpegfile.h>
#include <tfile.h>

#include <memory>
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
};

struct LiveSaveOutcome {
    LiveSaveStatus status = LiveSaveStatus::Failed;
};

/**
 * Save an MPEG file: SaveOptions choose TagLib's save mask, and the duplicate
 * pass is the lossless one (taglib_id3_duplicate.h) followed by a
 * DoNotDuplicate save, for every option combination.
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
        return mpeg.save(TagLib::MPEG::File::ID3v2, TagLib::File::StripNone,
                         version, TagLib::File::DoNotDuplicate);
    }
    const bool writeId3v1 = options.id3v1Mode == 0;
    const int tags = writeId3v1 ? TagLib::MPEG::File::AllTags
                                : TagLib::MPEG::File::ID3v2;
    const auto strip = writeId3v1 ? TagLib::File::StripOthers
                                  : TagLib::File::StripNone;
    taglib_wasm::duplicate_id3_tags_losslessly(&mpeg, tags, strip,
                                               keepComment30);
    return mpeg.save(tags, strip, version, TagLib::File::DoNotDuplicate);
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
