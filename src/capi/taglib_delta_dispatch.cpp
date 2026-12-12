#include "taglib_delta_dispatch.h"

#include "taglib_ape_delta.h"
#include "taglib_asf_properties.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v2_delta.h"
#include "taglib_info_delta.h"
#include "taglib_read_fallbacks.h"

#include <apefile.h>
#include <apetag.h>
#include <commentsframe.h>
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
        if(auto *flac = dynamic_cast<const TagLib::FLAC::File *>(file))
            return flac->hasID3v2Tag();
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
            return flac->hasID3v1Tag();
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

/** Mirrors apply_ape_delta()'s preconditions without mutating the tag. */
DeltaError preflight_ape(const TagLib::APE::Tag &tag, const KeyDelta &entry)
{
    using namespace ape_delta_detail;
    const TagLib::String key = entry.key.upper();
    if(key.isEmpty())
        return make_error(DeltaError::NoWritableOwner, TagKind::Ape, key);
    const bool remove = entry.remove || entry.values.isEmpty();
    const TagLib::String canonical = canonical_key(key);
    if(!remove && !TagLib::APE::Tag::checkKey(canonical))
        return make_error(DeltaError::NoWritableOwner, TagKind::Ape, key);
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
                            const KeyDelta &entry)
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

DeltaError preflight_entry(const TagLib::File *file, const KeyDelta &entry)
{
    switch(entry.kind) {
    case TagKind::Id3v2: {
        TagLib::ID3v2::Tag *tag = id3v2_tag(mutable_file(file), false);
        return tag ? preflight_id3v2(*tag, entry) : DeltaError{};
    }
    case TagKind::Ape: {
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
                                bool create)
{
    switch(entry.kind) {
    case TagKind::Id3v2: {
        TagLib::ID3v2::Tag *tag = id3v2_tag(file, create);
        return tag ? apply_id3v2_delta(*tag, entry)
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

} // namespace

DeltaError preflight_delta(
    const TagLib::File *file, const Delta &delta,
    const std::vector<TagLib::String> &suppressId3v2Keys)
{
    if(delta.entries.empty())
        return DeltaError{};
    const std::vector<TagKind> owners = owning_tags(file);
    if(owners.empty()) {
        return make_error(DeltaError::NoWritableOwner, TagKind::Other,
                          delta.entries.front().key);
    }

    const std::vector<KeyDelta> affected = affected_deltas(
        file, owners, physical_deltas(file, delta, suppressId3v2Keys));
    // Two-phase: walk every affected physical entry before apply_delta()
    // mutates anything, so a collision in the last tag cannot follow a write
    // to the first.
    for(size_t i = 0; i < affected.size(); ++i) {
        const DeltaError error = preflight_entry(file, affected[i]);
        if(error.kind != DeltaError::None)
            return error;
    }
    return DeltaError{};
}

ApplyResult apply_delta(
    TagLib::File *file, const Delta &delta,
    const std::vector<TagLib::String> &suppressId3v2Keys)
{
    ApplyResult result;
    result.error = preflight_delta(file, delta, suppressId3v2Keys);
    if(result.error.kind != DeltaError::None || delta.entries.empty())
        return result;

    const std::vector<TagKind> owners = owning_tags(file);
    if(owners.empty()) {
        result.error = make_error(DeltaError::NoWritableOwner, TagKind::Other,
                                  delta.entries.front().key);
        return result;
    }
    const std::vector<KeyDelta> affected = affected_deltas(
        file, owners, physical_deltas(file, delta, suppressId3v2Keys));
    for(const KeyDelta &entry : affected) {
        // preflight_delta() established a clean plan; an error here is a
        // dispatcher bug, but it must still surface rather than be swallowed.
        const DeltaError error =
            apply_physical_entry(file, entry, entry.kind == owners.front());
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

void carry_file_pair_numbers(TagLib::File *file, Delta &delta)
{
    if(!file)
        return;
    TagLib::PropertyMap current = file->properties();
    merge_secondary_tag_fallbacks(file, current);
    merge_id3v1_only_properties(file, current);

    auto indexOf = [&delta](const char *key) -> int {
        for(size_t i = 0; i < delta.entries.size(); ++i) {
            if(delta.entries[i].key.upper() == key)
                return static_cast<int>(i);
        }
        return -1;
    };
    auto carry = [&delta, &current, &indexOf](const char *numberKey,
                                             const char *totalKey) {
        const int totalIndex = indexOf(totalKey);
        if(totalIndex < 0)
            return;
        const KeyDelta &total = delta.entries[totalIndex];
        if(total.remove || total.values.isEmpty())
            return;
        // The caller named the numerator (possibly as an explicit clear), so
        // the file's old number must not re-enter the plan.
        if(indexOf(numberKey) >= 0)
            return;
        const TagLib::StringList stored = current.value(numberKey);
        if(stored.isEmpty())
            return;
        const TagLib::String value = stored.front();
        const int slash = value.find("/");
        const TagLib::String numerator =
            slash == -1 ? value : value.substr(0, slash);
        if(numerator.isEmpty())
            return;
        KeyDelta entry;
        entry.kind = TagKind::Other;
        entry.key = TagLib::String(numberKey);
        entry.values = TagLib::StringList(numerator);
        entry.remove = false;
        delta.entries.push_back(entry);
    };
    carry("TRACKNUMBER", "TRACKTOTAL");
    carry("DISCNUMBER", "DISCTOTAL");
}

void merge_intpair_delta(Delta &delta)
{
    auto indexOf = [&delta](const char *key) -> int {
        for(size_t i = 0; i < delta.entries.size(); ++i) {
            if(delta.entries[i].key.upper() == key)
                return static_cast<int>(i);
        }
        return -1;
    };
    auto normalizePair = [&delta, &indexOf](const char *numberKey,
                                            const char *totalKey) {
        const int totalIndex = indexOf(totalKey);
        if(totalIndex < 0)
            return;
        const KeyDelta total = delta.entries[totalIndex];
        // An empty total list is a clear of the separate key, not a value:
        // nothing folds (mirrors merge_intpair_properties).
        if(total.remove || total.values.isEmpty())
            return;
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
            const TagLib::String number =
                delta.entries[numberIndex].values.front();
            // A caller-supplied "n/total" is authoritative; a separate total
            // is redundant rather than additional.
            if(number.find("/") == -1) {
                delta.entries[numberIndex].values =
                    TagLib::StringList(number + "/" + totalValue);
            }
        }
        delta.entries.erase(delta.entries.begin() + totalIndex);
    };
    normalizePair("TRACKNUMBER", "TRACKTOTAL");
    normalizePair("DISCNUMBER", "DISCTOTAL");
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
            result.error = preflight_id3v2(*id3v2, entry);
            if(result.error.kind != DeltaError::None)
                return result;
        }
        for(const KeyDelta &entry : delta.entries) {
            result.error = apply_id3v2_delta(*id3v2, entry);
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
    for(const KeyDelta &entry : delta.entries) {
        const TagLib::String key = entry.key.upper();
        if(!delta_detail::is_basic_field(key))
            continue;
        if(entry.remove || entry.values.isEmpty())
            state.intended_basics.erase(key);
        else
            state.intended_basics.insert(key, entry.values);
    }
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
    for(const TagLib::String &key : leaked)
        xiph->removeFields(key);
    // The second save sees an on-disk Xiph block, so Tag::duplicate does not
    // run and the removals stick.
    return file->save();
}

} // namespace taglib_wasm
