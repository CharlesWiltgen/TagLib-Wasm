/**
 * @fileoverview Shared WASI shim tables: PropertyMap field map + buffer file factory.
 *
 * Split out of taglib_shim.cpp (taglib-1zc.b6d).
 */

#include "taglib_shim_common.h"

#include <cstring>

#include <mpegfile.h>
#include <flacfile.h>
#include <mp4file.h>
#include <oggfile.h>
#include <vorbisfile.h>
#include <wavfile.h>
#include <opusfile.h>
#include <aifffile.h>
#include <apefile.h>
#include <wavpackfile.h>
#include <mpcfile.h>
#include <asffile.h>
#include <dsffile.h>
#include <trueaudiofile.h>
#include <oggflacfile.h>
#include <speexfile.h>
#include <dsdifffile.h>
#include <shortenfile.h>
#include <modfile.h>
#include <s3mfile.h>
#include <itfile.h>
#include <xmfile.h>
#include <matroskafile.h>

#include <numeric>

const std::array<FieldMapping, FIELD_MAP_COUNT> FIELD_MAP = {{
    {"ACOUSTID_FINGERPRINT", "acoustidFingerprint", FieldType::String},
    {"ACOUSTID_ID",          "acoustidId",          FieldType::String},
    {"ALBUM",                "album",               FieldType::String},
    {"ALBUMARTIST",          "albumArtist",          FieldType::String},
    {"ALBUMSORT",            "albumSort",            FieldType::String},
    {"ARTIST",               "artist",              FieldType::String},
    {"ARTISTSORT",           "artistSort",           FieldType::String},
    {"BPM",                  "bpm",                 FieldType::String},
    {"COMMENT",              "comment",             FieldType::String},
    {"COMPILATION",          "compilation",          FieldType::Boolean},
    {"COMPOSER",             "composer",            FieldType::String},
    {"CONDUCTOR",            "conductor",           FieldType::String},
    {"COPYRIGHT",            "copyright",           FieldType::String},
    {"DATE",                 "date",                FieldType::String},
    {"DISCNUMBER",           "discNumber",          FieldType::String},
    {"DISCTOTAL",            "totalDiscs",          FieldType::String},
    {"ENCODEDBY",            "encodedBy",           FieldType::String},
    {"GENRE",                "genre",               FieldType::String},
    {"ISRC",                 "isrc",                FieldType::String},
    {"LYRICIST",             "lyricist",            FieldType::String},
    {"MUSICBRAINZ_ALBUMID",  "musicbrainzReleaseId",     FieldType::String},
    {"MUSICBRAINZ_ARTISTID", "musicbrainzArtistId",      FieldType::String},
    {"MUSICBRAINZ_RELEASEGROUPID", "musicbrainzReleaseGroupId", FieldType::String},
    {"MUSICBRAINZ_TRACKID",  "musicbrainzTrackId",       FieldType::String},
    {"REPLAYGAIN_ALBUM_GAIN", "replayGainAlbumGain",     FieldType::String},
    {"REPLAYGAIN_ALBUM_PEAK", "replayGainAlbumPeak",     FieldType::String},
    {"REPLAYGAIN_TRACK_GAIN", "replayGainTrackGain",     FieldType::String},
    {"REPLAYGAIN_TRACK_PEAK", "replayGainTrackPeak",     FieldType::String},
    {"TITLE",                "title",               FieldType::String},
    {"TITLESORT",            "titleSort",            FieldType::String},
    // camel is "trackNumber", NOT "track": "track" is the numeric tag()-surface
    // mirror emitted separately below, and keeping the names distinct is what
    // lets the raw string and the narrowed int coexist (same shape as
    // DATE/"date" + "year"). It also makes map_camel_to_prop("track") return
    // null, so the mirror is correctly ignored on the write path.
    {"TRACKNUMBER",          "trackNumber",         FieldType::String},
    {"TRACKTOTAL",           "totalTracks",         FieldType::String},
}};

const FieldMapping* find_by_prop(const char* key) {
    int left = 0;
    int right = static_cast<int>(FIELD_MAP.size()) - 1;
    while (left <= right) {
        int mid = std::midpoint(left, right);
        int cmp = strcmp(key, FIELD_MAP[mid].prop);
        if (cmp == 0) return &FIELD_MAP[mid];
        if (cmp < 0) right = mid - 1;
        else left = mid + 1;
    }
    return nullptr;
}

TagLib::File* create_file_for_format(tl_format format, TagLib::IOStream* stream) {
    switch (format) {
        case TL_FORMAT_MP3:      return new TagLib::MPEG::File(stream);
        case TL_FORMAT_FLAC:     return new TagLib::FLAC::File(stream);
        case TL_FORMAT_M4A:      return new TagLib::MP4::File(stream);
        case TL_FORMAT_OGG:      return new TagLib::Ogg::Vorbis::File(stream);
        case TL_FORMAT_WAV:      return new TagLib::RIFF::WAV::File(stream);
        case TL_FORMAT_OPUS:     return new TagLib::Ogg::Opus::File(stream);
        case TL_FORMAT_AIFF:     return new TagLib::RIFF::AIFF::File(stream);
        case TL_FORMAT_APE:      return new TagLib::APE::File(stream);
        case TL_FORMAT_WV:       return new TagLib::WavPack::File(stream);
        case TL_FORMAT_MPC:      return new TagLib::MPC::File(stream);
        case TL_FORMAT_ASF:      return new TagLib::ASF::File(stream);
        case TL_FORMAT_DSF:      return new TagLib::DSF::File(stream);
        case TL_FORMAT_TTA:      return new TagLib::TrueAudio::File(stream);
        case TL_FORMAT_OGG_FLAC: return new TagLib::Ogg::FLAC::File(stream);
        case TL_FORMAT_SPEEX:    return new TagLib::Ogg::Speex::File(stream);
        case TL_FORMAT_DSDIFF:   return new TagLib::DSDIFF::File(stream);
        case TL_FORMAT_SHN:      return new TagLib::Shorten::File(stream);
        case TL_FORMAT_MOD:      return new TagLib::Mod::File(stream);
        case TL_FORMAT_S3M:      return new TagLib::S3M::File(stream);
        case TL_FORMAT_IT:       return new TagLib::IT::File(stream);
        case TL_FORMAT_XM:       return new TagLib::XM::File(stream);
        case TL_FORMAT_MATROSKA: return new TagLib::Matroska::File(stream);
        default:                 return nullptr;
    }
}

