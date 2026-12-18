/**
 * @fileoverview Shared WASI shim helpers: buffer-mode file factory.
 *
 * Split out of taglib_shim.cpp (taglib-1zc.b6d).
 */

#include "taglib_shim_common.h"
#include "taglib_id3v2_factory.h"
#include "taglib_later_id3v2.h"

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

namespace {

/** A file class that can hold ID3v2, reading it through our frame factory. */
template <typename Format>
TagLib::File* new_id3v2_file(TagLib::IOStream* stream) {
    return new Format(stream, true, TagLib::AudioProperties::Average,
                      taglib_wasm::Id3v2FrameFactory::instance());
}

}  // namespace

TagLib::File* create_file_for_format(tl_format format, TagLib::IOStream* stream) {
    switch (format) {
        case TL_FORMAT_MP3:      return new_id3v2_file<
            taglib_wasm::WithLaterId3v2Tags<TagLib::MPEG::File>>(stream);
        case TL_FORMAT_FLAC:     return new_id3v2_file<
            taglib_wasm::WithLaterId3v2Tags<TagLib::FLAC::File>>(stream);
        case TL_FORMAT_M4A:      return new TagLib::MP4::File(stream);
        case TL_FORMAT_OGG:      return new TagLib::Ogg::Vorbis::File(stream);
        case TL_FORMAT_WAV:      return new_id3v2_file<TagLib::RIFF::WAV::File>(stream);
        case TL_FORMAT_OPUS:     return new TagLib::Ogg::Opus::File(stream);
        case TL_FORMAT_AIFF:     return new_id3v2_file<TagLib::RIFF::AIFF::File>(stream);
        case TL_FORMAT_APE:      return new TagLib::APE::File(stream);
        case TL_FORMAT_WV:       return new TagLib::WavPack::File(stream);
        case TL_FORMAT_MPC:      return new TagLib::MPC::File(stream);
        case TL_FORMAT_ASF:      return new TagLib::ASF::File(stream);
        case TL_FORMAT_DSF:      return new_id3v2_file<TagLib::DSF::File>(stream);
        case TL_FORMAT_TTA:      return new_id3v2_file<
            taglib_wasm::WithLaterId3v2Tags<TagLib::TrueAudio::File>>(stream);
        case TL_FORMAT_OGG_FLAC: return new TagLib::Ogg::FLAC::File(stream);
        case TL_FORMAT_SPEEX:    return new TagLib::Ogg::Speex::File(stream);
        case TL_FORMAT_DSDIFF:   return new_id3v2_file<TagLib::DSDIFF::File>(stream);
        case TL_FORMAT_SHN:      return new TagLib::Shorten::File(stream);
        case TL_FORMAT_MOD:      return new TagLib::Mod::File(stream);
        case TL_FORMAT_S3M:      return new TagLib::S3M::File(stream);
        case TL_FORMAT_IT:       return new TagLib::IT::File(stream);
        case TL_FORMAT_XM:       return new TagLib::XM::File(stream);
        case TL_FORMAT_MATROSKA: return new TagLib::Matroska::File(stream);
        default:                 return nullptr;
    }
}

