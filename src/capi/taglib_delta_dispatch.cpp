#include "taglib_delta_dispatch.h"

#include "taglib_ape_delta.h"
#include "taglib_asf_multi_value.h"
#include "taglib_asf_properties.h"
#include "taglib_id3_duplicate.h"
#include "taglib_physical_plan.h"
#include "taglib_render_pipeline.h"
#include "taglib_id3v2_delta.h"
#include "taglib_info_delta.h"
#include "taglib_matroska_delta.h"
#include "taglib_mp4_properties.h"
#include "taglib_owner_table.h"
#include "taglib_union_read.h"

#include <aifffile.h>
#include <apefile.h>
#include <apetag.h>
#include <asfattribute.h>
#include <asffile.h>
#include <asftag.h>
#include <commentsframe.h>
#include <dsdifffile.h>
#include <dsffile.h>
#include <matroskafile.h>
#include <matroskasimpletag.h>
#include <matroskatag.h>
#include <tstringlist.h>
#include <flacfile.h>
#include <id3v1tag.h>
#include <id3v2tag.h>
#include <infotag.h>
#include <mpegfile.h>
#include <mpcfile.h>
#include <textidentificationframe.h>
#include <trueaudiofile.h>
#include <wavfile.h>
#include <wavpackfile.h>
#include <xiphcomment.h>

#include <algorithm>
#include <utility>
#include <vector>

namespace taglib_wasm {
namespace {

TagLib::File *mutable_file(const TagLib::File *file)
{
    return const_cast<TagLib::File *>(file);
}

DeltaError make_error(DeltaError::Kind kind, TagKind tag,
                      const TagLib::String &key)
{
    DeltaError error;
    error.kind = kind;
    error.tag = tag;
    error.key = key;
    return error;
}

/*! The physical tag object for \a kind, or null when the file has none. */
TagLib::ID3v2::Tag *id3v2_tag(TagLib::File *file, bool create)
{
    if(auto *mpeg = dynamic_cast<TagLib::MPEG::File *>(file))
        return mpeg->ID3v2Tag(create);
    if(auto *flac = dynamic_cast<TagLib::FLAC::File *>(file))
        return flac->ID3v2Tag(create);
    if(auto *tta = dynamic_cast<TagLib::TrueAudio::File *>(file))
        return tta->ID3v2Tag(create);
    if(auto *dsdiff = dynamic_cast<TagLib::DSDIFF::File *>(file))
        return dsdiff->ID3v2Tag(create);
    // RIFF::WAV::File always keeps both union tags in memory; the on-disk
    // block is reported by hasID3v2Tag() and is not needed to mutate.
    if(auto *wav = dynamic_cast<TagLib::RIFF::WAV::File *>(file))
        return wav->ID3v2Tag();
    // AIFF and DSF expose their ID3v2 tag as tag() (aifffile.cpp:88-91,
    // dsffile.cpp:84-87). Enumeration and mutation MUST use the same physical
    // owner, or a typed number over 3/12 becomes a bare 5 (review Important
    // B4/C/D5).
    if(auto *aiff = dynamic_cast<TagLib::RIFF::AIFF::File *>(file))
        return aiff->tag();
    if(auto *dsf = dynamic_cast<TagLib::DSF::File *>(file))
        return dsf->tag();
    return nullptr;
}

TagLib::APE::Tag *ape_tag(TagLib::File *file, bool create)
{
    if(auto *mpeg = dynamic_cast<TagLib::MPEG::File *>(file))
        return mpeg->APETag(create);
    if(auto *ape = dynamic_cast<TagLib::APE::File *>(file))
        return ape->APETag(create);
    if(auto *mpc = dynamic_cast<TagLib::MPC::File *>(file))
        return mpc->APETag(create);
    if(auto *wavpack = dynamic_cast<TagLib::WavPack::File *>(file))
        return wavpack->APETag(create);
    return nullptr;
}

TagLib::ID3v1::Tag *id3v1_tag(TagLib::File *file, bool create)
{
    if(auto *mpeg = dynamic_cast<TagLib::MPEG::File *>(file))
        return mpeg->ID3v1Tag(create);
    if(auto *flac = dynamic_cast<TagLib::FLAC::File *>(file))
        return flac->ID3v1Tag(create);
    if(auto *ape = dynamic_cast<TagLib::APE::File *>(file))
        return ape->ID3v1Tag(create);
    if(auto *mpc = dynamic_cast<TagLib::MPC::File *>(file))
        return mpc->ID3v1Tag(create);
    if(auto *tta = dynamic_cast<TagLib::TrueAudio::File *>(file))
        return tta->ID3v1Tag(create);
    if(auto *wavpack = dynamic_cast<TagLib::WavPack::File *>(file))
        return wavpack->ID3v1Tag(create);
    return nullptr;
}

TagLib::Ogg::XiphComment *xiph_tag(TagLib::File *file, bool create)
{
    if(auto *flac = dynamic_cast<TagLib::FLAC::File *>(file))
        return flac->xiphComment(create);
    return nullptr;
}

TagLib::RIFF::Info::Tag *info_tag(TagLib::File *file)
{
    if(auto *wav = dynamic_cast<TagLib::RIFF::WAV::File *>(file))
        return wav->InfoTag();
    return nullptr;
}

/**
 * Whether a non-primary owner will be mutated: the tag must already exist on
 * disk. MPEG's read() creates default ID3v2/ID3v1 objects even for absent
 * tags, so pointer presence alone would fabricate a tag the file never had.
 */
bool secondary_tag_available(const TagLib::File *file, TagKind kind)
{
    switch(kind) {
    case TagKind::Id3v2:
        if(auto *mpeg = dynamic_cast<const TagLib::MPEG::File *>(file))
            return mpeg->hasID3v2Tag();
        // FLAC's strip() nulls the tag POINTER but leaves the on-disk location
        // hasID3v2Tag() reports until save(). A pending strip must remove the
        // owner from the plan (review #6).
        if(auto *flac = dynamic_cast<const TagLib::FLAC::File *>(file))
            return const_cast<TagLib::FLAC::File *>(flac)->ID3v2Tag(false) !=
                   nullptr;
        if(auto *tta = dynamic_cast<const TagLib::TrueAudio::File *>(file))
            return tta->hasID3v2Tag();
        if(dynamic_cast<const TagLib::RIFF::WAV::File *>(file))
            return true; // Both WAV union tags always exist in memory.
        return false;
    case TagKind::Ape:
        if(auto *mpeg = dynamic_cast<const TagLib::MPEG::File *>(file))
            return mpeg->hasAPETag();
        if(auto *ape = dynamic_cast<const TagLib::APE::File *>(file))
            return ape->hasAPETag();
        if(auto *mpc = dynamic_cast<const TagLib::MPC::File *>(file))
            return mpc->hasAPETag();
        if(auto *wavpack = dynamic_cast<const TagLib::WavPack::File *>(file))
            return wavpack->hasAPETag();
        return false;
    case TagKind::Id3v1:
        if(auto *mpeg = dynamic_cast<const TagLib::MPEG::File *>(file))
            return mpeg->hasID3v1Tag();
        if(auto *flac = dynamic_cast<const TagLib::FLAC::File *>(file))
            return const_cast<TagLib::FLAC::File *>(flac)->ID3v1Tag(false) !=
                   nullptr;
        if(auto *ape = dynamic_cast<const TagLib::APE::File *>(file))
            return ape->hasID3v1Tag();
        if(auto *mpc = dynamic_cast<const TagLib::MPC::File *>(file))
            return mpc->hasID3v1Tag();
        if(auto *tta = dynamic_cast<const TagLib::TrueAudio::File *>(file))
            return tta->hasID3v1Tag();
        if(auto *wavpack = dynamic_cast<const TagLib::WavPack::File *>(file))
            return wavpack->hasID3v1Tag();
        return false;
    case TagKind::Xiph:
        if(auto *flac = dynamic_cast<const TagLib::FLAC::File *>(file))
            return flac->hasXiphComment();
        return false;
    case TagKind::Info:
        // WAV always keeps an INFO tag object; an absent on-disk LIST block is
        // created on the next save, exactly as the old setProperties did.
        return dynamic_cast<const TagLib::RIFF::WAV::File *>(file) != nullptr;
    case TagKind::Diin:
        if(auto *dsdiff = dynamic_cast<const TagLib::DSDIFF::File *>(file))
            return dsdiff->hasDIINTag();
        return false;
    case TagKind::Other:
        return false;
    }
    return false;
}

/*! Physical entries apply_delta will actually walk, in plan order. */
std::vector<KeyDelta> affected_deltas(
    const TagLib::File *file, const std::vector<TagKind> &owners,
    const std::vector<KeyDelta> &physical)
{
    std::vector<KeyDelta> affected;
    affected.reserve(physical.size());
    for(const KeyDelta &entry : physical) {
        if(entry.kind == owners.front() ||
           secondary_tag_available(file, entry.kind))
            affected.push_back(entry);
    }
    return affected;
}

/*!
 * The tag-independent half of apply_ape_delta()'s preconditions.
 *
 * An APE-primary file with no APE tag legitimately reports a null tag, and the
 * old preflight skipped every entry for it — then apply created the tag,
 * mutated the title/ID3v1 and rejected the ONE invalid key, leaving a partial
 * write behind. Key representability does not depend on the tag existing
 * (review #5).
 */
DeltaError preflight_ape_key(const KeyDelta &entry)
{
    using namespace ape_delta_detail;
    const TagLib::String key = entry.key.upper();
    if(key.isEmpty())
        return make_error(DeltaError::NoWritableOwner, TagKind::Ape, key);
    const bool remove = entry.remove || entry.values.isEmpty();
    if(!remove && !TagLib::APE::Tag::checkKey(canonical_key(key)))
        return make_error(DeltaError::NoWritableOwner, TagKind::Ape, key);
    return DeltaError{};
}

/** Mirrors apply_ape_delta()'s collision check without mutating the tag. */
DeltaError preflight_ape(const TagLib::APE::Tag &tag, const KeyDelta &entry)
{
    using namespace ape_delta_detail;
    const TagLib::String key = entry.key.upper();
    const bool remove = entry.remove || entry.values.isEmpty();
    const TagLib::String canonical = canonical_key(key);
    for(const TagLib::String &candidate : candidate_keys(key)) {
        if(!tag.itemListMap().contains(candidate))
            continue;
        if(tag.itemListMap().value(candidate).type() != TagLib::APE::Item::Text &&
           !remove && candidate == canonical)
            return make_error(DeltaError::BinaryCollision, TagKind::Ape, key);
    }
    return DeltaError{};
}

/** Mirrors apply_id3v2_delta()'s unrepresentable grouped-frame check. */
DeltaError preflight_id3v2(const TagLib::ID3v2::Tag &tag,
                            const KeyDelta &entry,
                            const std::vector<std::string> &raw_frame_ids)
{
    using namespace id3v2_delta_detail;
    const TagLib::String key = entry.key.upper();
    if(key.isEmpty())
        return make_error(DeltaError::NoWritableOwner, TagKind::Id3v2, key);
    if(!is_grouped_key(key))
        return DeltaError{};

    const bool tipl =
        TagLib::ID3v2::TextIdentificationFrame::involvedPeopleMap().contains(key);
    const TagLib::ByteVector frameID =
        tipl ? TagLib::ByteVector("TIPL") : TagLib::ByteVector("TMCL");
    // The same save replays a pending raw edit for this ID after the delta;
    // the frames it replaces are not this mutation's concern.
    if(frame_id_pending(raw_frame_ids, frameID))
        return DeltaError{};
    const TagLib::String member =
        (tipl ? TagLib::ID3v2::TextIdentificationFrame::involvedPeopleMap().value(key)
              : key.substr(TagLib::ID3v2::Frame::instrumentPrefix.size()))
            .upper();
    for(const TagLib::ID3v2::Frame *frame : tag.frameList()) {
        if(frame->frameID() != frameID)
            continue;
        const auto *text =
            dynamic_cast<const TagLib::ID3v2::TextIdentificationFrame *>(frame);
        if(!text)
            continue;
        const TagLib::StringList fields = text->fieldList();
        if(!carries_member(fields, member))
            continue;
        const bool representable =
            tipl ? is_representable_tipl(fields) : is_representable_tmcl(fields);
        if(!representable)
            return make_error(DeltaError::NoWritableOwner, TagKind::Id3v2, key);
    }
    return DeltaError{};
}

using id3v1_detail::id3v1_applyable;

DeltaError preflight_entry(const TagLib::File *file, const KeyDelta &entry,
                           const std::vector<std::string> &raw_frame_ids)
{
    switch(entry.kind) {
    case TagKind::Id3v2: {
        TagLib::ID3v2::Tag *tag = id3v2_tag(mutable_file(file), false);
        return tag ? preflight_id3v2(*tag, entry, raw_frame_ids)
                   : DeltaError{};
    }
    case TagKind::Ape: {
        const DeltaError keyError = preflight_ape_key(entry);
        if(keyError.kind != DeltaError::None)
            return keyError;
        TagLib::APE::Tag *tag = ape_tag(mutable_file(file), false);
        return tag ? preflight_ape(*tag, entry) : DeltaError{};
    }
    case TagKind::Xiph: {
        const TagLib::String key = entry.key.upper();
        if(key.isEmpty() || !TagLib::Ogg::XiphComment::checkKey(key))
            return make_error(DeltaError::NoWritableOwner, TagKind::Xiph, key);
        return DeltaError{};
    }
    case TagKind::Info:
        if(!info_delta_detail::info_id_for_key(entry.key.upper()))
            return make_error(DeltaError::NoWritableOwner, TagKind::Info,
                              entry.key);
        return DeltaError{};
    case TagKind::Diin: {
        // The DIIN chunk carries exactly two fields, each ONE Latin-1 string.
        const TagLib::String key = entry.key.upper();
        if(key != "TITLE" && key != "ARTIST")
            return make_error(DeltaError::NoWritableOwner, TagKind::Diin,
                              entry.key);
        const bool remove = entry.remove || entry.values.isEmpty();
        if(!remove && (entry.values.size() != 1 ||
                       !delta_detail::diin_text_representable(
                           entry.values.front())))
            return make_error(DeltaError::NoWritableOwner, TagKind::Diin,
                              entry.key);
        return DeltaError{};
    }
    case TagKind::Id3v1:
        return id3v1_applyable(entry.key)
                   ? DeltaError{}
                   : make_error(DeltaError::NoWritableOwner, TagKind::Id3v1,
                                entry.key);
    case TagKind::Other:
        return make_error(DeltaError::NoWritableOwner, TagKind::Other,
                          entry.key);
    }
    return make_error(DeltaError::NoWritableOwner, TagKind::Other, entry.key);
}

/** ID3v1 holds one value per fixed field; the table already filters lists. */
DeltaError apply_id3v1_delta(TagLib::ID3v1::Tag &tag, const KeyDelta &entry)
{
    const TagLib::String key = entry.key.upper();
    if(!id3v1_applyable(key))
        return make_error(DeltaError::NoWritableOwner, TagKind::Id3v1, key);
    const bool remove = entry.remove || entry.values.isEmpty();
    const TagLib::String value = remove ? TagLib::String() : entry.values.front();
    const unsigned int number =
        remove ? 0U : static_cast<unsigned int>(value.toInt());
    if(key == "TITLE")
        tag.setTitle(value);
    else if(key == "ARTIST")
        tag.setArtist(value);
    else if(key == "ALBUM")
        tag.setAlbum(value);
    else if(key == "COMMENT")
        tag.setComment(value);
    else if(key == "GENRE")
        tag.setGenre(value);
    else if(key == "DATE")
        tag.setYear(number);
    else
        tag.setTrack(number);
    return DeltaError{};
}

/**
 * Targeted Xiph mutation: only the target key is replaced. [""] cannot be
 * stored by the pinned renderer (addField drops empty values), so it leaves
 * the entry untouched rather than collapsing into a removal, matching the
 * bounded one-shot-API semantics of the other tag types.
 */
DeltaError apply_xiph_delta(TagLib::Ogg::XiphComment &tag,
                            const KeyDelta &entry)
{
    const TagLib::String key = entry.key.upper();
    if(key.isEmpty() || !TagLib::Ogg::XiphComment::checkKey(key))
        return make_error(DeltaError::NoWritableOwner, TagKind::Xiph, key);
    if(entry.remove || entry.values.isEmpty()) {
        tag.removeFields(key);
        return DeltaError{};
    }
    if(entry.values.size() == 1 && entry.values.front().isEmpty())
        return DeltaError{};
    tag.removeFields(key);
    for(const TagLib::String &value : entry.values)
        tag.addField(key, value, false);
    return DeltaError{};
}

DeltaError apply_physical_entry(TagLib::File *file, const KeyDelta &entry,
                                bool create,
                                const std::vector<std::string> &raw_frame_ids)
{
    switch(entry.kind) {
    case TagKind::Id3v2: {
        TagLib::ID3v2::Tag *tag = id3v2_tag(file, create);
        return tag ? apply_id3v2_delta(*tag, entry, raw_frame_ids)
                   : make_error(DeltaError::NoWritableOwner, TagKind::Id3v2,
                                entry.key);
    }
    case TagKind::Ape: {
        TagLib::APE::Tag *tag = ape_tag(file, create);
        return tag ? apply_ape_delta(*tag, entry)
                   : make_error(DeltaError::NoWritableOwner, TagKind::Ape,
                                entry.key);
    }
    case TagKind::Id3v1: {
        TagLib::ID3v1::Tag *tag = id3v1_tag(file, create);
        return tag ? apply_id3v1_delta(*tag, entry)
                   : make_error(DeltaError::NoWritableOwner, TagKind::Id3v1,
                                entry.key);
    }
    case TagKind::Xiph: {
        TagLib::Ogg::XiphComment *tag = xiph_tag(file, create);
        return tag ? apply_xiph_delta(*tag, entry)
                   : make_error(DeltaError::NoWritableOwner, TagKind::Xiph,
                                entry.key);
    }
    case TagKind::Info: {
        TagLib::RIFF::Info::Tag *tag = info_tag(file);
        return tag ? apply_info_delta(*tag, entry)
                   : make_error(DeltaError::NoWritableOwner, TagKind::Info,
                                entry.key);
    }
    case TagKind::Diin: {
        auto *dsdiff = dynamic_cast<TagLib::DSDIFF::File *>(file);
        TagLib::DSDIFF::DIIN::Tag *tag =
            dsdiff ? dsdiff->DIINTag(create) : nullptr;
        if(!tag)
            return make_error(DeltaError::NoWritableOwner, TagKind::Diin,
                              entry.key);
        const bool remove = entry.remove || entry.values.isEmpty();
        // DIIN's renderer declares a character count but serializes Latin-1
        // through strlen; an unrepresentable value would be truncated. The
        // physical table already excludes it for logical entries; this guards
        // a targeted one.
        if(!remove && (entry.values.size() != 1 ||
                       !delta_detail::diin_text_representable(
                           entry.values.front())))
            return make_error(DeltaError::NoWritableOwner, TagKind::Diin,
                              entry.key);
        const TagLib::String value =
            remove ? TagLib::String() : entry.values.front();
        if(entry.key.upper() == "TITLE")
            tag->setTitle(value);
        else if(entry.key.upper() == "ARTIST")
            tag->setArtist(value);
        else
            return make_error(DeltaError::NoWritableOwner, TagKind::Diin,
                              entry.key);
        return DeltaError{};
    }
    case TagKind::Other:
        break;
    }
    return make_error(DeltaError::NoWritableOwner, entry.kind, entry.key);
}

/**
 * The union's seven basic scalars, each from its owning tag. TagLib's
 * save-time duplicate copies exactly these scalars into a newly created Xiph
 * block, so this is the pre-save set the bounded reconciliation must keep.
 */
TagLib::PropertyMap basic_read_projection(TagLib::File *file)
{
    return union_basic_read_projection(file);
}

/*!
 * Resolve entries that name the SAME physical field for one tag.
 *
 * APE maps both DATE and the legacy YEAR key to the single physical YEAR item
 * (apetag.cpp keyConversions). The typed surface writes DATE and then clears
 * YEAR so a stale legacy spelling cannot survive; on APE that clear renames
 * the canonical destination and erases the write. The canonical DATE write
 * wins (review #4).
 */
void resolve_physical_overlaps(std::vector<KeyDelta> &physical)
{
    bool apeDateWritten = false;
    for(const KeyDelta &entry : physical) {
        if(entry.kind == TagKind::Ape && entry.key.upper() == "DATE" &&
           !entry.remove && !entry.values.isEmpty()) {
            apeDateWritten = true;
            break;
        }
    }
    if(!apeDateWritten)
        return;
    physical.erase(
        std::remove_if(physical.begin(), physical.end(),
                       [](const KeyDelta &entry) {
                           return entry.kind == TagKind::Ape &&
                                  entry.key.upper() == "YEAR" &&
                                  (entry.remove || entry.values.isEmpty());
                       }),
        physical.end());
}

/** The physical plan preflight and apply MUST agree on: expand, prune, resolve. */
std::vector<KeyDelta> physical_plan(const TagLib::File *file,
                                    const Delta &delta)
{
    const std::vector<TagKind> owners = owning_tags(file);
    if(owners.empty())
        return {};
    std::vector<KeyDelta> affected = affected_deltas(
        file, owners, physical_deltas(file, delta));
    resolve_physical_overlaps(affected);
    return affected;
}

} // namespace

/**
 * The physical ID3v2 frame ID that backs a basic PropertyMap key, if any.
 * One table for the executor's fill suppression and the ID3v1 decisions.
 */
const char *basic_key_frame_id(const TagLib::String &upperKey)
{
    static constexpr const char *kMapped[][2] = {
        {"TITLE", "TIT2"},  {"ARTIST", "TPE1"}, {"ALBUM", "TALB"},
        {"COMMENT", "COMM"}, {"GENRE", "TCON"}, {"DATE", "TDRC"},
        {"TRACKNUMBER", "TRCK"},
    };
    for(const auto &[key, id] : kMapped) {
        if(upperKey == key)
            return id;
    }
    return nullptr;
}

namespace {

/** Record one applied physical entry's effects. */
void record_entry_effect(const KeyDelta &entry, PhysicalEffects &effects)
{
    effects.any = true;
    if(entry.kind == TagKind::Ape) {
        effects.apeDirty = true;
        return;
    }
    if(entry.kind == TagKind::Id3v2) {
        if(const char *id = basic_key_frame_id(entry.key.upper()))
            effects.suppressedId3v2Fills.push_back(id);
        return;
    }
    if(entry.kind != TagKind::Id3v1)
        return;
    effects.id3v1Dirty = true;
    const TagLib::String key = entry.key.upper();
    if(key == "COMMENT" || key == "TRACKNUMBER")
        effects.id3v1CommentOrTrack = true;
    if(key == "TRACKNUMBER")
        effects.id3v1TrackMutation = true;
}

/** Preflight the single-tag entries (the union contract does not apply). */
DeltaError preflight_single_tag_entries(const TagLib::File *file,
                                        const std::vector<KeyDelta> &entries)
{
    if(entries.empty())
        return DeltaError{};
    TagLib::Tag *tag = file->tag();
    if(!tag) {
        return make_error(DeltaError::NoWritableOwner, TagKind::Other,
                          entries.front().key);
    }
    if(auto *id3v2 = dynamic_cast<TagLib::ID3v2::Tag *>(tag)) {
        for(const KeyDelta &entry : entries) {
            const DeltaError error = preflight_id3v2(*id3v2, entry, {});
            if(error.kind != DeltaError::None)
                return error;
        }
        return DeltaError{};
    }
    if(dynamic_cast<TagLib::Ogg::XiphComment *>(tag)) {
        for(const KeyDelta &entry : entries) {
            const TagLib::String key = entry.key.upper();
            if(key.isEmpty() || !TagLib::Ogg::XiphComment::checkKey(key))
                return make_error(DeltaError::NoWritableOwner,
                                  TagKind::Xiph, entry.key);
        }
        return DeltaError{};
    }
    // ASF and Matroska address every nonempty key directly.
    if(dynamic_cast<TagLib::ASF::Tag *>(tag) ||
       dynamic_cast<TagLib::Matroska::Tag *>(tag)) {
        for(const KeyDelta &entry : entries) {
            if(entry.key.upper().isEmpty())
                return make_error(DeltaError::NoWritableOwner,
                                  TagKind::Other, entry.key);
        }
    }
    return DeltaError{};
}

/** Apply one single-tag file's logical entries to its one tag object. */
DeltaError apply_single_tag_entries(TagLib::File *file, TagLib::Tag *tag,
                                    const std::vector<KeyDelta> &entries,
                                    PhysicalEffects &effects)
{
    if(entries.empty())
        return DeltaError{};
    if(auto *id3v2 = dynamic_cast<TagLib::ID3v2::Tag *>(tag)) {
        for(const KeyDelta &entry : entries) {
            const DeltaError error = apply_id3v2_delta(*id3v2, entry, {});
            if(error.kind != DeltaError::None)
                return error;
            effects.any = true;
        }
        return DeltaError{};
    }
    if(auto *xiph = dynamic_cast<TagLib::Ogg::XiphComment *>(tag)) {
        for(const KeyDelta &entry : entries) {
            const DeltaError error = apply_xiph_delta(*xiph, entry);
            if(error.kind != DeltaError::None)
                return error;
            effects.any = true;
        }
        return DeltaError{};
    }
    if(auto *asf = dynamic_cast<TagLib::ASF::Tag *>(tag)) {
        for(const KeyDelta &entry : entries) {
            if(!apply_asf_delta(*asf, entry, effects.asfWrites))
                return make_error(DeltaError::NoWritableOwner,
                                  TagKind::Other, entry.key);
            effects.any = true;
        }
        return DeltaError{};
    }
    if(auto *matroska = dynamic_cast<TagLib::Matroska::Tag *>(tag)) {
        for(const KeyDelta &entry : entries) {
            if(!apply_matroska_delta(*matroska, entry))
                return make_error(DeltaError::NoWritableOwner,
                                  TagKind::Other, entry.key);
            effects.any = true;
        }
        return DeltaError{};
    }

    // A generic replace-style tag class whose property map IS this one tag.
    // There is no multi-tag projection to leak and no pair-owned record on
    // these classes (ASF and Matroska never reach here), so the delta merges
    // into the tag's own current map.
    TagLib::PropertyMap properties = file->properties();
    for(const KeyDelta &entry : entries) {
        const TagLib::String key = entry.key.upper();
        if(entry.remove || entry.values.isEmpty())
            properties.erase(key);
        else
            properties[key] = entry.values;
        effects.any = true;
    }
    file->setProperties(properties);
    return DeltaError{};
}

} // namespace

DeltaError build_physical_plan(TagLib::File *file, Delta &delta,
                               PhysicalPlan &plan)
{
    plan = PhysicalPlan{};
    if(!file)
        return DeltaError{};
    plan.owners = owning_tags(file);
    plan.rawFrameIds = delta.raw_frame_ids;

    if(plan.owners.empty()) {
        // A single-tag format's logical entries are applied to its one tag
        // object; there is no owner expansion.
        plan.entries = delta.entries;
        if(const DeltaError error =
               preflight_single_tag_entries(file, delta.entries);
           error.kind != DeltaError::None)
            return error;
    }
    else {
        plan.entries = physical_plan(file, delta);
        // Two-phase: walk every affected physical entry before any mutation,
        // so a collision in the last tag cannot follow a write to the first.
        for(const KeyDelta &entry : plan.entries) {
            const DeltaError error =
                preflight_entry(file, entry, delta.raw_frame_ids);
            if(error.kind != DeltaError::None)
                return error;
        }
    }
    return DeltaError{};
}

PhysicalEffects execute_physical_plan(TagLib::File *file,
                                      const PhysicalPlan &plan)
{
    PhysicalEffects effects;
    if(!file) {
        effects.error = make_error(DeltaError::NoWritableOwner,
                                   TagKind::Other, TagLib::String());
        return effects;
    }

    if(!plan.owners.empty()) {
        for(const KeyDelta &entry : plan.entries) {
            // build_physical_plan() preflighted the plan; an error here is a
            // dispatcher bug, but it must still surface.
            const DeltaError error = apply_physical_entry(
                file, entry, entry.kind == plan.owners.front(),
                plan.rawFrameIds);
            if(error.kind != DeltaError::None) {
                effects.error = error;
                return effects;
            }
            record_entry_effect(entry, effects);
        }
    }
    else if(!plan.entries.empty()) {
        TagLib::Tag *tag = file->tag();
        if(!tag) {
            effects.error = make_error(DeltaError::NoWritableOwner,
                                       TagKind::Other,
                                       plan.entries.front().key);
            return effects;
        }
        const DeltaError error =
            apply_single_tag_entries(file, tag, plan.entries, effects);
        if(error.kind != DeltaError::None) {
            effects.error = error;
            return effects;
        }
    }

    // A pending raw ID3v2 write/removal is this save's final word for that
    // frame, so the duplicate fill must not recreate or overwrite it
    // (taglib-b67 / Task 10).
    effects.suppressedId3v2Fills.insert(effects.suppressedId3v2Fills.end(),
                                        plan.rawFrameIds.begin(),
                                        plan.rawFrameIds.end());
    return effects;
}

void absorb_effects(PhysicalEffects &into, const PhysicalEffects &from)
{
    into.any = into.any || from.any;
    into.apeDirty = into.apeDirty || from.apeDirty;
    into.id3v1Dirty = into.id3v1Dirty || from.id3v1Dirty;
    into.id3v1CommentOrTrack =
        into.id3v1CommentOrTrack || from.id3v1CommentOrTrack;
    into.id3v1TrackMutation =
        into.id3v1TrackMutation || from.id3v1TrackMutation;
    into.suppressedId3v2Fills.insert(into.suppressedId3v2Fills.end(),
                                     from.suppressedId3v2Fills.begin(),
                                     from.suppressedId3v2Fills.end());
    into.asfWrites.insert(into.asfWrites.end(), from.asfWrites.begin(),
                          from.asfWrites.end());
    if(from.error.kind != DeltaError::None)
        into.error = from.error;
}

namespace {

ApplyResult result_from_effects(const PhysicalEffects &effects)
{
    ApplyResult result;
    result.error = effects.error;
    result.applied.any = effects.any;
    result.applied.apeDirty = effects.apeDirty;
    result.applied.id3v1Dirty = effects.id3v1Dirty;
    return result;
}

} // namespace

DeltaError preflight_delta(const TagLib::File *file, const Delta &delta)
{
    if(!file)
        return DeltaError{};
    // The union dispatcher's contract: a single-tag format is applied by
    // apply_single_tag_delta(), never here (the native table tests pin it).
    if(owning_tags(file).empty() && !delta.entries.empty()) {
        return make_error(DeltaError::NoWritableOwner, TagKind::Other,
                          delta.entries.front().key);
    }
    Delta planned = delta;
    PhysicalPlan plan;
    return build_physical_plan(mutable_file(file), planned, plan);
}

PhysicalEffects apply_owner_deltas(
    TagLib::File *file, const std::vector<OwnerDelta> &deltas,
    const std::vector<std::string> &mp4Names)
{
    PhysicalEffects effects;
    if(!file || deltas.empty())
        return effects;
    const std::vector<OwnerInfo> owners = owner_infos(file);
    const std::vector<TagKind> unionOwners = owning_tags(file);
    Delta unionDelta;
    Delta singleDelta;
    TagLib::PropertyMap mp4Props;
    bool mp4 = false;
    bool pairKeys = false;
    for(const OwnerDelta &delta : deltas) {
        const OwnerInfo *info = nullptr;
        for(const OwnerInfo &candidate : owners) {
            if(candidate.name == delta.owner) {
                info = &candidate;
                break;
            }
        }
        if(info == nullptr) {
            effects.error = make_error(DeltaError::NoWritableOwner,
                                       TagKind::Other, delta.key);
            return effects;
        }
        const bool remove = delta.values.isEmpty();
        const TagLib::String upper = delta.key.upper();
        if(upper == "TRACKNUMBER" || upper == "TRACKTOTAL" ||
           upper == "DISCNUMBER" || upper == "DISCTOTAL" ||
           upper == "TOTALTRACKS" || upper == "TOTALDISCS")
            pairKeys = true;
        if(std::string(info->name) == "MP4") {
            mp4 = true;
            if(remove)
                mp4Props.erase(upper);
            else
                mp4Props.replace(upper, delta.values);
            continue;
        }
        if(unionOwners.empty()) {
            singleDelta.entries.push_back(
                KeyDelta{TagKind::Other, upper, delta.values, remove, false});
        }
        else {
            // A structure diff stages a property write on every owner its
            // format names; an owner that cannot represent the key or value
            // omits it (the text owner carries the write) exactly as the
            // logical expansion does. Only a secondary owner may omit: the
            // primary is the write's last resort, so its rejection surfaces.
            const KeyDelta entry{info->kind, upper, delta.values, remove,
                                 false};
            if(!info->primary && owner_omits_entry(info->kind, entry))
                continue;
            unionDelta.entries.push_back(entry);
        }
    }
    if(mp4) {
        apply_mp4_written_properties(file, mp4Props, mp4Names);
        effects.any = true;
    }
    Delta &planDelta =
        unionDelta.entries.empty() ? singleDelta : unionDelta;
    if(!planDelta.entries.empty()) {
        PhysicalPlan plan;
        effects.error = build_physical_plan(file, planDelta, plan);
        if(effects.error.kind == DeltaError::None) {
            const PhysicalEffects executed = execute_physical_plan(file, plan);
            absorb_effects(effects, executed);
            effects.error = executed.error;
        }
    }
    // A changed pair component suppresses the v1 -> v2 duplicate fill for its
    // frame; the diff, not an intent record, is the evidence.
    if(pairKeys && dynamic_cast<TagLib::MPEG::File *>(file) != nullptr) {
        const char *frames[] = {"TRCK", "TPOS"};
        for(const char *frame : frames) {
            if(std::find(effects.suppressedId3v2Fills.begin(),
                         effects.suppressedId3v2Fills.end(),
                         frame) == effects.suppressedId3v2Fills.end())
                effects.suppressedId3v2Fills.emplace_back(frame);
        }
    }
    return effects;
}

ApplyResult apply_delta(TagLib::File *file, const Delta &delta)
{
    ApplyResult result;
    if(!file)
        return result;
    if(owning_tags(file).empty() && !delta.entries.empty()) {
        result.error = make_error(DeltaError::NoWritableOwner, TagKind::Other,
                                  delta.entries.front().key);
        return result;
    }
    Delta planned = delta;
    PhysicalPlan plan;
    result.error = build_physical_plan(file, planned, plan);
    if(result.error.kind != DeltaError::None || plan.empty())
        return result;
    return result_from_effects(execute_physical_plan(file, plan));
}

ApplyResult apply_single_tag_delta(TagLib::File *file, const Delta &delta)
{
    ApplyResult result;
    if(!file)
        return result;
    Delta planned = delta;
    PhysicalPlan plan;
    result.error = build_physical_plan(file, planned, plan);
    if(result.error.kind != DeltaError::None || plan.empty())
        return result;
    return result_from_effects(execute_physical_plan(file, plan));
}

/* ---- one render pipeline, shared by all three native save routes ---- */

namespace {

/*!
 * Save an MPEG file, choosing the Duplicate mode from the physical effects.
 *
 * Three distinct cases need DoNotDuplicate, and they are NOT interchangeable:
 *
 *  - taglib-b67 (`raw_frames_written`): a raw write to an ID3v1-mapped frame ID
 *    must skip the sync ENTIRELY. An UnknownFrame is unreadable to Tag's typed
 *    getters, so any sync — including the lossless one below — reads "" and
 *    clobbers the raw bytes.
 *  - taglib-9m0w: a TRCK/TDRC that merely narrows to 0 ("A1", "unknown") is
 *    deleted by TagLib's pass, so an equivalent pass runs first and suppresses
 *    TagLib's; the sync still has a job in both directions.
 *  - Task 10: `suppressed_fills` names fields an explicit delta touched and
 *    ID3v2 frame IDs a raw write/removal touched. TagLib's pass would fill an
 *    empty target from ID3v1, recreating a raw-removed frame or overwriting a
 *    delta-written empty value; the lossless variant skips only those v1 -> v2
 *    fills and keeps the v2 -> v1 sync.
 */
bool save_mpeg_with_duplicate_control(
    TagLib::MPEG::File *mpeg, TagLib::ID3v2::Version version,
    bool raw_frames_written, const std::vector<std::string> &suppressed_fills,
    bool suppress_id3v1_track)
{
    using MPEG = TagLib::MPEG::File;
    if(raw_frames_written) {
        return mpeg->save(MPEG::AllTags, TagLib::File::StripOthers, version,
                          TagLib::File::DoNotDuplicate);
    }
    if(!suppressed_fills.empty() || suppress_id3v1_track ||
       id3_duplicate_would_destroy(mpeg)) {
        duplicate_id3_tags_losslessly(mpeg, suppressed_fills,
                                      suppress_id3v1_track);
        return mpeg->save(MPEG::AllTags, TagLib::File::StripOthers, version,
                          TagLib::File::DoNotDuplicate);
    }
    return mpeg->save(MPEG::AllTags, TagLib::File::StripOthers, version,
                      TagLib::File::Duplicate);
}

/*!
 * Save keeping MPEG's ID3v1<->ID3v2 sync from destroying tag data.
 *
 * The mask is ID3v2 plus APE when the effects report an APE mutation: without
 * the APE bit the in-memory mutation would be silently discarded. "keep"
 * leaves ID3v1 alone and "remove" strips it explicitly.
 */
bool save_file_preserving_id3(TagLib::File *file, bool raw_frames_written,
                              const Id3SaveOptions &opts,
                              const PhysicalEffects &effects,
                              bool suppress_id3v1_track)
{
    auto *mpeg = dynamic_cast<TagLib::MPEG::File *>(file);
    if(!mpeg)
        return file->save();  // save options are MP3-only

    const int masked_tags = TagLib::MPEG::File::ID3v2 |
                            (effects.apeDirty ? TagLib::MPEG::File::APE : 0);
    if(opts.explicit_any()) {
        const auto version = opts.version == 3 ? TagLib::ID3v2::v3
                                               : TagLib::ID3v2::v4;
        switch(opts.id3v1_mode) {
        case 2:  // remove: strip ID3v1, then write ID3v2 (+disk-dirty APE)
            mpeg->strip(TagLib::MPEG::File::ID3v1);
            return mpeg->save(masked_tags, TagLib::File::StripNone, version,
                              TagLib::File::DoNotDuplicate);
        case 1:  // keep: write ID3v2 (+disk-dirty APE), leave ID3v1 alone
            return mpeg->save(masked_tags, TagLib::File::StripNone, version,
                              TagLib::File::DoNotDuplicate);
        case 0:
        default:  // write: sync ID3v1 from ID3v2 (default behavior)
            return save_mpeg_with_duplicate_control(
                mpeg, version, raw_frames_written,
                effects.suppressedId3v2Fills, suppress_id3v1_track);
        }
    }

    // No explicit options: the historical AllTags save, with the Duplicate
    // pass replaced or kept as the pending state requires.
    return save_mpeg_with_duplicate_control(
        mpeg, TagLib::ID3v2::v4, raw_frames_written,
        effects.suppressedId3v2Fills, suppress_id3v1_track);
}

} // namespace

bool render_save(RenderRequest &request)
{
    if(!request.file)
        return false;
    // §B7: capture the intended physical Xiph pair fields (values AND
    // intended absence) immediately before the first save, whose duplicate
    // pass may rewrite them.
    if(request.flac.active && !request.flac.hadXiph) {
        auto *flac = dynamic_cast<TagLib::FLAC::File *>(request.file);
        if(!flac)
            return false;
        capture_flac_no_xiph_pairs(request.flac, flac);
    }

    static const PhysicalEffects kNoEffects;
    const PhysicalEffects &effects =
        request.effects ? *request.effects : kNoEffects;
    // The structure diff names every owner it changed; an unchanged ID3v1
    // track byte is not a fill target the duplicate pass may invent.
    const bool suppress_id3v1_track = false;

    // ASF multi-value attributes are rotated by TagLib's render+parse
    // (ECDO/MLO split); the guard compensates for the CALLER-supplied trailing
    // values only (taglib-ilrg). Inert for every other format. Scoped so it
    // destructs before the caller reparses the destination.
    ASFMultiValueRotationGuard asf_guard(request.file, effects.asfWrites);
    return save_file_preserving_id3(request.file, request.rawFramesWritten,
                                    request.id3, effects,
                                    suppress_id3v1_track);
}

bool render_settle(const RenderRequest &request, SavedOutput &output)
{
    bool id3v1_survived = output.id3v1Survived();
    if(request.flac.active && !request.flac.hadXiph) {
        TagLib::FLAC::File *flac = output.flacForReconcile();
        if(!flac || !reconcile_flac_no_xiph(flac, request.flac))
            return false;
        id3v1_survived = has_physical_id3v1(flac);
    }
    static const PhysicalEffects kNoEffects;
    const PhysicalEffects &effects =
        request.effects ? *request.effects : kNoEffects;
    // §B6: the restore follows the physical ID3v1 mutation record only. A
    // logical comment the owner excluded (multi-value) or a raw ID3v2 TRCK
    // edit is not a physical ID3v1 mutation and must not authorize the v1.1
    // layout change.
    if(request.restoreId3v1Region && !effects.id3v1CommentOrTrack &&
       id3v1_survived)
        (void)output.restoreId3v1Region(request.id3v1Region);
    return true;
}

bool render_and_save(RenderRequest request, SavedOutput &output)
{
    return render_save(request) && render_settle(request, output);
}

namespace {

/**
 * The physical Xiph fields and aliases each pair family owns (plan §C). The
 * pair planner writes the canonical key and removes its aliases, so the
 * captured intent covers both spellings.
 */
constexpr const char *kXiphTrackPairKeys[] = {
    "TRACKNUMBER", "TRACKNUM", "TRACKTOTAL", "TOTALTRACKS",
};
constexpr const char *kXiphDiscPairKeys[] = {
    "DISCNUMBER", "DISCTOTAL", "TOTALDISCS",
};

bool same_values(const TagLib::StringList &a, const TagLib::StringList &b)
{
    if(a.size() != b.size())
        return false;
    for(unsigned int i = 0; i < a.size(); ++i) {
        if(a[i] != b[i])
            return false;
    }
    return true;
}

void capture_pair_family(TagLib::PropertyMap &out,
                         const TagLib::Ogg::XiphComment *xiph,
                         const char *const *keys, size_t count)
{
    for(size_t i = 0; i < count; ++i) {
        const TagLib::String key(keys[i]);
        const TagLib::StringList values =
            xiph ? xiph->fieldListMap().value(key) : TagLib::StringList();
        if(!values.isEmpty())
            out.insert(key, values);
    }
}

/**
 * Set one family's captured pair state exactly. A key absent from the
 * captured map is intended absence. Returns whether anything changed.
 */
bool restore_pair_family(TagLib::Ogg::XiphComment &xiph,
                         const FlacNoXiphState &state,
                         const char *const *keys, size_t count)
{
    bool changed = false;
    for(size_t i = 0; i < count; ++i) {
        const TagLib::String key(keys[i]);
        const TagLib::StringList intended = state.intended_pairs.value(key);
        if(same_values(xiph.fieldListMap().value(key),
                                         intended))
            continue;
        KeyDelta delta{TagKind::Xiph, key, intended, intended.isEmpty()};
        if(apply_xiph_delta(xiph, delta).kind == DeltaError::None)
            changed = true;
    }
    return changed;
}

} // namespace

void update_flac_no_xiph_intent(FlacNoXiphState &state, const Delta &delta)
{
    if(!state.active || state.hadXiph)
        return;
    for(const KeyDelta &entry : delta.entries) {
        const TagLib::String key = entry.key.upper();
        if(!delta_detail::is_basic_field(key))
            continue;
        if(entry.remove || entry.values.isEmpty())
            state.intended_basics.erase(key);
        else
            // REPLACE, not insert: PropertyMap::insert appends to an existing
            // key, which would fuse the pre-save value and the delta's.
            state.intended_basics.replace(key, entry.values);
    }
}

void capture_flac_no_xiph_pairs(FlacNoXiphState &state,
                                TagLib::FLAC::File *file)
{
    if(!state.active || state.hadXiph || !file)
        return;
    const TagLib::Ogg::XiphComment *xiph = file->xiphComment(false);
    state.intended_pairs.clear();
    capture_pair_family(state.intended_pairs, xiph, kXiphTrackPairKeys,
                        sizeof(kXiphTrackPairKeys) /
                            sizeof(kXiphTrackPairKeys[0]));
    capture_pair_family(state.intended_pairs, xiph, kXiphDiscPairKeys,
                        sizeof(kXiphDiscPairKeys) /
                            sizeof(kXiphDiscPairKeys[0]));
}

FlacNoXiphState record_flac_no_xiph(const TagLib::FLAC::File *file,
                                    const Delta &delta)
{
    FlacNoXiphState state;
    if(!file)
        return state;
    state.active = true;
    // An existing on-disk Xiph block means no duplicate pass, so the
    // reconciliation is inert and the property-map walk is pure cost.
    state.hadXiph = file->hasXiphComment();
    if(state.hadXiph)
        return state;
    state.pre_save_basics =
        basic_read_projection(mutable_file(file));
    state.intended_basics = state.pre_save_basics;
    update_flac_no_xiph_intent(state, delta);
    return state;
}

bool reconcile_flac_no_xiph(TagLib::FLAC::File *file,
                            const FlacNoXiphState &state)
{
    if(!file || !state.active || state.hadXiph)
        return true;
    TagLib::Ogg::XiphComment *xiph = file->xiphComment(false);
    if(!xiph)
        return false;

    bool changed = false;
    // properties() returns a copy, so removal during the decision is safe.
    TagLib::StringList leaked;
    for(const auto &[key, values] : xiph->properties()) {
        (void)values;
        if(delta_detail::is_basic_field(key) &&
           !state.intended_basics.contains(key))
            leaked.append(key);
    }
    for(const TagLib::String &key : leaked) {
        xiph->removeFields(key);
        changed = true;
    }
    // Tag::duplicate copies the union SCALARS through Xiph's scalar setters:
    // setYear(0) DELETES a DATE that narrows to zero (xiphcomment.cpp:162-169)
    // and a secondary year can replace a literal ["0"]/["unknown"]. Restore
    // every intended basic's exact physical representation, not just its key
    // presence. TRACKNUMBER stays with the pair restoration below (its aliases
    // and number/total shape are that machinery's contract).
    const TagLib::String trackKey("TRACKNUMBER");
    for(const auto &[key, values] : state.intended_basics) {
        if(key == trackKey)
            continue;
        if(same_values(xiph->fieldListMap().value(key),
                                         values))
            continue;
        KeyDelta restore{TagKind::Xiph, key, values, values.isEmpty()};
        if(apply_xiph_delta(*xiph, restore).kind == DeltaError::None)
            changed = true;
    }
    // Plan §B7: the duplicate pass also ran Xiph's SCALAR track setter, which
    // deletes a written number that parses to 0 and invents a numerator for a
    // total-only write. Restore the captured physical pair fields exactly --
    // including intended absence -- for every family the delta touched. This
    // runs after the basic removal because TRACKNUMBER is also a basic field.
    changed = restore_pair_family(*xiph, state, kXiphTrackPairKeys,
                                  sizeof(kXiphTrackPairKeys) /
                                      sizeof(kXiphTrackPairKeys[0])) ||
              changed;
    changed = restore_pair_family(*xiph, state, kXiphDiscPairKeys,
                                  sizeof(kXiphDiscPairKeys) /
                                      sizeof(kXiphDiscPairKeys[0])) ||
              changed;
    if(!changed)
        return true;
    // The second save sees an on-disk Xiph block, so Tag::duplicate does not
    // run and the restoration sticks.
    return file->save();
}

} // namespace taglib_wasm
