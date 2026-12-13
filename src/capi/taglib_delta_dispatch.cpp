#include "taglib_delta_dispatch.h"

#include "taglib_ape_delta.h"
#include "taglib_asf_properties.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v2_delta.h"
#include "taglib_info_delta.h"
#include "taglib_matroska_delta.h"
#include "taglib_read_fallbacks.h"

#include <apefile.h>
#include <apetag.h>
#include <commentsframe.h>
#include <dsdifffile.h>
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

bool id3v1_applyable(const TagLib::String &key)
{
    const TagLib::String upper = key.upper();
    return upper == "TITLE" || upper == "ARTIST" || upper == "ALBUM" ||
           upper == "COMMENT" || upper == "GENRE" || upper == "DATE" ||
           upper == "TRACKNUMBER";
}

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

/** The merged basic projection the read path reports (union + fallbacks). */
TagLib::PropertyMap basic_read_projection(TagLib::File *file)
{
    TagLib::PropertyMap properties = file->properties();
    merge_secondary_tag_fallbacks(file, properties);
    TagLib::PropertyMap basics;
    for(const auto &[key, values] : properties) {
        if(delta_detail::is_basic_field(key))
            basics.insert(key, values);
    }
    return basics;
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

DeltaError preflight_delta(const TagLib::File *file, const Delta &delta)
{
    if(delta.entries.empty())
        return DeltaError{};
    const std::vector<TagKind> owners = owning_tags(file);
    if(owners.empty()) {
        return make_error(DeltaError::NoWritableOwner, TagKind::Other,
                          delta.entries.front().key);
    }

    const std::vector<KeyDelta> affected = physical_plan(file, delta);
    // Two-phase: walk every affected physical entry before apply_delta()
    // mutates anything, so a collision in the last tag cannot follow a write
    // to the first.
    for(size_t i = 0; i < affected.size(); ++i) {
        const DeltaError error =
            preflight_entry(file, affected[i], delta.raw_frame_ids);
        if(error.kind != DeltaError::None)
            return error;
    }
    return DeltaError{};
}

ApplyResult apply_delta(TagLib::File *file, const Delta &delta)
{
    ApplyResult result;
    result.error = preflight_delta(file, delta);
    if(result.error.kind != DeltaError::None || delta.entries.empty())
        return result;

    const std::vector<TagKind> owners = owning_tags(file);
    if(owners.empty()) {
        result.error = make_error(DeltaError::NoWritableOwner, TagKind::Other,
                                  delta.entries.front().key);
        return result;
    }
    const std::vector<KeyDelta> affected = physical_plan(file, delta);
    for(const KeyDelta &entry : affected) {
        // preflight_delta() established a clean plan; an error here is a
        // dispatcher bug, but it must still surface rather than be swallowed.
        const DeltaError error =
            apply_physical_entry(file, entry, entry.kind == owners.front(),
                                 delta.raw_frame_ids);
        if(error.kind != DeltaError::None) {
            result.error = error;
            return result;
        }
        result.applied.any = true;
        if(entry.kind == TagKind::Ape)
            result.applied.apeDirty = true;
        else if(entry.kind == TagKind::Id3v1)
            result.applied.id3v1Dirty = true;
    }
    return result;
}

TagLib::Tag *owner_tag(TagLib::File *file, TagKind kind);

/**
 * Targeted removals of a literal spelling of the pair total on each owner.
 *
 * A total the caller supplies is CONSUMED into the pair value; a literal
 * TRACKTOTAL (TXXX, an APE item) is then obsolete. Cleaning it up cannot be
 * left to the ordinary logical expansion because TRACKTOTAL is not one of the
 * seven basic fields, so it would reach only the primary tag. The same cleanup
 * is needed whether the total arrives alone (plan_pair_totals' older path) or
 * beside a stated numerator (where merge_intpair_delta erases the entry).
 */
std::vector<KeyDelta> literal_total_removals(
    TagLib::File *file, const std::vector<TagKind> &owners, bool everyOwner,
    const char *totalKey)
{
    std::vector<KeyDelta> removals;
    for(TagKind kind : owners) {
        if(!everyOwner && kind != owners.front())
            continue;
        TagLib::Tag *tag = owner_tag(file, kind);
        if(!tag)
            continue;
        if(!tag->properties().contains(totalKey))
            continue;
        KeyDelta cleanup;
        cleanup.kind = kind;
        cleanup.key = TagLib::String(totalKey);
        cleanup.remove = true;
        removals.push_back(cleanup);
    }
    return removals;
}

/*! The union tag object for one owner kind, or null when the file has none. */
TagLib::Tag *owner_tag(TagLib::File *file, TagKind kind)
{
    switch(kind) {
    case TagKind::Id3v2: return id3v2_tag(file, false);
    case TagKind::Ape:   return ape_tag(file, false);
    case TagKind::Id3v1: return id3v1_tag(file, false);
    case TagKind::Xiph:  return xiph_tag(file, false);
    case TagKind::Info:  return info_tag(file);
    case TagKind::Diin:
    case TagKind::Other:
        return nullptr;
    }
    return nullptr;
}

DeltaError plan_pair_totals(TagLib::File *file, Delta &delta)
{
    if(!file)
        return DeltaError{};
    const std::vector<TagKind> owners = owning_tags(file);
    if(owners.empty())
        return DeltaError{};

    auto indexOf = [&delta](const char *key) -> int {
        for(size_t i = 0; i < delta.entries.size(); ++i) {
            if(delta.entries[i].key.upper() == key)
                return static_cast<int>(i);
        }
        return -1;
    };
    auto plan = [&delta, &indexOf, file, &owners](const char *numberKey,
                                                  const char *totalKey,
                                                  const char *frameId,
                                                  bool everyOwner) {
        DeltaError error;
        const int totalIndex = indexOf(totalKey);
        if(totalIndex < 0)
            return error;
        const KeyDelta total = delta.entries[totalIndex];
        const bool clear = total.remove || total.values.isEmpty();
        if(!clear && total.values.size() > 1) {
            // Which total? Guessing would silently drop the others.
            error.kind = DeltaError::AmbiguousValue;
            error.tag = owners.front();
            error.key = TagLib::String(totalKey);
            return error;
        }
        const TagLib::String totalValue =
            clear ? TagLib::String() : total.values.front();
        // A stated numerator (including an explicit clear) is a basic-field
        // write: merge_intpair_delta() owns the fold and every owner receives
        // it through the normal expansion. The total is still consumed into
        // that fold, so every literal spelling of it is obsolete on every
        // owner — the surface TXXX:TRACKTOTAL survived exactly this way when
        // the numerator arrived in a later map write (third review).
        if(indexOf(numberKey) >= 0) {
            const std::vector<KeyDelta> cleanups =
                literal_total_removals(mutable_file(file), owners, everyOwner,
                                       totalKey);
            delta.entries.insert(delta.entries.end(), cleanups.begin(),
                                 cleanups.end());
            return error;
        }
        // A pending raw replacement/removal for the frame that stores this
        // pair is the same save's final word for the numerator (WASI decodes
        // raw IDs before applying the delta); reading the physical frames it
        // replaces would reject the edit on one backend only.
        const bool rawPairPending = id3v2_delta_detail::frame_id_pending(
            delta.raw_frame_ids, TagLib::ByteVector(frameId));

        // One targeted write per owner that STATES a numerator, using that
        // owner's own number. The merged read projection must never supply it
        // (that is what copied ID3v2's "3" into APEv2's TRACK 7). ID3v1 has a
        // one-byte track field and no total, so a denominator-only change must
        // leave it alone. DISCNUMBER is not one of the seven basic fields, so
        // the ordinary ownership rule confines a disc total to the primary
        // property-map tag (never a secondary APE DISC).
        std::vector<KeyDelta> targeted = literal_total_removals(
            mutable_file(file), owners, everyOwner, totalKey);
        bool statesNumber = false;
        for(TagKind kind : owners) {
            if(!everyOwner && kind != owners.front())
                continue;
            if(kind == TagKind::Id3v1)
                continue;
            TagLib::Tag *tag = owner_tag(mutable_file(file), kind);
            if(!tag)
                continue;
            if(kind == TagKind::Id3v2 && rawPairPending)
                continue;
            const TagLib::PropertyMap properties = tag->properties();
            const TagLib::StringList values = properties.value(numberKey);
            if(values.isEmpty())
                continue;
            if(values.size() > 1) {
                // "Its own numerator" does not exist; collapsing to the first
                // number silently loses the others.
                error.kind = DeltaError::AmbiguousValue;
                error.tag = kind;
                error.key = TagLib::String(numberKey);
                return error;
            }
            const TagLib::String value = values.front();
            const int slash = value.find("/");
            const TagLib::String numerator =
                slash == -1 ? value : value.substr(0, slash);
            if(numerator.isEmpty())
                continue;
            KeyDelta entry;
            entry.kind = kind;
            entry.key = TagLib::String(numberKey);
            entry.values = TagLib::StringList(
                clear ? numerator : numerator + "/" + totalValue);
            entry.remove = false;
            targeted.push_back(entry);
            statesNumber = true;
        }

        if(clear) {
            // A separate literal TRACKTOTAL item is still the primary tag's
            // to remove; the pair rewrites ride beside it.
            delta.entries.insert(delta.entries.end(), targeted.begin(),
                                 targeted.end());
            return error;
        }
        if(!statesNumber) {
            // No owner states a number: the total is still a value. Store the
            // documented "0/total" sentinel on the primary tag.
            KeyDelta entry;
            entry.kind = owners.front();
            entry.key = TagLib::String(numberKey);
            entry.values = TagLib::StringList("0/" + totalValue);
            entry.remove = false;
            targeted.push_back(entry);
        }
        // A total write is CONSUMED into the pair writes; no separate property
        // item is created or left behind.
        delta.entries.erase(delta.entries.begin() + totalIndex);
        delta.entries.insert(delta.entries.end(), targeted.begin(),
                             targeted.end());
        return error;
    };
    if(const DeltaError error = plan("TRACKNUMBER", "TRACKTOTAL", "TRCK", true);
       error.kind != DeltaError::None)
        return error;
    return plan("DISCNUMBER", "DISCTOTAL", "TPOS", false);
}

DeltaError merge_intpair_delta(Delta &delta)
{
    // Only LOGICAL entries participate in the fold. plan_pair_totals() appends
    // targeted cleanup entries (`kind` already concrete) for literal total
    // spellings; treating one of those as the caller's total would fold the
    // wrong entry (or silently skip the fold).
    auto indexOf = [&delta](const char *key) -> int {
        for(size_t i = 0; i < delta.entries.size(); ++i) {
            if(delta.entries[i].kind != TagKind::Other)
                continue;
            if(delta.entries[i].key.upper() == key)
                return static_cast<int>(i);
        }
        return -1;
    };
    auto normalizePair = [&delta, &indexOf](const char *numberKey,
                                            const char *totalKey) {
        DeltaError error;
        const int totalIndex = indexOf(totalKey);
        if(totalIndex < 0)
            return error;
        const KeyDelta total = delta.entries[totalIndex];
        // An empty total list is a clear of the separate key, not a value:
        // nothing folds (mirrors merge_intpair_properties).
        if(total.remove || total.values.isEmpty())
            return error;
        if(total.values.size() > 1) {
            error.kind = DeltaError::AmbiguousValue;
            error.tag = TagKind::Other;
            error.key = TagLib::String(totalKey);
            return error;
        }
        const TagLib::String totalValue = total.values.front();
        const int numberIndex = indexOf(numberKey);
        if(numberIndex < 0 || delta.entries[numberIndex].remove ||
           delta.entries[numberIndex].values.isEmpty()) {
            // No stated numerator: pair with the "0" sentinel, never a stale
            // real numerator from the file.
            if(numberIndex < 0) {
                KeyDelta entry;
                entry.kind = TagKind::Other;
                entry.key = TagLib::String(numberKey);
                entry.values = TagLib::StringList("0/" + totalValue);
                entry.remove = false;
                delta.entries.push_back(entry);
            }
            else {
                delta.entries[numberIndex].remove = false;
                delta.entries[numberIndex].values =
                    TagLib::StringList("0/" + totalValue);
            }
        }
        else {
            const TagLib::StringList numbers =
                delta.entries[numberIndex].values;
            if(numbers.size() > 1) {
                // Folding the total into the first of several supplied
                // numbers and erasing it loses the rest; refuse instead.
                error.kind = DeltaError::AmbiguousValue;
                error.tag = TagKind::Other;
                error.key = TagLib::String(numberKey);
                return error;
            }
            const TagLib::String number = numbers.front();
            // A caller-supplied "n/total" is authoritative; a separate total
            // is redundant rather than additional.
            if(number.find("/") == -1) {
                delta.entries[numberIndex].values =
                    TagLib::StringList(number + "/" + totalValue);
            }
        }
        delta.entries.erase(delta.entries.begin() + totalIndex);
        return error;
    };
    if(const DeltaError error = normalizePair("TRACKNUMBER", "TRACKTOTAL");
       error.kind != DeltaError::None)
        return error;
    return normalizePair("DISCNUMBER", "DISCTOTAL");
}

ApplyResult apply_single_tag_delta(TagLib::File *file, const Delta &delta)
{
    ApplyResult result;
    if(!file || delta.entries.empty())
        return result;
    TagLib::Tag *tag = file->tag();
    if(!tag) {
        result.error = make_error(DeltaError::NoWritableOwner, TagKind::Other,
                                  delta.entries.front().key);
        return result;
    }

    // Targeted tags: validate the whole plan before mutating (the two-phase
    // rule apply_delta() follows for union formats).
    if(auto *id3v2 = dynamic_cast<TagLib::ID3v2::Tag *>(tag)) {
        for(const KeyDelta &entry : delta.entries) {
            result.error =
                preflight_id3v2(*id3v2, entry, delta.raw_frame_ids);
            if(result.error.kind != DeltaError::None)
                return result;
        }
        for(const KeyDelta &entry : delta.entries) {
            result.error =
                apply_id3v2_delta(*id3v2, entry, delta.raw_frame_ids);
            if(result.error.kind != DeltaError::None)
                return result;
            result.applied.any = true;
        }
        return result;
    }
    if(auto *xiph = dynamic_cast<TagLib::Ogg::XiphComment *>(tag)) {
        for(const KeyDelta &entry : delta.entries) {
            const TagLib::String key = entry.key.upper();
            if(key.isEmpty() || !TagLib::Ogg::XiphComment::checkKey(key)) {
                result.error = make_error(DeltaError::NoWritableOwner,
                                          TagKind::Xiph, entry.key);
                return result;
            }
        }
        for(const KeyDelta &entry : delta.entries) {
            result.error = apply_xiph_delta(*xiph, entry);
            if(result.error.kind != DeltaError::None)
                return result;
            result.applied.any = true;
        }
        return result;
    }

    // ASF and Matroska are single-tag formats whose setProperties() is a
    // REPLACE: it erases every translated record absent from the incoming map
    // and reconstructs the included ones without their language/stream
    // qualifiers. A BASIC-field delta is mutated field by field instead, so an
    // unrelated translated tag keeps its physical record (review #8). A
    // nonbasic key keeps the replace-style contract (its whole map is this one
    // tag, so no merged projection can leak).
    const bool allBasic = std::all_of(
        delta.entries.begin(), delta.entries.end(),
        [](const KeyDelta &entry) {
            return delta_detail::is_basic_field(entry.key.upper());
        });
    if(allBasic) {
        if(auto *asf = dynamic_cast<TagLib::ASF::Tag *>(tag)) {
            for(const KeyDelta &entry : delta.entries) {
                if(!apply_asf_basic_delta(*asf, entry)) {
                    result.error = make_error(DeltaError::NoWritableOwner,
                                              TagKind::Other, entry.key);
                    return result;
                }
                result.applied.any = true;
            }
            return result;
        }
        if(auto *matroska = dynamic_cast<TagLib::Matroska::Tag *>(tag)) {
            for(const KeyDelta &entry : delta.entries) {
                if(!apply_matroska_basic_delta(*matroska, entry)) {
                    result.error = make_error(DeltaError::NoWritableOwner,
                                              TagKind::Other, entry.key);
                    return result;
                }
                result.applied.any = true;
            }
            return result;
        }
    }

    // A replace-style tag class whose property map IS this one tag: merge the
    // delta into it. No multi-tag projection exists here, so entries the caller
    // did not write are rewritten from the same tag's own state.
    TagLib::PropertyMap properties = file->properties();
    merge_asf_unsupported_properties(file, properties);
    for(const KeyDelta &entry : delta.entries) {
        const TagLib::String key = entry.key.upper();
        if(entry.remove || entry.values.isEmpty())
            properties.erase(key);
        else
            properties[key] = entry.values;
        result.applied.any = true;
    }
    const TagLib::PropertyMap ignored = file->setProperties(properties);
    apply_asf_properties(file, properties, ignored);
    return result;
}

void update_flac_no_xiph_intent(FlacNoXiphState &state, const Delta &delta)
{
    if(state.hadXiph)
        return;
    for(const KeyDelta &entry : delta.entries) {
        const TagLib::String key = entry.key.upper();
        if(!delta_detail::is_basic_field(key))
            continue;
        if(entry.remove || entry.values.isEmpty())
            state.intended_basics.erase(key);
        else
            state.intended_basics.insert(key, entry.values);
    }
}

FlacNoXiphState record_flac_no_xiph(const TagLib::FLAC::File *file,
                                    const Delta &delta)
{
    FlacNoXiphState state;
    if(!file)
        return state;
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
    if(!file || state.hadXiph)
        return true;
    TagLib::Ogg::XiphComment *xiph = file->xiphComment(false);
    if(!xiph)
        return false;

    // properties() returns a copy, so removal during the decision is safe.
    TagLib::StringList leaked;
    for(const auto &[key, values] : xiph->properties()) {
        (void)values;
        if(delta_detail::is_basic_field(key) &&
           !state.intended_basics.contains(key))
            leaked.append(key);
    }
    if(leaked.isEmpty())
        return true;
    for(const TagLib::String &key : leaked)
        xiph->removeFields(key);
    // The second save sees an on-disk Xiph block, so Tag::duplicate does not
    // run and the removals stick.
    return file->save();
}

} // namespace taglib_wasm
