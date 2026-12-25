/**
 * @fileoverview Save support for the live TagLib handle.
 *
 * A save calls TagLib's own File::save() (or, for MPEG, the TagLib save mask
 * selected by SaveOptions), puts back the bytes of what was not edited, and
 * reparses the result so the handle reflects what a reopen would read. It runs
 * only for a file that was edited, or when a change was asked for (saveInMemory,
 * src/taglib/persistence.ts). TagLib behaviors that lose data are corrected:
 *   - ID3v2 frames and MP4 atoms are written anew from what TagLib has read
 *     (taglib_later_id3v2.h, taglib_mp4_ilst.h);
 *   - stacked ID3v2 tags, which TagLib overwrites, go back as they were while
 *     what the folded tag holds is unchanged, and the bytes the fold did not
 *     read stay behind it otherwise (taglib_later_id3v2.h);
 *   - the ID3v1 rendering of every format drops a v1.0 comment's last two bytes
 *     and a footer TagLib reads as empty (taglib_id3v1_render.h);
 *   - in a fragmented MP4, every fragment but the first keeps stating where its
 *     audio was before (taglib_mp4_fragments.h);
 *   - the APEv2 tag is written over whatever size its footer claims
 *     (taglib_ape_tag.h);
 *   - the values of a WMA attribute keep their order (taglib_asf_value_order.h);
 *   - the audio of a WAV or AIFF that states another size than it has does not take in
 *     the tag, and what is behind the last chunk stays as it is (taglib_riff_sizes.h);
 *   - an MP4 atom around the tags that states 0, "up to the end of the file", states its
 *     size (taglib_tag_bounds.h);
 *   - a new Vorbis comment of a FLAC gets no copies from the other tags, and a block
 *     that no edit concerns keeps its bytes (taglib_flac_save.h).
 *
 * A save is refused, before any byte is written, when an edited APEv2 tag's
 * start cannot be proven (taglib_ape_tag.h), when a FLAC block would be too large
 * (taglib_flac_save.h) or an ID3v2 tag (oversized_id3v2_tag in taglib_id3v2_tags.h),
 * when a Vorbis comment has more fields than are read, or that of a Speex file cannot be
 * found (taglib_xiph_fields.h), when
 * TagLib does not find all parts of an
 * MP4 file (taglib_mp4_fragments.h), when a WAV or AIFF has more audio than it can state,
 * or no chunk (taglib_riff_sizes.h), when the size or position that the file states for
 * its tag reaches into the audio (taglib_tag_bounds.h), or when an ID3v2 frame would have
 * to be written anew that carries a header flag TagLib's renderer cannot
 * reproduce (opaque_id3v2_frame in taglib_id3v2_frames.h): the tag changes
 * version, or cannot be divided into frames. A compressed frame is inflated then,
 * so only one that cannot be inflated is refused.
 */
#pragma once

#include "taglib_ape_tag.h"
#include "taglib_asf_value_order.h"
#include "taglib_flac_save.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v2_frames.h"
#include "taglib_id3v23_text.h"
#include "taglib_later_id3v2.h"
#include "taglib_mp4_fragments.h"
#include "taglib_mp4_ilst.h"
#include "taglib_riff_sizes.h"
#include "taglib_tag_bounds.h"
#include "taglib_tag_removal.h"
#include "taglib_xiph_fields.h"

#include <fileref.h>
#include <id3v2tag.h>
#include <mpegfile.h>
#include <tfile.h>

#include <memory>
#include <optional>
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

/**
 * The entries a file is to hold, where TagLib cannot write them itself: the frames
 * of its first ID3v2 tag, or the atoms of an MP4 file.
 */
using Kept = std::optional<TagLib::ByteVector>;

/** Write \a kept to \a file, which TagLib has saved with room for them. */
inline bool settle_kept(TagLib::File* file, const TagLib::ByteVector& kept) {
    auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    return mp4 != nullptr ? taglib_wasm::settle_mp4_atoms(mp4, kept)
                          : taglib_wasm::settle_id3v2_frames(file, kept);
}

/** Why a render would change the meaning of \a frame (opaque_id3v2_frame). */
inline std::string opaque_reason(const TagLib::ID3v2::Frame* frame) {
    const TagLib::ID3v2::Frame::Header* header = frame->header();
    if (header->encryption()) return "it is encrypted";
    if (header->groupingIdentity()) return "it belongs to a group of frames";
    if (header->frameID().size() != 4) {
        return "it is from ID3v2.2 and has no newer name";
    }
    // Behind the length of the content. Nothing is inflated from a damaged one.
    constexpr unsigned int kLengthField = 4;
    const auto* packed = dynamic_cast<const TagLib::ID3v2::UnknownFrame*>(frame);
    const bool isWhole =
        packed != nullptr &&
        !TagLib::zlib::decompress(packed->data().mid(kLengthField),
                                  taglib_wasm::kMaxInflated)
             .isEmpty();
    return isWhole ? "the compressed frames of the file unpack to more than 64 MB"
                   : "its content cannot be read";
}

/** The first frame in \a tag that a save cannot preserve, and why, or "". */
inline std::string unpreservable_id3v2_frame(const TagLib::ID3v2::Tag* tag) {
    if (tag == nullptr) return {};
    for (const auto* frame : tag->frameList()) {
        const auto* opaque = taglib_wasm::opaque_id3v2_frame(frame);
        if (opaque == nullptr) continue;
        const TagLib::ByteVector id = opaque->frameID();
        return std::string(id.data(), id.size()) + " cannot be preserved: " +
               opaque_reason(opaque);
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
                      bool keepComment30, TagLib::ID3v2::Version version,
                      Kept& kept, taglib_wasm::StackedId3v2Save& stacked) {
    using TagLib::MPEG::File;
    int tags = 0;
    if (options.id3v1Mode == 2) {
        // What only ID3v1 showed went to ID3v2 already (save_live_file).
        mpeg.strip(File::ID3v1);
    } else if (options.id3v1Mode == 0 ||
               (options.id3v1Mode == 3 && mpeg.hasID3v1Tag())) {
        tags = File::ID3v1;
    }
    if (options.id3v1Mode == 0) taglib_wasm::fill_id3v1(&mpeg, keepComment30);
    if (options.id3v2Version != 0) {
        tags |= File::ID3v2;
        stacked = taglib_wasm::prepare_stacked_id3v2(&mpeg, version);
        if (!stacked.whole) kept = taglib_wasm::hold_id3v2_frames(&mpeg, version);
    }
    return tags == 0 ||
           mpeg.save(tags, File::StripNone, version, File::DoNotDuplicate);
}

/**
 * Save through TagLib, mapping SaveOptions onto MPEG::File::save().
 * \a keepComment30 is capture_id3v1's verdict for this save, and \a kept is set
 * to what settle_kept takes.
 */
inline bool save_with_options(TagLib::FileRef& ref, SaveOptions& options,
                              bool keepComment30, TagLib::ID3v2::Version version,
                              Kept& kept, taglib_wasm::StackedId3v2Save& stacked) {
    TagLib::File* file = ref.file();
    if (file == nullptr) return false;
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (mpeg == nullptr) {
        stacked = taglib_wasm::prepare_stacked_id3v2(file, version);
        auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
        if (mp4 != nullptr) {
            taglib_wasm::state_mp4_sizes(mp4);
            kept = taglib_wasm::hold_mp4_atoms(mp4);
        } else if (!stacked.whole) {
            kept = taglib_wasm::hold_id3v2_frames(file, version);
        }
        taglib_wasm::state_riff_size(file);
        return ref.save();
    }
    return save_mpeg(*mpeg, options, keepComment30, version, kept, stacked);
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
    const bool asV23 =
        options.id3v2Version == 3 &&
        dynamic_cast<TagLib::MPEG::File*>(established) != nullptr;
    const auto version = asV23 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4;
    // What removing ID3v1 gives ID3v2 is known before anything is decided, and is
    // given once nothing is refused: the checks see the tags as they will be
    // written, and a refused save changes nothing.
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(established);
    const taglib_wasm::Id3v1OnlyFields removal =
        mpeg != nullptr && options.id3v1Mode == 2 ? taglib_wasm::id3v1_only_fields(mpeg)
                                                  : taglib_wasm::Id3v1OnlyFields();
    if (const std::string over =
            mpeg != nullptr ? taglib_wasm::id3v1_only_conflict(mpeg, removal) : "";
        !over.empty()) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "Removing the ID3v1 tag gives ID3v2 a value it shows, "
            "which would replace ID3v2 frame " + over +
            " that cannot be preserved. Remove it with removeId3v2Frames() or "
            "replace it before saving";
        return outcome;
    }
    const bool keeps = removal.fields.isEmpty() &&
                       taglib_wasm::keeps_stacked_id3v2(established, version);
    if (const std::string opaque =
            unpreservable_id3v2_frame(
                taglib_wasm::file_id3v2_tag(*established, false));
        !opaque.empty() && !keeps &&
        !taglib_wasm::first_id3v2_frames(established, version)) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "ID3v2 frame " + opaque +
            ". Remove it with removeId3v2Frames() or replace it before saving";
        return outcome;
    }
    if (taglib_wasm::hides_mp4_parts(established)) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "The MP4 file has tracks or tags that cannot be read, as "
            "in a compressed moov. A save could damage the audio";
        return outcome;
    }
    if (taglib_wasm::has_unstatable_audio(established)) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "The file does not state the size of its audio, which is more than the 4 GB "
            "that its format can state. A save would put the tag inside the audio";
        return outcome;
    }
    if (taglib_wasm::has_no_riff_chunk(established)) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "The first chunk of the WAV or AIFF file cannot be read, so there is no place to "
            "put a tag";
        return outcome;
    }
    if (const std::string over = taglib_wasm::oversized_flac_block(established);
        !over.empty()) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message = "The " + over +
                          " of this FLAC file would take more than the 16 MB "
                          "that the format allows";
        return outcome;
    }
    if (const std::string part = taglib_wasm::tag_out_of_bounds(established);
        !part.empty()) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message = "The file states a wrong size or position for its " + part +
                          ", which takes in other parts of the file. A save could "
                          "delete audio";
        return outcome;
    }
    const bool writesId3v2 = mpeg == nullptr || options.id3v2Version != 0;
    if (writesId3v2 && !keeps &&
        taglib_wasm::oversized_id3v2_tag(
            taglib_wasm::file_id3v2_tag(*established, false),
            static_cast<unsigned int>(version))) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "The ID3v2 tag would take more than the 256 MB that the format allows";
        return outcome;
    }
    if (taglib_wasm::hides_speex_comment(established)) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "The comment of the Speex file cannot be found, as there are other bytes between "
            "its pages. A save would store nothing";
        return outcome;
    }
    if (taglib_wasm::exceeds_xiph_limits(established)) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "The Vorbis comment has more than 50,000 fields and values. A save "
            "would lose the rest";
        return outcome;
    }
    const taglib_wasm::ApeTagPlan ape = taglib_wasm::plan_ape_tag(established);
    if (ape.refused) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message =
            "The APEv2 tag's start cannot be determined from its "
            "footer or its items, so rewriting the tag could delete audio";
        return outcome;
    }
    const taglib_wasm::Id3v1Capture id3v1 =
        taglib_wasm::capture_id3v1(established);
    const taglib_wasm::Mp4Positions positions =
        taglib_wasm::mp4_positions(established);
    if (mpeg != nullptr && taglib_wasm::give_id3v1_only_fields(mpeg, removal) &&
        options.id3v2Version == 0) {
        options.id3v2Version = 4;
    }
    auto* asf = dynamic_cast<TagLib::ASF::File*>(established);
    const int asfStandIn = asf != nullptr ? taglib_wasm::arrange_asf_values(asf) : 0;
    Kept kept;
    taglib_wasm::StackedId3v2Save stacked;
    if (!save_with_options(*ref, options, !id3v1.comment30.isEmpty(), version,
                           kept, stacked)) {
        return outcome;
    }
    taglib_wasm::settle_stacked_id3v2(established, stacked);
    taglib_wasm::settle_ape_tag(established, ape);
    taglib_wasm::settle_id3v1(established, id3v1);
    taglib_wasm::settle_asf_values(established, asfStandIn);
    taglib_wasm::state_whole_riff_size(established);
    if (!reparse() || ref == nullptr) return outcome;
    if (kept && !(settle_kept(ref->file(), *kept) && reparse())) {
        return outcome;
    }
    TagLib::File* reparsed = ref->file();
    if (reparsed == nullptr || !reparsed->isValid()) return outcome;
    // A metadata edit must never change the native class that owns the
    // writer: an ambiguous reparse is a failed save, not a silent switch.
    if (typeid(*reparsed) != establishedClass) return outcome;
    if (!taglib_wasm::settle_mp4_positions(reparsed, positions)) return outcome;
    outcome.status = LiveSaveStatus::Saved;
    return outcome;
}

}  // namespace taglib_live
