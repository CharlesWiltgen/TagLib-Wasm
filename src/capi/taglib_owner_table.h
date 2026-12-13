#pragma once

/**
 * @fileoverview The loaded file's physical tag owners, in union order.
 *
 * This is the ONE place a format's tags are enumerated, accessed and checked
 * for physical presence. The read path emits it as `_ownerInfo` + `_tags`, the
 * write path addresses an owner by name, and `owning_tags()` /
 * `property_owners()` derive from the same `format_rows()` policy. Adding a
 * format is one policy row plus, for a new tag class, one accessor here.
 */

#include "taglib_write_delta.h"

#include <aifffile.h>
#include <apefile.h>
#include <asffile.h>
#include <apetag.h>
#include <dsdifffile.h>
#include <dsffile.h>
#include <flacfile.h>
#include <id3v1tag.h>
#include <id3v2tag.h>
#include <infotag.h>
#include <matroskafile.h>
#include <mp4file.h>
#include <mpegfile.h>
#include <mpcfile.h>
#include <trueaudiofile.h>
#include <wavfile.h>
#include <wavpackfile.h>
#include <xiphcomment.h>

#include <string>
#include <vector>

namespace taglib_wasm {

/** One physical owner of tag data for the loaded file. */
struct OwnerInfo {
    TagKind kind = TagKind::Other;
    /** Stable wire name ("ID3v2", "APEv2", "ID3v1", "Xiph", "INFO", "DIIN",
     *  "MP4", "ASF", "Matroska", "Primary"). */
    const char *name = "Primary";
    /** Whether the format's File::setProperties writes this tag. */
    bool propertyOwner = false;
    /** The format's first owner (the tag `properties()` reports). */
    bool primary = false;
    /** A physical tag exists (or the format always materializes it). */
    bool present = false;
    /** The tag object (may be created separately by the write path). */
    TagLib::Tag *tag = nullptr;
};

inline const char *owner_name(TagKind kind)
{
    switch(kind) {
    case TagKind::Id3v2: return "ID3v2";
    case TagKind::Ape: return "APEv2";
    case TagKind::Id3v1: return "ID3v1";
    case TagKind::Xiph: return "Xiph";
    case TagKind::Info: return "INFO";
    case TagKind::Diin: return "DIIN";
    case TagKind::Other: break;
    }
    return "Primary";
}

inline TagLib::ID3v2::Tag *owner_id3v2_tag(TagLib::File *file, bool create)
{
    if(auto *mpeg = dynamic_cast<TagLib::MPEG::File *>(file))
        return mpeg->ID3v2Tag(create);
    if(auto *flac = dynamic_cast<TagLib::FLAC::File *>(file))
        return flac->ID3v2Tag(create);
    if(auto *tta = dynamic_cast<TagLib::TrueAudio::File *>(file))
        return tta->ID3v2Tag(create);
    if(auto *dsdiff = dynamic_cast<TagLib::DSDIFF::File *>(file))
        return dsdiff->ID3v2Tag(create);
    if(auto *wav = dynamic_cast<TagLib::RIFF::WAV::File *>(file))
        return wav->ID3v2Tag();
    if(auto *aiff = dynamic_cast<TagLib::RIFF::AIFF::File *>(file))
        return dynamic_cast<TagLib::ID3v2::Tag *>(aiff->tag());
    if(auto *dsf = dynamic_cast<TagLib::DSF::File *>(file))
        return dynamic_cast<TagLib::ID3v2::Tag *>(dsf->tag());
    return nullptr;
}

inline TagLib::APE::Tag *owner_ape_tag(TagLib::File *file, bool create)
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

inline TagLib::ID3v1::Tag *owner_id3v1_tag(TagLib::File *file, bool create)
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

inline TagLib::Ogg::XiphComment *owner_xiph_tag(TagLib::File *file, bool create)
{
    if(auto *flac = dynamic_cast<TagLib::FLAC::File *>(file))
        return flac->xiphComment(create);
    return dynamic_cast<TagLib::Ogg::XiphComment *>(file->tag());
}

inline TagLib::RIFF::Info::Tag *owner_info_tag(TagLib::File *file)
{
    if(auto *wav = dynamic_cast<TagLib::RIFF::WAV::File *>(file))
        return wav->InfoTag();
    return nullptr;
}

inline TagLib::Tag *owner_tag(TagLib::File *file, TagKind kind, bool create)
{
    if(!file) return nullptr;
    switch(kind) {
    case TagKind::Id3v2: return owner_id3v2_tag(file, create);
    case TagKind::Ape: return owner_ape_tag(file, create);
    case TagKind::Id3v1: return owner_id3v1_tag(file, create);
    case TagKind::Xiph: return owner_xiph_tag(file, create);
    case TagKind::Info: return owner_info_tag(file);
    case TagKind::Diin:
        if(auto *dsdiff = dynamic_cast<TagLib::DSDIFF::File *>(file))
            return dsdiff->DIINTag(create);
        return nullptr;
    case TagKind::Other:
        break;
    }
    return file->tag();
}

/** Whether a physical tag exists. A primary owner is always writable. */
inline bool owner_present(TagLib::File *file, TagKind kind, bool primary)
{
    if(!file) return false;
    switch(kind) {
    case TagKind::Id3v2:
        if(auto *mpeg = dynamic_cast<TagLib::MPEG::File *>(file))
            return mpeg->hasID3v2Tag();
        if(auto *flac = dynamic_cast<TagLib::FLAC::File *>(file))
            return flac->ID3v2Tag(false) != nullptr;
        if(auto *tta = dynamic_cast<TagLib::TrueAudio::File *>(file))
            return tta->hasID3v2Tag();
        if(dynamic_cast<TagLib::RIFF::WAV::File *>(file))
            return true; // Both WAV union tags always exist in memory.
        return dynamic_cast<TagLib::RIFF::AIFF::File *>(file) != nullptr ||
               dynamic_cast<TagLib::DSF::File *>(file) != nullptr;
    case TagKind::Ape:
        if(auto *mpeg = dynamic_cast<TagLib::MPEG::File *>(file))
            return mpeg->hasAPETag();
        if(auto *ape = dynamic_cast<TagLib::APE::File *>(file))
            return ape->hasAPETag();
        if(auto *mpc = dynamic_cast<TagLib::MPC::File *>(file))
            return mpc->hasAPETag();
        if(auto *wavpack = dynamic_cast<TagLib::WavPack::File *>(file))
            return wavpack->hasAPETag();
        return false;
    case TagKind::Id3v1:
        if(auto *mpeg = dynamic_cast<TagLib::MPEG::File *>(file))
            return mpeg->hasID3v1Tag();
        if(auto *flac = dynamic_cast<TagLib::FLAC::File *>(file))
            return flac->ID3v1Tag(false) != nullptr;
        if(auto *ape = dynamic_cast<TagLib::APE::File *>(file))
            return ape->hasID3v1Tag();
        if(auto *mpc = dynamic_cast<TagLib::MPC::File *>(file))
            return mpc->hasID3v1Tag();
        if(auto *tta = dynamic_cast<TagLib::TrueAudio::File *>(file))
            return tta->hasID3v1Tag();
        if(auto *wavpack = dynamic_cast<TagLib::WavPack::File *>(file))
            return wavpack->hasID3v1Tag();
        return false;
    case TagKind::Xiph:
        if(auto *flac = dynamic_cast<TagLib::FLAC::File *>(file))
            return flac->hasXiphComment();
        return dynamic_cast<TagLib::Ogg::XiphComment *>(file->tag()) != nullptr;
    case TagKind::Info:
        // WAV always keeps an INFO object; an absent LIST block is created on
        // the next save (wavfile.cpp:254-300).
        return dynamic_cast<TagLib::RIFF::WAV::File *>(file) != nullptr;
    case TagKind::Diin:
        if(auto *dsdiff = dynamic_cast<TagLib::DSDIFF::File *>(file))
            return dsdiff->hasDIINTag();
        return false;
    case TagKind::Other:
        break;
    }
    return primary && file->tag() != nullptr;
}

/**
 * The loaded file's owners. Union formats follow `format_rows()` order; a
 * single-tag format contributes one owner whose name is the tag class.
 */
inline std::vector<OwnerInfo> owner_infos(TagLib::File *file)
{
    std::vector<OwnerInfo> owners;
    if(!file) return owners;
    const FormatPolicy policy = format_policy(file);
    if(!policy.owners.empty()) {
        for(std::size_t i = 0; i < policy.owners.size(); ++i) {
            const TagKind kind = policy.owners[i];
            const bool primary = i == 0;
            OwnerInfo info;
            info.kind = kind;
            info.name = owner_name(kind);
            info.propertyOwner =
                std::find(policy.propertyOwners.begin(),
                          policy.propertyOwners.end(),
                          kind) != policy.propertyOwners.end();
            info.primary = primary;
            info.present = owner_present(file, kind, primary);
            info.tag = owner_tag(file, kind, false);
            owners.push_back(info);
        }
        return owners;
    }
    OwnerInfo info;
    info.primary = true;
    info.propertyOwner = true;
    info.tag = file->tag();
    info.present = info.tag != nullptr;
    if(dynamic_cast<const TagLib::MP4::File *>(file) != nullptr)
        info.name = "MP4";
    else if(dynamic_cast<const TagLib::ASF::File *>(file) != nullptr)
        info.name = "ASF";
    else if(dynamic_cast<const TagLib::Matroska::File *>(file) != nullptr)
        info.name = "Matroska";
    else if(dynamic_cast<const TagLib::ID3v2::Tag *>(info.tag) != nullptr)
        info.name = "ID3v2";
    else if(dynamic_cast<const TagLib::Ogg::XiphComment *>(info.tag) != nullptr)
        info.name = "Xiph";
    else if(dynamic_cast<const TagLib::APE::Tag *>(info.tag) != nullptr)
        info.name = "APEv2";
    else if(dynamic_cast<const TagLib::RIFF::Info::Tag *>(info.tag) != nullptr)
        info.name = "INFO";
    if(info.name != std::string("ID3v2"))
        info.kind = TagKind::Other;
    else
        info.kind = TagKind::Id3v2;
    if(info.tag)
        owners.push_back(info);
    return owners;
}

} // namespace taglib_wasm
