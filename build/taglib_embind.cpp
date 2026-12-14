#include <emscripten/bind.h>
#include <emscripten/em_js.h>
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
#include "../src/capi/taglib_id3v1_comment.h"
#include "../src/capi/taglib_id3v2_encoding.h"
#include "../src/capi/taglib_live_property_delta.h"
#include "../src/capi/taglib_read_fallbacks.h"
#include "../src/capi/taglib_intpair.h"
#include "../src/capi/taglib_asf_multi_value.h"
#include "../src/capi/taglib_asf_properties.h"
#include "../src/capi/taglib_mp4_advisory.h"
#include "../src/capi/taglib_mp4_genre.h"
#include "../src/capi/taglib_pictures_support.h"
#include "../src/capi/core/vector_stream.h"
#include <memory>
#include <span>
#include <set>
#include <string>
#include <vector>

using namespace emscripten;
using taglib_wasm::VectorStream;

// Forward declarations
class FileHandle;
class TagWrapper;
class AudioPropertiesWrapper;

// An invalidated handle rejects later verbs loudly, matching the WASI
// boundary's error return instead of a silent no-op.
EM_JS(void, throw_invalid_live_handle, (), {
  throw new Error("The live file handle is no longer valid");
});

// Wrapper classes for Tag and AudioProperties that ensure proper lifetime management
class TagWrapper {
private:
    TagLib::Tag* tag;
    // The owning file: the ID3v2 text frames a typed setter writes live on it,
    // and they must render UTF-8 whichever route carried the value.
    TagLib::File* file;
    // The owning handle: typed setters report the named operation so the
    // ID3v1 comment-restoration decision matches WASI, and an invalidated
    // handle rejects reads/writes instead of silently no-oping.
    FileHandle* owner;
    
public:
    TagWrapper() : tag(nullptr), file(nullptr), owner(nullptr) {}
    TagWrapper(TagLib::Tag* t, TagLib::File* f, FileHandle* o)
        : tag(t), file(f), owner(o) {}
    
    std::string title() const;
    
    std::string artist() const;
    
    std::string album() const;
    
    std::string comment() const;
    
    std::string genre() const;
    
    unsigned int year() const;
    
    unsigned int track() const;
    
    void setTitle(const std::string& value);
    
    void setArtist(const std::string& value);
    
    void setAlbum(const std::string& value);
    
    void setComment(const std::string& value);
    
    void setGenre(const std::string& value);
    
    void setYear(unsigned int value);
    
    void setTrack(unsigned int value);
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
    // A partial handle's bytes are the head+tail image, never the file.
    bool partial = false;
    // The ID3v2 comment/track as last observed by a save. A change since then
    // legitimately re-renders ID3v1's 30-byte v1.0 comment as v1.1, so the
    // restore stands down (taglib_id3v1_comment.h).
    std::string id3v2Comment_;
    unsigned int id3v2Track_ = 0;
    // False once the caller named COMMENT/TRACKNUMBER: an explicit clear can
    // leave ID3v2's value unchanged (it was already empty), so comparing the
    // pair alone cannot see it and the old footer would come back.
    bool id3v1CommentEditable_ = true;
    // A pre-write refusal (e.g. unrepresentable ASF order), read after a failed
    // save so the JS layer can surface a clear error instead of a silent reorder.
    std::string lastSaveError_;

    friend class TagWrapper;

    /** Reject every later verb once a failed save dropped the parsed file. */
    void requireValid() const {
        if (!isValid()) throw_invalid_live_handle();
    }

    void resetId3Tracking() {
        const taglib_wasm::Id3CommentTrack pair =
            taglib_wasm::read_id3v2_comment_track(
                fileRef && fileRef->file() ? fileRef->file() : nullptr);
        id3v2Comment_ = pair.comment;
        id3v2Track_ = pair.track;
        id3v1CommentEditable_ = true;
    }

    /** Re-check the ID3v2 comment/track pair, mirroring LiveFile. */
    void noteTagMutation() {
        const taglib_wasm::Id3CommentTrack pair =
            taglib_wasm::read_id3v2_comment_track(
                fileRef && fileRef->file() ? fileRef->file() : nullptr);
        if (pair.comment != id3v2Comment_ || pair.track != id3v2Track_)
            id3v1CommentEditable_ = false;
        id3v2Comment_ = pair.comment;
        id3v2Track_ = pair.track;
    }

    /** Mark a COMMENT/TRACKNUMBER write as an edit (either spelling). */
    void noteFieldWritten(const std::string& key) {
        const TagLib::String upper =
            TagLib::String(key, TagLib::String::UTF8).upper();
        if (upper == "COMMENT" || upper == "TRACKNUMBER")
            id3v1CommentEditable_ = false;
    }

    void noteFieldsWritten(const std::set<std::string>& keys) {
        for (const auto& key : keys) noteFieldWritten(key);
        noteTagMutation();
    }

    /**
     * Parse `s` and adopt the result. Shared by the buffer load and the
     * partial window load, so both take exactly the same detection route.
     */
    bool attach(TagLib::IOStream* s, const std::string& format) {
        // Try to create FileRef first.
        fileRef = std::make_unique<TagLib::FileRef>(s);

        if (!fileRef->isNull() && fileRef->file() &&
            fileRef->file()->isValid()) {
            // MP4 genre precedence: the string ©gen beats a preceding gnre
            // (taglib-lna2). The in-memory tag is this backend's write
            // model, so resolving it at load fixes tag().genre,
            // properties(), getMP4Item("©gen") and save() at once.
            taglib_wasm::resolve_mp4_genre_precedence(fileRef->file());
            resetId3Tracking();
            return true;
        }

        // If FileRef failed, try specific file types based on format detection.
        // Owned locally only until FileRef takes over below — see the
        // taglib-f5hp note on the member declarations.
        //
        // The tracker modules are reachable ONLY here: this stream has no
        // name, so FileRef's extension route cannot fire, and upstream
        // FileRef::detectByContent has no TAGLIB_WITH_MOD branch (nor does
        // Mod/S3M/IT/XM expose isSupported()), so content detection can
        // never resolve them (taglib-uat8). Twin of the WASI shim, which
        // sniffs and constructs them in src/capi/taglib_boundary.c and
        // src/capi/taglib_shim_common.cpp.
        s->seek(0, TagLib::IOStream::Beginning);
        std::unique_ptr<TagLib::File> detected;

        if (format == "mp3") {
            detected.reset(new TagLib::MPEG::File(s));
        } else if (format == "flac") {
            detected.reset(new TagLib::FLAC::File(s));
        } else if (format == "ogg") {
            detected.reset(new TagLib::Ogg::Vorbis::File(s));
        } else if (format == "mp4") {
            detected.reset(new TagLib::MP4::File(s));
        } else if (format == "wav") {
            detected.reset(new TagLib::RIFF::WAV::File(s));
        } else if (format == "aiff") {
            detected.reset(new TagLib::RIFF::AIFF::File(s));
        } else if (format == "matroska") {
            detected.reset(new TagLib::Matroska::File(s));
        } else if (format == "mod") {
            detected.reset(new TagLib::Mod::File(s));
        } else if (format == "s3m") {
            detected.reset(new TagLib::S3M::File(s));
        } else if (format == "it") {
            detected.reset(new TagLib::IT::File(s));
        } else if (format == "xm") {
            detected.reset(new TagLib::XM::File(s));
        }

        if (detected && detected->isValid()) {
            // release(), not get(): FileRef deletes what it is handed, so
            // letting `detected` keep ownership too would free it twice.
            fileRef = std::make_unique<TagLib::FileRef>(detected.release());
            taglib_wasm::resolve_mp4_genre_precedence(fileRef->file());
            resetId3Tracking();
            return !fileRef->isNull();
        }

        return false;
    }

public:
    FileHandle() = default;
    
    bool loadFromBuffer(const val& jsBuffer) {
        // A plain buffer load is never a partial image; a settle after a
        // partial save uses this route when the windows no longer fit.
        partial = false;
        rawMappedFrameIds.clear();
        try {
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

            stream = std::make_unique<VectorStream>(std::move(buf));
            stream->seek(0, TagLib::IOStream::Beginning);
            return attach(stream.get(), format);
        } catch (...) {
            return false;
        }
    }

    /**
     * Load a partial handle: the caller's concatenated head+tail image. It is
     * used for reads only; a partial save re-reads the complete source and
     * applies a diff to a fresh handle.
     */
    bool loadPartial(const val& jsBuffer) {
        const bool loaded = loadFromBuffer(jsBuffer);
        partial = loaded;
        return loaded;
    }
    
    bool isValid() const {
        return fileRef && !fileRef->isNull() && fileRef->file() &&
               fileRef->file()->isValid();
    }
    
    // A save settles the handle into the rendered bytes, for every format.
    // Re-parsing gives the value a fresh open would read: MP4's atom tree and
    // MPEG's raw-frame/ID3v1 state are coherent again, and formats whose save
    // truncates or normalizes a value (e.g. MOD's 20-byte title) report the
    // rendered representation instead of the pre-save in-memory tag. This is
    // the same per-save settlement the WASI backend performs.
    bool reloadAfterSave() {
        if (!fileRef || !fileRef->file() || !stream) return false;
        std::vector<char> bytes(
            reinterpret_cast<const char*>(stream->bufData()),
            reinterpret_cast<const char*>(stream->bufData()) + stream->bufSize());
        auto fresh = std::make_unique<VectorStream>(std::move(bytes));
        fresh->seek(0, TagLib::IOStream::Beginning);
        const std::string format =
            detectFormat(fresh->bufData(), fresh->bufSize());
        if (!attach(fresh.get(), format)) return false;
        stream = std::move(fresh);
        rawMappedFrameIds.clear();
        return true;
    }

    /**
     * Settlement for a failed save. TagLib may have written part of the file
     * before returning false — MP4 stores tag data before chapters, so a
     * failed chapter write leaves a mutated file behind a stale ilst tree.
     * The parsed object is therefore never provably current: drop it and the
     * stream, making every later verb fail instead of replaying stale state.
     */
    void invalidate() {
        fileRef.reset();
        stream.reset();
        rawMappedFrameIds.clear();
        partial = false;
        id3v2Comment_.clear();
        id3v2Track_ = 0;
        id3v1CommentEditable_ = true;
    }

    bool save() { return save_with_id3_options(4, 0, false); }

    bool saveWithId3Options(int version, int id3v1Mode) {
        return save_with_id3_options(version, id3v1Mode, true);
    }

    std::string lastSaveError() const { return lastSaveError_; }

    bool save_with_id3_options(int version, int id3v1Mode, bool explicitOptions) {
        // A partial handle holds the sparse head+tail image, not the file.
        // Its save path re-reads the source and applies a diff instead.
        if (!fileRef || partial || !stream) return false;
        lastSaveError_.clear();
        // ID3v1's 30-byte v1.0 comment is re-rendered as v1.1 by any save that
        // touches the tag, so capture it first and patch it back afterwards.
        // Only when the comment and track are unchanged since the last save:
        // changing either legitimately produces the v1.1 layout.
        // Never capture for an explicit removal: no TAG block may survive to
        // restore into, and writing the captured bytes would land in audio.
        const bool removingId3v1 = explicitOptions && id3v1Mode == 2;
        std::optional<std::array<char, taglib_wasm::kId3v1CommentSize>> comment30;
        if (stream != nullptr && !removingId3v1 &&
            id3v1CommentEditable_ &&
            taglib_wasm::owns_id3v1(fileRef->file())) {
            const taglib_wasm::Id3CommentTrack pair =
                taglib_wasm::read_id3v2_comment_track(fileRef->file());
            if (pair.comment == id3v2Comment_ && pair.track == id3v2Track_) {
                comment30 = taglib_wasm::capture_id3v1_comment(
                    std::span<const char>(stream->bufData(), stream->bufSize()));
            }
        }
        bool saved = false;
        {
            // ASF multi-value attributes are rotated by TagLib's render+parse
            // (ECDO/MLO split); right-rotate before render, restore after save
            // (taglib-ilrg). Inert for every other format. Twin of
            // LiveFile::save() in src/capi/taglib_live.cpp.
            // Scoped so the guard destructs BEFORE reloadAfterSave() frees the
            // file it holds (taglib-acyi).
            taglib_wasm::ASFMultiValueRotationGuard asfGuard(fileRef->file());
            if (asfGuard.failed()) {
                lastSaveError_ = asfGuard.error();
                return false;
            }
            auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
            if (!mpegFile) {
                // Save options are MP3-only; every other format keeps its path.
                saved = fileRef->save();
            } else if (explicitOptions) {
                const auto id3Version = version == 3 ? TagLib::ID3v2::v3
                                                     : TagLib::ID3v2::v4;
                switch (id3v1Mode) {
                    case 2:  // remove: strip ID3v1, then write ID3v2 only
                        mpegFile->strip(TagLib::MPEG::File::ID3v1);
                        saved = mpegFile->save(
                            TagLib::MPEG::File::ID3v2,
                            TagLib::File::StripNone, id3Version,
                            TagLib::File::DoNotDuplicate);
                        break;
                    case 1:  // keep: write ID3v2 only, leave ID3v1/APE alone
                        saved = mpegFile->save(
                            TagLib::MPEG::File::ID3v2,
                            TagLib::File::StripNone, id3Version,
                            TagLib::File::DoNotDuplicate);
                        break;
                    case 0:
                    default:  // write: sync ID3v1 from ID3v2
                        if (!rawMappedFrameIds.empty()) {
                            saved = mpegFile->save(
                                TagLib::MPEG::File::AllTags,
                                TagLib::File::StripOthers, id3Version,
                                TagLib::File::DoNotDuplicate);
                        } else if (taglib_wasm::id3_duplicate_would_destroy(
                                       mpegFile)) {
                            // taglib-9m0w: run the sync losslessly.
                            taglib_wasm::duplicate_id3_tags_losslessly(mpegFile);
                            saved = mpegFile->save(
                                TagLib::MPEG::File::AllTags,
                                TagLib::File::StripOthers, id3Version,
                                TagLib::File::DoNotDuplicate);
                        } else {
                            saved = mpegFile->save(
                                TagLib::MPEG::File::AllTags,
                                TagLib::File::StripOthers, id3Version,
                                TagLib::File::Duplicate);
                        }
                        break;
                }
            } else {
                // taglib-b67 / taglib-9m0w: a raw mapped frame or a hidden
                // numeric value must not run through the destructive
                // Duplicate pass — the WASI twin of LiveFile::save.
                bool skipTagLibDuplicate = !rawMappedFrameIds.empty();
                if (!skipTagLibDuplicate &&
                    taglib_wasm::id3_duplicate_would_destroy(mpegFile)) {
                    // taglib-9m0w: run the sync losslessly rather than skip it.
                    taglib_wasm::duplicate_id3_tags_losslessly(mpegFile);
                    skipTagLibDuplicate = true;
                }
                saved = skipTagLibDuplicate
                            ? mpegFile->save(
                                  TagLib::MPEG::File::AllTags,
                                  TagLib::File::StripOthers,
                                  TagLib::ID3v2::v4,
                                  TagLib::File::DoNotDuplicate)
                            : fileRef->save();
            }
        }
        if (!saved) {
            invalidate();
            return false;
        }
        if (comment30.has_value()) {
            // Checked shared primitive: the saved file must still end with a
            // TAG block, or the captured comment bytes would overwrite audio.
            if (stream != nullptr) {
                taglib_wasm::restore_id3v1_comment(
                    std::span<char>(stream->mutableBufData(),
                                    stream->bufSize()),
                    *comment30);
            }
        }
        if (!reloadAfterSave()) {
            invalidate();
            return false;
        }
        // The reparse turned every raw write into a typed frame, so the
        // Duplicate-suppression set describes the PREVIOUS save. Keeping it
        // made a later unrelated raw write skip the ID3v1 sync again
        // (WASI's LiveFile::save clears its twin here).
        rawMappedFrameIds.clear();
        return true;
    }
    
    TagWrapper getTag() {
        requireValid();
        TagLib::Tag* t = fileRef ? fileRef->tag() : nullptr;
        return TagWrapper(t, fileRef ? fileRef->file() : nullptr, this);
    }
    
    AudioPropertiesWrapper getAudioProperties() {
        requireValid();
        TagLib::AudioProperties* p = fileRef ? fileRef->audioProperties() : nullptr;
        TagLib::File* f = fileRef ? fileRef->file() : nullptr;
        return AudioPropertiesWrapper(p, f);
    }
    
    TagLib::File* getFile() {
        return fileRef ? fileRef->file() : nullptr;
    }
    
    std::string getFormat() const {
        requireValid();
        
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
        requireValid();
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
    
    void setProperties(const val& properties) {
        requireValid();

        // MP4 saves are a delta: only the written fields may be applied.
        // TagLib's setProperties() is replace-style and re-encodes untouched
        // atoms, so route MP4 through the same applier as WASI.
        if (dynamic_cast<TagLib::MP4::File*>(fileRef->file()) != nullptr) {
            applyMP4PropertyFields(properties);
            return;
        }
        
        // Non-MP4: apply the named keys as a delta to their physical owners,
        // through the same header the WASI boundary uses. A replace-style
        // file-level setProperties() rebuilt ID3v1/APEv2 from the union
        // projection, so an unrelated COMPOSER write overwrote an artist the
        // caller never edited.
        TagLib::PropertyMap propMap;
        // Record the caller's keys BEFORE the int-pair fold: a total-only
        // TRACKTOTAL write synthesizes TRACKNUMBER in propMap, and naming that
        // synthesized key must not count as a TRACKNUMBER edit (WASI records
        // the same pre-fold set in taglib_write.cpp).
        std::set<std::string> writtenKeys;
        val keys = val::global("Object").call<val>("keys", properties);
        const int length = keys["length"].as<int>();
        for (int i = 0; i < length; i++) {
            std::string key = keys[i].as<std::string>();
            // `_`+lowercase keys are write-time directives, never properties
            // (the WASI decoder skips the same convention).
            if (key.size() > 1 && key[0] == '_' &&
                key[1] >= 'a' && key[1] <= 'z') {
                continue;
            }
            val values = properties[key];
            if (!values.isArray()) continue;
            TagLib::StringList stringList;
            const int valueCount = values["length"].as<int>();
            for (int j = 0; j < valueCount; j++) {
                stringList.append(TagLib::String(
                    values[j].as<std::string>(), TagLib::String::UTF8));
            }
            // An empty list is an explicit clear and must reach the delta.
            propMap[TagLib::String(key, TagLib::String::UTF8)] = stringList;
            writtenKeys.insert(key);
        }

        // Fold a caller's separate TRACKTOTAL/DISCTOTAL into the number field
        // for formats that store the pair in one frame (ID3v2 TRCK/TPOS).
        // Without it TagLib stores the total in a non-standard TXXX frame that
        // ordinary players do not read.
        if (taglib_wasm::uses_intpair_format(fileRef->file())) {
            TagLib::PropertyMap current = fileRef->file()->properties();
            taglib_wasm::merge_id3v1_only_properties(fileRef->file(), current);
            taglib_wasm::carry_written_pair_numbers(current, propMap);
            taglib_wasm::merge_intpair_properties(propMap);
        }

        taglib_wasm::apply_live_property_delta(fileRef->file(), propMap);
        noteFieldsWritten(writtenKeys);
    }
    
    // Apply exactly the named property fields to an MP4 tag (taglib-6ubi.22).
    // The wrapper sends only the fields the caller wrote; untouched atoms
    // must never be re-encoded by a replace-style PropertyMap write.
    bool applyMP4PropertyFields(const val& properties) {
        requireValid();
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
        requireValid();
        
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
    
    // A typed comment is a COMMENT mutation, not a property-map rewrite of
    // the read projection: the delta engine applies it to the physical owners
    // (and only them), so an untouched ID3v1/APEv2 artist stays as it was.
    void writeComment(const std::string& value) {
        requireValid();
        TagLib::PropertyMap delta;
        TagLib::StringList values;
        if (!value.empty())
            values.append(TagLib::String(value, TagLib::String::UTF8));
        delta["COMMENT"] = values;
        taglib_wasm::apply_live_property_delta(fileRef->file(), delta);
        id3v1CommentEditable_ = false;
        noteTagMutation();
    }

    // One named field, applied as a DELTA to the physical owner(s) that can
    // hold it. The old read-modify-write rebuilt the whole union projection
    // through File::setProperties, which replaced the secondary tags too.
    void setProperty(const std::string& key, const std::string& value) {
        requireValid();
        TagLib::StringList values;
        if (!value.empty())
            values.append(TagLib::String(value, TagLib::String::UTF8));
        TagLib::PropertyMap delta;
        delta[TagLib::String(key, TagLib::String::UTF8)] = values;

        // Same fold as setProperties: a single TRACKTOTAL/DISCTOTAL write must
        // land inside trkn/disk (or TRCK/TPOS), not in a separate freeform
        // atom/frame. A total-only write pairs with the numerator the file
        // already has; the native boundary owns that synthesis.
        if (taglib_wasm::uses_intpair_format(fileRef->file())) {
            TagLib::PropertyMap current = fileRef->file()->properties();
            taglib_wasm::merge_id3v1_only_properties(fileRef->file(), current);
            taglib_wasm::carry_written_pair_numbers(current, delta);
            taglib_wasm::merge_intpair_properties(delta);
        }
        if (dynamic_cast<TagLib::MP4::File*>(fileRef->file()) != nullptr) {
            taglib_wasm::apply_mp4_written_properties(
                fileRef->file(), delta, {});
        } else {
            taglib_wasm::apply_live_property_delta(fileRef->file(), delta);
        }
        noteFieldWritten(key);
        noteTagMutation();
    }
    
    // MP4-specific methods
    bool isMP4() const {
        return fileRef && dynamic_cast<TagLib::MP4::File*>(fileRef->file()) != nullptr;
    }
    
    std::string getMP4Item(const std::string& key) const {
        requireValid();
        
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
        requireValid();
        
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
        requireValid();
        
        TagLib::MP4::File* mp4File = dynamic_cast<TagLib::MP4::File*>(fileRef->file());
        if (!mp4File || !mp4File->tag()) return false;

        taglib_wasm::MP4AtomEdit edit;
        edit.key = key;
        return taglib_wasm::apply_mp4_atom_edit(mp4File->tag(), edit);
    }

    // Exact atom existence, for a standard `getMP4Item` that must not answer
    // from a freeform twin feeding the same property slot.
    bool hasMP4Item(const std::string& key) const {
        requireValid();
        auto const* mp4File =
            dynamic_cast<TagLib::MP4::File*>(fileRef->file());
        return mp4File && mp4File->tag() &&
               mp4File->tag()->contains(
                   TagLib::String(key, TagLib::String::UTF8));
    }

    // One atom edit from JS (Task 4 replays the log through this). The values
    // are raw bytes; the wrapper checks the boolean (ADR-010 decision 3).
    bool applyMP4AtomEdit(const std::string& key, int type, const val& values) {
        requireValid();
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
        requireValid();
        return MP4PropertyMapProbe().propertyMapJson();
    }

    // Typed freeform atoms (taglib-gja): values are raw bytes on the boundary;
    // the adapter converts them to/from string/number/Uint8Array by type.
    val getMP4FreeformItems() const {
        requireValid();
        val items = val::array();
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
        requireValid();
        // A partial handle's bytes are the head+tail image, not the file.
        if (partial) return val::global("Uint8Array").new_(0);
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
        requireValid();
        val pictures = val::array();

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

    static TagLib::VariantMap pictureEntryFromVal(const val& picture) {
        TagLib::VariantMap entry;
        entry["data"] = uint8ArrayToByteVector(picture["data"]);
        entry["mimeType"] = taglib_wasm::normalize_picture_mime(
            TagLib::String(picture["mimeType"].as<std::string>(),
                           TagLib::String::UTF8));
        entry["description"] = TagLib::String(
            picture["description"].as<std::string>(), TagLib::String::UTF8);
        entry["pictureType"] = TagLib::Utils::pictureTypeToString(
            picture["type"].as<int>());
        return entry;
    }

    // Set pictures in the audio file (replace all existing). TagLib's generic
    // setter removes the format's existing pictures and writes the new list.
    // The public surface rejects formats with no picture-capable tag before
    // this call (UnsupportedFormatError), so the boundary does not report it.
    void setPictures(const val& pictures) {
        requireValid();
        if (!pictures.isArray()) return;

        TagLib::List<TagLib::VariantMap> entries;
        const int length = pictures["length"].as<int>();

        for (int i = 0; i < length; i++) {
            entries.append(pictureEntryFromVal(pictures[i]));
        }

        taglib_wasm::set_pictures(fileRef->file(), entries);
    }

    // Append one picture through the native picture collection, preserving
    // every field of the pictures already stored (FLAC dimensions/palette etc).
    void addPicture(const val& picture) {
        requireValid();
        taglib_wasm::add_picture(fileRef->file(), pictureEntryFromVal(picture));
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
        requireValid();
        val chapters = val::array();
        TagLib::File* f = fileRef->file();

        if (auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(f)) {
            // Reads use the LIVE tag: hasID3v2Tag() is the on-disk location
            // (mpegfile.cpp:462-465), and read() ends with ID3v2Tag(true)
            // (mpegfile.cpp:510-512), so a tagless file still has a tag that
            // may hold pending writes.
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
        requireValid();
        if (!chapters.isArray()) return;
        TagLib::File* f = fileRef->file();
        int length = chapters["length"].as<int>();

        if (auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(f)) {
            TagLib::ID3v2::Tag* tag = mpegFile->ID3v2Tag(true);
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
        requireValid();
        val result = val::array();
        auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpeg) return result;
        TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag();
        if (!tag) return result;

        for (const auto& frame : tag->frameList("SYLT")) {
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
        requireValid();
        if (!entries.isArray()) return;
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
        requireValid();
        auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpeg) return val::undefined();
        TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag();
        if (!tag) return val::undefined();

        for (const auto& frame : tag->frameList("ETCO")) {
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
        requireValid();
        auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpeg) return;
        if (codes.isUndefined() || codes.isNull()) {
            // A pending ETCO write left the frame on the live tag; the
            // on-disk location hasID3v2Tag() reports is still absent.
            if (TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag()) {
                tag->removeFrames("ETCO");
            }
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
        requireValid();
        TagLib::File* f = fileRef->file();
        TagLib::ByteVector bv;
        if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(f))
            bv = wav->BEXTData();
        else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(f))
            bv = flac->BEXTData();
        else
            return val::undefined();
        if (bv.isEmpty()) return val::undefined();
        return byteVectorToUint8Array(bv);
    }

    void setBextData(const val& data) {
        requireValid();
        TagLib::File* f = fileRef->file();
        TagLib::ByteVector bv = (data.isNull() || data.isUndefined())
            ? TagLib::ByteVector() : uint8ArrayToByteVector(data);
        if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(f)) wav->setBEXTData(bv);
        else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(f)) flac->setBEXTData(bv);
    }

    val getIxml() const {
        requireValid();
        TagLib::File* f = fileRef->file();
        TagLib::String s;
        if (auto* wav = dynamic_cast<TagLib::RIFF::WAV::File*>(f))
            s = wav->iXMLData();
        else if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(f))
            s = flac->iXMLData();
        else
            return val::undefined();
        if (s.isEmpty()) return val::undefined();
        return val(s.to8Bit(true));
    }

    void setIxml(const val& data) {
        requireValid();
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
        requireValid();
        val obj = val::object();
        obj.set("v1", false);
        obj.set("v2", false);
        auto* flac = dynamic_cast<TagLib::FLAC::File*>(fileRef->file());
        if (!flac) return obj;
        obj.set("v1", flac->ID3v1Tag() != nullptr);
        obj.set("v2", flac->ID3v2Tag() != nullptr);
        return obj;
    }

    // Strip spurious ID3 tags from a FLAC file. Caller passes {v1, v2}
    // booleans. No-op on non-FLAC files. The change takes effect on save().
    void stripId3Tags(const val& opts) {
        requireValid();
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
        requireValid();
        val ratings = val::array();

        if (!fileRef || !fileRef->file()) return ratings;

        TagLib::File* f = fileRef->file();

        // Handle MP3 files (ID3v2 POPM frames)
        if (TagLib::MPEG::File* mpegFile = dynamic_cast<TagLib::MPEG::File*>(f)) {
            if (TagLib::ID3v2::Tag* id3v2Tag = mpegFile->ID3v2Tag()) {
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
        requireValid();
        if (!ratings.isArray()) return;

        TagLib::File* f = fileRef->file();
        int length = ratings["length"].as<int>();

        // Handle MP3 files (ID3v2 POPM frames)
        if (TagLib::MPEG::File* mpegFile = dynamic_cast<TagLib::MPEG::File*>(f)) {
            TagLib::ID3v2::Tag* id3v2Tag = mpegFile->ID3v2Tag(true);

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
        requireValid();
        val frames = val::array();
        auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpegFile) return frames;
        if (!idFilter.empty() && idFilter.size() != 4) return frames;
        // Live tag, not hasID3v2Tag(): a tagless file's pending raw writes
        // live on the in-memory tag (mpegfile.cpp:510-512).
        TagLib::ID3v2::Tag* tag = mpegFile->ID3v2Tag();
        if (!tag) return frames;

        for (const auto& frame : tag->frameList()) {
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
        requireValid();
        if (id.size() != 4) return;
        auto* mpegFile = dynamic_cast<TagLib::MPEG::File*>(fileRef->file());
        if (!mpegFile) return;

        TagLib::ByteVector idBv(id.data(), 4);
        int length = bodies.isArray() ? bodies["length"].as<int>() : 0;

        if (length == 0) {
            if (TagLib::ID3v2::Tag* tag = mpegFile->ID3v2Tag()) {
                tag->removeFrames(idBv);
            }
            rawMappedFrameIds.erase(id);
            return;
        }

        if (ID3V1_MAPPED_FRAME_IDS.count(id)) {
            rawMappedFrameIds.insert(id);
        }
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
        }
    }

    void removeId3v2Frames(const std::string& id) {
        setId3v2Frames(id, val::array());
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

// TagWrapper methods live after FileHandle so typed setters can report the
// named operation (ID3v1 comment protection parity with WASI) and reject an
// invalidated handle instead of silently no-oping.
std::string TagWrapper::title() const {
    if (owner != nullptr) owner->requireValid();
    return tag ? tag->title().toCString(true) : "";
}

std::string TagWrapper::artist() const {
    if (owner != nullptr) owner->requireValid();
    return tag ? tag->artist().toCString(true) : "";
}

std::string TagWrapper::album() const {
    if (owner != nullptr) owner->requireValid();
    return tag ? tag->album().toCString(true) : "";
}

std::string TagWrapper::comment() const {
    if (owner != nullptr) owner->requireValid();
    return tag ? tag->comment().toCString(true) : "";
}

std::string TagWrapper::genre() const {
    if (owner != nullptr) owner->requireValid();
    return tag ? tag->genre().toCString(true) : "";
}

unsigned int TagWrapper::year() const {
    if (owner != nullptr) owner->requireValid();
    if (!tag) return 0;
    // APEv2's numeric year is owned by the property projection (physical YEAR
    // maps to DATE and a physical DATE alias reads too), matching WASI's
    // numeric-mirror read of the same PropertyMap.
    if (file != nullptr && taglib_wasm::is_ape_family(file)) {
        const TagLib::PropertyMap props = file->properties();
        auto it = props.find("DATE");
        return it != props.end() && !it->second.isEmpty()
                   ? static_cast<unsigned int>(it->second.front().toInt())
                   : 0;
    }
    unsigned int y = tag->year();
    if (y != 0) return y;
    TagLib::PropertyMap props = tag->properties();
    // Raw ASF attributes (e.g. a lowercase "date" attribute) must be visible
    // here too — the WASI mirror reads the merged map, so without this the
    // two backends disagree on year (taglib-984r).
    taglib_wasm::merge_asf_unsupported_properties_into(
        dynamic_cast<TagLib::ASF::Tag*>(tag), props);
    auto it = props.find("DATE");
    if (it != props.end() && !it->second.isEmpty()) {
        y = it->second.front().toInt();
    }
    return y;
}

unsigned int TagWrapper::track() const {
    if (owner != nullptr) owner->requireValid();
    if (!tag) return 0;
    // Share APEv2 numeric ownership with the property projection: a physical
    // TRACKNUMBER alias (no TRACK) still reads its number on both backends.
    if (file != nullptr && taglib_wasm::is_ape_family(file)) {
        const TagLib::PropertyMap props = file->properties();
        auto it = props.find("TRACKNUMBER");
        return it != props.end() && !it->second.isEmpty()
                   ? static_cast<unsigned int>(it->second.front().toInt())
                   : 0;
    }
    if (auto* asf = dynamic_cast<TagLib::ASF::Tag*>(tag)) {
        // Read from the same property projection WASI uses, so legacy
        // WM/Track ownership (taglib_asf_properties.h) and the numeric mirror
        // agree on both backends.
        TagLib::PropertyMap props = asf->properties();
        taglib_wasm::merge_asf_unsupported_properties_into(asf, props);
        auto it = props.find("TRACKNUMBER");
        if (it != props.end() && !it->second.isEmpty())
            return static_cast<unsigned int>(it->second.front().toInt());
        return 0;
    }
    return tag->track();
}

void TagWrapper::setTitle(const std::string& value) {
    if (owner != nullptr) owner->requireValid();
    if (!tag) return;
    const TagLib::String text(value, TagLib::String::UTF8);
    if (auto* matroska = dynamic_cast<TagLib::Matroska::Tag*>(tag)) {
        taglib_wasm::apply_matroska_scalar(matroska, "TITLE", text);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    if (auto* asf = dynamic_cast<TagLib::ASF::File*>(file)) {
        taglib_wasm::apply_asf_scalar(asf, "TITLE", text);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    tag->setTitle(text);
    taglib_wasm::force_text_frame_utf8(file, "TIT2");
    if (owner != nullptr) owner->noteTagMutation();
}

void TagWrapper::setArtist(const std::string& value) {
    if (owner != nullptr) owner->requireValid();
    if (!tag) return;
    const TagLib::String text(value, TagLib::String::UTF8);
    if (auto* matroska = dynamic_cast<TagLib::Matroska::Tag*>(tag)) {
        taglib_wasm::apply_matroska_scalar(matroska, "ARTIST", text);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    if (auto* asf = dynamic_cast<TagLib::ASF::File*>(file)) {
        taglib_wasm::apply_asf_scalar(asf, "ARTIST", text);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    tag->setArtist(text);
    taglib_wasm::force_text_frame_utf8(file, "TPE1");
    if (owner != nullptr) owner->noteTagMutation();
}

void TagWrapper::setAlbum(const std::string& value) {
    if (owner != nullptr) owner->requireValid();
    if (!tag) return;
    const TagLib::String text(value, TagLib::String::UTF8);
    if (auto* matroska = dynamic_cast<TagLib::Matroska::Tag*>(tag)) {
        taglib_wasm::apply_matroska_scalar(matroska, "ALBUM", text);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    if (auto* asf = dynamic_cast<TagLib::ASF::File*>(file)) {
        taglib_wasm::apply_asf_scalar(asf, "ALBUM", text);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    tag->setAlbum(text);
    taglib_wasm::force_text_frame_utf8(file, "TALB");
    if (owner != nullptr) owner->noteTagMutation();
}

void TagWrapper::setComment(const std::string& value) {
    if (owner != nullptr) owner->requireValid();
    if (!tag) return;
    // MP4 has one tag whose item surface the property engine does not own;
    // the typed setter is already the per-field write there.
    if (file == nullptr ||
        dynamic_cast<TagLib::MP4::File*>(file) != nullptr) {
        tag->setComment(TagLib::String(value, TagLib::String::UTF8));
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    // Same mutation engine as a property COMMENT write: a typed comment must
    // not rebuild the other union tags from the file projection.
    TagLib::PropertyMap delta;
    TagLib::StringList values;
    if (!value.empty())
        values.append(TagLib::String(value, TagLib::String::UTF8));
    delta["COMMENT"] = values;
    taglib_wasm::apply_live_property_delta(file, delta);
    if (owner != nullptr) {
        owner->noteFieldWritten("COMMENT");
        owner->noteTagMutation();
    }
}

void TagWrapper::setGenre(const std::string& value) {
    if (owner != nullptr) owner->requireValid();
    if (!tag) return;
    const TagLib::String text(value, TagLib::String::UTF8);
    if (auto* matroska = dynamic_cast<TagLib::Matroska::Tag*>(tag)) {
        taglib_wasm::apply_matroska_scalar(matroska, "GENRE", text);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    if (auto* asf = dynamic_cast<TagLib::ASF::File*>(file)) {
        taglib_wasm::apply_asf_scalar(asf, "GENRE", text);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    tag->setGenre(text);
    taglib_wasm::force_text_frame_utf8(file, "TCON");
    if (owner != nullptr) owner->noteTagMutation();
}

void TagWrapper::setYear(unsigned int value) {
    if (owner != nullptr) owner->requireValid();
    if (!tag) return;
    const TagLib::String text =
        value != 0 ? TagLib::String::number(value) : TagLib::String();
    if (file != nullptr && taglib_wasm::is_ape_family(file)) {
        // Same property delta as a DATE write: owns physical YEAR + DATE alias
        // (zero clears both) so the scalar and property surfaces cannot drift.
        TagLib::PropertyMap delta;
        TagLib::StringList values;
        if (!text.isEmpty()) values.append(text);
        delta["DATE"] = values;
        taglib_wasm::apply_live_property_delta(file, delta);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    if (auto* matroska = dynamic_cast<TagLib::Matroska::Tag*>(tag)) {
        taglib_wasm::apply_matroska_scalar(matroska, "DATE", text);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    if (auto* asf = dynamic_cast<TagLib::ASF::File*>(file)) {
        taglib_wasm::apply_asf_scalar(asf, "DATE", text);
        if (owner != nullptr) owner->noteTagMutation();
        return;
    }
    tag->setYear(value);
    taglib_wasm::force_text_frame_utf8(file, "TDRC");
    if (owner != nullptr) owner->noteTagMutation();
}

void TagWrapper::setTrack(unsigned int value) {
    if (owner != nullptr) owner->requireValid();
    if (!tag) return;
    const TagLib::String text =
        value != 0 ? TagLib::String::number(value) : TagLib::String();
    if (file != nullptr && taglib_wasm::is_ape_family(file)) {
        // APEv2 numeric ownership: remove both TRACK and TRACKNUMBER, write
        // the canonical TRACK (or clear both for zero).
        TagLib::PropertyMap delta;
        TagLib::StringList values;
        if (!text.isEmpty()) values.append(text);
        delta["TRACKNUMBER"] = values;
        taglib_wasm::apply_live_property_delta(file, delta);
        if (owner != nullptr) {
            owner->noteFieldWritten("TRACKNUMBER");
            owner->noteTagMutation();
        }
        return;
    }
    if (auto* matroska = dynamic_cast<TagLib::Matroska::Tag*>(tag)) {
        taglib_wasm::apply_matroska_scalar(matroska, "TRACKNUMBER", text);
        if (owner != nullptr) {
            owner->noteFieldWritten("TRACKNUMBER");
            owner->noteTagMutation();
        }
        return;
    }
    if (auto* asf = dynamic_cast<TagLib::ASF::File*>(file)) {
        taglib_wasm::apply_asf_scalar(asf, "TRACKNUMBER", text);
        if (owner != nullptr) {
            owner->noteFieldWritten("TRACKNUMBER");
            owner->noteTagMutation();
        }
        return;
    }
    tag->setTrack(value);
    taglib_wasm::force_text_frame_utf8(file, "TRCK");
    if (owner != nullptr) {
        // The named TRACKNUMBER operation stands the ID3v1 v1.0 comment
        // restore down even when the value itself did not change.
        owner->noteFieldWritten("TRACKNUMBER");
        owner->noteTagMutation();
    }
}

EMSCRIPTEN_BINDINGS(taglib) {
    // FileHandle class - main entry point
    class_<FileHandle>("FileHandle")
        .constructor<>()
        .function("loadFromBuffer", &FileHandle::loadFromBuffer)
        .function("loadPartial", &FileHandle::loadPartial)
        .function("isValid", &FileHandle::isValid)
        .function("save", &FileHandle::save)
        .function("saveWithId3Options", &FileHandle::saveWithId3Options)
        .function("lastSaveError", &FileHandle::lastSaveError)
        .function("invalidate", &FileHandle::invalidate)
        .function("getFormat", &FileHandle::getFormat)
        .function("getProperties", &FileHandle::getProperties)
        .function("setProperties", &FileHandle::setProperties)
        .function("getProperty", &FileHandle::getProperty)
        .function("setProperty", &FileHandle::setProperty)
        .function("writeComment", &FileHandle::writeComment)
        .function("isMP4", &FileHandle::isMP4)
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
