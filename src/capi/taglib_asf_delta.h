/**
 * @fileoverview Per-attribute ASF PropertyMap delta.
 *
 * ASF::Tag::setProperties() is replace-style for every translated attribute:
 * it erases each attribute name and recreates the list through
 * Attribute(String), losing stream/language selectors and collapsing duplicate
 * values through its dedup projection (asftag.cpp:386-487,
 * asfattribute.cpp:43-49). An unrelated property write must therefore touch
 * only the physical attributes the delta names.
 *
 * The key <-> physical-name table mirrors TagLib's private keyTranslation
 * (asftag.cpp:212-299). Translated keys replace only their own attribute
 * list; untranslated text attributes update in place (keeping key spelling,
 * stream/language selectors and matching types); content-description fields
 * use TagLib's own setters. Every other Attribute object is left untouched.
 */
#ifndef TAGLIB_ASF_DELTA_H
#define TAGLIB_ASF_DELTA_H

#include "taglib_asf_properties.h"

#include <asfattribute.h>
#include <asffile.h>
#include <asftag.h>
#include <tbytevector.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>

#include <array>

namespace taglib_wasm {
namespace asf_delta_detail {

using AttributeType = TagLib::ASF::Attribute::AttributeTypes;

struct Translation {
    const char* name;
    const char* key;
    AttributeType type;
};

/** Pinned asftag.cpp keyTranslation table (physical name, key, type). */
inline constexpr std::array<Translation, 78> kTranslations = {{
    {"WM/AlbumTitle", "ALBUM", AttributeType::UnicodeType},
    {"WM/AlbumArtist", "ALBUMARTIST", AttributeType::UnicodeType},
    {"WM/AuthorURL", "ARTISTWEBPAGE", AttributeType::UnicodeType},
    {"WM/Composer", "COMPOSER", AttributeType::UnicodeType},
    {"WM/Writer", "LYRICIST", AttributeType::UnicodeType},
    {"WM/Conductor", "CONDUCTOR", AttributeType::UnicodeType},
    {"WM/ModifiedBy", "REMIXER", AttributeType::UnicodeType},
    {"WM/Year", "DATE", AttributeType::UnicodeType},
    {"WM/OriginalAlbumTitle", "ORIGINALALBUM", AttributeType::UnicodeType},
    {"WM/OriginalArtist", "ORIGINALARTIST", AttributeType::UnicodeType},
    {"WM/OriginalFilename", "ORIGINALFILENAME", AttributeType::UnicodeType},
    {"WM/OriginalLyricist", "ORIGINALLYRICIST", AttributeType::UnicodeType},
    {"WM/OriginalReleaseYear", "ORIGINALDATE", AttributeType::UnicodeType},
    {"WM/Producer", "PRODUCER", AttributeType::UnicodeType},
    {"WM/ContentGroupDescription", "WORK", AttributeType::UnicodeType},
    {"WM/SubTitle", "SUBTITLE", AttributeType::UnicodeType},
    {"WM/SetSubTitle", "DISCSUBTITLE", AttributeType::UnicodeType},
    {"WM/TrackNumber", "TRACKNUMBER", AttributeType::UnicodeType},
    {"WM/PartOfSet", "DISCNUMBER", AttributeType::UnicodeType},
    {"WM/Genre", "GENRE", AttributeType::UnicodeType},
    {"WM/BeatsPerMinute", "BPM", AttributeType::UnicodeType},
    {"WM/Mood", "MOOD", AttributeType::UnicodeType},
    {"WM/InitialKey", "INITIALKEY", AttributeType::UnicodeType},
    {"WM/ISRC", "ISRC", AttributeType::UnicodeType},
    {"WM/Lyrics", "LYRICS", AttributeType::UnicodeType},
    {"WM/Media", "MEDIA", AttributeType::UnicodeType},
    {"WM/Publisher", "LABEL", AttributeType::UnicodeType},
    {"WM/CatalogNo", "CATALOGNUMBER", AttributeType::UnicodeType},
    {"WM/Barcode", "BARCODE", AttributeType::UnicodeType},
    {"WM/EncodedBy", "ENCODEDBY", AttributeType::UnicodeType},
    {"WM/EncodingSettings", "ENCODING", AttributeType::UnicodeType},
    {"WM/EncodingTime", "ENCODINGTIME", AttributeType::QWordType},
    {"WM/AudioFileURL", "FILEWEBPAGE", AttributeType::UnicodeType},
    {"WM/AlbumSortOrder", "ALBUMSORT", AttributeType::UnicodeType},
    {"WM/AlbumArtistSortOrder", "ALBUMARTISTSORT", AttributeType::UnicodeType},
    {"WM/ArtistSortOrder", "ARTISTSORT", AttributeType::UnicodeType},
    {"WM/TitleSortOrder", "TITLESORT", AttributeType::UnicodeType},
    {"WM/Script", "SCRIPT", AttributeType::UnicodeType},
    {"WM/Language", "LANGUAGE", AttributeType::UnicodeType},
    {"WM/ARTISTS", "ARTISTS", AttributeType::UnicodeType},
    {"ASIN", "ASIN", AttributeType::UnicodeType},
    {"MusicBrainz/Track Id", "MUSICBRAINZ_TRACKID", AttributeType::UnicodeType},
    {"MusicBrainz/Artist Id", "MUSICBRAINZ_ARTISTID", AttributeType::UnicodeType},
    {"MusicBrainz/Album Id", "MUSICBRAINZ_ALBUMID", AttributeType::UnicodeType},
    {"MusicBrainz/Album Artist Id", "MUSICBRAINZ_ALBUMARTISTID",
     AttributeType::UnicodeType},
    {"MusicBrainz/Album Release Country", "RELEASECOUNTRY",
     AttributeType::UnicodeType},
    {"MusicBrainz/Album Status", "RELEASESTATUS", AttributeType::UnicodeType},
    {"MusicBrainz/Album Type", "RELEASETYPE", AttributeType::UnicodeType},
    {"MusicBrainz/Release Group Id", "MUSICBRAINZ_RELEASEGROUPID",
     AttributeType::UnicodeType},
    {"MusicBrainz/Release Track Id", "MUSICBRAINZ_RELEASETRACKID",
     AttributeType::UnicodeType},
    {"MusicBrainz/Work Id", "MUSICBRAINZ_WORKID", AttributeType::UnicodeType},
    {"MusicIP/PUID", "MUSICIP_PUID", AttributeType::UnicodeType},
    {"Acoustid/Id", "ACOUSTID_ID", AttributeType::UnicodeType},
    {"Acoustid/Fingerprint", "ACOUSTID_FINGERPRINT", AttributeType::UnicodeType},
    {"replaygain_track_gain", "REPLAYGAIN_TRACK_GAIN",
     AttributeType::UnicodeType},
    {"replaygain_track_peak", "REPLAYGAIN_TRACK_PEAK",
     AttributeType::UnicodeType},
    {"replaygain_album_gain", "REPLAYGAIN_ALBUM_GAIN",
     AttributeType::UnicodeType},
    {"replaygain_album_peak", "REPLAYGAIN_ALBUM_PEAK",
     AttributeType::UnicodeType},
    {"WM/MediaClassPrimaryID", "MEDIACLASSPRIMARYID", AttributeType::GuidType},
    {"WM/MediaClassSecondaryID", "MEDIACLASSSECONDARYID",
     AttributeType::GuidType},
    {"WM/WMCollectionGroupID", "COLLECTIONGROUPID", AttributeType::GuidType},
    {"WM/WMCollectionID", "COLLECTIONID", AttributeType::GuidType},
    {"WM/WMContentID", "CONTENTID", AttributeType::GuidType},
    {"WM/ContentDistributor", "CONTENTDISTRIBUTOR", AttributeType::UnicodeType},
    {"WM/ParentalRating", "PARENTALRATING", AttributeType::UnicodeType},
    {"WM/Period", "PERIOD", AttributeType::UnicodeType},
    {"WM/PromotionURL", "PROMOTIONURL", AttributeType::UnicodeType},
    {"WM/ToolName", "TOOLNAME", AttributeType::UnicodeType},
    {"WM/ToolVersion", "TOOLVERSION", AttributeType::UnicodeType},
    {"WM/Provider", "PROVIDER", AttributeType::UnicodeType},
    {"WM/UniqueFileIdentifier", "UNIQUEFILEIDENTIFIER",
     AttributeType::UnicodeType},
    {"WMFSDKVersion", "WMFSDKVERSION", AttributeType::UnicodeType},
    {"WMFSDKNeeded", "WMFSDKNEEDED", AttributeType::UnicodeType},
    {"DeviceConformanceTemplate", "DEVICECONFORMANCETEMPLATE",
     AttributeType::UnicodeType},
    {"MediaFoundationVersion", "MEDIAFOUNDATIONVERSION",
     AttributeType::UnicodeType},
    {"IsVBR", "ISVBR", AttributeType::BoolType},
    {"PeakValue", "PEAKVALUE", AttributeType::DWordType},
    {"AverageLevel", "AVERAGELEVEL", AttributeType::DWordType},
}};

inline const Translation* translation_for_key(const TagLib::String& key)
{
    for (const auto& entry : kTranslations) {
        if (key == entry.key) return &entry;
    }
    return nullptr;
}

inline TagLib::String physical_name(const Translation& entry)
{
    return TagLib::String(entry.name, TagLib::String::UTF8);
}

inline TagLib::ASF::Attribute attribute_from_value(AttributeType type,
                                                   const TagLib::String& value)
{
    using TagLib::ASF::Attribute;
    switch (type) {
    case Attribute::WordType:
        return Attribute(static_cast<unsigned short>(value.toULongLong()));
    case Attribute::DWordType:
        return Attribute(static_cast<unsigned int>(value.toULongLong()));
    case Attribute::QWordType:
        return Attribute(static_cast<unsigned long long>(value.toULongLong()));
    case Attribute::BoolType:
        return Attribute(!value.isEmpty() && value != "0" &&
                         value.upper() != "FALSE");
    case Attribute::GuidType: {
        TagLib::ByteVector data;
        TagLib::String hex;
        for (wchar_t c : value) {
            if (c >= 'a' && c <= 'f')
                hex += static_cast<wchar_t>(c + 'A' - 'a');
            else if ((c >= 'A' && c <= 'F') || (c >= '0' && c <= '9'))
                hex += c;
        }
        if (hex.length() == 32) {
            unsigned char buf[16];
            unsigned char* out = buf;
            for (int i = 0; i < 32;) {
                const auto h = static_cast<unsigned char>(hex[i++]);
                const auto l = static_cast<unsigned char>(hex[i++]);
                *out++ = static_cast<unsigned char>(
                    ((h >= 'A' ? h + 10 - 'A' : h - '0') << 4) |
                    (l >= 'A' ? l + 10 - 'A' : l - '0'));
            }
            data = TagLib::ByteVector(reinterpret_cast<char*>(buf), 16);
        }
        return Attribute::fromGuid(data);
    }
    default:
        return Attribute(value);
    }
}

inline void case_insensitive_keys(const TagLib::ASF::Tag* tag,
                                  const TagLib::String& name,
                                  TagLib::StringList& out)
{
    const TagLib::String upper = name.upper();
    for (const auto& [key, _] : tag->attributeListMap()) {
        if (key.upper() == upper) out.append(key);
    }
}

inline void update_text_attributes(TagLib::ASF::Tag* tag,
                                   const TagLib::String& name,
                                   const TagLib::ASF::AttributeList& existing,
                                   const TagLib::StringList& values)
{
    TagLib::ASF::AttributeList updated;
    for (unsigned int i = 0; i < values.size(); ++i) {
        TagLib::ASF::Attribute attr(values[i]);
        if (i < existing.size()) {
            attr.setLanguage(existing[i].language());
            attr.setStream(existing[i].stream());
        }
        updated.append(attr);
    }
    tag->setAttribute(name, updated);
}

} // namespace asf_delta_detail

/**
 * Apply a live PropertyMap delta to ASF: only the physical attribute lists
 * (or content-description fields) the delta names change.
 */
inline void apply_asf_delta(TagLib::ASF::File* file,
                            const TagLib::PropertyMap& delta)
{
    using namespace TagLib;
    using namespace asf_delta_detail;
    if (file == nullptr) return;
    ASF::Tag* tag = file->tag();
    if (tag == nullptr) return;

    for (const auto& [rawKey, values] : delta) {
        String key = rawKey.upper();
        // Legacy WM/Track is the alias spelling of TRACKNUMBER (see
        // taglib_asf_properties.h): a write or clear through either name owns
        // both physical attributes.
        if (key == "WM/TRACK") key = "TRACKNUMBER";
        if (key == "TITLE" || key == "ARTIST" || key == "COMMENT" ||
            key == "COPYRIGHT") {
            if (key == "TITLE")
                tag->setTitle(values.toString());
            else if (key == "ARTIST")
                tag->setArtist(values.toString());
            else if (key == "COMMENT")
                tag->setComment(values.toString());
            else
                tag->setCopyright(values.toString());
            // A raw attribute named like the canonical key (e.g. the
            // lowercase "title" attribute ffmpeg writes) is the alternate
            // projection of the same property; clear it so the cleared field
            // cannot resurface through the unsupported-name merge.
            StringList raw;
            case_insensitive_keys(tag, key, raw);
            for (const auto& nameKey : raw) tag->removeItem(nameKey);
            continue;
        }
        if (const Translation* entry = translation_for_key(key)) {
            const String name = physical_name(*entry);
            StringList existing;
            case_insensitive_keys(tag, name, existing);
            for (const auto& nameKey : existing) tag->removeItem(nameKey);
            if (key == "TRACKNUMBER") {
                StringList legacy;
                case_insensitive_keys(tag, String("WM/Track"), legacy);
                for (const auto& nameKey : legacy) tag->removeItem(nameKey);
            }
            // Same alternate spelling rule: an untranslated raw attribute
            // whose name equals the property key would otherwise reappear
            // once this translated attribute is cleared.
            StringList alternate;
            case_insensitive_keys(tag, key, alternate);
            for (const auto& nameKey : alternate) tag->removeItem(nameKey);
            if (values.isEmpty()) continue;
            for (const auto& value : values) {
                tag->addAttribute(name, attribute_from_value(entry->type, value));
            }
            continue;
        }

        StringList existing;
        case_insensitive_keys(tag, key, existing);
        StringList textKeys;
        bool hasNonText = false;
        for (const auto& nameKey : existing) {
            if (is_text_attribute(tag->attribute(nameKey)))
                textKeys.append(nameKey);
            else
                hasNonText = true;
        }
        if (textKeys.isEmpty()) {
            // A non-text attribute of this name belongs to its specialized
            // channel (picture/rating); never overwrite it through the text map.
            if (hasNonText || values.isEmpty()) continue;
            for (const auto& value : values)
                tag->addAttribute(key, ASF::Attribute(value));
            continue;
        }
        if (values.isEmpty()) {
            for (const auto& nameKey : textKeys) tag->removeItem(nameKey);
            continue;
        }
        update_text_attributes(tag, textKeys.front(),
                               tag->attribute(textKeys.front()), values);
        for (unsigned int i = 1; i < textKeys.size(); ++i)
            tag->removeItem(textKeys[i]);
    }
}

/** Apply one basic-tag scalar write (empty value clears) to \a file. */
inline void apply_asf_scalar(TagLib::ASF::File* file,
                             const char* key,
                             const TagLib::String& value)
{
    using namespace TagLib;
    if (file == nullptr || key == nullptr || key[0] == '\0') return;
    PropertyMap delta;
    StringList values;
    if (!value.isEmpty()) values.append(value);
    delta[String(key, String::UTF8)] = values;
    apply_asf_delta(file, delta);
}

} // namespace taglib_wasm

#endif // TAGLIB_ASF_DELTA_H
