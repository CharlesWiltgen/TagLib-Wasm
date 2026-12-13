#include <emscripten/bind.h>
#include <emscripten/val.h>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <string>
#include <taglib.h>
#include <fileref.h>
#include <tag.h>
#include <audioproperties.h>
#include <tpropertymap.h>
#include <tbytevector.h>
#include <tiostream.h>
#include <mpegfile.h>
#include <mpegproperties.h>
#include <mp4file.h>
#include <mp4tag.h>
#include <mp4item.h>
#include <mp4coverart.h>
#include <mp4properties.h>
#include <flacfile.h>
#include <flacpicture.h>
#include <flacproperties.h>
#include <vorbisfile.h>
#include <vorbisproperties.h>
#include <opusfile.h>
#include <opusproperties.h>
#include <oggflacfile.h>
#include <speexfile.h>
#include <wavfile.h>
#include <wavproperties.h>
#include <aifffile.h>
#include <aiffproperties.h>
#include <wavpackfile.h>
#include <wavpackproperties.h>
#include <trueaudiofile.h>
#include <trueaudioproperties.h>
#include <asffile.h>
#include <asfproperties.h>
#include <apefile.h>
#include <apeproperties.h>
#include <dsffile.h>
#include <dsdifffile.h>
#include <mpcfile.h>
#include <mpcproperties.h>
#include <shortenfile.h>
#include <shortenproperties.h>
#include <modfile.h>
#include <s3mfile.h>
#include <itfile.h>
#include <xmfile.h>
#include <matroskafile.h>
#include <id3v2tag.h>
#include <id3v2synchdata.h>
#include <unknownframe.h>
#include <attachedpictureframe.h>
#include <tpicturetype.h>
#include <popularimeterframe.h>
#include <chapterframe.h>
#include <eventtimingcodesframe.h>
#include <synchronizedlyricsframe.h>
#include <textidentificationframe.h>
#include <mp4chapter.h>
#include <xiphcomment.h>
#include "../src/capi/formats/taglib_lame.h"
#include "../src/capi/taglib_mp4_atoms.h"
#include "../src/capi/taglib_mp4_properties.h"
#include "../src/capi/taglib_mp4_freeform.h"
#include "../src/capi/taglib_mp4_items.h"
#include "../src/capi/taglib_id3_duplicate.h"
#include "../src/capi/taglib_read_fallbacks.h"
#include "../src/capi/taglib_intpair.h"
#include "../src/capi/taglib_asf_multi_value.h"
#include "../src/capi/taglib_asf_properties.h"
#include "../src/capi/taglib_mp4_advisory.h"
#include "../src/capi/taglib_mp4_genre.h"
#include "../src/capi/taglib_pictures_support.h"
#include "../src/capi/taglib_delta_dispatch.h"
#include "../src/capi/taglib_write_delta.h"
#include "../src/capi/core/vector_stream.h"
#include <id3v2frame.h>
#include <map>
#include <memory>
#include <string>
#include <set>
#include <vector>

using namespace emscripten;
using taglib_wasm::VectorStream;

// Forward declarations
class TagWrapper;
class AudioPropertiesWrapper;

// Wrapper classes for Tag and AudioProperties that ensure proper lifetime management
class TagWrapper {
private:
    TagLib::Tag* tag;
    
public:
    TagWrapper() : tag(nullptr) {}
    TagWrapper(TagLib::Tag* t) : tag(t) {}
    
    std::string title() const {
        return tag ? tag->title().toCString(true) : "";
    }
    
    std::string artist() const {
        return tag ? tag->artist().toCString(true) : "";
    }
    
    std::string album() const {
        return tag ? tag->album().toCString(true) : "";
    }
    
    std::string comment() const {
        return tag ? tag->comment().toCString(true) : "";
    }
    
    std::string genre() const {
        return tag ? tag->genre().toCString(true) : "";
    }
    
    unsigned int year() const {
        if (!tag) return 0;
        unsigned int y = tag->year();
        if (y != 0) return y;
        TagLib::PropertyMap props = tag->properties();
        // Raw ASF attributes (e.g. a lowercase "date" attribute) must be
        // visible here too — the WASI mirror reads the merged map, so
        // without this the two backends disagree on year (taglib-984r).
        taglib_wasm::merge_asf_unsupported_properties_into(
            dynamic_cast<TagLib::ASF::Tag*>(tag), props);
        auto it = props.find("DATE");
        if (it != props.end() && !it->second.isEmpty()) {
            y = it->second.front().toInt();
        }
        return y;
    }
    
    unsigned int track() const {
        return tag ? tag->track() : 0;
    }
    
    void setTitle(const std::string& value) {
        if (tag) tag->setTitle(TagLib::String(value, TagLib::String::UTF8));
    }
    
    void setArtist(const std::string& value) {
        if (tag) tag->setArtist(TagLib::String(value, TagLib::String::UTF8));
    }
    
    void setAlbum(const std::string& value) {
        if (tag) tag->setAlbum(TagLib::String(value, TagLib::String::UTF8));
    }
    
    void setComment(const std::string& value) {
        if (tag) tag->setComment(TagLib::String(value, TagLib::String::UTF8));
    }
    
    void setGenre(const std::string& value) {
        if (tag) tag->setGenre(TagLib::String(value, TagLib::String::UTF8));
    }
    
    void setYear(unsigned int value) {
        if (tag) tag->setYear(value);
    }
    
    void setTrack(unsigned int value) {
        if (tag) tag->setTrack(value);
    }
};

class AudioPropertiesWrapper {
private:
    TagLib::AudioProperties* props;
    TagLib::File* file;
    
public:
    AudioPropertiesWrapper() : props(nullptr), file(nullptr) {}
    AudioPropertiesWrapper(TagLib::AudioProperties* p, TagLib::File* f) : props(p), file(f) {}
    
    int lengthInSeconds() const {
        return props ? props->lengthInSeconds() : 0;
    }
    
    int lengthInMilliseconds() const {
        return props ? props->lengthInMilliseconds() : 0;
    }
    
    int bitrate() const {
        return props ? props->bitrate() : 0;
    }
    
    int sampleRate() const {
        return props ? props->sampleRate() : 0;
    }
    
    int channels() const {
        return props ? props->channels() : 0;
    }

    // OpusHead output gain in dB (Opus only; 0.0 for any other format).
    // TagLib exposes the raw Q7.8 fixed-point value; dB = raw / 256.0.
    double outputGainDb() const {
        if (auto* opusProps = dynamic_cast<TagLib::Ogg::Opus::Properties*>(props)) {
            return static_cast<double>(opusProps->outputGain()) / 256.0;
        }
        return 0.0;
    }

    int bitsPerSample() const {
        if (!props) return 0;
        
        // MP4/M4A files
        if (TagLib::MP4::Properties* mp4Props = dynamic_cast<TagLib::MP4::Properties*>(props)) {
            return mp4Props->bitsPerSample();
        }
        // FLAC files
        else if (TagLib::FLAC::Properties* flacProps = dynamic_cast<TagLib::FLAC::Properties*>(props)) {
            return flacProps->bitsPerSample();
        }
        // WAV files
        else if (TagLib::RIFF::WAV::Properties* wavProps = dynamic_cast<TagLib::RIFF::WAV::Properties*>(props)) {
            return wavProps->bitsPerSample();
        }
        // AIFF files
        else if (TagLib::RIFF::AIFF::Properties* aiffProps = dynamic_cast<TagLib::RIFF::AIFF::Properties*>(props)) {
            return aiffProps->bitsPerSample();
        }
        // WavPack files
        else if (TagLib::WavPack::Properties* wvProps = dynamic_cast<TagLib::WavPack::Properties*>(props)) {
            return wvProps->bitsPerSample();
        }
        // TrueAudio files
        else if (TagLib::TrueAudio::Properties* ttaProps = dynamic_cast<TagLib::TrueAudio::Properties*>(props)) {
            return ttaProps->bitsPerSample();
        }
        // ASF/WMA files
        else if (TagLib::ASF::Properties* asfProps = dynamic_cast<TagLib::ASF::Properties*>(props)) {
            return asfProps->bitsPerSample();
        }
        // Matroska files
        else if (TagLib::Matroska::Properties* mkProps = dynamic_cast<TagLib::Matroska::Properties*>(props)) {
            return mkProps->bitsPerSample();
        }

        return 0;
    }
    
    std::string codec() const {
        if (!props || !file) return "unknown";
        
        // MP4/M4A files
        if (TagLib::MP4::Properties* mp4Props = dynamic_cast<TagLib::MP4::Properties*>(props)) {
            // TagLib 2.3.2 detects AC-3/E-AC-3/FLAC/DTS/Opus sample entries in
            // MP4 (previously all non-ALAC tracks read as AAC). Twin of the
            // switch in src/capi/taglib_audio_props.cpp — keep in sync.
            switch (mp4Props->codec()) {
                case TagLib::MP4::Properties::AAC:
                    return "AAC";
                case TagLib::MP4::Properties::ALAC:
                    return "ALAC";
                case TagLib::MP4::Properties::AC3:
                    return "AC-3";
                case TagLib::MP4::Properties::EAC3:
                    return "E-AC-3";
                case TagLib::MP4::Properties::FLAC:
                    return "FLAC";
                case TagLib::MP4::Properties::DTS:
                    return "DTS";
                case TagLib::MP4::Properties::Opus:
                    return "Opus";
                default:
                    return "unknown";
            }
        }
        // MP3 files. ADTS (raw .aac) is parsed by MPEG::File too, so the codec
        // comes from the stream header, not the file class (taglib-v4n).
        else if (dynamic_cast<TagLib::MPEG::File*>(file)) {
            if (TagLib::MPEG::Properties* mpegProps =
                    dynamic_cast<TagLib::MPEG::Properties*>(props)) {
                if (mpegProps->isADTS()) return "AAC";
            }
            return "MP3";
        }
        // FLAC files
        else if (dynamic_cast<TagLib::FLAC::File*>(file)) {
            return "FLAC";
        }
        // OGG Vorbis files
        else if (dynamic_cast<TagLib::Ogg::Vorbis::File*>(file)) {
            return "Vorbis";
        }
        // OGG Opus files
        else if (dynamic_cast<TagLib::Ogg::Opus::File*>(file)) {
            return "Opus";
        }
        // OGG FLAC / Speex: twin of the WASI shim's Ogg branches
        // (src/capi/taglib_audio_props.cpp) — keep both backends in sync.
        else if (dynamic_cast<TagLib::Ogg::FLAC::File*>(file)) {
            return "FLAC";
        }
        else if (dynamic_cast<TagLib::Ogg::Speex::File*>(file)) {
            return "Speex";
        }
        // WAV files
        else if (TagLib::RIFF::WAV::File* wavFile = dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
            // WAV can contain various codecs, but we'll report PCM for uncompressed
            if (TagLib::RIFF::WAV::Properties* wavProps = dynamic_cast<TagLib::RIFF::WAV::Properties*>(props)) {
                unsigned int format = wavProps->format();
                if (format == 1) return "PCM";
                else if (format == 3) return "IEEEFloat";
                else return "WAV";
            }
            return "WAV";
        }
        // AIFF files
        else if (dynamic_cast<TagLib::RIFF::AIFF::File*>(file)) {
            // AIFF-C's COMM chunk names the codec in a 4CC; a plain AIFF
            // (empty type) or NONE/sowt AIFF-C is PCM, fl32/fl64 are IEEE
            // float, ulaw/alaw are G.711 (lossy). Mirror the WAV rule and
            // src/capi/taglib_audio_props.cpp (keep both in sync).
            std::string type;
            if (TagLib::RIFF::AIFF::Properties* aiffProps = dynamic_cast<TagLib::RIFF::AIFF::Properties*>(props)) {
                const TagLib::ByteVector typeBytes = aiffProps->compressionType();
                if (!typeBytes.isEmpty()) {
                    type.assign(typeBytes.data(), typeBytes.size());
                }
                for (char& c : type) {
                    c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
                }
            }
            if (type.empty() || type == "NONE" || type == "SOWT") return "PCM";
            if (type == "FL32" || type == "FL64") return "IEEEFloat";
            if (type == "ULAW" || type == "ALAW") return "G.711";
            return "AIFF";
        }
        // WavPack files
        else if (dynamic_cast<TagLib::WavPack::File*>(file)) {
            return "WavPack";
        }
        // TrueAudio files
        else if (dynamic_cast<TagLib::TrueAudio::File*>(file)) {
            return "TTA";
        }
        // ASF/WMA files
        else if (dynamic_cast<TagLib::ASF::File*>(file)) {
            return "WMA";
        }
        // Matroska files - report codec name from container
        else if (auto* mkFile = dynamic_cast<TagLib::Matroska::File*>(file)) {
            auto* mkProps = dynamic_cast<TagLib::Matroska::Properties*>(mkFile->audioProperties());
            if (mkProps) {
                TagLib::String cn = mkProps->codecName();
                if (!cn.isEmpty()) {
                    std::string name = cn.to8Bit(true);
                    if (name.find("OPUS") != std::string::npos) return "Opus";
                    if (name.find("VORBIS") != std::string::npos) return "Vorbis";
                    if (name.find("FLAC") != std::string::npos) return "FLAC";
                    if (name.find("PCM") != std::string::npos) return "PCM";
                    if (name.find("TRUEHD") != std::string::npos) return "TrueHD";
                    if (name.find("AAC") != std::string::npos) return "AAC";
                    if (name.find("MPEG") != std::string::npos) return "MP3";
                }
            }
            return "unknown";
        }

        return "unknown";
    }

    // Raw MP4 sample-entry four-CC (e.g. "mp4a", "alac", "ec-3", "fLaC").
    // Empty on every other container; twin of the WASI shim's codecId.
    std::string codecId() const {
        if (!props) return "";
        if (TagLib::MP4::Properties* mp4Props =
                dynamic_cast<TagLib::MP4::Properties*>(props)) {
            return mp4Props->codecId().to8Bit(true);
        }
        return "";
    }
    
    bool isLossless() const {
        std::string codecName = codec();
        
        // Lossless codecs
        if (codecName == "ALAC" ||      // Apple Lossless
            codecName == "FLAC" ||      // Free Lossless Audio Codec
            codecName == "PCM" ||       // Uncompressed PCM (WAV/AIFF)
            codecName == "IEEEFloat" || // Uncompressed floating point
            codecName == "WavPack" ||   // WavPack lossless
            codecName == "TTA") {       // TrueAudio lossless
            return true;
        }
        
        // Lossy codecs
        if (codecName == "AAC" ||       // Advanced Audio Coding
            codecName == "MP3" ||       // MPEG Layer 3
            codecName == "Vorbis" ||    // Ogg Vorbis
            codecName == "Opus") {      // Opus
            return false;
        }
        
        // Unknown codec - assume lossy
        return false;
    }
    
    int mpegVersion() const {
        if (!props) return 0;
        if (auto* mpegProps = dynamic_cast<TagLib::MPEG::Properties*>(props)) {
            return mpegProps->version() == TagLib::MPEG::Header::Version1 ? 1 : 2;
        }
        return 0;
    }

    int mpegLayer() const {
        if (!props) return 0;
        if (auto* mpegProps = dynamic_cast<TagLib::MPEG::Properties*>(props)) {
            return mpegProps->layer();
        }
        return 0;
    }

    std::string bitrateMode() const {
        if (!props || !file) return "";
        auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(file);
        auto* mpegProps = dynamic_cast<TagLib::MPEG::Properties*>(props);
        if (!mpegFile || !mpegProps) return "";

        long firstFrame = mpegFile->firstFrameOffset();
        if (firstFrame < 0) return "";

        mpegFile->seek(firstFrame);
        TagLib::ByteVector frameBytes = mpegFile->readBlock(taglib_wasm::kRequiredFirstFrameBytes);
        int rawVersion = static_cast<int>(mpegProps->version());
        int rawChannelMode = static_cast<int>(mpegProps->channelMode());
        auto lame = taglib_wasm::parseLameInfo(
            reinterpret_cast<const unsigned char*>(frameBytes.data()),
            static_cast<size_t>(frameBytes.size()),
            rawVersion, rawChannelMode);
        if (lame.valid && lame.mode != taglib_wasm::BitrateMode::Unknown) {
            const char* str = taglib_wasm::modeString(lame.mode);
            return str ? std::string(str) : std::string();
        }
        return "";
    }

    // Xing/Info/VBRI header + LAME extension, or undefined for non-MPEG.
    val mpeg() const {
        if (!props || !file) return val::undefined();
        auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(file);
        auto* mpegProps = dynamic_cast<TagLib::MPEG::Properties*>(props);
        if (!mpegFile || !mpegProps) return val::undefined();

        long firstFrame = mpegFile->firstFrameOffset();
        if (firstFrame < 0) return val::undefined();
        mpegFile->seek(firstFrame);
        TagLib::ByteVector frameBytes =
            mpegFile->readBlock(taglib_wasm::kRequiredFirstFrameBytes);
        auto info = taglib_wasm::parseLameInfo(
            reinterpret_cast<const unsigned char*>(frameBytes.data()),
            static_cast<size_t>(frameBytes.size()),
            static_cast<int>(mpegProps->version()),
            static_cast<int>(mpegProps->channelMode()));
        if (!info.valid) return val::undefined();

        val obj = val::object();
        obj.set("header", std::string(info.header ? info.header : "unknown"));
        if (info.hasTotalFrames)
            obj.set("totalFrames", static_cast<unsigned>(info.totalFrames));
        if (info.hasTotalBytes)
            obj.set("totalBytes", static_cast<unsigned>(info.totalBytes));
        obj.set("tocPresent", info.tocPresent);
        if (info.hasVbrScale)
            obj.set("vbrScale", static_cast<unsigned>(info.vbrScale));

        if (info.lame.valid) {
            val lame = val::object();
            lame.set("encoder", std::string(info.lame.encoder));
            lame.set("revision", static_cast<unsigned>(info.lame.revision));
            lame.set("vbrMethod", static_cast<unsigned>(info.lame.vbrMethod));
            lame.set("lowpassHz", static_cast<unsigned>(info.lame.lowpassHz));
            if (info.lame.hasPeak) lame.set("peak", info.lame.peak);
            if (info.lame.hasTrackGain)
                lame.set("trackGainDb", info.lame.trackGainDb);
            if (info.lame.hasAlbumGain)
                lame.set("albumGainDb", info.lame.albumGainDb);
            lame.set("encodingFlags",
                     static_cast<unsigned>(info.lame.encodingFlags));
            lame.set("athType", static_cast<unsigned>(info.lame.athType));
            lame.set("bitrateKbps",
                     static_cast<unsigned>(info.lame.bitrateKbps));
            lame.set("encoderDelay",
                     static_cast<unsigned>(info.lame.encoderDelay));
            lame.set("encoderPadding",
                     static_cast<unsigned>(info.lame.encoderPadding));
            lame.set("sourceSampleFrequency",
                     static_cast<unsigned>(info.lame.sourceSampleFrequency));
            lame.set("unwiseSettingUsed", info.lame.unwiseSettingUsed);
            lame.set("stereoMode",
                     static_cast<unsigned>(info.lame.stereoMode));
            lame.set("noiseShaping",
                     static_cast<unsigned>(info.lame.noiseShaping));
            lame.set("mp3Gain", info.lame.mp3Gain);
            lame.set("surroundInfo",
                     static_cast<unsigned>(info.lame.surroundInfo));
            lame.set("preset", static_cast<unsigned>(info.lame.preset));
            lame.set("musicLength",
                     static_cast<unsigned>(info.lame.musicLength));
            lame.set("musicCrc", static_cast<unsigned>(info.lame.musicCrc));
            lame.set("headerCrc", static_cast<unsigned>(info.lame.headerCrc));
            obj.set("lame", lame);
        }
        return obj;
    }

    bool isEncrypted() const {
        if (!props) return false;
        if (auto* mp4Props = dynamic_cast<TagLib::MP4::Properties*>(props)) {
            return mp4Props->isEncrypted();
        }
        if (auto* asfProps = dynamic_cast<TagLib::ASF::Properties*>(props)) {
            return asfProps->isEncrypted();
        }
        return false;
    }

    int formatVersion() const {
        if (!props) return 0;
        if (auto* apeProps = dynamic_cast<TagLib::APE::Properties*>(props)) {
            return apeProps->version();
        }
        if (auto* wvProps = dynamic_cast<TagLib::WavPack::Properties*>(props)) {
            return wvProps->version();
        }
        if (auto* ttaProps = dynamic_cast<TagLib::TrueAudio::Properties*>(props)) {
            return ttaProps->ttaVersion();
        }
        if (auto* mpcProps = dynamic_cast<TagLib::MPC::Properties*>(props)) {
            return mpcProps->mpcVersion();
        }
        if (auto* shnProps = dynamic_cast<TagLib::Shorten::Properties*>(props)) {
            return shnProps->shortenVersion();
        }
        return 0;
    }

    std::string containerFormat() const {
        if (!file) return "unknown";
        
        // Detect container format based on file type
        if (TagLib::MPEG::File* mpegFile = dynamic_cast<TagLib::MPEG::File*>(file)) {
            // ADTS (raw .aac) rides in MPEG::File but is its own container.
            if (TagLib::MPEG::Properties* mpegProps =
                    dynamic_cast<TagLib::MPEG::Properties*>(mpegFile->audioProperties())) {
                if (mpegProps->isADTS()) return "ADTS";
            }
            return "MP3";
        }
        else if (dynamic_cast<TagLib::MP4::File*>(file)) {
            return "MP4"; // Includes .m4a files (ISO Base Media File Format)
        }
        else if (dynamic_cast<TagLib::FLAC::File*>(file)) {
            return "FLAC";
        }
        else if (dynamic_cast<TagLib::Ogg::Vorbis::File*>(file) ||
                 dynamic_cast<TagLib::Ogg::Opus::File*>(file) ||
                 dynamic_cast<TagLib::Ogg::FLAC::File*>(file) ||
                 dynamic_cast<TagLib::Ogg::Speex::File*>(file)) {
            return "OGG";
        }
        else if (dynamic_cast<TagLib::RIFF::WAV::File*>(file)) {
            return "WAV";
        }
        else if (dynamic_cast<TagLib::RIFF::AIFF::File*>(file)) {
            return "AIFF";
        }
        else if (dynamic_cast<TagLib::WavPack::File*>(file)) {
            return "WavPack";
        }
        else if (dynamic_cast<TagLib::TrueAudio::File*>(file)) {
            return "TTA";
        }
        else if (dynamic_cast<TagLib::ASF::File*>(file)) {
            return "ASF";
        }
        else if (dynamic_cast<TagLib::Matroska::File*>(file)) {
            return "Matroska";
        }

        return "unknown";
    }
};

// Picture wrapper class for managing album art/cover images
class PictureWrapper {
public:
    std::string mimeType;
    val data;
    int type;
    std::string description;
    
    PictureWrapper() : type(3) {} // Default to FrontCover
    
    PictureWrapper(const std::string& mime, const val& imgData, int picType, const std::string& desc)
        : mimeType(mime), data(imgData), type(picType), description(desc) {}
};

// taglib-b67: MPEG::File::save()'s default Duplicate mode synchronizes
// ID3v1<->ID3v2 through TagLib::Tag's typed getters/setters (title(),
// artist(), ...), not through raw frame bytes. Each of these getters reads
// exactly one ID3v2 frame ID (see id3v2tag.cpp title()/artist()/album()/
// comment()/genre()/year()/track()). If a raw UnknownFrame is written to one
// of these IDs, the typed getter can't decode it and reads back "" — and if
// the paired ID3v1 field is also empty, the sync calls setTitle("") (etc.),
// which ID3v2::Tag::setTextFrame() treats as "delete this frame" instead of
// leaving the raw bytes alone. A raw write to any OTHER frame ID (PRIV,
// RGAD, SYTC, ...) is invisible to Tag's typed interface and can never
// trigger this, so only these IDs need the DoNotDuplicate escape hatch.
static const std::set<std::string> ID3V1_MAPPED_FRAME_IDS = {
    "TIT2", "TPE1", "TALB", "COMM", "TCON", "TDRC", "TRCK",
};

/**
 * One write-intent delta application's outcome (write-intent Task 7).
 *
 * A collision or an entry with no writable owner is surfaced, never swallowed:
 * the JS wrapper turns a non-ok outcome into a MetadataError.
 */
struct DeltaOutcome {
    bool ok = true;
    std::string code;
    std::string tag;
    std::string key;
};

static const char* tag_kind_name(taglib_wasm::TagKind kind) {
    using taglib_wasm::TagKind;
    switch(kind) {
    case TagKind::Id3v2: return "ID3v2";
    case TagKind::Ape: return "APE";
    case TagKind::Id3v1: return "ID3v1";
    case TagKind::Xiph: return "Xiph";
    case TagKind::Info: return "INFO";
    case TagKind::Other: break;
    }
    return "Other";
}

/**
 * The physical ID3v2 frame ID a PropertyMap key mutates, matching the frame
 * FrameFactory::createFrameForProperty() creates. Raw frame writes are
 * addressed by this 4-byte ID, so a pending raw TIT2 outranks a typed TITLE
 * while a raw COMM does not. Nonbasic keys use the special cases the factory
 * implements (UFID, USLT, WXXX, COMM descriptions, TIPL/TMCL members, TXXX).
 */
static std::string id3v2_frame_id_for_key(const TagLib::String& key) {
    if(TagLib::ByteVector id = TagLib::ID3v2::Frame::keyToFrameID(key);
       !id.isEmpty()) {
        return std::string(id.data(), id.size());
    }
    if(key == "MUSICBRAINZ_TRACKID") return "UFID";
    if(key == "LYRICS" || key.startsWith(TagLib::ID3v2::Frame::lyricsPrefix))
        return "USLT";
    if(key == "URL" || key.startsWith(TagLib::ID3v2::Frame::urlPrefix))
        return "WXXX";
    if(key.startsWith(TagLib::ID3v2::Frame::commentPrefix)) return "COMM";
    if(TagLib::ID3v2::TextIdentificationFrame::involvedPeopleMap().contains(key))
        return "TIPL";
    if(key.startsWith(TagLib::ID3v2::Frame::instrumentPrefix)) return "TMCL";
    return "TXXX";
}

// Typed MP4 freeform values cross Embind as raw bytes (taglib-gja).
static val mp4_freeform_bytes_to_val(const std::string& bytes) {
    if (bytes.empty()) return val::global("Uint8Array").new_(0);
    val view = val(emscripten::typed_memory_view(
        bytes.size(), reinterpret_cast<const uint8_t*>(bytes.data())));
    return view.call<val>("slice");
}

static std::string mp4_freeform_val_to_bytes(const val& value) {
    if (value.isUndefined() || value.isNull()) return {};
    std::vector<uint8_t> bytes =
        emscripten::convertJSArrayToNumberVector<uint8_t>(
            val::global("Uint8Array").call<val>("from", value));
    return std::string(reinterpret_cast<const char*>(bytes.data()),
                       bytes.size());
}

// Test-only (ADR-010 decision 7): expose TagLib's full atom -> property map so
// the TypeScript ownership table can be validated against TagLib in both
// directions. Emits a JSON object; an atom name is four byte codes, so a
// non-ASCII byte is emitted as \u00XX (Latin-1 semantics) and JSON.parse gives
// back the same character.
class MP4PropertyMapProbe : public TagLib::MP4::ItemFactory {
public:
    std::string propertyMapJson() const {
        std::string json = "{";
        bool first = true;
        for (const auto& [name, property] : namePropertyMap()) {
            if (!first) json += ',';
            first = false;
            json += jsonString(std::string(name.data(), name.size()));
            json += ':';
            json += jsonString(property.to8Bit(true));
        }
        json += '}';
        return json;
    }

private:
    static std::string jsonString(const std::string& bytes) {
        std::string out = "\"";
        for (const unsigned char c : bytes) {
            if (c == '"' || c == '\\') {
                out += '\\';
                out += static_cast<char>(c);
            } else if (c < 0x20 || c >= 0x7f) {
                char escaped[7];
                std::snprintf(escaped, sizeof escaped, "\\u%04x", c);
                out += escaped;
            } else {
                out += static_cast<char>(c);
            }
        }
        out += '"';
        return out;
    }
};

// Helper class to manage stream lifetime
class FileHandle {
private:
    std::unique_ptr<VectorStream> stream;
    // taglib-f5hp: fileRef is the SOLE owner of the TagLib::File. There is
    // deliberately no `std::unique_ptr<TagLib::File> file` member beside it:
    // TagLib::FileRef(File*) takes ownership (fileref.h:208-212) and its private
    // destructor is `delete file`, so a second owning pointer double-frees the
    // File on teardown. That corrupted the allocator, which aborts as a Wasm
    // `unreachable` -- uncatchable, and deferred all the way to dispose().
    std::unique_ptr<TagLib::FileRef> fileRef;
    // taglib-b67: frame IDs (from ID3V1_MAPPED_FRAME_IDS) currently holding a
    // raw-written (UnknownFrame) value on this handle. Non-empty => save()
    // must skip MPEG::File's default Duplicate sync (see comment above) to
    // avoid it clobbering these frames; cleared per-ID once no raw frame
    // remains under that ID, so unrelated raw writes (PRIV, RGAD, ...) and
    // fully-removed raw writes don't disable normal ID3v1/ID3v2 sync.
    std::set<std::string> rawMappedFrameIds;
    // Write-intent Task 7: every ID3v2 frame ID holding a raw write since
    // load or the last successful save, WITH its bodies so the write can be
    // replayed AFTER a typed delta. That replay (not a logical-key suppression)
    // is what makes raw precedence per PHYSICAL frame: the typed mutation
    // removes every representation of its key, then the raw frame is restored
    // on top (write-intent review #11). Cleared on a successful save and on
    // load.
    struct RawFrameWrite {
        bool removed = false;
        std::vector<TagLib::ByteVector> bodies;
    };
    std::map<std::string, RawFrameWrite> rawFrameWrites = {};
    // Aggregate write-intent dirty flags for the save masks (Task 10 consumes
    // them). Retained on failure, reset on a successful save or a fresh load.
    bool apeDirty = false;
    // Write-intent Task 10: ID3v1-mapped frame IDs the typed delta touched
    // (write or clear). The Duplicate pass must not fill those from ID3v1, so
    // an empty explicit value cannot be overwritten or deleted. Cleared on a
    // successful save (the values are on disk) and on a fresh load.
    std::set<std::string> deltaMappedFrameIds;
    // Task 10: whether the CALLER's delta touched ID3v1's comment/track
    // region. A targeted pair write (plan_pair_totals) never reaches ID3v1 and
    // must not disable the v1.0 comment restore (review #1/#2).
    bool id3v1RegionTouched = false;
    // Write-intent review #7: the no-Xiph-block duplicate state for a FLAC
    // loaded without a Vorbis comment. Recorded at load (before any write) and
    // its intent updated per successful delta; reconciled after the save.
    taglib_wasm::FlacNoXiphState flacNoXiph;
    bool flacNoXiphActive = false;
    // Write-intent §B3.6: the pair plan deliberately left ID3v1's track byte
    // alone; the save's duplicate pass must not fill it from ID3v2.
    bool suppressId3v1TrackFill = false;

    // Task 10: choose the MPEG save's Duplicate mode from the pending state.
    // Twin of save_mpeg_with_duplicate_control() in src/capi/taglib_write.cpp.
    bool save_mpeg_with_duplicate_control(
        TagLib::MPEG::File* mpeg, TagLib::ID3v2::Version version,
        const std::vector<std::string>& suppressedFills) {
        if (!rawMappedFrameIds.empty()) {  // taglib-b67
            return mpeg->save(TagLib::MPEG::File::AllTags,
                              TagLib::File::StripOthers, version,
                              TagLib::File::DoNotDuplicate);
        }
        if (!suppressedFills.empty() || suppressId3v1TrackFill ||
            taglib_wasm::id3_duplicate_would_destroy(mpeg)) {
            // taglib-9m0w: run the sync losslessly, skipping only the fills an
            // explicit delta or a raw write/removal owns (Task 10).
            taglib_wasm::duplicate_id3_tags_losslessly(
                mpeg, suppressedFills, suppressId3v1TrackFill);
            return mpeg->save(TagLib::MPEG::File::AllTags,
                              TagLib::File::StripOthers, version,
                              TagLib::File::DoNotDuplicate);
        }
        return mpeg->save(TagLib::MPEG::File::AllTags,
                          TagLib::File::StripOthers, version,
                          TagLib::File::Duplicate);
    }

public:
    FileHandle() = default;
    
    bool loadFromBuffer(const val& jsBuffer) {
        try {
            // A fresh load owns no pending write state (see rawFrameWrites).
            rawFrameWrites.clear();
            rawMappedFrameIds.clear();
            deltaMappedFrameIds.clear();
            id3v1RegionTouched = false;
            flacNoXiphActive = false;
            suppressId3v1TrackFill = false;
            apeDirty = false;
            unsigned int length = jsBuffer["length"].as<unsigned int>();
            if (length == 0) return false;

            // Allocate a temporary buffer and bulk-copy JS data via
            // typed_memory_view, then move it into VectorStream.
            std::vector<char> buf(length, '\0');
            val memoryView = val(emscripten::typed_memory_view(
                length, reinterpret_cast<uint8_t*>(buf.data())));
            memoryView.call<void>("set", jsBuffer);

            // Sniffed while `buf` still owns its bytes: VectorStream takes
            // ownership of the storage below, and the tracker signatures need
            // most of the file (S3M's "SCRM" sits at 44, MOD's tag at 1080), so
            // a fixed 12-byte header is not enough to see them.
            const std::string format = detectFormat(buf.data(), buf.size());

            // Parse into LOCALS and swap only on success: a failed adoption
            // (the post-commit reload path) must leave the live file object
            // and the stream it reads intact, not dangling.
            auto freshStream =
                std::make_unique<VectorStream>(std::move(buf));
            freshStream->seek(0, TagLib::IOStream::Beginning);
            std::unique_ptr<TagLib::FileRef> freshRef =
                std::make_unique<TagLib::FileRef>(freshStream.get());

            if (!freshRef->isNull() && freshRef->file() &&
                freshRef->file()->isValid()) {
                // MP4 genre precedence: the string ©gen beats a preceding gnre
                // (taglib-lna2). The in-memory tag is this backend's write
                // model, so resolving it at load fixes tag().genre,
                // properties(), getMP4Item("©gen") and save() at once.
                taglib_wasm::resolve_mp4_genre_precedence(freshRef->file());
            } else {
                // If FileRef failed, try specific file types based on format
                // detection. The tracker modules are reachable ONLY here: this
                // stream has no name, so FileRef's extension route cannot fire,
                // and upstream FileRef::detectByContent has no TAGLIB_WITH_MOD
                // branch (nor does Mod/S3M/IT/XM expose isSupported()), so
                // content detection can never resolve them (taglib-uat8).
                freshStream->seek(0, TagLib::IOStream::Beginning);
                std::unique_ptr<TagLib::File> detected;
                if (format == "mp3") {
                    detected.reset(new TagLib::MPEG::File(freshStream.get()));
                } else if (format == "flac") {
                    detected.reset(new TagLib::FLAC::File(freshStream.get()));
                } else if (format == "ogg") {
                    detected.reset(
                        new TagLib::Ogg::Vorbis::File(freshStream.get()));
                } else if (format == "mp4") {
                    detected.reset(new TagLib::MP4::File(freshStream.get()));
                } else if (format == "wav") {
                    detected.reset(
                        new TagLib::RIFF::WAV::File(freshStream.get()));
                } else if (format == "aiff") {
                    detected.reset(
                        new TagLib::RIFF::AIFF::File(freshStream.get()));
                } else if (format == "matroska") {
                    detected.reset(
                        new TagLib::Matroska::File(freshStream.get()));
                } else if (format == "mod") {
                    detected.reset(new TagLib::Mod::File(freshStream.get()));
                } else if (format == "s3m") {
                    detected.reset(new TagLib::S3M::File(freshStream.get()));
                } else if (format == "it") {
                    detected.reset(new TagLib::IT::File(freshStream.get()));
                } else if (format == "xm") {
                    detected.reset(new TagLib::XM::File(freshStream.get()));
                }
                if (!detected || !detected->isValid()) return false;
                // release(), not get(): FileRef deletes what it is handed, so
                // letting `detected` keep ownership too would free it twice.
                freshRef =
                    std::make_unique<TagLib::FileRef>(detected.release());
                if (freshRef->isNull()) return false;
                taglib_wasm::resolve_mp4_genre_precedence(freshRef->file());
            }

            // Commit: destroy the old FileRef first (it does not own the old
            // stream), then replace that stream. No live File outlives its
            // stream on either path.
            fileRef = std::move(freshRef);
            stream = std::move(freshStream);
            recordFlacNoXiphState();
            return true;
        } catch (...) {
            return false;
        }
    }
    
    bool isValid() const {
        return fileRef && !fileRef->isNull();
    }
    
    // A save settles the handle into the bytes just written.
    // - MP4 (taglib-acyi): TagLib's tag keeps an atom tree whose `ilst` node
    //   length is never updated (saveExisting resizes only the ilst's parents),
    //   so a second save on the same object recomputes a wrong delta, appends a
    //   `free` padding atom and leaves the moov unparseable.
    // - MPEG (taglib-6ubi.9): a raw ID3v2 frame write stores an UnknownFrame,
    //   and the typed reader (complexProperties("PICTURE")) cannot see an APIC
    //   written that way. addPicture() after a save therefore rebuilt the
    //   picture list without the raw picture and its replace-all write erased
    //   it.
    // Re-parsing the written bytes gives the same state a fresh open gets — the
    // per-save snapshot model the WASI backend follows. FLAC is included: the
    // no-Xiph pair capture/restore saves a second time on a reparsed file on
    // WASI (§B7), and Embind's handle must read the same final bytes rather
    // than reconcile only its in-memory object (review Important B7/F3).
    bool reloadAfterSave() {
        if (!fileRef || !fileRef->file() || !stream) return true;
        const bool isMp4 =
            dynamic_cast<TagLib::MP4::File*>(fileRef->file()) != nullptr;
        const bool isMpeg =
            dynamic_cast<TagLib::MPEG::File*>(fileRef->file()) != nullptr;
        const bool isFlac =
            dynamic_cast<TagLib::FLAC::File*>(fileRef->file()) != nullptr;
        if (!isMp4 && !isMpeg && !isFlac) return true;
        // Parse a fresh stream over exactly the bytes just saved. The direct
        // constructor (not FileRef) is the path that parses: FileRef's content
        // detection leaves the stream positioned after its probes, and these
        // formats read from the current position — the load path below falls
        // back to this same construction for the same reason.
        std::vector<char> bytes(
            reinterpret_cast<const char*>(stream->bufData()),
            reinterpret_cast<const char*>(stream->bufData()) + stream->bufSize());
        auto fresh = std::make_unique<VectorStream>(std::move(bytes));
        fresh->seek(0, TagLib::IOStream::Beginning);
        std::unique_ptr<TagLib::File> reparsed(
            isMp4    ? static_cast<TagLib::File*>(
                           new TagLib::MP4::File(fresh.get()))
            : isMpeg ? static_cast<TagLib::File*>(
                           new TagLib::MPEG::File(fresh.get()))
                     : static_cast<TagLib::File*>(
                           new TagLib::FLAC::File(fresh.get())));
        if (!reparsed->isValid() || !reparsed->tag()) return false;
        auto rebuilt = std::make_unique<TagLib::FileRef>(reparsed.release());
        if (rebuilt->isNull()) return false;
        // Replace the file first (the old stream is still alive for its
        // destructor), then the stream it referenced.
        fileRef = std::move(rebuilt);
        stream = std::move(fresh);
        if (isMp4) taglib_wasm::resolve_mp4_genre_precedence(fileRef->file());
        return true;
    }

    /** Record the no-Xiph block state BEFORE the first write (review #7). */
    void recordFlacNoXiphState() {
        flacNoXiphActive = false;
        if (!fileRef || !fileRef->file()) return;
        auto* flac = dynamic_cast<TagLib::FLAC::File*>(fileRef->file());
        if (!flac || flac->hasXiphComment()) return;
        flacNoXiph = taglib_wasm::record_flac_no_xiph(flac,
                                                     taglib_wasm::Delta{});
        flacNoXiphActive = true;
    }

    /** Replay every pending raw frame write after a typed delta (review #11). */
    void reapplyRawFrames(TagLib::MPEG::File* mpeg) {
        if (!mpeg) return;
        for (const auto& [id, write] : rawFrameWrites) {
            const TagLib::ByteVector idBv(id.data(), id.size());
            TagLib::ID3v2::Tag* tag =
                write.removed ? mpeg->ID3v2Tag(false) : mpeg->ID3v2Tag(true);
            if (!tag) continue;
            tag->removeFrames(idBv);
            if (write.removed) continue;
            for (const auto& body : write.bodies) {
                TagLib::ByteVector full;
                full.append(idBv);
                full.append(TagLib::ID3v2::SynchData::fromUInt(body.size()));
                full.append(TagLib::ByteVector("\0\0", 2));
                full.append(body);
                tag->addFrame(new TagLib::ID3v2::UnknownFrame(full));
            }
        }
    }

    bool save() { return save_with_id3_options(4, 0, false); }

    bool saveWithId3Options(int version, int id3v1Mode) {
        return save_with_id3_options(version, id3v1Mode, true);
    }

    bool save_with_id3_options(int version, int id3v1Mode, bool explicitOptions) {
        if (!fileRef) return false;
        // Task 10: ID3v1.0 comment preservation. The v1.1 renderer always
        // writes 28 comment bytes + NUL + track, truncating a valid 30-byte
        // comment. Only a save that RENDERS a physical ID3v1 tag qualifies:
        // capture from the opened file, skip the keep/remove modes (and a
        // file with no tag), and never re-create a stripped one (review #1).
        const bool restoreId3v1Region =
            stream && taglib_wasm::has_physical_id3v1(fileRef->file()) &&
            (!explicitOptions || id3v1Mode == 0);
        taglib_wasm::Id3v1CommentRegion id3v1Region;
        if (restoreId3v1Region) {
            id3v1Region = taglib_wasm::capture_id3v1_comment_region(*stream);
            // The capture seeks to EOF; keep the stream at the start for the
            // save's own absolute seeks.
            stream->seek(0, TagLib::IOStream::Beginning);
        }
        // Raw precedence is INDEPENDENT of API order: replay every pending raw
        // frame after all structured edits (ratings/POPM, pictures/APIC) and
        // before the save's duplicate handling. setDelta's replay only keeps
        // staged reads honest between calls; this is the final word.
        if (!rawFrameWrites.empty()) {
            reapplyRawFrames(dynamic_cast<TagLib::MPEG::File*>(fileRef->file()));
        }
        // The Duplicate pass may fill an empty ID3v2 field from ID3v1. A field
        // the typed delta touched or a raw frame this handle wrote/removed must
        // not be filled over (Task 10).
        std::set<std::string> suppressedSet = deltaMappedFrameIds;
        bool regionTouched = id3v1RegionTouched;
        for (const auto& [frameId, write] : rawFrameWrites) {
            if (frameId == "COMM" || frameId == "TRCK")
                regionTouched = true;
            if (write.removed && ID3V1_MAPPED_FRAME_IDS.count(frameId))
                suppressedSet.insert(frameId);
        }
        const std::vector<std::string> suppressedFills(suppressedSet.begin(),
                                                       suppressedSet.end());
        if (flacNoXiphActive) {
            // Plan §B7: the pair planner already wrote the intended physical
            // Xiph pair fields; capture them (and intended absence) right
            // before the save whose duplicate pass may rewrite them.
            if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(fileRef->file()))
                taglib_wasm::capture_flac_no_xiph_pairs(flacNoXiph, flac);
        }
        bool saved = false;
        {
            // ASF multi-value attributes are rotated by TagLib's render+parse
            // (ECDO/MLO split); right-rotate before render, restore after save
            // (taglib-ilrg). Inert for every other format. Twin of
            // save_preserving_id3() in src/capi/taglib_write.cpp.
            // Scoped so the guard destructs BEFORE reloadAfterSave() frees the
            // file it holds (taglib-acyi).
            taglib_wasm::ASFMultiValueRotationGuard asfGuard(fileRef->file());
            auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
            if (!mpegFile) {
                // Save options are MP3-only; every other format keeps its path.
                saved = fileRef->save();
            } else {
                // For keep/remove the mask is ID3v2 plus APE when the delta
                // mutated the APE tag (Task 10); without the APE bit the
                // in-memory mutation would be silently discarded.
                const int maskedTags =
                    TagLib::MPEG::File::ID3v2 |
                    (apeDirty ? TagLib::MPEG::File::APE : 0);
                if (!explicitOptions) {
                    saved = save_mpeg_with_duplicate_control(
                        mpegFile, TagLib::ID3v2::v4, suppressedFills);
                } else {
                    const auto id3Version = version == 3 ? TagLib::ID3v2::v3
                                                         : TagLib::ID3v2::v4;
                    switch (id3v1Mode) {
                        case 2:  // remove: strip ID3v1, write ID3v2 (+APE)
                            mpegFile->strip(TagLib::MPEG::File::ID3v1);
                            saved = mpegFile->save(
                                maskedTags, TagLib::File::StripNone,
                                id3Version, TagLib::File::DoNotDuplicate);
                            break;
                        case 1:  // keep: write ID3v2 (+APE), leave ID3v1 alone
                            saved = mpegFile->save(
                                maskedTags, TagLib::File::StripNone,
                                id3Version, TagLib::File::DoNotDuplicate);
                            break;
                        case 0:
                        default:  // write: sync ID3v1 from ID3v2
                            saved = save_mpeg_with_duplicate_control(
                                mpegFile, id3Version, suppressedFills);
                            break;
                    }
                }
            }
        }
        if (saved && flacNoXiphActive && !flacNoXiph.hadXiph) {
            // Embedded FLAC without a Xiph block: the duplicate pass just
            // leaked a described COMM and possibly re-created cleared keys.
            // Reconcile on the just-saved tag and save again (review #7).
            auto* flac = dynamic_cast<TagLib::FLAC::File*>(fileRef->file());
            if (!flac ||
                !taglib_wasm::reconcile_flac_no_xiph(flac, flacNoXiph)) {
                saved = false;
            }
        }
        if (saved) {
            // The raw frames are on disk and the delta reached its tags; a
            // later write starts from the settled file, so nothing stays
            // pending (and a failed save keeps the state for a retry).
            if (!regionTouched && restoreId3v1Region &&
                taglib_wasm::has_physical_id3v1(fileRef->file())) {
                taglib_wasm::restore_id3v1_comment_region(*stream, id3v1Region);
            }
            rawFrameWrites.clear();
            rawMappedFrameIds.clear();
            deltaMappedFrameIds.clear();
            id3v1RegionTouched = false;
            flacNoXiphActive = false;
            suppressId3v1TrackFill = false;
            apeDirty = false;
            // A post-commit reload failure is reported, but the committed
            // edits are never replayed: the pending records were cleared first.
            saved = reloadAfterSave();
        }
        return saved;
    }
    
    TagWrapper getTag() {
        TagLib::Tag* t = fileRef ? fileRef->tag() : nullptr;
        return TagWrapper(t);
    }
    
    AudioPropertiesWrapper getAudioProperties() {
        TagLib::AudioProperties* p = fileRef ? fileRef->audioProperties() : nullptr;
        TagLib::File* f = fileRef ? fileRef->file() : nullptr;
        return AudioPropertiesWrapper(p, f);
    }
    
    TagLib::File* getFile() {
        return fileRef ? fileRef->file() : nullptr;
    }
    
    std::string getFormat() const {
        if (!fileRef || !fileRef->file()) return "unknown";
        
        TagLib::File* f = fileRef->file();
        if (TagLib::MPEG::File* mpegFile = dynamic_cast<TagLib::MPEG::File*>(f)) {
            // ADTS (raw .aac) shares MPEG::File; report the stream identity,
            // matching the WASI adapter's container-derived format (taglib-v4n).
            if (TagLib::MPEG::Properties* mpegProps =
                    dynamic_cast<TagLib::MPEG::Properties*>(mpegFile->audioProperties())) {
                if (mpegProps->isADTS()) return "AAC";
            }
            return "MP3";
        }
        if (dynamic_cast<TagLib::MP4::File*>(f)) return "MP4";
        if (dynamic_cast<TagLib::FLAC::File*>(f)) return "FLAC";
        if (dynamic_cast<TagLib::Ogg::Vorbis::File*>(f)) return "OGG";
        if (dynamic_cast<TagLib::Ogg::Opus::File*>(f)) return "OPUS";
        // FLAC-in-Ogg and Speex carry their own declared FileType members
        // (taglib-f6a3); Ogg Vorbis alone stays "OGG". Twin of the WASI
        // adapter's codec-derived mapping (audio-properties.ts).
        if (dynamic_cast<TagLib::Ogg::FLAC::File*>(f)) return "OggFLAC";
        if (dynamic_cast<TagLib::Ogg::Speex::File*>(f)) return "SPEEX";
        if (dynamic_cast<TagLib::RIFF::WAV::File*>(f)) return "WAV";
        if (dynamic_cast<TagLib::RIFF::AIFF::File*>(f)) return "AIFF";
        if (dynamic_cast<TagLib::WavPack::File*>(f)) return "WV";
        if (dynamic_cast<TagLib::TrueAudio::File*>(f)) return "TTA";
        if (dynamic_cast<TagLib::ASF::File*>(f)) return "ASF";
        // Twin of the WASI adapter's CONTAINER_TO_FORMAT table
        // (src/runtime/wasi-adapter/audio-properties.ts) — every container the
        // snapshot can name resolves to the same declared FileType on either
        // backend, "Shorten" -> "SHN" included (taglib-uat8).
        if (dynamic_cast<TagLib::APE::File*>(f)) return "APE";
        if (dynamic_cast<TagLib::DSF::File*>(f)) return "DSF";
        if (dynamic_cast<TagLib::DSDIFF::File*>(f)) return "DSDIFF";
        if (dynamic_cast<TagLib::MPC::File*>(f)) return "MPC";
        if (dynamic_cast<TagLib::Shorten::File*>(f)) return "SHN";
        if (dynamic_cast<TagLib::Mod::File*>(f)) return "MOD";
        if (dynamic_cast<TagLib::S3M::File*>(f)) return "S3M";
        if (dynamic_cast<TagLib::IT::File*>(f)) return "IT";
        if (dynamic_cast<TagLib::XM::File*>(f)) return "XM";
        if (dynamic_cast<TagLib::Matroska::File*>(f)) return "MATROSKA";

        return "unknown";
    }
    
    val getProperties() const {
        val obj = val::object();
        
        if (fileRef && fileRef->file()) {
            TagLib::PropertyMap properties = fileRef->file()->properties();
            // See merge_id3v1_only_properties(): TagUnion reports ID3v2 alone,
            // so an ID3v1-only value would otherwise be invisible (taglib-nft5).
            // Secondary tags (APEv2, RIFF INFO, a Matroska segment title) have
            // the same problem and are filled first for the union's priority
            // order (taglib-fs46).
            taglib_wasm::merge_secondary_tag_fallbacks(fileRef->file(), properties);
            taglib_wasm::merge_id3v1_only_properties(fileRef->file(), properties);
            taglib_wasm::merge_asf_unsupported_properties(fileRef->file(), properties);
            // MP4 content advisory: the rtng item is invisible to the
            // property map; surface it under ITUNESADVISORY (taglib-an30).
            taglib_wasm::merge_mp4_rtng_advisory(fileRef->file(), properties);
            
            for (const auto& prop : properties) {
                val array = val::array();
                for (const auto& value : prop.second) {
                    array.call<void>("push", std::string(value.toCString(true)));
                }
                obj.set(std::string(prop.first.toCString(true)), array);
            }
        }
        
        return obj;
    }
    
    /**
     * Commit one public operation's collected pending state: the non-pair
     * property delta plus the complete numeric pair intent, preflighted and
     * applied together (plan §B3). Nothing reaches an owner until the whole
     * operation — every entry AND every concrete pair mutation — has passed
     * preflight, so a native rejection leaves the handle and the destination
     * untouched and the complete accepted operation stays staged for retry.
     *
     * `preEntries` are ordered entries that must apply BEFORE the map (the
     * DIIN last-representable replay). The pair entries are the same
     * `{family, slot, values, remove, seq}` shape the WASI wire carries.
     */
    DeltaOutcome setDelta(const val& delta, const val& pairEntries,
                         const val& preEntries) {
        DeltaOutcome outcome;
        if (!fileRef || !fileRef->file()) {
            outcome.ok = false;
            outcome.code = "NO_WRITABLE_OWNER";
            outcome.tag = "Other";
            return outcome;
        }
        TagLib::File* file = fileRef->file();
        // MP4 has its own written-fields delta primitive (taglib-6ubi.22);
        // routing a delta through its replace-style property map would
        // re-encode untouched atoms.
        if (dynamic_cast<TagLib::MP4::File*>(file) != nullptr) {
            outcome.ok = false;
            outcome.code = "INVALID_INPUT";
            outcome.tag = "MP4";
            return outcome;
        }

        taglib_wasm::Delta parsed;
        auto appendEntry = [&parsed](const std::string& key, const val& values) {
            TagLib::StringList list;
            const int count = values["length"].as<int>();
            for (int j = 0; j < count; j++) {
                list.append(TagLib::String(values[j].as<std::string>(),
                                           TagLib::String::UTF8));
            }
            taglib_wasm::KeyDelta entry;
            entry.kind = taglib_wasm::TagKind::Other;
            entry.key = TagLib::String(key, TagLib::String::UTF8).upper();
            entry.values = list;
            entry.remove = list.isEmpty();
            parsed.entries.push_back(entry);
        };
        if (preEntries.isArray()) {
            const int count = preEntries["length"].as<int>();
            for (int i = 0; i < count; i++) {
                const val entry = preEntries[i];
                appendEntry(entry["key"].as<std::string>(), entry["values"]);
            }
        }
        val keys = val::global("Object").call<val>("keys", delta);
        const int length = keys["length"].as<int>();
        for (int i = 0; i < length; i++) {
            const std::string key = keys[i].as<std::string>();
            // `_`+lowercase keys are write-time directives, never
            // properties; `_FOO` (uppercase) is legitimate user metadata
            // (taglib-984r review).
            if (key.empty() ||
                (key.size() >= 2 && key[0] == '_' && key[1] >= 'a' &&
                 key[1] <= 'z'))
                continue;
            val values = delta[key];
            if (!values.isArray()) continue;
            appendEntry(key, values);
        }
        if (pairEntries.isArray()) {
            const int count = pairEntries["length"].as<int>();
            for (int i = 0; i < count; i++) {
                const val entry = pairEntries[i];
                const std::string family = entry["family"].as<std::string>();
                const std::string slot = entry["slot"].as<std::string>();
                taglib_wasm::PairIntent& intent =
                    family == "disc" ? parsed.pair_intent.disc
                                     : parsed.pair_intent.track;
                taglib_wasm::PairSlot* target =
                    slot == "raw"      ? &intent.raw
                    : slot == "number" ? &intent.number
                    : slot == "total"  ? &intent.total
                                       : nullptr;
                if (!target) {
                    outcome.ok = false;
                    outcome.code = "INVALID_INPUT";
                    outcome.tag = "Other";
                    return outcome;
                }
                const val values = entry["values"];
                const int valueCount = values["length"].as<int>();
                for (int j = 0; j < valueCount; j++) {
                    target->values.append(
                        TagLib::String(values[j].as<std::string>(),
                                       TagLib::String::UTF8));
                }
                const bool remove = entry["remove"].as<bool>();
                target->kind = (remove || target->values.isEmpty())
                                   ? taglib_wasm::PairSlotKind::Clear
                                   : taglib_wasm::PairSlotKind::Values;
                target->seq = entry["seq"].as<int>();
                if (target->seq > intent.next_seq) intent.next_seq = target->seq;
            }
        }

        const auto& track = parsed.pair_intent.track;
        const auto& disc = parsed.pair_intent.disc;
        auto touched = [](const taglib_wasm::PairIntent& intent) {
            return intent.raw.kind != taglib_wasm::PairSlotKind::Absent ||
                   intent.number.kind != taglib_wasm::PairSlotKind::Absent ||
                   intent.total.kind != taglib_wasm::PairSlotKind::Absent;
        };
        const bool pairTouched = touched(track) || touched(disc);
        if (parsed.entries.empty() && !pairTouched) return outcome;

        // A pending raw write/removal for an ID is this save's final word for
        // it; the shared preflight must not validate a typed TIPL/TMCL
        // mutation against physical frames the raw replay replaces.
        for (const auto& [id, write] : rawFrameWrites) {
            (void)write;
            parsed.raw_frame_ids.push_back(id);
        }

        auto fail = [&outcome](const taglib_wasm::DeltaError& error) {
            outcome.ok = false;
            switch(error.kind) {
            case taglib_wasm::DeltaError::BinaryCollision:
                outcome.code = "BINARY_COLLISION";
                break;
            case taglib_wasm::DeltaError::AmbiguousValue:
                outcome.code = "AMBIGUOUS_VALUE";
                break;
            default:
                outcome.code = "NO_WRITABLE_OWNER";
                break;
            }
            outcome.tag = tag_kind_name(error.tag);
            outcome.key = error.key.toCString(true);
            return outcome;
        };

        // The ONLY pair planner: component slots resolve against each owner's
        // own representations. An unresolved primary ambiguity rejects the
        // whole save before anything is mutated.
        if (const auto error = taglib_wasm::plan_pairs(file, parsed);
            error.kind != taglib_wasm::DeltaError::None)
            return fail(error);
        // Two-phase: the whole operation — ordinary entries AND the concrete
        // pair mutations — is walked before the first owner changes.
        // apply_single_tag_delta() owns the single-tag formats (ASF,
        // Matroska, Ogg, ...); preflight_delta() is the union dispatcher's
        // contract and reports them as NoWritableOwner. Only the concrete
        // pair mutations are preflighted here for those formats.
        if (taglib_wasm::owning_tags(file).empty()) {
            if (const auto error =
                    taglib_wasm::preflight_pair_mutations(file, parsed);
                error.kind != taglib_wasm::DeltaError::None)
                return fail(error);
        } else if (const auto error =
                       taglib_wasm::preflight_delta(file, parsed);
                   error.kind != taglib_wasm::DeltaError::None) {
            return fail(error);
        }

        taglib_wasm::ApplyResult result;
        if (taglib_wasm::owning_tags(file).empty()) {
            result = taglib_wasm::apply_single_tag_delta(file, parsed);
        } else {
            result = taglib_wasm::apply_delta(file, parsed);
        }
        if (result.error.kind != taglib_wasm::DeltaError::None)
            return fail(result.error);
        // Raw precedence is per PHYSICAL frame and is enforced by replaying
        // the pending raw writes AFTER the typed delta: the typed clear removes
        // every representation of its key, then the raw frame is restored on
        // top (review #11).
        if (!rawFrameWrites.empty()) {
            reapplyRawFrames(dynamic_cast<TagLib::MPEG::File*>(file));
        }
        if (flacNoXiphActive) {
            taglib_wasm::update_flac_no_xiph_intent(flacNoXiph, parsed);
        }
        // Record the ID3v1-mapped fields this delta owns so the save's
        // Duplicate pass cannot fill them over from ID3v1 (Task 10). Only the
        // seven basic keys count: a nonbasic key that happens to share a frame
        // (COMMENT:iTunNORM) does not own ID3v1's comment. A targeted pair
        // entry suppresses the fill but does NOT own ID3v1's comment/track
        // region (review #1/#2).
        for (const auto& entry : parsed.entries) {
            const TagLib::String upper = entry.key.upper();
            if (!taglib_wasm::delta_detail::is_basic_field(upper))
                continue;
            const std::string frameId = id3v2_frame_id_for_key(upper);
            if (ID3V1_MAPPED_FRAME_IDS.count(frameId) == 0)
                continue;
            deltaMappedFrameIds.insert(frameId);
            if (entry.kind == taglib_wasm::TagKind::Other &&
                (frameId == "COMM" || frameId == "TRCK")) {
                id3v1RegionTouched = true;
            }
        }
        if (touched(track)) deltaMappedFrameIds.insert("TRCK");
        if (touched(disc)) deltaMappedFrameIds.insert("TPOS");
        // A pair plan that left ID3v1 alone (skipped/excluded) keeps its
        // physical byte through the duplicate pass (§B3.6).
        suppressId3v1TrackFill =
            taglib_wasm::id3v1_track_fill_suppressed(parsed);
        apeDirty = apeDirty || result.applied.apeDirty;
        // §B6: derive the comment-region protection from the final PHYSICAL
        // ID3v1 track/comment mutation, never from a logical track-family
        // intent. A total-only edit, a skipped/unrepresentable number and an
        // unrelated ID3v1-dirty field (a title) must not authorize the
        // v1.0 -> v1.1 layout change that truncates a 30-byte comment.
        if (result.applied.id3v1Dirty) {
            for (const auto& mutation : parsed.pair_mutations) {
                if (mutation.owner == taglib_wasm::PairOwner::Id3v1) {
                    id3v1RegionTouched = true;
                    break;
                }
            }
        }
        return outcome;
    }

    // Apply exactly the named property fields to an MP4 tag (taglib-6ubi.22).
    // The wrapper sends only the fields the caller wrote; untouched atoms
    // must never be re-encoded by a replace-style PropertyMap write.
    bool applyMP4PropertyFields(const val& properties) {
        if (!fileRef || !fileRef->file()) return false;
        auto* mp4 = dynamic_cast<TagLib::MP4::File*>(fileRef->file());
        if (!mp4 || !mp4->tag()) return false;

        TagLib::PropertyMap propMap;
        std::vector<std::string> names;
        val keys = val::global("Object").call<val>("keys", properties);
        const int length = keys["length"].as<int>();
        for (int i = 0; i < length; i++) {
            std::string key = keys[i].as<std::string>();
            val values = properties[key];
            if (key == "_mp4ItemNames") {
                if (values.isArray()) {
                    const int n = values["length"].as<int>();
                    for (int j = 0; j < n; j++) {
                        names.push_back(values[j].as<std::string>());
                    }
                }
                continue;
            }
            if (!values.isArray()) continue;
            TagLib::StringList stringList;
            const int valueCount = values["length"].as<int>();
            for (int j = 0; j < valueCount; j++) {
                stringList.append(TagLib::String(
                    values[j].as<std::string>(), TagLib::String::UTF8));
            }
            // An empty list is an explicit clear and must reach the applier.
            propMap[TagLib::String(key, TagLib::String::UTF8)] = stringList;
        }
        taglib_wasm::apply_mp4_written_properties(
            fileRef->file(), propMap, names);
        return true;
    }

    std::string getProperty(const std::string& key) const {
        if (!fileRef || !fileRef->file()) return "";
        
        TagLib::PropertyMap properties = fileRef->file()->properties();
        taglib_wasm::merge_secondary_tag_fallbacks(fileRef->file(), properties);
        taglib_wasm::merge_id3v1_only_properties(fileRef->file(), properties);
        taglib_wasm::merge_asf_unsupported_properties(fileRef->file(), properties);
        taglib_wasm::merge_mp4_rtng_advisory(fileRef->file(), properties);
        TagLib::String tagKey(key, TagLib::String::UTF8);
        
        if (properties.contains(tagKey) && !properties[tagKey].isEmpty()) {
            return std::string(properties[tagKey].front().toCString(true));
        }
        
        return "";
    }
    
    // MP4-specific methods
    bool isMP4() const {
        return fileRef && dynamic_cast<TagLib::MP4::File*>(fileRef->file()) != nullptr;
    }

    // Intrinsic pair-validation capability of the loaded file's native owner
    // class (0 separate, 1 MP4, 2 folding ID3v2). The JS wrapper validates the
    // whole candidate against this instead of classifying formats by string.
    int getPairValidationKind() const {
        TagLib::File* file = fileRef ? fileRef->file() : nullptr;
        if (!file) return 0;
        if (dynamic_cast<TagLib::MP4::File*>(file) != nullptr) return 1;
        if (dynamic_cast<TagLib::MPEG::File*>(file) != nullptr ||
            dynamic_cast<TagLib::TrueAudio::File*>(file) != nullptr ||
            dynamic_cast<TagLib::DSF::File*>(file) != nullptr ||
            dynamic_cast<TagLib::DSDIFF::File*>(file) != nullptr)
            return 2;
        return 0;
    }
    
    std::string getMP4Item(const std::string& key) const {
        if (!fileRef || !fileRef->file()) return "";
        
        TagLib::MP4::File* mp4File = dynamic_cast<TagLib::MP4::File*>(fileRef->file());
        if (!mp4File || !mp4File->tag()) return "";
        
        TagLib::MP4::Tag* tag = mp4File->tag();
        TagLib::String tagKey(key, TagLib::String::UTF8);
        
        if (tag->contains(tagKey)) {
            TagLib::MP4::Item item = tag->item(tagKey);
            if (item.isValid()) {
                // A 4CC TagLib maps to a property renders through the
                // factory: UInt, LongLong, IntPair and Bool take the property
                // form ("3", "1"/"0", "n/t"), which the raw type switch below
                // cannot express. Freeform keys keep their own read path.
                auto const* factory = TagLib::MP4::ItemFactory::instance();
                const TagLib::ByteVector rawName =
                    tagKey.data(TagLib::String::Latin1);
                if (key.compare(0, 5, "----:") != 0 &&
                    !factory->propertyKeyForName(rawName).isEmpty()) {
                    const auto parsed =
                        factory->itemToProperty(rawName, item);
                    return parsed.second.isEmpty()
                               ? std::string()
                               : parsed.second.front().to8Bit(true);
                }
                if (item.type() == TagLib::MP4::Item::Type::Int) {
                    return std::to_string(item.toInt());
                } else if (item.type() == TagLib::MP4::Item::Type::StringList && !item.toStringList().isEmpty()) {
                    return std::string(item.toStringList().front().toCString(true));
                } else if (item.type() == TagLib::MP4::Item::Type::Bool) {
                    return item.toBool() ? "true" : "false";
                } else if (item.type() == TagLib::MP4::Item::Type::Byte) {
                    return std::to_string(item.toByte());
                }
            }
        }
        
        return "";
    }
    
    bool setMP4Item(const std::string& key, const std::string& value) {
        if (!fileRef || !fileRef->file()) return false;
        
        TagLib::MP4::File* mp4File = dynamic_cast<TagLib::MP4::File*>(fileRef->file());
        if (!mp4File || !mp4File->tag()) return false;

        // One primitive for both item setters (ADR-010 decision 3). An empty
        // value is the documented clear; a mapped 4CC takes the item its atom
        // NAME implies, not the item the value's spelling suggests
        // (taglib-uj2b), and the caller's exact key is what changes.
        taglib_wasm::MP4AtomEdit edit;
        edit.key = key;
        edit.type = static_cast<int>(TagLib::MP4::TypeUTF8);
        if (!value.empty()) {
            edit.values.emplace_back(value.data(),
                                     static_cast<unsigned int>(value.size()));
        }
        return taglib_wasm::apply_mp4_atom_edit(mp4File->tag(), edit);
    }
    
    bool removeMP4Item(const std::string& key) {
        if (!fileRef || !fileRef->file()) return false;
        
        TagLib::MP4::File* mp4File = dynamic_cast<TagLib::MP4::File*>(fileRef->file());
        if (!mp4File || !mp4File->tag()) return false;

        taglib_wasm::MP4AtomEdit edit;
        edit.key = key;
        return taglib_wasm::apply_mp4_atom_edit(mp4File->tag(), edit);
    }

    // Exact atom existence, for a standard `getMP4Item` that must not answer
    // from a freeform twin feeding the same property slot.
    bool hasMP4Item(const std::string& key) const {
        if (!fileRef || !fileRef->file()) return false;
        auto const* mp4File =
            dynamic_cast<TagLib::MP4::File*>(fileRef->file());
        return mp4File && mp4File->tag() &&
               mp4File->tag()->contains(
                   TagLib::String(key, TagLib::String::UTF8));
    }

    // One atom edit from JS (Task 4 replays the log through this). The values
    // are raw bytes; the wrapper checks the boolean (ADR-010 decision 3).
    bool applyMP4AtomEdit(const std::string& key, int type, const val& values) {
        if (!fileRef || !fileRef->file()) return false;
        auto* mp4File = dynamic_cast<TagLib::MP4::File*>(fileRef->file());
        if (!mp4File || !mp4File->tag()) return false;

        taglib_wasm::MP4AtomEdit edit;
        edit.key = key;
        edit.type = type;
        // A malformed payload is an error, never an empty-value removal.
        if (!values.isArray()) return false;
        const int count = values["length"].as<int>();
        for (int i = 0; i < count; i++) {
            const std::string bytes = mp4_freeform_val_to_bytes(values[i]);
            edit.values.emplace_back(
                bytes.data(), static_cast<unsigned int>(bytes.size()));
        }
        return taglib_wasm::apply_mp4_atom_edit(mp4File->tag(), edit);
    }

    // Test-only: TagLib's full atom -> property map as JSON (Task 2 validates
    // the TypeScript ownership table against it, both directions).
    std::string getMP4AtomPropertyMap() const {
        return MP4PropertyMapProbe().propertyMapJson();
    }

    // Typed freeform atoms (taglib-gja): values are raw bytes on the boundary;
    // the adapter converts them to/from string/number/Uint8Array by type.
    val getMP4FreeformItems() const {
        val items = val::array();
        if (!fileRef || !fileRef->file()) return items;
        const auto entries =
            taglib_wasm::collect_mp4_freeform_entries(fileRef->file());
        int index = 0;
        for (const auto& entry : entries) {
            val item = val::object();
            item.set("mean", entry.mean);
            item.set("name", entry.name);
            item.set("type", entry.type);
            item.set("value", mp4_freeform_bytes_to_val(entry.value));
            items.set(index++, item);
        }
        return items;
    }
    
private:
    // Signature sniffing over the caller's raw buffer. Takes a view rather than
    // a std::string so the deep signatures cost no copy — the tracker tags sit
    // at offset 44 (S3M) and 1080 (MOD), well past a 12-byte header read.
    std::string detectFormat(const char* d, size_t size) const {
        if (size < 12) return "unknown";
        
        // MP3 - Look for ID3 header or MPEG sync
        if (size >= 3 && (memcmp(d, "ID3", 3) == 0 || 
            (size >= 2 && (unsigned char)d[0] == 0xFF && ((unsigned char)d[1] & 0xE0) == 0xE0))) {
            return "mp3";
        }
        
        // MP4/M4A - Look for ftyp box
        if (size >= 12 && memcmp(d + 4, "ftyp", 4) == 0) {
            return "mp4";
        }
        
        // FLAC - Look for fLaC signature
        if (size >= 4 && memcmp(d, "fLaC", 4) == 0) {
            return "flac";
        }
        
        // OGG - Look for OggS signature
        if (size >= 4 && memcmp(d, "OggS", 4) == 0) {
            return "ogg";
        }
        
        // WAV - Look for RIFF header
        if (size >= 12 && memcmp(d, "RIFF", 4) == 0 && memcmp(d + 8, "WAVE", 4) == 0) {
            return "wav";
        }
        
        // AIFF - Look for FORM header
        if (size >= 12 && memcmp(d, "FORM", 4) == 0 && memcmp(d + 8, "AIFF", 4) == 0) {
            return "aiff";
        }

        // Matroska/WebM - EBML signature
        if (size >= 4 && (unsigned char)d[0] == 0x1A && (unsigned char)d[1] == 0x45 &&
            (unsigned char)d[2] == 0xDF && (unsigned char)d[3] == 0xA3) {
            return "matroska";
        }

        // Tracker modules. Byte-for-byte the same signatures the WASI shim's
        // sniffer uses (src/capi/taglib_boundary.c, detect_format_at) so both
        // backends accept the same files; order matters only for MOD, whose
        // 1080-byte offset is the deepest check (taglib-uat8).

        // IT (Impulse Tracker): "IMPM"
        if (size >= 4 && memcmp(d, "IMPM", 4) == 0) {
            return "it";
        }

        // XM (Extended Module): "Extended Module: " header
        if (size >= 17 && memcmp(d, "Extended Module:", 16) == 0) {
            return "xm";
        }

        // S3M (Scream Tracker 3): "SCRM" at offset 44
        if (size >= 48 && memcmp(d + 44, "SCRM", 4) == 0) {
            return "s3m";
        }

        // MOD (ProTracker): channel tag at offset 1080
        if (size >= 1084) {
            const char* sig = d + 1080;
            if (memcmp(sig, "M.K.", 4) == 0 || memcmp(sig, "M!K!", 4) == 0 ||
                memcmp(sig, "FLT4", 4) == 0 || memcmp(sig, "FLT8", 4) == 0 ||
                memcmp(sig, "4CHN", 4) == 0 || memcmp(sig, "6CHN", 4) == 0 ||
                memcmp(sig, "8CHN", 4) == 0) {
                return "mod";
            }
        }

        return "unknown";
    }

    // Convert a TagLib::ByteVector to a JavaScript Uint8Array using a single
    // native bulk copy via typed_memory_view instead of a byte-by-byte loop.
    // typed_memory_view(n, ptr) creates a Uint8Array view backed by WASM memory;
    // passing it to new Uint8Array(...) performs a single native copy into JS.
    static val byteVectorToUint8Array(const TagLib::ByteVector& bv) {
        if (bv.isEmpty()) return val::global("Uint8Array").new_(0);
        auto view = emscripten::typed_memory_view(
            bv.size(), reinterpret_cast<const uint8_t*>(bv.data()));
        return val::global("Uint8Array").new_(view);
    }

    // Copy a JavaScript Uint8Array into a TagLib::ByteVector using a single
    // native bulk copy. convertJSArrayToNumberVector uses typed_memory_view +
    // _emval_array_to_memory_view (dst.set(src)) internally — one native call.
    // NOTE: vecFromJSArray<T> must NOT be used here; it loops byte-by-byte.
    static TagLib::ByteVector uint8ArrayToByteVector(const val& jsArray) {
        const auto vec = emscripten::convertJSArrayToNumberVector<uint8_t>(jsArray);
        if (vec.empty()) return TagLib::ByteVector();
        return TagLib::ByteVector(reinterpret_cast<const char*>(vec.data()),
                                  static_cast<unsigned int>(vec.size()));
    }

public:
    // Get the current file buffer after modifications
    val getBuffer() const {
        if (stream && stream->bufSize() > 0) {
            size_t sz = stream->bufSize();

            auto view = emscripten::typed_memory_view(
                sz, reinterpret_cast<const uint8_t*>(stream->bufData()));

            return val::global("Uint8Array").new_(view);
        }

        return val::global("Uint8Array").new_(0);
    }
    
    // Get all pictures from the audio file. TagLib's generic PICTURE complex
    // property is implemented by every tag type that stores pictures, so the
    // file class is not part of the decision here.
    val getPictures() const {
        val pictures = val::array();
        if (!fileRef || !fileRef->file()) return pictures;

        TagLib::File* f = fileRef->file();
        const bool isMp4 = dynamic_cast<TagLib::MP4::File*>(f) != nullptr;

        for (const auto& picture : f->complexProperties("PICTURE")) {
            auto data = picture.find("data");
            if (data == picture.end()) continue;

            val pictureObj = val::object();

            auto mimeType = picture.find("mimeType");
            pictureObj.set("mimeType",
                mimeType != picture.end()
                    ? std::string(mimeType->second.toString().toCString(true))
                    : std::string("application/octet-stream"));

            // An MP4 covr atom carries no per-picture type; covr is album art
            // by definition, so it reads back as Front Cover (3), the same
            // normalization the WASI backend applies.
            auto type = picture.find("pictureType");
            pictureObj.set("type",
                type != picture.end()
                    ? TagLib::Utils::pictureTypeFromString(
                          type->second.toString())
                    : (isMp4 ? 3 : 0));

            auto description = picture.find("description");
            pictureObj.set("description",
                description != picture.end()
                    ? std::string(
                          description->second.toString().toCString(true))
                    : std::string(""));

            pictureObj.set("data",
                byteVectorToUint8Array(data->second.toByteVector()));
            pictures.call<void>("push", pictureObj);
        }

        return pictures;
    }

    // Set pictures in the audio file (replace all existing). TagLib's generic
    // setter removes the format's existing pictures and writes the new list.
    // The public surface rejects formats with no picture-capable tag before
    // this call (UnsupportedFormatError), so the boundary does not report it.
    void setPictures(const val& pictures) {
        if (!fileRef || !fileRef->file() || !pictures.isArray()) return;

        TagLib::List<TagLib::VariantMap> entries;
        const int length = pictures["length"].as<int>();

        for (int i = 0; i < length; i++) {
            val picture = pictures[i];
            TagLib::VariantMap entry;
            entry["data"] = uint8ArrayToByteVector(picture["data"]);
            entry["mimeType"] = taglib_wasm::normalize_picture_mime(
                TagLib::String(picture["mimeType"].as<std::string>(),
                               TagLib::String::UTF8));
            entry["description"] = TagLib::String(
                picture["description"].as<std::string>(), TagLib::String::UTF8);
            entry["pictureType"] = TagLib::Utils::pictureTypeToString(
                picture["type"].as<int>());
            entries.append(entry);
        }

        taglib_wasm::set_pictures(fileRef->file(), entries);
    }

    // Add a single picture to the audio file
    void addPicture(const val& picture) {
        if (!fileRef || !fileRef->file()) return;

        // Get existing pictures
        val existingPictures = getPictures();

        // Add the new picture
        existingPictures.call<void>("push", picture);

        // Set all pictures
        setPictures(existingPictures);
    }

    // Remove all pictures from the audio file. An empty list has nothing to
    // store, so the public surface permits it on every format.
    void removePictures() {
        val emptyArray = val::array();
        setPictures(emptyArray);
    }

    // Get all chapters from the audio file (ID3v2 CHAP / MP4 QuickTime > Nero).
    // Returns array of {startTimeMs, endTimeMs?, title?, id?, source}.
    val getChapters() const {
        val chapters = val::array();
        if (!fileRef || !fileRef->file()) return chapters;
        TagLib::File* f = fileRef->file();

        if (auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(f)) {
            // The tag OBJECT, not the on-disk location: read() always creates
            // the ID3v2 object, and a chapter set before the first save must
            // read back (the location guard hid a freshly created tag and made
            // a reconstruction copy an empty list).
            TagLib::ID3v2::Tag* tag = mpegFile->ID3v2Tag();
            if (!tag) return chapters;
            for (const auto& frame : tag->frameList("CHAP")) {
                auto* chap = dynamic_cast<TagLib::ID3v2::ChapterFrame*>(frame);
                if (!chap) continue;
                val obj = val::object();
                obj.set("id", std::string(chap->elementID().data(),
                                          chap->elementID().size()));
                obj.set("startTimeMs", static_cast<double>(chap->startTime()));
                obj.set("endTimeMs", static_cast<double>(chap->endTime()));
                obj.set("source", std::string("id3"));
                auto embedded = chap->embeddedFrameList("TIT2");
                if (!embedded.isEmpty()) {
                    if (auto* tit2 = dynamic_cast<TagLib::ID3v2::TextIdentificationFrame*>(
                            embedded.front()))
                        obj.set("title", std::string(tit2->toString().toCString(true)));
                }
                chapters.call<void>("push", obj);
            }
        } else if (auto* mp4File = dynamic_cast<TagLib::MP4::File*>(f)) {
            TagLib::MP4::ChapterList list = mp4File->qtChapters();
            const char* source = "quicktime";
            if (list.isEmpty()) { list = mp4File->neroChapters(); source = "nero"; }
            for (const auto& ch : list) {
                val obj = val::object();
                long long st = ch.startTime();
                obj.set("startTimeMs", static_cast<double>(st < 0 ? 0 : st));
                obj.set("source", std::string(source));
                if (!ch.title().isEmpty())
                    obj.set("title", std::string(ch.title().toCString(true)));
                chapters.call<void>("push", obj);
            }
        }
        return chapters;
    }

    // Replace all chapters. mp4Style is "quicktime" (default) | "nero" | "both".
    void setChapters(const val& chapters, const std::string& mp4Style) {
        if (!fileRef || !fileRef->file() || !chapters.isArray()) return;
        TagLib::File* f = fileRef->file();
        int length = chapters["length"].as<int>();

        if (auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(f)) {
            if (!mpegFile->hasID3v2Tag()) mpegFile->ID3v2Tag(true);
            TagLib::ID3v2::Tag* tag = mpegFile->ID3v2Tag();
            tag->removeFrames("CHAP");
            for (int i = 0; i < length; i++) {
                val c = chapters[i];
                std::string id = (c["id"].isUndefined() || c["id"].isNull())
                    ? ("chap" + std::to_string(i)) : c["id"].as<std::string>();
                if (id.empty()) id = "chap" + std::to_string(i);
                unsigned int start = c["startTimeMs"].isUndefined()
                    ? 0u : static_cast<unsigned int>(c["startTimeMs"].as<double>());
                unsigned int end = c["endTimeMs"].isUndefined()
                    ? 0u : static_cast<unsigned int>(c["endTimeMs"].as<double>());
                TagLib::ID3v2::FrameList embedded;
                if (!c["title"].isUndefined() && !c["title"].isNull()) {
                    std::string title = c["title"].as<std::string>();
                    if (!title.empty()) {
                        auto* tit2 = new TagLib::ID3v2::TextIdentificationFrame("TIT2");
                        tit2->setText(TagLib::String(title, TagLib::String::UTF8));
                        embedded.append(tit2);
                    }
                }
                tag->addFrame(new TagLib::ID3v2::ChapterFrame(
                    TagLib::ByteVector(id.c_str(), static_cast<unsigned int>(id.size())),
                    start, end, 0xFFFFFFFF, 0xFFFFFFFF, embedded));
            }
        } else if (auto* mp4File = dynamic_cast<TagLib::MP4::File*>(f)) {
            TagLib::MP4::ChapterList list;
            for (int i = 0; i < length; i++) {
                val c = chapters[i];
                std::string title = (!c["title"].isUndefined() && !c["title"].isNull())
                    ? c["title"].as<std::string>() : "";
                long long start = c["startTimeMs"].isUndefined()
                    ? 0LL : static_cast<long long>(c["startTimeMs"].as<double>());
                list.append(TagLib::MP4::Chapter(
                    TagLib::String(title, TagLib::String::UTF8), start));
            }
            const bool wantQt = (mp4Style != "nero");
            const bool wantNero = (mp4Style == "nero" || mp4Style == "both");
            mp4File->setQtChapters(wantQt ? list : TagLib::MP4::ChapterList());
            if (!wantNero) {
                mp4File->setNeroChapters(TagLib::MP4::ChapterList());
            } else if (list.size() > 255) {
                TagLib::MP4::ChapterList capped;
                for (unsigned int j = 0; j < 255; j++) capped.append(list[j]);
                mp4File->setNeroChapters(capped);
            } else {
                mp4File->setNeroChapters(list);
            }
        }
    }

    // Typed ID3v2 synchronized lyrics (SYLT). Returns an array of
    // {language, description, type, timestampFormat, lines:[{timeMs,text}]}.
    val getSynchronizedLyrics() const {
        val result = val::array();
        if (!fileRef || !fileRef->file()) return result;
        auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpeg || !mpeg->hasID3v2Tag()) return result;

        for (const auto& frame : mpeg->ID3v2Tag()->frameList("SYLT")) {
            auto* sylt = dynamic_cast<TagLib::ID3v2::SynchronizedLyricsFrame*>(frame);
            if (!sylt) continue;
            val obj = val::object();
            const TagLib::ByteVector language = sylt->language();
            obj.set("language", std::string(language.data(), language.size()));
            obj.set("description", std::string(sylt->description().toCString(true)));
            obj.set("type", static_cast<int>(sylt->type()));
            obj.set("timestampFormat", static_cast<int>(sylt->timestampFormat()));
            val lines = val::array();
            for (const auto& line : sylt->synchedText()) {
                val entry = val::object();
                entry.set("timeMs", static_cast<double>(line.time));
                entry.set("text", std::string(line.text.toCString(true)));
                lines.call<void>("push", entry);
            }
            obj.set("lines", lines);
            result.call<void>("push", obj);
        }
        return result;
    }

    // Replace every SYLT frame; [] clears them.
    void setSynchronizedLyrics(const val& entries) {
        if (!fileRef || !fileRef->file() || !entries.isArray()) return;
        auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpeg) return;
        TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag(true);
        tag->removeFrames("SYLT");

        const int count = entries["length"].as<int>();
        for (int i = 0; i < count; i++) {
            val entry = entries[i];
            auto* frame = new TagLib::ID3v2::SynchronizedLyricsFrame(
                TagLib::String::UTF8);
            if (!entry["language"].isUndefined() && !entry["language"].isNull()) {
                std::string language = entry["language"].as<std::string>();
                frame->setLanguage(
                    TagLib::ByteVector(language.data(), language.size()));
            }
            if (!entry["description"].isUndefined() &&
                !entry["description"].isNull()) {
                frame->setDescription(TagLib::String(
                    entry["description"].as<std::string>(),
                    TagLib::String::UTF8));
            }
            const int type = entry["type"].isUndefined()
                ? 0 : entry["type"].as<int>();
            frame->setType(static_cast<TagLib::ID3v2::SynchronizedLyricsFrame::Type>(
                type >= 0 && type <= 8 ? type
                                       : TagLib::ID3v2::SynchronizedLyricsFrame::Other));
            const int format = entry["timestampFormat"].isUndefined()
                ? 2 : entry["timestampFormat"].as<int>();
            frame->setTimestampFormat(
                static_cast<TagLib::ID3v2::SynchronizedLyricsFrame::TimestampFormat>(
                    format == 1
                        ? TagLib::ID3v2::SynchronizedLyricsFrame::AbsoluteMpegFrames
                        : TagLib::ID3v2::SynchronizedLyricsFrame::AbsoluteMilliseconds));

            TagLib::ID3v2::SynchronizedLyricsFrame::SynchedTextList lines;
            val rawLines = entry["lines"];
            const int lineCount = rawLines.isArray()
                ? rawLines["length"].as<int>() : 0;
            for (int j = 0; j < lineCount; j++) {
                val line = rawLines[j];
                lines.append(TagLib::ID3v2::SynchronizedLyricsFrame::SynchedText(
                    static_cast<unsigned int>(line["timeMs"].as<double>()),
                    TagLib::String(line["text"].as<std::string>(),
                                   TagLib::String::UTF8)));
            }
            frame->setSynchedText(lines);
            tag->addFrame(frame);
        }
    }

    // Typed event timing codes (ETCO): {timestampFormat, events:[{timeMs,type}]}.
    val getEventTimingCodes() const {
        if (!fileRef || !fileRef->file()) return val::undefined();
        auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpeg || !mpeg->hasID3v2Tag()) return val::undefined();

        for (const auto& frame : mpeg->ID3v2Tag()->frameList("ETCO")) {
            auto* etco = dynamic_cast<TagLib::ID3v2::EventTimingCodesFrame*>(frame);
            if (!etco) continue;
            val obj = val::object();
            obj.set("timestampFormat", static_cast<int>(etco->timestampFormat()));
            val events = val::array();
            for (const auto& event : etco->synchedEvents()) {
                val entry = val::object();
                entry.set("timeMs", static_cast<double>(event.time));
                entry.set("type", static_cast<int>(event.type));
                events.call<void>("push", entry);
            }
            obj.set("events", events);
            return obj;
        }
        return val::undefined();
    }

    // Replace the ETCO frame; null/undefined removes it.
    void setEventTimingCodes(const val& codes) {
        if (!fileRef || !fileRef->file()) return;
        auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpeg) return;
        if (codes.isUndefined() || codes.isNull()) {
            if (mpeg->hasID3v2Tag()) mpeg->ID3v2Tag()->removeFrames("ETCO");
            return;
        }
        TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag(true);
        tag->removeFrames("ETCO");
        auto* frame = new TagLib::ID3v2::EventTimingCodesFrame();
        const int format = codes["timestampFormat"].isUndefined()
            ? 2 : codes["timestampFormat"].as<int>();
        frame->setTimestampFormat(
            static_cast<TagLib::ID3v2::EventTimingCodesFrame::TimestampFormat>(
                format == 1
                    ? TagLib::ID3v2::EventTimingCodesFrame::AbsoluteMpegFrames
                    : TagLib::ID3v2::EventTimingCodesFrame::AbsoluteMilliseconds));

        TagLib::ID3v2::EventTimingCodesFrame::SynchedEventList events;
        val rawEvents = codes["events"];
        const int count = rawEvents.isArray()
            ? rawEvents["length"].as<int>() : 0;
        for (int i = 0; i < count; i++) {
            val event = rawEvents[i];
            events.append(TagLib::ID3v2::EventTimingCodesFrame::SynchedEvent(
                static_cast<unsigned int>(event["timeMs"].as<double>()),
                static_cast<TagLib::ID3v2::EventTimingCodesFrame::EventType>(
                    event["type"].as<int>())));
        }
        frame->setSynchedEvents(events);
        tag->addFrame(frame);
    }

    // BWF bext/iXML — raw passthrough for WAV and FLAC. Parsing is done in TS.
    val getBextData() const {
        if (!fileRef || !fileRef->file()) return val::undefined();
        TagLib::File* f = fileRef->file();
        TagLib::ByteVector bv;
        // BEXTData() is the in-memory chunk; hasBEXTData() is the on-disk
        // presence flag, which stays false until the first save and so hid a
        // freshly set chunk from a reconstruction copy.
        if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(f)) {
            bv = wav->BEXTData();
        } else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(f)) {
            bv = flac->BEXTData();
        } else {
            return val::undefined();
        }
        if (bv.isEmpty()) return val::undefined();
        return byteVectorToUint8Array(bv);
    }

    void setBextData(const val& data) {
        if (!fileRef || !fileRef->file()) return;
        TagLib::File* f = fileRef->file();
        TagLib::ByteVector bv = (data.isNull() || data.isUndefined())
            ? TagLib::ByteVector() : uint8ArrayToByteVector(data);
        if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(f)) wav->setBEXTData(bv);
        else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(f)) flac->setBEXTData(bv);
    }

    val getIxml() const {
        if (!fileRef || !fileRef->file()) return val::undefined();
        TagLib::File* f = fileRef->file();
        // iXMLData() is the in-memory chunk (see getBextData).
        if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(f)) {
            if (wav->iXMLData().isEmpty()) return val::undefined();
            return val(std::string(wav->iXMLData().toCString(true)));
        }
        if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(f)) {
            if (flac->iXMLData().isEmpty()) return val::undefined();
            return val(std::string(flac->iXMLData().toCString(true)));
        }
        return val::undefined();
    }

    void setIxml(const val& data) {
        if (!fileRef || !fileRef->file()) return;
        TagLib::File* f = fileRef->file();
        TagLib::String s = (data.isNull() || data.isUndefined())
            ? TagLib::String() : TagLib::String(data.as<std::string>(), TagLib::String::UTF8);
        if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(f)) wav->setiXMLData(s);
        else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(f)) flac->setiXMLData(s);
    }

    // FLAC ID3v1/v2 detection. Returns {v1:false,v2:false} for non-FLAC files
    // (their ID3 tags, if any, are the native format). Uses the in-memory tag
    // pointer rather than FLAC::File::hasID3vNTag() so the result reflects a
    // pending strip() on the same handle — hasID3vNTag checks the on-disk
    // location which is not cleared until save() runs.
    val hasId3Tags() const {
        val obj = val::object();
        obj.set("v1", false);
        obj.set("v2", false);
        if (!fileRef || !fileRef->file()) return obj;
        auto* flac = dynamic_cast<TagLib::FLAC::File*>(fileRef->file());
        if (!flac) return obj;
        obj.set("v1", flac->ID3v1Tag() != nullptr);
        obj.set("v2", flac->ID3v2Tag() != nullptr);
        return obj;
    }

    // Strip spurious ID3 tags from a FLAC file. Caller passes {v1, v2}
    // booleans. No-op on non-FLAC files. The change takes effect on save().
    void stripId3Tags(const val& opts) {
        if (!fileRef || !fileRef->file()) return;
        if (opts.isNull() || opts.isUndefined()) return;
        auto* flac = dynamic_cast<TagLib::FLAC::File*>(fileRef->file());
        if (!flac) return;
        int mask = 0;
        val v1 = opts["v1"];
        val v2 = opts["v2"];
        if (!v1.isUndefined() && v1.as<bool>()) mask |= TagLib::FLAC::File::ID3v1;
        if (!v2.isUndefined() && v2.as<bool>()) mask |= TagLib::FLAC::File::ID3v2;
        if (mask) flac->strip(mask);
    }

    // Get all ratings from the audio file
    // Returns array of {rating: number (0.0-1.0), email: string, counter: number}
    val getRatings() const {
        val ratings = val::array();

        if (!fileRef || !fileRef->file()) return ratings;

        TagLib::File* f = fileRef->file();

        // Handle MP3 files (ID3v2 POPM frames)
        if (TagLib::MPEG::File* mpegFile = dynamic_cast<TagLib::MPEG::File*>(f)) {
            if (mpegFile->hasID3v2Tag()) {
                TagLib::ID3v2::Tag* id3v2Tag = mpegFile->ID3v2Tag();
                const TagLib::ID3v2::FrameList& frameList = id3v2Tag->frameList("POPM");

                for (const auto& frame : frameList) {
                    if (TagLib::ID3v2::PopularimeterFrame* popmFrame =
                        dynamic_cast<TagLib::ID3v2::PopularimeterFrame*>(frame)) {

                        val ratingObj = val::object();
                        // Normalize rating from 0-255 to 0.0-1.0
                        ratingObj.set("rating", popmFrame->rating() / 255.0);
                        ratingObj.set("email", std::string(popmFrame->email().toCString(true)));
                        ratingObj.set("counter", static_cast<unsigned int>(popmFrame->counter()));

                        ratings.call<void>("push", ratingObj);
                    }
                }
            }
        }
        // Handle FLAC files (Vorbis RATING field)
        else if (TagLib::FLAC::File* flacFile = dynamic_cast<TagLib::FLAC::File*>(f)) {
            if (flacFile->xiphComment()) {
                TagLib::Ogg::XiphComment* xiphComment = flacFile->xiphComment();
                if (xiphComment->contains("RATING")) {
                    TagLib::StringList ratingValues = xiphComment->fieldListMap()["RATING"];
                    for (const auto& ratingStr : ratingValues) {
                        try {
                            double r = std::stod(ratingStr.toCString());
                            // Normalize to 0.0-1.0 if not already
                            if (r > 1.0) r = r / 100.0;

                            val ratingObj = val::object();
                            ratingObj.set("rating", r);
                            ratingObj.set("email", std::string(""));
                            ratingObj.set("counter", 0);

                            ratings.call<void>("push", ratingObj);
                        } catch (...) {
                            // Skip invalid rating values
                        }
                    }
                }
            }
        }
        // Handle Ogg Vorbis files (Vorbis RATING field)
        else if (TagLib::Ogg::Vorbis::File* vorbisFile = dynamic_cast<TagLib::Ogg::Vorbis::File*>(f)) {
            if (vorbisFile->tag()) {
                TagLib::Ogg::XiphComment* xiphComment = vorbisFile->tag();
                if (xiphComment->contains("RATING")) {
                    TagLib::StringList ratingValues = xiphComment->fieldListMap()["RATING"];
                    for (const auto& ratingStr : ratingValues) {
                        try {
                            double r = std::stod(ratingStr.toCString());
                            // Normalize to 0.0-1.0 if not already
                            if (r > 1.0) r = r / 100.0;

                            val ratingObj = val::object();
                            ratingObj.set("rating", r);
                            ratingObj.set("email", std::string(""));
                            ratingObj.set("counter", 0);

                            ratings.call<void>("push", ratingObj);
                        } catch (...) {
                            // Skip invalid rating values
                        }
                    }
                }
            }
        }
        // Handle Ogg Opus files (Vorbis RATING field)
        else if (TagLib::Ogg::Opus::File* opusFile = dynamic_cast<TagLib::Ogg::Opus::File*>(f)) {
            if (opusFile->tag()) {
                TagLib::Ogg::XiphComment* xiphComment = opusFile->tag();
                if (xiphComment->contains("RATING")) {
                    TagLib::StringList ratingValues = xiphComment->fieldListMap()["RATING"];
                    for (const auto& ratingStr : ratingValues) {
                        try {
                            double r = std::stod(ratingStr.toCString());
                            // Normalize to 0.0-1.0 if not already
                            if (r > 1.0) r = r / 100.0;

                            val ratingObj = val::object();
                            ratingObj.set("rating", r);
                            ratingObj.set("email", std::string(""));
                            ratingObj.set("counter", 0);

                            ratings.call<void>("push", ratingObj);
                        } catch (...) {
                            // Skip invalid rating values
                        }
                    }
                }
            }
        }
        // Handle MP4/M4A files (freeform rating atom)
        else if (TagLib::MP4::File* mp4File = dynamic_cast<TagLib::MP4::File*>(f)) {
            if (mp4File->tag()) {
                // Try various known rating atoms
                const char* ratingAtoms[] = {
                    "----:com.apple.iTunes:RATING",
                    "----:com.apple.iTunes:rating",
                    "rate"
                };

                for (const char* atomName : ratingAtoms) {
                    if (mp4File->tag()->contains(atomName)) {
                        TagLib::MP4::Item item = mp4File->tag()->item(atomName);
                        if (item.isValid()) {
                            double r = 0.0;
                            if (item.type() == TagLib::MP4::Item::Type::Int) {
                                // Integer rating (0-100 or 0-255)
                                int intVal = item.toInt();
                                r = (intVal > 100) ? intVal / 255.0 : intVal / 100.0;
                            } else if (item.type() == TagLib::MP4::Item::Type::StringList &&
                                       !item.toStringList().isEmpty()) {
                                try {
                                    r = std::stod(item.toStringList().front().toCString());
                                    if (r > 1.0) r = r / 100.0;
                                } catch (...) {}
                            }

                            val ratingObj = val::object();
                            ratingObj.set("rating", r);
                            ratingObj.set("email", std::string(""));
                            ratingObj.set("counter", 0);

                            ratings.call<void>("push", ratingObj);
                            break; // Found a rating, stop searching
                        }
                    }
                }
            }
        }

        return ratings;
    }

    // Set ratings in the audio file (replace all existing)
    void setRatings(const val& ratings) {
        if (!fileRef || !fileRef->file() || !ratings.isArray()) return;

        TagLib::File* f = fileRef->file();
        int length = ratings["length"].as<int>();

        // Handle MP3 files (ID3v2 POPM frames)
        if (TagLib::MPEG::File* mpegFile = dynamic_cast<TagLib::MPEG::File*>(f)) {
            if (!mpegFile->hasID3v2Tag()) {
                mpegFile->ID3v2Tag(true); // Create ID3v2 tag if it doesn't exist
            }

            TagLib::ID3v2::Tag* id3v2Tag = mpegFile->ID3v2Tag();

            // Remove all existing POPM frames
            id3v2Tag->removeFrames("POPM");

            // Add new POPM frames
            for (int i = 0; i < length; i++) {
                val r = ratings[i];

                auto* popmFrame = new TagLib::ID3v2::PopularimeterFrame();

                // Convert normalized 0.0-1.0 to 0-255. Clamp before the cast:
                // NaN/Infinity/out-of-range would otherwise trap the Wasm
                // conversion (no C++ exception can catch it).
                double normalized = r["rating"].as<double>();
                if (std::isnan(normalized) || normalized <= 0) normalized = 0;
                else if (normalized >= 1) normalized = 1;
                popmFrame->setRating(static_cast<int>(normalized * 255));

                if (r.hasOwnProperty("email") && !r["email"].isNull() && !r["email"].isUndefined()) {
                    std::string email = r["email"].as<std::string>();
                    popmFrame->setEmail(TagLib::String(email, TagLib::String::UTF8));
                }

                if (r.hasOwnProperty("counter") && !r["counter"].isNull() && !r["counter"].isUndefined()) {
                    popmFrame->setCounter(r["counter"].as<unsigned int>());
                }

                id3v2Tag->addFrame(popmFrame);
            }
        }
        // Handle FLAC files (Vorbis RATING field)
        else if (TagLib::FLAC::File* flacFile = dynamic_cast<TagLib::FLAC::File*>(f)) {
            if (flacFile->xiphComment()) {
                TagLib::Ogg::XiphComment* xiphComment = flacFile->xiphComment();

                // Remove existing RATING fields
                xiphComment->removeFields("RATING");

                // Add new RATING fields (store as 0.0-1.0 string)
                for (int i = 0; i < length; i++) {
                    val r = ratings[i];
                    double normalized = r["rating"].as<double>();
                    std::string ratingStr = std::to_string(normalized);
                    xiphComment->addField("RATING", TagLib::String(ratingStr, TagLib::String::UTF8));
                }
            }
        }
        // Handle Ogg Vorbis files (Vorbis RATING field)
        else if (TagLib::Ogg::Vorbis::File* vorbisFile = dynamic_cast<TagLib::Ogg::Vorbis::File*>(f)) {
            if (vorbisFile->tag()) {
                TagLib::Ogg::XiphComment* xiphComment = vorbisFile->tag();

                // Remove existing RATING fields
                xiphComment->removeFields("RATING");

                // Add new RATING fields
                for (int i = 0; i < length; i++) {
                    val r = ratings[i];
                    double normalized = r["rating"].as<double>();
                    std::string ratingStr = std::to_string(normalized);
                    xiphComment->addField("RATING", TagLib::String(ratingStr, TagLib::String::UTF8));
                }
            }
        }
        // Handle Ogg Opus files (Vorbis RATING field)
        else if (TagLib::Ogg::Opus::File* opusFile = dynamic_cast<TagLib::Ogg::Opus::File*>(f)) {
            if (opusFile->tag()) {
                TagLib::Ogg::XiphComment* xiphComment = opusFile->tag();

                // Remove existing RATING fields
                xiphComment->removeFields("RATING");

                // Add new RATING fields
                for (int i = 0; i < length; i++) {
                    val r = ratings[i];
                    double normalized = r["rating"].as<double>();
                    std::string ratingStr = std::to_string(normalized);
                    xiphComment->addField("RATING", TagLib::String(ratingStr, TagLib::String::UTF8));
                }
            }
        }
        // Handle MP4/M4A files (freeform rating atom)
        else if (TagLib::MP4::File* mp4File = dynamic_cast<TagLib::MP4::File*>(f)) {
            if (mp4File->tag()) {
                // Remove existing rating atoms
                mp4File->tag()->removeItem("----:com.apple.iTunes:RATING");

                // Add new rating (use first one, MP4 typically has single rating)
                if (length > 0) {
                    val r = ratings[0];
                    double normalized = r["rating"].as<double>();
                    // ADR-010 §5: the RATING mirror uses C++'s %.6g format, the
                    // same as the WASI writer; std::to_string wrote 0.800000
                    // and squashed 1e-7 to 0.000000.
                    char buffer[32];
                    std::snprintf(buffer, sizeof buffer, "%.6g", normalized);
                    std::string ratingStr(buffer);

                    mp4File->tag()->setItem("----:com.apple.iTunes:RATING",
                        TagLib::MP4::Item(TagLib::StringList(TagLib::String(ratingStr, TagLib::String::UTF8))));
                }
            }
        }
    }

    // Raw ID3v2 frames (taglib-b67, MP3 only). data = frame BODY bytes.
    // idFilter "" = all frames. Writes construct UnknownFrame (byte-identity;
    // deliberately NOT FrameFactory — see the taglib-b67 design spec).
    val getId3v2Frames(const std::string& idFilter) const {
        val frames = val::array();
        if (!fileRef || !fileRef->file()) return frames;
        auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpegFile) return frames;
        // The in-memory tag object (created by read() and by raw frame
        // writes), never the on-disk location: a pending raw write must read
        // back before the first save.
        if (!mpegFile->ID3v2Tag()) return frames;
        if (!idFilter.empty() && idFilter.size() != 4) return frames;

        for (const auto& frame : mpegFile->ID3v2Tag()->frameList()) {
            TagLib::ByteVector id = frame->frameID();
            if (!idFilter.empty() &&
                (id.size() != 4 ||
                 std::memcmp(id.data(), idFilter.data(), 4) != 0)) {
                continue;
            }
            TagLib::ByteVector rendered = frame->render();
            TagLib::ByteVector body = rendered.mid(frame->headerSize());

            unsigned int flags = 0;
            if (rendered.size() >= 10) {
                flags = (static_cast<unsigned char>(rendered[8]) << 8) |
                        static_cast<unsigned char>(rendered[9]);
            }

            val obj = val::object();
            obj.set("id", std::string(id.data(), id.size()));
            obj.set("data", byteVectorToUint8Array(body));
            obj.set("flags", flags);
            frames.call<void>("push", obj);
        }
        return frames;
    }

    void setId3v2Frames(const std::string& id, const val& bodies) {
        if (!fileRef || !fileRef->file() || id.size() != 4) return;
        auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpegFile) return;

        TagLib::ByteVector idBv(id.data(), 4);
        int length = bodies.isArray() ? bodies["length"].as<int>() : 0;

        if (length == 0) {
            // Remove from the in-memory tag even when the file ORIGINALLY had
            // no ID3v2 block: a typed write in this same handle may have
            // populated it, and hasID3v2Tag() reports the on-disk location
            // (review #10).
            if (auto* tag = mpegFile->ID3v2Tag(false)) tag->removeFrames(idBv);
            rawMappedFrameIds.erase(id);
            // A pending raw removal blocks a later typed delta from recreating
            // the frame until a successful save settles it.
            RawFrameWrite write;
            write.removed = true;
            rawFrameWrites[id] = std::move(write);
            return;
        }

        if (ID3V1_MAPPED_FRAME_IDS.count(id)) {
            rawMappedFrameIds.insert(id);
        }
        RawFrameWrite write;
        write.removed = false;
        TagLib::ID3v2::Tag* tag = mpegFile->ID3v2Tag(true);
        tag->removeFrames(idBv);
        for (int i = 0; i < length; i++) {
            TagLib::ByteVector body = uint8ArrayToByteVector(bodies[i]);
            TagLib::ByteVector full;
            full.append(idBv);
            full.append(TagLib::ID3v2::SynchData::fromUInt(body.size()));
            full.append(TagLib::ByteVector("\0\0", 2));  // zero flags (v1)
            full.append(body);
            tag->addFrame(new TagLib::ID3v2::UnknownFrame(full));
            write.bodies.push_back(body);
        }
        rawFrameWrites[id] = std::move(write);
    }

    void removeId3v2Frames(const std::string& id) {
        setId3v2Frames(id, val::array());
    }

    /**
     * Drop every pending write record WITHOUT saving. An external in-place
     * commit (a save-to-file reconstruction of this handle's own source) has
     * already delivered these edits; they must not replay on a later save.
     */
    void clearPendingWriteState() {
        rawFrameWrites.clear();
        rawMappedFrameIds.clear();
        deltaMappedFrameIds.clear();
        id3v1RegionTouched = false;
        flacNoXiphActive = false;
        suppressId3v1TrackFill = false;
        apeDirty = false;
    }

    // Explicitly destroy all resources
    void destroy() {
        // Reset unique_ptrs to release memory immediately. fileRef owns the
        // TagLib::File and must go before the stream it reads from; there is no
        // separate `file` pointer to reset, because a second owner here is what
        // freed the File twice and trapped (taglib-f5hp).
        fileRef.reset();
        stream.reset();
    }
};

EMSCRIPTEN_BINDINGS(taglib) {
    // The delta outcome crosses the boundary as a plain object.
    value_object<DeltaOutcome>("DeltaOutcome")
        .field("ok", &DeltaOutcome::ok)
        .field("code", &DeltaOutcome::code)
        .field("tag", &DeltaOutcome::tag)
        .field("key", &DeltaOutcome::key);

    // FileHandle class - main entry point
    class_<FileHandle>("FileHandle")
        .constructor<>()
        .function("loadFromBuffer", &FileHandle::loadFromBuffer)
        .function("isValid", &FileHandle::isValid)
        .function("save", &FileHandle::save)
        .function("saveWithId3Options", &FileHandle::saveWithId3Options)
        .function("getFormat", &FileHandle::getFormat)
        .function("getProperties", &FileHandle::getProperties)
        .function("setDelta", &FileHandle::setDelta)
        .function("clearPendingWriteState", &FileHandle::clearPendingWriteState)
        .function("getProperty", &FileHandle::getProperty)
        .function("isMP4", &FileHandle::isMP4)
        .function("getPairValidationKind", &FileHandle::getPairValidationKind)
        .function("getMP4Item", &FileHandle::getMP4Item)
        .function("setMP4Item", &FileHandle::setMP4Item)
        .function("removeMP4Item", &FileHandle::removeMP4Item)
        .function("hasMP4Item", &FileHandle::hasMP4Item)
        .function("applyMP4AtomEdit", &FileHandle::applyMP4AtomEdit)
        .function("applyMP4PropertyFields", &FileHandle::applyMP4PropertyFields)
        .function("getMP4AtomPropertyMap", &FileHandle::getMP4AtomPropertyMap)
        .function("getMP4FreeformItems", &FileHandle::getMP4FreeformItems)
        .function("getTag", &FileHandle::getTag)
        .function("getAudioProperties", &FileHandle::getAudioProperties)
        .function("getBuffer", &FileHandle::getBuffer)
        .function("getPictures", &FileHandle::getPictures)
        .function("setPictures", &FileHandle::setPictures)
        .function("addPicture", &FileHandle::addPicture)
        .function("removePictures", &FileHandle::removePictures)
        .function("getChapters", &FileHandle::getChapters)
        .function("setChapters", &FileHandle::setChapters)
        .function("getSynchronizedLyrics", &FileHandle::getSynchronizedLyrics)
        .function("setSynchronizedLyrics", &FileHandle::setSynchronizedLyrics)
        .function("getEventTimingCodes", &FileHandle::getEventTimingCodes)
        .function("setEventTimingCodes", &FileHandle::setEventTimingCodes)
        .function("getBextData", &FileHandle::getBextData)
        .function("setBextData", &FileHandle::setBextData)
        .function("getIxml", &FileHandle::getIxml)
        .function("setIxml", &FileHandle::setIxml)
        .function("getRatings", &FileHandle::getRatings)
        .function("setRatings", &FileHandle::setRatings)
        .function("getId3v2Frames", &FileHandle::getId3v2Frames)
        .function("setId3v2Frames", &FileHandle::setId3v2Frames)
        .function("removeId3v2Frames", &FileHandle::removeId3v2Frames)
        .function("hasId3Tags", &FileHandle::hasId3Tags)
        .function("stripId3Tags", &FileHandle::stripId3Tags)
        .function("destroy", &FileHandle::destroy);
    
    // TagWrapper class
    class_<TagWrapper>("TagWrapper")
        .constructor<>()
        .function("title", &TagWrapper::title)
        .function("artist", &TagWrapper::artist)
        .function("album", &TagWrapper::album)
        .function("comment", &TagWrapper::comment)
        .function("genre", &TagWrapper::genre)
        .function("year", &TagWrapper::year)
        .function("track", &TagWrapper::track)
        .function("setTitle", &TagWrapper::setTitle)
        .function("setArtist", &TagWrapper::setArtist)
        .function("setAlbum", &TagWrapper::setAlbum)
        .function("setComment", &TagWrapper::setComment)
        .function("setGenre", &TagWrapper::setGenre)
        .function("setYear", &TagWrapper::setYear)
        .function("setTrack", &TagWrapper::setTrack);
    
    // AudioPropertiesWrapper class
    class_<AudioPropertiesWrapper>("AudioPropertiesWrapper")
        .constructor<>()
        .function("lengthInSeconds", &AudioPropertiesWrapper::lengthInSeconds)
        .function("lengthInMilliseconds", &AudioPropertiesWrapper::lengthInMilliseconds)
        .function("bitrate", &AudioPropertiesWrapper::bitrate)
        .function("sampleRate", &AudioPropertiesWrapper::sampleRate)
        .function("channels", &AudioPropertiesWrapper::channels)
        .function("bitsPerSample", &AudioPropertiesWrapper::bitsPerSample)
        .function("codec", &AudioPropertiesWrapper::codec)
        .function("codecId", &AudioPropertiesWrapper::codecId)
        .function("isLossless", &AudioPropertiesWrapper::isLossless)
        .function("containerFormat", &AudioPropertiesWrapper::containerFormat)
        .function("mpegVersion", &AudioPropertiesWrapper::mpegVersion)
        .function("mpegLayer", &AudioPropertiesWrapper::mpegLayer)
        .function("bitrateMode", &AudioPropertiesWrapper::bitrateMode)
        .function("mpeg", &AudioPropertiesWrapper::mpeg)
        .function("isEncrypted", &AudioPropertiesWrapper::isEncrypted)
        .function("formatVersion", &AudioPropertiesWrapper::formatVersion)
        .function("outputGainDb", &AudioPropertiesWrapper::outputGainDb);
    
    // PictureWrapper class
    class_<PictureWrapper>("PictureWrapper")
        .constructor<>()
        .property("mimeType", &PictureWrapper::mimeType)
        .property("data", &PictureWrapper::data)
        .property("type", &PictureWrapper::type)
        .property("description", &PictureWrapper::description);
    
    // Register shared_ptr for FileHandle
    register_vector<std::string>("StringVector");
    
    // Helper function to create a FileHandle from buffer
    function("createFileHandle", +[]() -> FileHandle* {
        return new FileHandle();
    }, allow_raw_pointers());

    // Version information
    function("getVersion", +[]() -> std::string {
        return std::to_string(TAGLIB_MAJOR_VERSION) + "." +
               std::to_string(TAGLIB_MINOR_VERSION) + "." +
               std::to_string(TAGLIB_PATCH_VERSION);
    });
}
