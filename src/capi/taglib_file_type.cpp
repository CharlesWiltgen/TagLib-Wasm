#include "taglib_file_type.h"

#include <apefile.h>
#include <aifffile.h>
#include <asffile.h>
#include <dsdifffile.h>
#include <dsffile.h>
#include <flacfile.h>
#include <matroskafile.h>
#include <modfile.h>
#include <mp4file.h>
#include <mpcfile.h>
#include <mpegproperties.h>
#include <mpegfile.h>
#include <oggflacfile.h>
#include <opusfile.h>
#include <s3mfile.h>
#include <shortenfile.h>
#include <speexfile.h>
#include <tfile.h>
#include <trueaudiofile.h>
#include <vorbisfile.h>
#include <wavfile.h>
#include <wavpackfile.h>
#include <xmfile.h>
#include <itfile.h>

namespace taglib_wasm {

tl_format native_format(const TagLib::File* file) {
    if (file == nullptr) return TL_FORMAT_AUTO;
    if (dynamic_cast<const TagLib::MPEG::File*>(file)) return TL_FORMAT_MP3;
    if (dynamic_cast<const TagLib::MP4::File*>(file)) return TL_FORMAT_M4A;
    if (dynamic_cast<const TagLib::FLAC::File*>(file)) return TL_FORMAT_FLAC;
    if (dynamic_cast<const TagLib::Ogg::Vorbis::File*>(file)) {
        return TL_FORMAT_OGG;
    }
    if (dynamic_cast<const TagLib::Ogg::Opus::File*>(file)) {
        return TL_FORMAT_OPUS;
    }
    if (dynamic_cast<const TagLib::Ogg::FLAC::File*>(file)) {
        return TL_FORMAT_OGG_FLAC;
    }
    if (dynamic_cast<const TagLib::Ogg::Speex::File*>(file)) {
        return TL_FORMAT_SPEEX;
    }
    if (dynamic_cast<const TagLib::RIFF::WAV::File*>(file)) return TL_FORMAT_WAV;
    if (dynamic_cast<const TagLib::RIFF::AIFF::File*>(file)) {
        return TL_FORMAT_AIFF;
    }
    if (dynamic_cast<const TagLib::WavPack::File*>(file)) return TL_FORMAT_WV;
    if (dynamic_cast<const TagLib::TrueAudio::File*>(file)) return TL_FORMAT_TTA;
    if (dynamic_cast<const TagLib::ASF::File*>(file)) return TL_FORMAT_ASF;
    if (dynamic_cast<const TagLib::APE::File*>(file)) return TL_FORMAT_APE;
    if (dynamic_cast<const TagLib::DSF::File*>(file)) return TL_FORMAT_DSF;
    if (dynamic_cast<const TagLib::DSDIFF::File*>(file)) return TL_FORMAT_DSDIFF;
    if (dynamic_cast<const TagLib::MPC::File*>(file)) return TL_FORMAT_MPC;
    if (dynamic_cast<const TagLib::Shorten::File*>(file)) return TL_FORMAT_SHN;
    if (dynamic_cast<const TagLib::Mod::File*>(file)) return TL_FORMAT_MOD;
    if (dynamic_cast<const TagLib::S3M::File*>(file)) return TL_FORMAT_S3M;
    if (dynamic_cast<const TagLib::IT::File*>(file)) return TL_FORMAT_IT;
    if (dynamic_cast<const TagLib::XM::File*>(file)) return TL_FORMAT_XM;
    if (dynamic_cast<const TagLib::Matroska::File*>(file)) {
        return TL_FORMAT_MATROSKA;
    }
    return TL_FORMAT_AUTO;
}

const char* native_file_type(const TagLib::File* file) {
    if (file == nullptr) return "unknown";
    if (auto* mpeg = dynamic_cast<const TagLib::MPEG::File*>(file)) {
        // ADTS (raw .aac) shares MPEG::File; report the stream identity.
        if (const auto* props =
                dynamic_cast<const TagLib::MPEG::Properties*>(
                    mpeg->audioProperties())) {
            if (props->isADTS()) return "AAC";
        }
        return "MP3";
    }
    switch (native_format(file)) {
        case TL_FORMAT_M4A: return "MP4";
        case TL_FORMAT_FLAC: return "FLAC";
        case TL_FORMAT_OGG: return "OGG";
        case TL_FORMAT_OPUS: return "OPUS";
        case TL_FORMAT_OGG_FLAC: return "OggFLAC";
        case TL_FORMAT_SPEEX: return "SPEEX";
        case TL_FORMAT_WAV: return "WAV";
        case TL_FORMAT_AIFF: return "AIFF";
        case TL_FORMAT_WV: return "WV";
        case TL_FORMAT_TTA: return "TTA";
        case TL_FORMAT_ASF: return "ASF";
        case TL_FORMAT_APE: return "APE";
        case TL_FORMAT_DSF: return "DSF";
        case TL_FORMAT_DSDIFF: return "DSDIFF";
        case TL_FORMAT_MPC: return "MPC";
        case TL_FORMAT_SHN: return "SHN";
        case TL_FORMAT_MOD: return "MOD";
        case TL_FORMAT_S3M: return "S3M";
        case TL_FORMAT_IT: return "IT";
        case TL_FORMAT_XM: return "XM";
        case TL_FORMAT_MATROSKA: return "MATROSKA";
        default: return "unknown";
    }
}

}  // namespace taglib_wasm
