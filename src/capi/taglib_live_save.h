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
 * writes every flag as zero, so an encrypted frame, a compressed frame TagLib
 * left undecoded, or a frame with a grouping byte TagLib reads as content
 * would come back as ordinary text with a different meaning.
 */
#pragma once

#include "taglib_id3_duplicate.h"

#include <dsdifffile.h>
#include <fileref.h>
#include <flacfile.h>
#include <id3v2tag.h>
#include <mpeg/id3v2/frames/unknownframe.h>
#include <mpegfile.h>
#include <tfile.h>
#include <trueaudiofile.h>
#include <wavfile.h>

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

/** The ID3v2 tag a save of \a file renders, if any. */
inline const TagLib::ID3v2::Tag* rendered_id3v2_tag(TagLib::File* file) {
    if (auto* f = dynamic_cast<TagLib::MPEG::File*>(file)) return f->ID3v2Tag();
    if (auto* f = dynamic_cast<TagLib::FLAC::File*>(file)) return f->ID3v2Tag();
    if (auto* f = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        return f->ID3v2Tag();
    }
    if (auto* f = dynamic_cast<TagLib::TrueAudio::File*>(file)) {
        return f->ID3v2Tag();
    }
    if (auto* f = dynamic_cast<TagLib::DSDIFF::File*>(file)) return f->ID3v2Tag();
    return dynamic_cast<const TagLib::ID3v2::Tag*>(file->tag());
}

/** The ID of the first frame whose meaning a render would change, or "". */
inline std::string unpreservable_id3v2_frame(const TagLib::ID3v2::Tag* tag) {
    if (tag == nullptr) return {};
    for (const auto* frame : tag->frameList()) {
        const auto* header = frame != nullptr ? frame->header() : nullptr;
        if (header == nullptr) continue;
        const bool undecoded =
            dynamic_cast<const TagLib::ID3v2::UnknownFrame*>(frame) != nullptr;
        if (header->encryption() || header->groupingIdentity() ||
            (header->compression() && undecoded)) {
            const TagLib::ByteVector id = frame->frameID();
            return std::string(id.data(), id.size());
        }
    }
    return {};
}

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
    if (const std::string opaque =
            unpreservable_id3v2_frame(rendered_id3v2_tag(established));
        !opaque.empty()) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "Cannot save: ID3v2 frame " + opaque +
            " has flags that cannot be preserved (encrypted, compressed or "
            "grouped). Remove or replace the frame before saving";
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
