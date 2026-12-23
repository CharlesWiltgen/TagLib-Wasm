#include "taglib_audio_props.h"

#include "formats/taglib_lame.h"

#include <cctype>
#include <string>
#include <string_view>

#include <tfile.h>
#include <audioproperties.h>
#include <mpack/mpack.h>

#include <mpeg/mpegfile.h>
#include <mpeg/mpegproperties.h>
#include <mpeg/mpegheader.h>
#include <flac/flacfile.h>
#include <flac/flacproperties.h>
#include <mp4/mp4file.h>
#include <mp4/mp4properties.h>
#include <ogg/vorbis/vorbisfile.h>
#include <ogg/opus/opusfile.h>
#include <ogg/flac/oggflacfile.h>
#include <ogg/speex/speexfile.h>
#include <riff/wav/wavfile.h>
#include <riff/wav/wavproperties.h>
#include <riff/aiff/aifffile.h>
#include <riff/aiff/aiffproperties.h>
#include <asf/asffile.h>
#include <asf/asfproperties.h>
#include <ape/apefile.h>
#include <ape/apeproperties.h>
#include <dsf/dsffile.h>
#include <dsf/dsfproperties.h>
#include <dsdiff/dsdifffile.h>
#include <dsdiff/dsdiffproperties.h>
#include <wavpack/wavpackfile.h>
#include <wavpack/wavpackproperties.h>
#include <mpc/mpcfile.h>
#include <mpc/mpcproperties.h>
#include <trueaudio/trueaudiofile.h>
#include <trueaudio/trueaudioproperties.h>
#include <shorten/shortenfile.h>
#include <shorten/shortenproperties.h>
#include <mod/modfile.h>
#include <s3m/s3mfile.h>
#include <it/itfile.h>
#include <xm/xmfile.h>
#include <matroska/matroskafile.h>
#include <matroska/matroskaproperties.h>

// Read the first frame and parse the LAME extension for bitrate-mode detection.
static void fill_mpeg_lame(AudioPropertiesData& info, TagLib::MPEG::File* f,
                           const TagLib::MPEG::Properties* props)
{
    long const firstFrame = f->firstFrameOffset();
    if (firstFrame < 0) return;
    f->seek(firstFrame);
    TagLib::ByteVector const frameBytes =
        f->readBlock(taglib_wasm::kRequiredFirstFrameBytes);
    auto const rawVersion = static_cast<int>(props->version());
    auto const rawChannelMode = static_cast<int>(props->channelMode());
    auto const lame = taglib_wasm::parseLameInfo(
        reinterpret_cast<const unsigned char*>(frameBytes.data()),
        static_cast<size_t>(frameBytes.size()), rawVersion, rawChannelMode);
    info.mpegInfo = lame;
    if (lame.valid && lame.mode != taglib_wasm::BitrateMode::Unknown) {
        info.bitrateMode = taglib_wasm::modeString(lame.mode);
    }
}

static void fill_mpeg(AudioPropertiesData& info, TagLib::MPEG::File* f)
{
    auto const* props = f->audioProperties();
    if (props) {
        switch (props->version()) {
            case TagLib::MPEG::Header::Version1:
                info.mpegVersion = 1.0;
                break;
            case TagLib::MPEG::Header::Version2:
                info.mpegVersion = 2.0;
                break;
            case TagLib::MPEG::Header::Version2_5:
                info.mpegVersion = 2.5;
                break;
            case TagLib::MPEG::Header::Version4:
                info.mpegVersion = 4.0;
                break;
        }
        info.mpegLayer = props->layer();
        fill_mpeg_lame(info, f, props);
    }
    // ADTS (raw .aac) also parses through MPEG::File (MPEG::Header::isADTS,
    // mpegheader.cpp) — label the stream, not the file class.
    if (props && props->isADTS()) {
        info.codec = "AAC";
        info.container = "ADTS";
    } else {
        info.codec = "MP3";
        info.container = "MP3";
    }
}

static void fill_flac(AudioPropertiesData& info, const TagLib::FLAC::File* f)
{
    if (auto const* props = f->audioProperties())
        info.bitsPerSample = props->bitsPerSample();
    info.codec = "FLAC";
    info.container = "FLAC";
    info.isLossless = true;
}

static void fill_mp4(AudioPropertiesData& info, const TagLib::MP4::File* f)
{
    if (auto const* props = f->audioProperties()) {
        info.bitsPerSample = props->bitsPerSample();
        info.isEncrypted = props->isEncrypted();
        info.codecId = props->codecId().to8Bit(true);
        // TagLib 2.3.2 detects AC-3/E-AC-3/FLAC/DTS/Opus sample entries in
        // MP4 (previously all non-ALAC tracks read as AAC).
        switch (props->codec()) {
            case TagLib::MP4::Properties::AAC:
                info.codec = "AAC";
                break;
            case TagLib::MP4::Properties::ALAC:
                info.codec = "ALAC";
                info.isLossless = true;
                break;
            case TagLib::MP4::Properties::AC3:
                info.codec = "AC-3";
                break;
            case TagLib::MP4::Properties::EAC3:
                info.codec = "E-AC-3";
                break;
            case TagLib::MP4::Properties::FLAC:
                info.codec = "FLAC";
                info.isLossless = true;
                break;
            case TagLib::MP4::Properties::DTS:
                info.codec = "DTS";
                break;
            case TagLib::MP4::Properties::Opus:
                info.codec = "Opus";
                break;
            default:
                info.codec = "unknown";
                break;
        }
    }
    info.container = "MP4";
}

static void fill_vorbis(AudioPropertiesData& info)
{
    info.codec = "Vorbis";
    info.container = "OGG";
}

static void fill_opus(AudioPropertiesData& info, const TagLib::Ogg::Opus::File* f)
{
    if (auto const* props = f->audioProperties()) {
        // TagLib returns the raw Q7.8 fixed-point value; dB = raw / 256.0.
        info.outputGainDb = static_cast<double>(props->outputGain()) / 256.0;
        info.outputGainValid = true;
    }
    info.codec = "Opus";
    info.container = "OGG";
}

static void fill_ogg_flac(AudioPropertiesData& info,
                          const TagLib::Ogg::FLAC::File* f)
{
    if (auto const* props =
            dynamic_cast<TagLib::FLAC::Properties*>(f->audioProperties()))
        info.bitsPerSample = props->bitsPerSample();
    info.codec = "FLAC";
    info.container = "OGG";
    info.isLossless = true;
}

static void fill_speex(AudioPropertiesData& info)
{
    info.codec = "Speex";
    info.container = "OGG";
}

static void fill_wav(AudioPropertiesData& info, const TagLib::RIFF::WAV::File* f)
{
    auto* props = f->audioProperties();
    if (props) info.bitsPerSample = props->bitsPerSample();
    // Three-way codec mapping and the lossless flag that follows it, exactly
    // as the Emscripten binding reports both (build/taglib_embind.cpp: the
    // WAV branch maps the RIFF format code 1/3/other, and its codec-name
    // isLossless rule treats PCM and IEEEFloat as lossless, "WAV" as lossy).
    // Keep both backends in sync (taglib-e2cg).
    unsigned int format = 0;
    if (auto const* wavProps =
            dynamic_cast<TagLib::RIFF::WAV::Properties*>(props)) {
        format = wavProps->format();
    }
    if (format == 1) {
        info.codec = "PCM";
        info.isLossless = true;
    } else if (format == 3) {
        info.codec = "IEEEFloat";
        info.isLossless = true;
    } else {
        info.codec = "WAV";
        info.isLossless = false;
    }
    info.container = "WAV";
}

static std::string aiff_compression_type(
    const TagLib::RIFF::AIFF::Properties* props)
{
    if (!props) return {};
    std::string type;
    if (TagLib::ByteVector const typeBytes = props->compressionType();
        !typeBytes.isEmpty()) {
        type.assign(typeBytes.data(), typeBytes.size());
    }
    for (char& c : type) {
        c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
    }
    return type;
}

static void apply_aiff_codec(AudioPropertiesData& info, std::string_view type)
{
    if (type.empty() || type == "NONE" || type == "SOWT") {
        info.codec = "PCM";
        info.isLossless = true;
    } else if (type == "FL32" || type == "FL64") {
        info.codec = "IEEEFloat";
        info.isLossless = true;
    } else if (type == "ULAW" || type == "ALAW") {
        info.codec = "G.711";
        info.isLossless = false;
    } else {
        info.codec = "AIFF";
        info.isLossless = false;
    }
}

static void fill_aiff(AudioPropertiesData& info,
                      const TagLib::RIFF::AIFF::File* f)
{
    auto* props = f->audioProperties();
    if (props) info.bitsPerSample = props->bitsPerSample();
    info.container = "AIFF";
    // AIFF-C's COMM chunk names the codec in a 4CC: a plain AIFF (empty
    // type) or NONE/sowt AIFF-C is uncompressed PCM, fl32/fl64 are IEEE
    // float, ulaw/alaw are G.711 (lossy). Anything else is a compressed
    // AIFF-C codec this layer cannot name (taglib-e2cg).
    apply_aiff_codec(
        info,
        aiff_compression_type(
            dynamic_cast<TagLib::RIFF::AIFF::Properties*>(props)));
}

static void fill_asf(AudioPropertiesData& info, const TagLib::ASF::File* f)
{
    if (auto const* props = f->audioProperties()) {
        info.bitsPerSample = props->bitsPerSample();
        info.isEncrypted = props->isEncrypted();
        if (props->codec() == TagLib::ASF::Properties::WMA9Lossless) {
            info.codec = "WMALossless";
            info.isLossless = true;
        } else {
            info.codec = "WMA";
        }
    }
    info.container = "ASF";
}

static void fill_ape(AudioPropertiesData& info, const TagLib::APE::File* f)
{
    if (auto const* props = f->audioProperties()) {
        info.bitsPerSample = props->bitsPerSample();
        info.version = props->version();
    }
    info.codec = "APE";
    info.container = "APE";
    info.isLossless = true;
}

static void fill_dsf(AudioPropertiesData& info, const TagLib::DSF::File* f)
{
    if (auto const* props = f->audioProperties())
        info.bitsPerSample = props->bitsPerSample();
    info.codec = "DSD";
    info.container = "DSF";
    info.isLossless = true;
}

static void fill_dsdiff(AudioPropertiesData& info, const TagLib::DSDIFF::File* f)
{
    if (auto const* props = f->audioProperties())
        info.bitsPerSample = props->bitsPerSample();
    info.codec = "DSD";
    info.container = "DSDIFF";
    info.isLossless = true;
}

static void fill_wavpack(AudioPropertiesData& info,
                         const TagLib::WavPack::File* f)
{
    if (auto const* props = f->audioProperties()) {
        info.bitsPerSample = props->bitsPerSample();
        info.isLossless = props->isLossless();
        info.version = props->version();
    }
    info.codec = "WavPack";
    info.container = "WavPack";
}

static void fill_mpc(AudioPropertiesData& info, const TagLib::MPC::File* f)
{
    if (auto const* props = f->audioProperties())
        info.version = props->mpcVersion();
    info.codec = "MPC";
    info.container = "MPC";
}

static void fill_tta(AudioPropertiesData& info, const TagLib::TrueAudio::File* f)
{
    if (auto const* props = f->audioProperties()) {
        info.bitsPerSample = props->bitsPerSample();
        info.version = props->ttaVersion();
    }
    info.codec = "TTA";
    info.container = "TTA";
    info.isLossless = true;
}

static void fill_shorten(AudioPropertiesData& info,
                         const TagLib::Shorten::File* f)
{
    if (auto const* props = f->audioProperties()) {
        info.bitsPerSample = props->bitsPerSample();
        info.version = props->shortenVersion();
    }
    info.codec = "Shorten";
    info.container = "Shorten";
    info.isLossless = true;
}

static void fill_mod(AudioPropertiesData& info)
{
    info.codec = "MOD";
    info.container = "MOD";
}

static void fill_s3m(AudioPropertiesData& info)
{
    info.codec = "S3M";
    info.container = "S3M";
}

static void fill_it(AudioPropertiesData& info)
{
    info.codec = "IT";
    info.container = "IT";
}

static void fill_xm(AudioPropertiesData& info)
{
    info.codec = "XM";
    info.container = "XM";
}

static void apply_matroska_codec(AudioPropertiesData& info,
                                 std::string_view name)
{
    if (name.find("OPUS") != std::string_view::npos) info.codec = "Opus";
    else if (name.find("VORBIS") != std::string_view::npos) info.codec = "Vorbis";
    else if (name.find("FLAC") != std::string_view::npos) { info.codec = "FLAC"; info.isLossless = true; }
    else if (name.find("PCM") != std::string_view::npos) { info.codec = "PCM"; info.isLossless = true; }
    else if (name.find("TRUEHD") != std::string_view::npos) { info.codec = "TrueHD"; info.isLossless = true; }
    else if (name.find("AAC") != std::string_view::npos) info.codec = "AAC";
    else if (name.find("MPEG") != std::string_view::npos) info.codec = "MP3";
}

static void fill_matroska(AudioPropertiesData& info,
                          const TagLib::Matroska::File* f)
{
    // Matroska::File::audioProperties() already returns Properties*.
    if (auto const* props = f->audioProperties()) {
        info.bitsPerSample = props->bitsPerSample();
        TagLib::String const cn = props->codecName();
        if (!cn.isEmpty()) {
            std::string const name = cn.to8Bit(true);
            apply_matroska_codec(info, name);
        }
    }
    info.container = "Matroska";
}

AudioPropertiesData read_audio_properties(
    TagLib::File* file, const TagLib::AudioProperties* audio)
{
    AudioPropertiesData info;
    if (audio == nullptr && file != nullptr) audio = file->audioProperties();
    if (audio != nullptr) {
        info.lengthInSeconds = audio->lengthInSeconds();
        info.lengthInMilliseconds = audio->lengthInMilliseconds();
        info.bitrate = audio->bitrate();
        info.sampleRate = audio->sampleRate();
        info.channels = audio->channels();
    }
    if (file == nullptr) return info;

    if (auto* f = dynamic_cast<TagLib::MPEG::File*>(file)) {
        fill_mpeg(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::FLAC::File*>(file)) {
        fill_flac(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::MP4::File*>(file)) {
        fill_mp4(info, f);
        return info;
    }

    if (dynamic_cast<TagLib::Ogg::Vorbis::File*>(file)) {
        fill_vorbis(info);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::Ogg::Opus::File*>(file)) {
        fill_opus(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::Ogg::FLAC::File*>(file)) {
        fill_ogg_flac(info, f);
        return info;
    }

    if (dynamic_cast<TagLib::Ogg::Speex::File*>(file)) {
        fill_speex(info);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
        fill_wav(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::RIFF::AIFF::File*>(file)) {
        fill_aiff(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::ASF::File*>(file)) {
        fill_asf(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::APE::File*>(file)) {
        fill_ape(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::DSF::File*>(file)) {
        fill_dsf(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::DSDIFF::File*>(file)) {
        fill_dsdiff(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::WavPack::File*>(file)) {
        fill_wavpack(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::MPC::File*>(file)) {
        fill_mpc(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::TrueAudio::File*>(file)) {
        fill_tta(info, f);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::Shorten::File*>(file)) {
        fill_shorten(info, f);
        return info;
    }

    if (dynamic_cast<TagLib::Mod::File*>(file)) {
        fill_mod(info);
        return info;
    }

    if (dynamic_cast<TagLib::S3M::File*>(file)) {
        fill_s3m(info);
        return info;
    }

    if (dynamic_cast<TagLib::IT::File*>(file)) {
        fill_it(info);
        return info;
    }

    if (dynamic_cast<TagLib::XM::File*>(file)) {
        fill_xm(info);
        return info;
    }

    if (auto const* f = dynamic_cast<TagLib::Matroska::File*>(file)) {
        fill_matroska(info, f);
        return info;
    }

    return info;
}

static uint32_t count_lame_fields(const taglib_wasm::LameExtension& lame) {
    uint32_t count = 19; // core fields, all always written
    if (lame.hasPeak) count++;
    if (lame.hasTrackGain) count++;
    if (lame.hasAlbumGain) count++;
    return count;
}

static void encode_lame(mpack_writer_t* writer,
                        const taglib_wasm::LameExtension& lame) {
    mpack_start_map(writer, count_lame_fields(lame));
    mpack_write_cstr(writer, "encoder");
    mpack_write_cstr(writer, lame.encoder);
    mpack_write_cstr(writer, "revision");
    mpack_write_uint(writer, lame.revision);
    mpack_write_cstr(writer, "vbrMethod");
    mpack_write_uint(writer, lame.vbrMethod);
    mpack_write_cstr(writer, "lowpassHz");
    mpack_write_uint(writer, lame.lowpassHz);
    if (lame.hasPeak) {
        mpack_write_cstr(writer, "peak");
        mpack_write_double(writer, lame.peak);
    }
    if (lame.hasTrackGain) {
        mpack_write_cstr(writer, "trackGainDb");
        mpack_write_double(writer, lame.trackGainDb);
    }
    if (lame.hasAlbumGain) {
        mpack_write_cstr(writer, "albumGainDb");
        mpack_write_double(writer, lame.albumGainDb);
    }
    mpack_write_cstr(writer, "encodingFlags");
    mpack_write_uint(writer, lame.encodingFlags);
    mpack_write_cstr(writer, "athType");
    mpack_write_uint(writer, lame.athType);
    mpack_write_cstr(writer, "bitrateKbps");
    mpack_write_uint(writer, lame.bitrateKbps);
    mpack_write_cstr(writer, "encoderDelay");
    mpack_write_uint(writer, lame.encoderDelay);
    mpack_write_cstr(writer, "encoderPadding");
    mpack_write_uint(writer, lame.encoderPadding);
    mpack_write_cstr(writer, "sourceSampleFrequency");
    mpack_write_uint(writer, lame.sourceSampleFrequency);
    mpack_write_cstr(writer, "unwiseSettingUsed");
    mpack_write_bool(writer, lame.unwiseSettingUsed);
    mpack_write_cstr(writer, "stereoMode");
    mpack_write_uint(writer, lame.stereoMode);
    mpack_write_cstr(writer, "noiseShaping");
    mpack_write_uint(writer, lame.noiseShaping);
    mpack_write_cstr(writer, "mp3Gain");
    mpack_write_int(writer, lame.mp3Gain);
    mpack_write_cstr(writer, "surroundInfo");
    mpack_write_uint(writer, lame.surroundInfo);
    mpack_write_cstr(writer, "preset");
    mpack_write_uint(writer, lame.preset);
    mpack_write_cstr(writer, "musicLength");
    mpack_write_uint(writer, lame.musicLength);
    mpack_write_cstr(writer, "musicCrc");
    mpack_write_uint(writer, lame.musicCrc);
    mpack_write_cstr(writer, "headerCrc");
    mpack_write_uint(writer, lame.headerCrc);
    mpack_finish_map(writer);
}

static uint32_t count_mpeg_fields(const taglib_wasm::LameInfo& mpeg) {
    uint32_t count = 2; // header, tocPresent
    if (mpeg.hasTotalFrames) count++;
    if (mpeg.hasTotalBytes) count++;
    if (mpeg.hasVbrScale) count++;
    if (mpeg.lame.valid) count++;
    return count;
}

static void encode_mpeg(mpack_writer_t* writer,
                        const taglib_wasm::LameInfo& mpeg) {
    mpack_start_map(writer, count_mpeg_fields(mpeg));
    mpack_write_cstr(writer, "header");
    mpack_write_cstr(writer, mpeg.header ? mpeg.header : "unknown");
    if (mpeg.hasTotalFrames) {
        mpack_write_cstr(writer, "totalFrames");
        mpack_write_uint(writer, mpeg.totalFrames);
    }
    if (mpeg.hasTotalBytes) {
        mpack_write_cstr(writer, "totalBytes");
        mpack_write_uint(writer, mpeg.totalBytes);
    }
    mpack_write_cstr(writer, "tocPresent");
    mpack_write_bool(writer, mpeg.tocPresent);
    if (mpeg.hasVbrScale) {
        mpack_write_cstr(writer, "vbrScale");
        mpack_write_uint(writer, mpeg.vbrScale);
    }
    if (mpeg.lame.valid) {
        mpack_write_cstr(writer, "lame");
        encode_lame(writer, mpeg.lame);
    }
    mpack_finish_map(writer);
}

uint32_t count_extended_audio_fields(const AudioPropertiesData& info) {
    uint32_t count = 0;
    if (info.bitsPerSample > 0) count++;
    if (info.codec[0] != '\0') count++;
    if (info.container[0] != '\0') count++;
    count++; // isLossless always written
    if (info.mpegVersion > 0) count++;
    if (info.mpegLayer > 0) count++;
    if (info.isEncrypted) count++;
    if (info.version > 0) count++;
    if (info.bitrateMode != nullptr) count++;
    if (info.outputGainValid) count++;
    if (!info.codecId.empty()) count++;
    if (info.mpegInfo.valid) count++;
    return count;
}

uint32_t encode_extended_audio(
    mpack_writer_t* writer, const AudioPropertiesData& info)
{
    uint32_t written = 0;

    if (info.bitsPerSample > 0) {
        mpack_write_cstr(writer, "bitsPerSample");
        mpack_write_uint(writer, static_cast<uint32_t>(info.bitsPerSample));
        written++;
    }

    if (info.codec[0] != '\0') {
        mpack_write_cstr(writer, "codec");
        mpack_write_cstr(writer, info.codec);
        written++;
    }

    if (info.container[0] != '\0') {
        mpack_write_cstr(writer, "containerFormat");
        mpack_write_cstr(writer, info.container);
        written++;
    }

    mpack_write_cstr(writer, "isLossless");
    mpack_write_bool(writer, info.isLossless);
    written++;

    if (info.mpegVersion > 0) {
        mpack_write_cstr(writer, "mpegVersion");
        if (info.mpegVersion == static_cast<int>(info.mpegVersion)) {
            mpack_write_uint(writer,
                             static_cast<uint32_t>(info.mpegVersion));
        } else {
            mpack_write_double(writer, info.mpegVersion);
        }
        written++;
    }

    if (info.mpegLayer > 0) {
        mpack_write_cstr(writer, "mpegLayer");
        mpack_write_uint(writer, static_cast<uint32_t>(info.mpegLayer));
        written++;
    }

    if (info.isEncrypted) {
        mpack_write_cstr(writer, "isEncrypted");
        mpack_write_bool(writer, true);
        written++;
    }

    if (info.version > 0) {
        mpack_write_cstr(writer, "formatVersion");
        mpack_write_uint(writer, static_cast<uint32_t>(info.version));
        written++;
    }

    if (info.bitrateMode != nullptr) {
        mpack_write_cstr(writer, "bitrateMode");
        mpack_write_cstr(writer, info.bitrateMode);
        written++;
    }

    if (info.outputGainValid) {
        mpack_write_cstr(writer, "outputGainDb");
        mpack_write_double(writer, info.outputGainDb);
        written++;
    }

    if (!info.codecId.empty()) {
        mpack_write_cstr(writer, "codecId");
        mpack_write_str(writer, info.codecId.c_str(),
                        static_cast<uint32_t>(info.codecId.size()));
        written++;
    }

    if (info.mpegInfo.valid) {
        mpack_write_cstr(writer, "mpeg");
        encode_mpeg(writer, info.mpegInfo);
        written++;
    }

    return written;
}
