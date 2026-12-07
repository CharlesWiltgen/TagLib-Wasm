// src/capi/formats/taglib_lame.cpp
#include "taglib_lame.h"
#include <cstring>

namespace taglib_wasm {

namespace {

// Returns the offset within the MPEG frame where the Xing/Info magic should appear.
// Anchored to the start of the side-info area, which depends on MPEG version + channel mode.
//   MPEG-1 stereo:        0x24 (36)
//   MPEG-1 mono:          0x15 (21)
//   MPEG-2/2.5 stereo:    0x15 (21)
//   MPEG-2/2.5 mono:      0x0D (13)
size_t sideInfoOffset(int mpegVersion, int channelMode) {
    bool isMono = (channelMode == 3); // SingleChannel
    if (bool isV1 = (mpegVersion == 0); isV1) { // Version1
        return isMono ? 0x15 : 0x24;
    }
    return isMono ? 0x0D : 0x15;
}

bool magicAt(const unsigned char* p, size_t available, const char* magic) {
    if (available < 4) return false;
    return p[0] == static_cast<unsigned char>(magic[0])
        && p[1] == static_cast<unsigned char>(magic[1])
        && p[2] == static_cast<unsigned char>(magic[2])
        && p[3] == static_cast<unsigned char>(magic[3]);
}

bool hasBytes(size_t frameLen, size_t offset, size_t count) {
    return offset <= frameLen && count <= frameLen - offset;
}

unsigned readU16BE(const unsigned char* p) {
    return (static_cast<unsigned>(p[0]) << 8) | p[1];
}

unsigned readU32BE(const unsigned char* p) {
    return (static_cast<unsigned>(p[0]) << 24)
        | (static_cast<unsigned>(p[1]) << 16)
        | (static_cast<unsigned>(p[2]) << 8)
        | static_cast<unsigned>(p[3]);
}

// MSB-first bit reader over the fixed 27-byte LAME payload.
class BitReader {
public:
    BitReader(const unsigned char* data, size_t size)
        : data_(data), size_(size) {}

    unsigned read(unsigned count) {
        unsigned value = 0;
        for (unsigned i = 0; i < count; i++) {
            if (bit_ >= size_ * 8) {
                ok_ = false;
                return 0;
            }
            const unsigned char byte = data_[bit_ >> 3];
            const unsigned bit = (byte >> (7 - (bit_ & 7))) & 1U;
            value = (value << 1) | bit;
            bit_++;
        }
        return value;
    }

    void skip(unsigned count) {
        bit_ += count;
        if (bit_ > size_ * 8) ok_ = false;
    }

    bool ok() const { return ok_; }

private:
    const unsigned char* data_;
    size_t size_;
    size_t bit_ = 0;
    bool ok_ = true;
};

// The 27-byte LAME payload follows the 9-byte encoder version string.
// Payload layout (MSB-first bit fields):
//   revision(4) vbrMethod(4) lowpass(8) peak(32)
//   trackGain(16) albumGain(16) encodingFlags(4) athType(4)
//   bitrate(8) delay(12) padding(12) misc(16) mp3Gain(8)
//   surround/preset(16) musicLength(32) musicCrc(16) headerCrc(16)
bool parseLamePayload(const unsigned char* tag, LameExtension& ext) {
    std::memcpy(ext.encoder, tag, 9);
    ext.encoder[9] = '\0';
    for (int i = 8; i >= 0 && (ext.encoder[i] == '\0' || ext.encoder[i] == ' ');
         --i) {
        ext.encoder[i] = '\0';
    }

    BitReader reader(tag + 9, 27);
    ext.revision = reader.read(4);
    ext.vbrMethod = reader.read(4);
    ext.lowpassHz = reader.read(8) * 100;

    const unsigned peak = reader.read(32);
    if (peak != 0) {
        ext.hasPeak = true;
        ext.peak = static_cast<double>(peak) / 8388608.0;
    }

    const unsigned trackType = reader.read(3);
    reader.skip(3); // origin
    const unsigned trackSign = reader.read(1);
    const unsigned trackAdjustment = reader.read(9);
    if (trackType == 1) {
        ext.hasTrackGain = true;
        ext.trackGainDb = trackSign
            ? -static_cast<double>(trackAdjustment) / 10.0
            : static_cast<double>(trackAdjustment) / 10.0;
    }

    const unsigned albumType = reader.read(3);
    reader.skip(3); // origin
    const unsigned albumSign = reader.read(1);
    const unsigned albumAdjustment = reader.read(9);
    if (albumType == 2) {
        ext.hasAlbumGain = true;
        ext.albumGainDb = albumSign
            ? -static_cast<double>(albumAdjustment) / 10.0
            : static_cast<double>(albumAdjustment) / 10.0;
    }

    ext.encodingFlags = reader.read(4);
    ext.athType = reader.read(4);
    ext.bitrateKbps = reader.read(8);
    ext.encoderDelay = reader.read(12);
    ext.encoderPadding = reader.read(12);
    ext.sourceSampleFrequency = reader.read(2);
    ext.unwiseSettingUsed = reader.read(1) != 0;
    ext.stereoMode = reader.read(3);
    ext.noiseShaping = reader.read(2);

    const unsigned mp3Sign = reader.read(1);
    const unsigned mp3Value = reader.read(7);
    ext.mp3Gain = mp3Sign ? -static_cast<int>(mp3Value)
                          : static_cast<int>(mp3Value);

    reader.skip(2);
    ext.surroundInfo = reader.read(3);
    ext.preset = reader.read(11);
    ext.musicLength = reader.read(32);
    ext.musicCrc = reader.read(16);
    ext.headerCrc = reader.read(16);

    if (!reader.ok()) return false;
    // Revision 0 is the only documented layout; keep the parsed values for the
    // VBR method, but do not surface an extension from an unknown revision.
    ext.valid = ext.revision == 0;
    return true;
}

void applyVbrMethod(BitrateMode& mode, unsigned method) {
    using enum BitrateMode;
    switch (method & 0x0F) {
        case 1: case 8: mode = CBR; break;
        case 2: case 9: mode = ABR; break;
        case 3: case 4: case 5: case 6: mode = VBR; break;
        default: break; // 0 or unknown: keep preliminary
    }
}

void parseXing(LameInfo& result, const unsigned char* frame, size_t frameLen,
               size_t magicOffset, bool isInfo) {
    result.header = isInfo ? "info" : "xing";

    size_t pos = magicOffset + 4;
    if (!hasBytes(frameLen, pos, 4)) return;
    const unsigned flags = readU32BE(frame + pos);
    pos += 4;

    if (flags & 0x1) {
        if (!hasBytes(frameLen, pos, 4)) return;
        result.hasTotalFrames = true;
        result.totalFrames = readU32BE(frame + pos);
        pos += 4;
    }
    if (flags & 0x2) {
        if (!hasBytes(frameLen, pos, 4)) return;
        result.hasTotalBytes = true;
        result.totalBytes = readU32BE(frame + pos);
        pos += 4;
    }
    if (flags & 0x4) {
        result.tocPresent = true;
        if (!hasBytes(frameLen, pos, 100)) return;
        pos += 100;
    }
    if (flags & 0x8) {
        if (!hasBytes(frameLen, pos, 4)) return;
        result.hasVbrScale = true;
        result.vbrScale = readU32BE(frame + pos);
        pos += 4;
    }

    // The LAME tag follows the present Xing fields (taglib-8lg), not a fixed
    // 0x78 offset. Real LAME files set all four flags, but non-LAME Xing
    // writers may not.
    if (!hasBytes(frameLen, pos, 36)) return;
    const unsigned char* tag = frame + pos;
    if (std::memcmp(tag, "LAME", 4) != 0 && std::memcmp(tag, "L3.9", 4) != 0)
        return;

    LameExtension ext;
    if (!parseLamePayload(tag, ext)) return;
    result.lame = ext;
    applyVbrMethod(result.mode, ext.vbrMethod);
}

} // anonymous namespace

LameInfo parseLameInfo(const unsigned char* frame, size_t frameLen,
                       int mpegVersion, int channelMode) {
    LameInfo result;
    if (!frame || frameLen == 0) return result;

    // VBRI magic is at fixed offset 0x24 regardless of channel mode.
    // Fraunhofer encoders write VBRI and never include a LAME tag.
    if (frameLen >= 0x28 && magicAt(frame + 0x24, frameLen - 0x24, "VBRI")) {
        result.mode = BitrateMode::VBR;
        result.valid = true;
        result.header = "vbri";
        const unsigned char* vbri = frame + 0x24;
        if (hasBytes(frameLen, 0x24, 18)) {
            result.hasTotalBytes = true;
            result.totalBytes = readU32BE(vbri + 10);
            result.hasTotalFrames = true;
            result.totalFrames = readU32BE(vbri + 14);
        }
        return result;
    }

    const size_t magicOffset = sideInfoOffset(mpegVersion, channelMode);
    if (frameLen < magicOffset + 4) return result;

    const bool isInfo = magicAt(frame + magicOffset, frameLen - magicOffset,
                                "Info");
    const bool isXing = magicAt(frame + magicOffset, frameLen - magicOffset,
                                "Xing");
    if (!isInfo && !isXing) return result;

    result.mode = isInfo ? BitrateMode::CBR : BitrateMode::VBR;
    result.valid = true;
    parseXing(result, frame, frameLen, magicOffset, isInfo);
    return result;
}

const char* modeString(BitrateMode mode) {
    using enum BitrateMode;
    switch (mode) {
        case CBR: return "CBR";
        case VBR: return "VBR";
        case ABR: return "ABR";
        case Unknown: return nullptr;
    }
    return nullptr;
}

} // namespace taglib_wasm
