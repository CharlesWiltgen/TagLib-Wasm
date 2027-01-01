/**
 * @fileoverview Shared helpers of the Wasm bridge: buffer-mode file factory.
 *
 * Split out of taglib_shim.cpp (taglib-1zc.b6d).
 */

#include "taglib_shim_common.h"
#include "taglib_id3v2_file.h"
#include "taglib_later_id3v2.h"
#include "taglib_mp4_ilst.h"
#include "taglib_wav_file.h"
#include "taglib_xiph_fields.h"

#include <cstring>

#include <mpegfile.h>
#include <flacfile.h>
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

TagLib::File* create_file_for_format(tl_format format, TagLib::IOStream* stream) {
    switch (format) {
        case TL_FORMAT_MP3:      return new taglib_wasm::WithStackedId3v2Tags<
            TagLib::MPEG::File>(stream);
        case TL_FORMAT_FLAC:     return new taglib_wasm::WithStackedId3v2Tags<
            taglib_wasm::FlacFile>(stream);
        case TL_FORMAT_M4A:      return new TagLib::MP4::File(
            stream, true, TagLib::AudioProperties::Average,
            taglib_wasm::Mp4ItemFactory::instance());
        case TL_FORMAT_OGG:      return new TagLib::Ogg::Vorbis::File(stream);
        case TL_FORMAT_WAV:      return new taglib_wasm::WithStackedId3v2Tags<
            taglib_wasm::WavFile>(stream);
        case TL_FORMAT_OPUS:     return new taglib_wasm::OpusFile(stream);
        case TL_FORMAT_AIFF:     return new taglib_wasm::WithStackedId3v2Tags<
            taglib_wasm::AiffFile>(stream);
        case TL_FORMAT_APE:      return new TagLib::APE::File(stream);
        case TL_FORMAT_WV:       return new TagLib::WavPack::File(stream);
        case TL_FORMAT_MPC:      return new TagLib::MPC::File(stream);
        case TL_FORMAT_ASF:      return new TagLib::ASF::File(stream);
        case TL_FORMAT_DSF:      return new taglib_wasm::Id3v2File<
            TagLib::DSF::File>(stream);
        case TL_FORMAT_TTA:      return new taglib_wasm::WithStackedId3v2Tags<
            TagLib::TrueAudio::File>(stream);
        case TL_FORMAT_OGG_FLAC: return new taglib_wasm::OggFlacFile(stream);
        case TL_FORMAT_SPEEX:    return new TagLib::Ogg::Speex::File(stream);
        case TL_FORMAT_DSDIFF:   return new taglib_wasm::Id3v2File<
            TagLib::DSDIFF::File>(stream);
        case TL_FORMAT_SHN:      return new TagLib::Shorten::File(stream);
        case TL_FORMAT_MOD:      return new TagLib::Mod::File(stream);
        case TL_FORMAT_S3M:      return new TagLib::S3M::File(stream);
        case TL_FORMAT_IT:       return new TagLib::IT::File(stream);
        case TL_FORMAT_XM:       return new TagLib::XM::File(stream);
        case TL_FORMAT_MATROSKA: return new TagLib::Matroska::File(stream);
        default:                 return nullptr;
    }
}

