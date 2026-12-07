// tests/capi_lame_parser.test.cpp
#include "../src/capi/formats/taglib_lame.h"
#include <cstring>
#include <iostream>

using namespace taglib_wasm;

namespace {

// MPEG-1 stereo: Xing/Info magic at offset 0x24, LAME magic at 0x9C, method byte at 0xA5.
// We use a 0x100-byte buffer zeroed out, then write magic and (optionally) LAME tag.
struct Frame {
    unsigned char data[0x100];
    size_t len;
};

Frame buildFrame(const char* magicAt0x24, bool withLame, unsigned char vbrMethodByte) {
    Frame f{};
    f.len = sizeof(f.data);
    std::memset(f.data, 0, f.len);
    if (magicAt0x24) {
        std::memcpy(f.data + 0x24, magicAt0x24, 4);
        // The LAME tag offset is derived from the Xing flags (taglib-8lg).
        // Set all four so the tag stays at the historical 0x78 offset.
        if (std::strcmp(magicAt0x24, "Xing") == 0 ||
            std::strcmp(magicAt0x24, "Info") == 0) {
            f.data[0x2B] = 0x0F;
        }
    }
    if (withLame) {
        std::memcpy(f.data + 0x9C, "LAME", 4); // 0x24 + 0x78
        f.data[0xA5] = vbrMethodByte;          // 0x24 + 0x81
    }
    return f;
}

// A real-world-shaped frame: flag-complete Xing header + LAME 3.100
// extension. Values match tests/test-files/mp3/kiss-snippet.mp3.
Frame buildFullLameFrame() {
    Frame f{};
    f.len = sizeof(f.data);
    std::memset(f.data, 0, f.len);
    const size_t m = 0x24; // MPEG-1 stereo side-info offset
    std::memcpy(f.data + m, "Xing", 4);
    const unsigned char flags[4] = {0, 0, 0, 0x0F};
    std::memcpy(f.data + m + 4, flags, 4);
    // frames = 0x000001F4, bytes = 0x00014B83
    const unsigned char framesBytes[8] = {0, 0, 1, 0xF4, 0, 1, 0x4B, 0x83};
    std::memcpy(f.data + m + 8, framesBytes, 8);
    // TOC 100 bytes (zeros), then vbr scale = 0x00000035 (big-endian)
    f.data[m + 0x77] = 0x35;
    // LAME tag at magic+0x78.
    const size_t l = m + 0x78;
    std::memcpy(f.data + l, "LAME3.100", 9);
    f.data[l + 0x09] = 0x04; // revision 0, VBR method 4
    f.data[l + 0x0A] = 0xDD; // lowpass 22100 Hz
    // peak = 0 (unknown)
    f.data[l + 0x13] = 0x35; // encoding flags 3, ATH 5
    f.data[l + 0x14] = 0x20; // bitrate 32
    // delay 576, padding 599 packed as 0x240257.
    f.data[l + 0x15] = 0x24;
    f.data[l + 0x16] = 0x02;
    f.data[l + 0x17] = 0x57;
    f.data[l + 0x18] = 0x4D; // misc
    // preset 500 = 0x01F4
    f.data[l + 0x1A] = 0x01;
    f.data[l + 0x1B] = 0xF4;
    // music length 0x00014B83
    const unsigned char length[4] = {0, 1, 0x4B, 0x83};
    std::memcpy(f.data + l + 0x1C, length, 4);
    f.data[l + 0x20] = 0xF6; f.data[l + 0x21] = 0xD4; // music CRC
    f.data[l + 0x22] = 0xD0; f.data[l + 0x23] = 0xC7; // header CRC
    return f;
}

int passed = 0;
int failed = 0;

void check(bool ok, const char* name) {
    if (ok) {
        passed++;
        std::cout << "  PASS: " << name << "\n";
    } else {
        failed++;
        std::cout << "  FAIL: " << name << "\n";
    }
}

} // namespace

int main() {
    // mpegVersion=0 (Version1), channelMode=0 (Stereo)

    {
        auto f = buildFrame("Xing", true, 0x01);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.mode == BitrateMode::CBR,
              "Xing+LAME method=1 -> CBR");
    }
    {
        auto f = buildFrame("Xing", true, 0x02);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.mode == BitrateMode::ABR,
              "Xing+LAME method=2 -> ABR");
    }
    {
        auto f = buildFrame("Xing", true, 0x03);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.mode == BitrateMode::VBR,
              "Xing+LAME method=3 -> VBR");
    }
    {
        auto f = buildFrame("Xing", true, 0x08);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.mode == BitrateMode::CBR,
              "Xing+LAME method=8 -> CBR (2-pass)");
    }
    {
        auto f = buildFrame("Xing", true, 0x09);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.mode == BitrateMode::ABR,
              "Xing+LAME method=9 -> ABR (2-pass)");
    }
    {
        auto f = buildFrame("Xing", true, 0x00);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.mode == BitrateMode::VBR,
              "Xing+LAME method=0 -> VBR (preliminary preserved)");
    }
    {
        // High nibble of method byte is revision; must be ignored.
        auto f = buildFrame("Xing", true, 0x21); // revision=2, method=1
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.mode == BitrateMode::CBR,
              "High nibble of method byte ignored");
    }
    {
        auto f = buildFrame("Info", false, 0);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.mode == BitrateMode::CBR,
              "Info magic, no LAME -> CBR");
    }
    {
        auto f = buildFrame("Xing", false, 0);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.mode == BitrateMode::VBR,
              "Xing magic, no LAME -> VBR");
    }
    {
        auto f = buildFrame("VBRI", false, 0);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.mode == BitrateMode::VBR,
              "VBRI magic -> VBR");
    }
    {
        auto f = buildFrame(nullptr, false, 0);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(!info.valid, "No magic -> invalid");
    }
    {
        auto f = buildFrame("Xing", true, 0x02);
        // Truncated past LAME (0x40 < 0x9C), but past magic (0x40 >= 0x28)
        auto info = parseLameInfo(f.data, 0x40, 0, 0);
        check(info.valid && info.mode == BitrateMode::VBR,
              "Truncated past LAME -> preliminary VBR");
    }
    {
        auto f = buildFrame("Xing", true, 0x02);
        // Too short for any magic at offset 0x24
        auto info = parseLameInfo(f.data, 0x10, 0, 0);
        check(!info.valid, "Too short for magic -> invalid");
    }
    {
        auto f = buildFrame("Xing", true, 0x02);
        // LAME magic at 0x9C-0x9F is readable, but method byte at 0xA5 is one
        // byte past the buffer (frameLen=0xA5 means valid indices are 0..0xA4).
        // Parser's bounds check should keep preliminary VBR.
        auto info = parseLameInfo(f.data, 0xA5, 0, 0);
        check(info.valid && info.mode == BitrateMode::VBR,
              "LAME magic but method byte truncated -> preliminary VBR");
    }
    {
        // MPEG-1 mono (channelMode=3): magic at 0x15
        Frame f{};
        f.len = sizeof(f.data);
        std::memset(f.data, 0, f.len);
        std::memcpy(f.data + 0x15, "Info", 4);
        auto info = parseLameInfo(f.data, f.len, 0, 3);
        check(info.valid && info.mode == BitrateMode::CBR,
              "MPEG-1 mono Info magic at 0x15 -> CBR");
    }
    {
        // MPEG-2 stereo (mpegVersion=1, channelMode=0): magic at 0x15
        Frame f{};
        f.len = sizeof(f.data);
        std::memset(f.data, 0, f.len);
        std::memcpy(f.data + 0x15, "Xing", 4);
        auto info = parseLameInfo(f.data, f.len, 1, 0);
        check(info.valid && info.mode == BitrateMode::VBR,
              "MPEG-2 stereo Xing at 0x15 -> VBR");
    }
    {
        auto f = buildFullLameFrame();
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid, "full LAME frame valid");
        check(info.header && std::strcmp(info.header, "xing") == 0,
              "Xing header type");
        check(info.hasTotalFrames && info.totalFrames == 0x1F4,
              "Xing total frames");
        check(info.hasTotalBytes && info.totalBytes == 0x14B83,
              "Xing total bytes");
        check(info.tocPresent, "Xing TOC present");
        check(info.hasVbrScale && info.vbrScale == 0x35,
              "Xing VBR scale");
        check(info.lame.valid, "LAME extension parsed");
        check(std::strcmp(info.lame.encoder, "LAME3.100") == 0,
              "LAME encoder string");
        check(info.lame.revision == 0 && info.lame.vbrMethod == 4,
              "LAME revision + VBR method");
        check(info.lame.lowpassHz == 22100, "LAME lowpass");
        check(!info.lame.hasPeak, "LAME peak absent");
        check(info.lame.encodingFlags == 3 && info.lame.athType == 5,
              "LAME encoding flags + ATH");
        check(info.lame.bitrateKbps == 32, "LAME bitrate");
        check(info.lame.encoderDelay == 576 && info.lame.encoderPadding == 599,
              "LAME delay + padding");
        check(!info.lame.hasTrackGain && !info.lame.hasAlbumGain,
              "LAME gains absent");
        check(info.lame.preset == 500, "LAME preset");
        check(info.lame.musicLength == 0x14B83, "LAME music length");
        check(info.lame.musicCrc == 0xF6D4 && info.lame.headerCrc == 0xD0C7,
              "LAME CRCs");
    }
    {
        // taglib-8lg: only the frames flag is set, so the LAME tag starts at
        // magic + 8 + 4 instead of magic + 0x78.
        Frame f{};
        f.len = sizeof(f.data);
        std::memset(f.data, 0, f.len);
        std::memcpy(f.data + 0x24, "Xing", 4);
        f.data[0x2B] = 0x01; // flags: frames only
        f.data[0x2C] = 0x00; f.data[0x2D] = 0x00;
        f.data[0x2E] = 0x00; f.data[0x2F] = 0x01; // frames = 1
        const size_t l = 0x30;
        std::memcpy(f.data + l, "LAME3.100", 9);
        f.data[l + 0x09] = 0x04;
        f.data[l + 0x15] = 0x24;
        f.data[l + 0x16] = 0x02;
        f.data[l + 0x17] = 0x57;
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.lame.valid &&
                  std::strcmp(info.lame.encoder, "LAME3.100") == 0,
              "dynamic LAME offset from Xing flags (taglib-8lg)");
        check(info.lame.encoderDelay == 576 && info.lame.encoderPadding == 599,
              "dynamic-offset delay + padding");
        check(info.hasTotalFrames && info.totalFrames == 1,
              "dynamic-offset frame count");
    }
    {
        auto f = buildFrame("Xing", false, 0);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && !info.lame.valid,
              "Xing without LAME has no extension");
    }
    {
        // Positive peak and ReplayGain values (bit layouts per LAME/Mutagen).
        auto f = buildFullLameFrame();
        const size_t l = 0x24 + 0x78;
        // peak = 0x00800000 -> 1.0
        f.data[l + 0x0B] = 0x00; f.data[l + 0x0C] = 0x80;
        f.data[l + 0x0D] = 0x00; f.data[l + 0x0E] = 0x00;
        // track gain: type 1, origin 0, sign 0, +3.0 dB -> 0x201E
        f.data[l + 0x0F] = 0x20; f.data[l + 0x10] = 0x1E;
        // album gain: type 2, origin 0, sign 1, 5.5 dB -> 0x4237
        f.data[l + 0x11] = 0x42; f.data[l + 0x12] = 0x37;
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.lame.hasPeak && info.lame.peak == 1.0, "LAME peak 1.0");
        check(info.lame.hasTrackGain && info.lame.trackGainDb == 3.0,
              "LAME track gain +3.0 dB");
        check(info.lame.hasAlbumGain && info.lame.albumGainDb == -5.5,
              "LAME album gain -5.5 dB");
    }
    {
        // Unsupported LAME revision: mode is still detected, extension is not surfaced.
        auto f = buildFrame("Xing", true, 0x21);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && !info.lame.valid,
              "LAME revision != 0 is not surfaced");
    }
    {
        // L3.99 version strings are accepted (Mutagen-compatible).
        auto f = buildFullLameFrame();
        const size_t l = 0x24 + 0x78;
        std::memcpy(f.data + l, "L3.990000", 9);
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.lame.valid &&
                  std::strcmp(info.lame.encoder, "L3.990000") == 0,
              "L3.99 version accepted");
    }
    {
        // VBRI: bytes at +10, frames at +14 from the magic.
        Frame f{};
        f.len = sizeof(f.data);
        std::memset(f.data, 0, f.len);
        std::memcpy(f.data + 0x24, "VBRI", 4);
        f.data[0x28] = 0x00; f.data[0x29] = 0x01; // version 1
        f.data[0x2E] = 0x00; f.data[0x2F] = 0x01;
        f.data[0x30] = 0x02; f.data[0x31] = 0x03; // bytes 66051
        f.data[0x32] = 0x00; f.data[0x33] = 0x00;
        f.data[0x34] = 0x01; f.data[0x35] = 0x02; // frames 258
        auto info = parseLameInfo(f.data, f.len, 0, 0);
        check(info.valid && info.header &&
                  std::strcmp(info.header, "vbri") == 0,
              "VBRI header type");
        check(info.hasTotalBytes && info.totalBytes == 66051,
              "VBRI total bytes");
        check(info.hasTotalFrames && info.totalFrames == 258,
              "VBRI total frames");
        check(!info.lame.valid, "VBRI has no LAME extension");
    }
    {
        // modeString sanity
        check(std::strcmp(modeString(BitrateMode::CBR), "CBR") == 0, "modeString CBR");
        check(std::strcmp(modeString(BitrateMode::VBR), "VBR") == 0, "modeString VBR");
        check(std::strcmp(modeString(BitrateMode::ABR), "ABR") == 0, "modeString ABR");
        check(modeString(BitrateMode::Unknown) == nullptr, "modeString Unknown -> nullptr");
    }

    std::cout << "\n" << passed << " passed, " << failed << " failed\n";
    return failed == 0 ? 0 : 1;
}
