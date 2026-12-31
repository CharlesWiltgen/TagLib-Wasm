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
 *   - in a Matroska file, the sizes and the index for seeking go together
 *     (taglib_matroska_sizes.h), and the title in its header changes with the one that is
 *     shown (taglib_matroska_title.h);
 *   - an Ogg file that is joined to the edited one keeps its page numbers
 *     (taglib_ogg_streams.h);
 *   - a new Vorbis comment of a FLAC gets no copies from the other tags, and a block
 *     that no edit concerns keeps its bytes (taglib_flac_save.h).
 *
 * A save is refused, before any byte is written, when an edited APEv2 tag's
 * start cannot be proven (taglib_ape_tag.h), when a FLAC block would be too large
 * (taglib_flac_save.h) or an ID3v2 tag (oversized_id3v2_tag in taglib_id3v2_tags.h), when
 * an ID3v2 text would have more values than are read (has_unreadable_values there),
 * when a Vorbis comment has more fields than are read, or that of a Speex file cannot be
 * found (taglib_xiph_fields.h), when it would write over what stands behind a cut off text of
 * an Ogg file (taglib_ogg_streams.h), when TagLib does not find all parts of an MP4 file
 * (taglib_mp4_fragments.h), when a WAV or AIFF has more audio than it can state, or no
 * chunk (taglib_riff_sizes.h), when the size or position that the file states for
 * its tag reaches into the audio (taglib_tag_bounds.h), when a Matroska file has more fields
 * than are read, or new tags would stand behind damage (taglib_matroska_tags.h), or when an
 * ID3v2 frame would have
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
#include "taglib_matroska_sizes.h"
#include "taglib_matroska_tags.h"
#include "taglib_matroska_title.h"
#include "taglib_mp4_fragments.h"
#include "taglib_mp4_ilst.h"
#include "taglib_mp4_keyed.h"
#include "taglib_ogg_streams.h"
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
    /** Why a Refused save wrote nothing: a slug for programs, ": ", and a sentence. */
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
    return mp4 != nullptr ? taglib_wasm::settle_mp4_tags(mp4, kept)
                          : taglib_wasm::settle_id3v2_frames(file, kept);
}

struct Refusal {
    std::string slug;
    std::string message;
};

/** Why a render would change the meaning of \a frame (opaque_id3v2_frame). */
inline Refusal opaque_reason(const TagLib::ID3v2::Frame* frame) {
    const TagLib::ID3v2::Frame::Header* header = frame->header();
    if (header->encryption()) return {"encrypted-frame", "it is encrypted"};
    if (header->groupingIdentity()) {
        return {"grouped-frame", "it belongs to a group of frames"};
    }
    if (header->frameID().size() != 4) {
        return {"obsolete-frame", "it is from ID3v2.2 and has no newer name"};
    }
    // Behind the length of the content. Nothing is inflated from a damaged one.
    constexpr unsigned int kLengthField = 4;
    const auto* packed = dynamic_cast<const TagLib::ID3v2::UnknownFrame*>(frame);
    const bool isWhole =
        packed != nullptr &&
        !TagLib::zlib::decompress(packed->data().mid(kLengthField),
                                  taglib_wasm::kMaxInflated)
             .isEmpty();
    if (!isWhole) return {"unreadable-frame", "its content cannot be read"};
    return {"frames-too-large",
            "the compressed frames of the file unpack to more than 64 MB"};
}

/** The first frame in \a tag that cannot be written anew, or one that holds it; or null. */
inline const TagLib::ID3v2::Frame* unwritable_id3v2_frame(const TagLib::ID3v2::Tag* tag) {
    if (tag == nullptr) return nullptr;
    for (const auto* frame : tag->frameList()) {
        if (taglib_wasm::opaque_id3v2_frame(frame) != nullptr) return frame;
    }
    return nullptr;
}

/** The first frame in \a tag with more values than are read again, or null. */
inline const TagLib::ID3v2::Frame* crowded_id3v2_frame(const TagLib::ID3v2::Tag* tag) {
    if (tag == nullptr) return nullptr;
    for (const auto* frame : tag->frameList()) {
        if (taglib_wasm::has_unreadable_values(frame)) return frame;
    }
    return nullptr;
}

/**
 * Why a save cannot write \a frame, from unwritable_id3v2_frame, and what helps: a save
 * as the ID3v2.\a keptBy that the file has, or a removal where there is none.
 */
inline Refusal unwritable_message(const TagLib::ID3v2::Frame* frame,
                                  std::optional<TagLib::ID3v2::Version> keptBy) {
    const auto id_of = [](const TagLib::ID3v2::Frame* each) {
        const TagLib::ByteVector id = each->frameID();
        return std::string(id.data(), id.size());
    };
    const auto* opaque = taglib_wasm::opaque_id3v2_frame(frame);
    const std::string id = id_of(frame);
    const Refusal why = opaque_reason(opaque);
    return {why.slug, "ID3v2 frame " + id_of(opaque) +
           (opaque == frame ? "" : " in a " + id + " frame") +
           " cannot be preserved: " + why.message +
           (keptBy ? ". To keep it, open the file and call save({ id3v2Version: " +
                         std::to_string(static_cast<int>(*keptBy)) + " })"
                   : ". To save without it, call removeId3v2Frames(\"" + id +
                         "\"), which removes every " + id + " frame")};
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
            kept = taglib_wasm::hold_named_mp4_atoms(mp4);
            if (!kept) kept = taglib_wasm::hold_mp4_atoms(mp4);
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
    const auto refuse = [&outcome](const Refusal& why) {
        outcome.status = LiveSaveStatus::Refused;
        outcome.message = why.slug + ": " + why.message;
        return outcome;
    };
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
        return refuse(
            {"id3v1-conflict",
             "Removing the ID3v1 tag gives ID3v2 a value it shows, "
             "which would replace ID3v2 frame " + over +
             " that cannot be preserved. Save without id3v1: \"remove\", or call "
             "removeId3v2Frames(\"" + over + "\") first, which removes every " +
             over + " frame"});
    }
    const auto keeps_tags = [&](TagLib::ID3v2::Version as) {
        return removal.fields.isEmpty() &&
               taglib_wasm::keeps_stacked_id3v2(established, as);
    };
    const auto keeps_frames = [&](TagLib::ID3v2::Version as) {
        return keeps_tags(as) ||
               taglib_wasm::first_id3v2_frames(established, as).has_value();
    };
    if (const auto* frame = unwritable_id3v2_frame(
            taglib_wasm::file_id3v2_tag(*established, false));
        frame != nullptr && !keeps_frames(version)) {
        // The version is a choice for MPEG files only.
        const auto other = asV23 ? TagLib::ID3v2::v4 : TagLib::ID3v2::v3;
        return refuse(unwritable_message(
            frame, mpeg != nullptr && keeps_frames(other) ? std::optional(other)
                                                          : std::nullopt));
    }
    if (taglib_wasm::hides_mp4_parts(established)) {
        return refuse(
            {"unreadable-mp4-parts",
             "The MP4 file has tracks or tags that cannot be read, as "
             "in a compressed moov. A save could damage the audio"});
    }
    if (taglib_wasm::has_unstatable_audio(established)) {
        return refuse(
            {"audio-too-large",
             "The file does not state the size of its audio, which is more than the 4 GB "
             "that its format can state. A save would put the tag inside the audio"});
    }
    if (taglib_wasm::has_no_riff_chunk(established)) {
        return refuse(
            {"unreadable-chunks",
             "The first chunk of the WAV or AIFF file cannot be read, so there is no place to "
             "put a tag"});
    }
    if (const std::string over = taglib_wasm::oversized_flac_block(established);
        !over.empty()) {
        return refuse(
            {"flac-block-too-large",
             "The " + over +
             " of this FLAC file would take more than the 16 MB "
             "that the format allows"});
    }
    if (const std::string part = taglib_wasm::tag_out_of_bounds(established);
        !part.empty()) {
        return refuse(
            {"wrong-size",
             "The file states a wrong size or position for its " + part +
             ", which takes in other parts of the file. A save could "
             "delete audio"});
    }
    const bool writesId3v2 = mpeg == nullptr || options.id3v2Version != 0;
    if (writesId3v2 && !keeps_tags(version) &&
        taglib_wasm::oversized_id3v2_tag(
            taglib_wasm::file_id3v2_tag(*established, false),
            static_cast<unsigned int>(version))) {
        return refuse(
            {"id3v2-tag-too-large",
             "The ID3v2 tag would take more than the 256 MB that the format allows"});
    }
    if (const auto* frame = writesId3v2 && !keeps_tags(version)
                                ? crowded_id3v2_frame(
                                      taglib_wasm::file_id3v2_tag(*established, false))
                                : nullptr) {
        const TagLib::ByteVector id = frame->frameID();
        return refuse(
            {"too-many-values",
             "ID3v2 frame " + std::string(id.data(), id.size()) +
             " would hold more values than can be read again"});
    }
    if (taglib_wasm::hides_speex_comment(established)) {
        return refuse(
            {"unreadable-speex-comment",
             "The comment of the Speex file cannot be found, as there are other bytes between "
             "its pages. A save would store nothing"});
    }
    taglib_wasm::MatroskaPlan matroska = taglib_wasm::plan_matroska(established);
    if (taglib_wasm::exceeds_matroska_limits(matroska)) {
        return refuse(
            {"too-many-fields",
             "The Matroska file has more fields than can be read in a file of its size, or "
             "would have. A save would lose all of them"});
    }
    if (taglib_wasm::hides_new_matroska_parts(matroska)) {
        return refuse(
            {"unreadable-parts",
             "The Matroska file breaks off or is damaged, and has no index. New tags or "
             "pictures behind that could not be found again"});
    }
    if (taglib_wasm::exceeds_xiph_limits(established)) {
        return refuse(
            {"too-many-fields",
             "The Vorbis comment has more than 50,000 fields and values. A save "
             "would lose the rest"});
    }
    const taglib_wasm::OggStreams streams = taglib_wasm::ogg_streams(established);
    if (streams.isCutOff) {
        return refuse(
            {"interleaved-streams",
             "The text or a picture of the Ogg file is cut off, and other parts of the file stand "
             "where its rest should be. A save would write over them"});
    }
    const taglib_wasm::ApeTagPlan ape = taglib_wasm::plan_ape_tag(established);
    if (ape.refused) {
        return refuse(
            {"unclear-ape-tag",
             "The APEv2 tag's start cannot be determined from its "
             "footer or its items, so rewriting the tag could delete audio"});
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
    taglib_wasm::hold_matroska(matroska);
    const bool isSaved = save_with_options(*ref, options, id3v1.holds_track_byte(), version,
                                           kept, stacked);
    if (!taglib_wasm::settle_matroska(matroska, isSaved)) return outcome;
    taglib_wasm::settle_cue_positions(established, matroska.layout);
    taglib_wasm::settle_segment_size(established, matroska.layout);
    taglib_wasm::settle_stacked_id3v2(established, stacked);
    taglib_wasm::settle_ogg_streams(established, streams);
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
    const auto reopened = [&] { return reparse() && ref != nullptr ? ref->file() : nullptr; };
    if (!taglib_wasm::settle_header_title(reparsed, matroska, reopened)) return outcome;
    if (!taglib_wasm::holds_matroska(ref->file(), matroska)) return outcome;
    outcome.status = LiveSaveStatus::Saved;
    return outcome;
}

}  // namespace taglib_live
