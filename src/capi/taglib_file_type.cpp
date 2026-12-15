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
    if (dynamic_cast<const TagLib::MP4::File*>(file)) return "MP4";
    if (dynamic_cast<const TagLib::FLAC::File*>(file)) return "FLAC";
    if (dynamic_cast<const TagLib::Ogg::Vorbis::File*>(file)) return "OGG";
    if (dynamic_cast<const TagLib::Ogg::Opus::File*>(file)) return "OPUS";
    if (dynamic_cast<const TagLib::Ogg::FLAC::File*>(file)) return "OggFLAC";
    if (dynamic_cast<const TagLib::Ogg::Speex::File*>(file)) return "SPEEX";
    if (dynamic_cast<const TagLib::RIFF::WAV::File*>(file)) return "WAV";
    if (dynamic_cast<const TagLib::RIFF::AIFF::File*>(file)) return "AIFF";
    if (dynamic_cast<const TagLib::WavPack::File*>(file)) return "WV";
    if (dynamic_cast<const TagLib::TrueAudio::File*>(file)) return "TTA";
    if (dynamic_cast<const TagLib::ASF::File*>(file)) return "ASF";
    if (dynamic_cast<const TagLib::APE::File*>(file)) return "APE";
    if (dynamic_cast<const TagLib::DSF::File*>(file)) return "DSF";
    if (dynamic_cast<const TagLib::DSDIFF::File*>(file)) return "DSDIFF";
    if (dynamic_cast<const TagLib::MPC::File*>(file)) return "MPC";
    if (dynamic_cast<const TagLib::Shorten::File*>(file)) return "SHN";
    if (dynamic_cast<const TagLib::Mod::File*>(file)) return "MOD";
    if (dynamic_cast<const TagLib::S3M::File*>(file)) return "S3M";
    if (dynamic_cast<const TagLib::IT::File*>(file)) return "IT";
    if (dynamic_cast<const TagLib::XM::File*>(file)) return "XM";
    if (dynamic_cast<const TagLib::Matroska::File*>(file)) return "MATROSKA";
    return "unknown";
}

}  // namespace taglib_wasm
