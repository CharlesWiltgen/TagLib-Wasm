/**
 * @fileoverview Shared content-first file-class selection.
 *
 * Structural container signatures and validated TagLib parsers choose the
 * writer before permissive upstream probes are considered; weak probes
 * (APE's "MAC ", TrueAudio's header, MPC's prefix, etc.) must supply their
 * own structural header validation and can never override tracker evidence.
 *
 * Ambiguity policy at initial selection: container magic > tracker signature
 * at its fixed offset > structurally validated weak probe > filename hint >
 * speculative ID3/MPEG prefix. Conflicting candidates are resolved by that
 * evidence hierarchy, never by nonzero AudioProperties derived from the same
 * ambiguous bytes. A reparse after save keeps the established parser instead
 * of running selection again.
 */

#include "taglib_select.h"
#include "taglib_shim_common.h"
#include "taglib_mp4_genre.h"

#include <asffile.h>
#include <apefile.h>
#include <aifffile.h>
#include <audioproperties.h>
#include <dsffile.h>
#include <dsdifffile.h>
#include <fileref.h>
#include <flacfile.h>
#include <matroskafile.h>
#include <mp4file.h>
#include <mpegfile.h>
#include <mpcfile.h>
#include <oggflacfile.h>
#include <opusfile.h>
#include <shortenfile.h>
#include <speexfile.h>
#include <tfile.h>
#include <tiostream.h>
#include <trueaudiofile.h>
#include <vorbisfile.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

namespace {

bool matches_at(const char* data, size_t size, size_t at, const char* sig,
                size_t sigLen) {
    return at + sigLen <= size && std::memcmp(data + at, sig, sigLen) == 0;
}

bool read_at(TagLib::IOStream* stream, TagLib::offset_t offset, size_t length,
             std::vector<char>& out) {
    stream->clear();
    stream->seek(offset, TagLib::IOStream::Beginning);
    const TagLib::ByteVector bytes = stream->readBlock(length);
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    if (bytes.isEmpty()) {
        out.clear();
        return false;
    }
    out.assign(bytes.data(), bytes.data() + bytes.size());
    return true;
}

/** Offset of the audio stream after a valid ID3v2 header, or 0. */
TagLib::offset_t audio_start_offset(TagLib::IOStream* stream) {
    std::vector<char> header;
    if (!read_at(stream, 0, 10, header) || header.size() < 10) return 0;
    if (header[0] != 'I' || header[1] != 'D' || header[2] != '3') return 0;
    for (int i = 6; i < 10; ++i) {
        if (static_cast<unsigned char>(header[i]) & 0x80) return 0;
    }
    const TagLib::offset_t tagSize =
        (static_cast<TagLib::offset_t>(
             static_cast<unsigned char>(header[6])) << 21) |
        (static_cast<TagLib::offset_t>(
             static_cast<unsigned char>(header[7])) << 14) |
        (static_cast<TagLib::offset_t>(
             static_cast<unsigned char>(header[8])) << 7) |
        static_cast<TagLib::offset_t>(static_cast<unsigned char>(header[9]));
    const TagLib::offset_t footer =
        (static_cast<unsigned char>(header[5]) & 0x10) ? 10 : 0;
    return 10 + tagSize + footer;
}

bool matches_at_offset(TagLib::IOStream* stream, TagLib::offset_t offset,
                       const char* magic, size_t length) {
    std::vector<char> bytes;
    if (!read_at(stream, offset, length, bytes) || bytes.size() < length) {
        return false;
    }
    return std::memcmp(bytes.data(), magic, length) == 0;
}

bool is_digit(char c) { return c >= '0' && c <= '9'; }

/** Full upstream Mod::File signature inventory (modfile.cpp:123-151). */
bool is_mod_signature(const char* s) {
    if (matches_at(s, 4, 0, "M.K.", 4) ||
        matches_at(s, 4, 0, "M!K!", 4) ||
        matches_at(s, 4, 0, "M&K!", 4) ||
        matches_at(s, 4, 0, "N.T.", 4) ||
        matches_at(s, 4, 0, "CD81", 4) ||
        matches_at(s, 4, 0, "OKTA", 4)) {
        return true;
    }
    if ((matches_at(s, 4, 0, "FLT", 3) || matches_at(s, 4, 0, "TDZ", 3)) &&
        is_digit(s[3])) {
        return true;
    }
    if (s[1] == 'C' && s[2] == 'H' && s[3] == 'N' && is_digit(s[0])) {
        return true;
    }
    if (s[2] == 'C' && (s[3] == 'H' || s[3] == 'N') && is_digit(s[0]) &&
        is_digit(s[1])) {
        return true;
    }
    return false;
}

/** Tracker formats whose fixed-offset signature matches, in try order. */
std::vector<tl_format> tracker_candidates(const char* data, size_t size) {
    std::vector<tl_format> formats;
    if (matches_at(data, size, 0, "IMPM", 4)) formats.push_back(TL_FORMAT_IT);
    if (matches_at(data, size, 0, "Extended Module: ", 17)) {
        formats.push_back(TL_FORMAT_XM);
    }
    if (matches_at(data, size, 44, "SCRM", 4)) {
        formats.push_back(TL_FORMAT_S3M);
    }
    if (size >= 1084 && is_mod_signature(data + 1080)) {
        formats.push_back(TL_FORMAT_MOD);
    }
    return formats;
}

std::unique_ptr<TagLib::FileRef> wrap_file(
    std::unique_ptr<TagLib::File> file) {
    if (file == nullptr) return nullptr;
    taglib_wasm::resolve_mp4_genre_precedence(file.get());
    return std::make_unique<TagLib::FileRef>(file.release());
}

template <typename T>
taglib_wasm::SelectedFile try_selected(TagLib::IOStream* stream,
                                       tl_format format) {
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    if (!T::isSupported(stream)) return {};
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    auto file = std::make_unique<T>(stream);
    if (!file->isValid()) return {};
    return {wrap_file(std::unique_ptr<TagLib::File>(file.release())), format};
}

/** Whether a parser read real audio evidence (not just any bytes). */
bool has_audio_evidence(const TagLib::File* file) {
    const TagLib::AudioProperties* props = file->audioProperties();
    return props != nullptr &&
           (props->bitrate() > 0 || props->sampleRate() > 0 ||
            props->channels() > 0 || props->lengthInMilliseconds() > 0);
}

std::string extension_of(const char* filename_hint) {
    if (filename_hint == nullptr) return {};
    const std::string path(filename_hint);
    const size_t slash = path.find_last_of("/\\");
    const size_t dot = path.find_last_of('.');
    if (dot == std::string::npos ||
        (slash != std::string::npos && dot < slash)) {
        return {};
    }
    std::string ext = path.substr(dot + 1);
    for (char& c : ext) {
        c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
    }
    return ext;
}

tl_format format_for_extension(const std::string& ext) {
    if (ext == "MP3" || ext == "MP2" || ext == "AAC") return TL_FORMAT_MP3;
    if (ext == "OGG") return TL_FORMAT_OGG;
    if (ext == "OGA") return TL_FORMAT_OGG_FLAC;
    if (ext == "FLAC") return TL_FORMAT_FLAC;
    if (ext == "SPX") return TL_FORMAT_SPEEX;
    if (ext == "OPUS") return TL_FORMAT_OPUS;
    if (ext == "MPC") return TL_FORMAT_MPC;
    if (ext == "WV") return TL_FORMAT_WV;
    if (ext == "APE") return TL_FORMAT_APE;
    if (ext == "TTA") return TL_FORMAT_TTA;
    if (ext == "M4A" || ext == "M4R" || ext == "M4B" || ext == "M4P" ||
        ext == "MP4" || ext == "3G2" || ext == "M4V") {
        return TL_FORMAT_M4A;
    }
    if (ext == "WMA" || ext == "ASF") return TL_FORMAT_ASF;
    if (ext == "AIF" || ext == "AIFF" || ext == "AFC" || ext == "AIFC") {
        return TL_FORMAT_AIFF;
    }
    if (ext == "WAV") return TL_FORMAT_WAV;
    if (ext == "MOD" || ext == "MODULE" || ext == "NST" || ext == "WOW") {
        return TL_FORMAT_MOD;
    }
    if (ext == "S3M") return TL_FORMAT_S3M;
    if (ext == "IT") return TL_FORMAT_IT;
    if (ext == "XM") return TL_FORMAT_XM;
    if (ext == "DSF") return TL_FORMAT_DSF;
    if (ext == "DFF" || ext == "DSDIFF") return TL_FORMAT_DSDIFF;
    if (ext == "SHN") return TL_FORMAT_SHN;
    if (ext == "MKA" || ext == "MKV" || ext == "WEBM") return TL_FORMAT_MATROSKA;
    return TL_FORMAT_AUTO;
}

taglib_wasm::SelectedFile try_format_selected(TagLib::IOStream* stream,
                                              tl_format format) {
    if (format == TL_FORMAT_AUTO) return {};
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    std::unique_ptr<TagLib::File> file(create_file_for_format(format, stream));
    if (file == nullptr || !file->isValid()) return {};
    return {wrap_file(std::move(file)), format};
}

/** Structural container identification, each gated by its own magic. */
taglib_wasm::SelectedFile detect_structural(TagLib::IOStream* stream) {
    if (matches_at_offset(stream, 0, "OggS", 4)) {
        if (auto found = try_selected<TagLib::Ogg::Vorbis::File>(
                stream, TL_FORMAT_OGG);
            found.ref)
            return found;
        if (auto found = try_selected<TagLib::Ogg::FLAC::File>(
                stream, TL_FORMAT_OGG_FLAC);
            found.ref)
            return found;
        if (auto found = try_selected<TagLib::Ogg::Speex::File>(
                stream, TL_FORMAT_SPEEX);
            found.ref)
            return found;
        if (auto found = try_selected<TagLib::Ogg::Opus::File>(
                stream, TL_FORMAT_OPUS);
            found.ref)
            return found;
    }
    if (matches_at_offset(stream, audio_start_offset(stream), "fLaC", 4)) {
        if (auto found =
                try_selected<TagLib::FLAC::File>(stream, TL_FORMAT_FLAC);
            found.ref)
            return found;
    }
    if (auto found = try_selected<TagLib::MP4::File>(stream, TL_FORMAT_M4A);
        found.ref)
        return found;
    if (auto found = try_selected<TagLib::ASF::File>(stream, TL_FORMAT_ASF);
        found.ref)
        return found;
    if (auto found =
            try_selected<TagLib::RIFF::AIFF::File>(stream, TL_FORMAT_AIFF);
        found.ref)
        return found;
    if (auto found =
            try_selected<TagLib::RIFF::WAV::File>(stream, TL_FORMAT_WAV);
        found.ref)
        return found;
    if (auto found = try_selected<TagLib::DSF::File>(stream, TL_FORMAT_DSF);
        found.ref)
        return found;
    if (auto found =
            try_selected<TagLib::DSDIFF::File>(stream, TL_FORMAT_DSDIFF);
        found.ref)
        return found;
    if (auto found =
            try_selected<TagLib::Shorten::File>(stream, TL_FORMAT_SHN);
        found.ref)
        return found;
    if (auto found =
            try_selected<TagLib::Matroska::File>(stream, TL_FORMAT_MATROSKA);
        found.ref)
        return found;
    if (auto found = try_selected<TagLib::MPEG::File>(stream, TL_FORMAT_MP3);
        found.ref)
        return found;
    return {};
}

taglib_wasm::SelectedFile try_trackers(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, 0, 1084, head) || head.empty()) return {};
    for (const tl_format format : tracker_candidates(head.data(), head.size())) {
        if (auto found = try_format_selected(stream, format); found.ref) {
            return found;
        }
    }
    return {};
}

taglib_wasm::SelectedFile try_weak_mpc(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, audio_start_offset(stream), 12, head) ||
        head.size() < 4) {
        return {};
    }
    const bool sv8 = matches_at(head.data(), head.size(), 0, "MPCK", 4);
    bool sv7 = false;
    if (matches_at(head.data(), head.size(), 0, "MP+", 3) &&
        (static_cast<unsigned char>(head[3]) & 15) >= 7 &&
        head.size() >= 8) {
        // SV7 carries a big-endian frame count at offset 4; a zero count is
        // not a stream, only bytes that merely start with "MP+7".
        const uint32_t frames =
            (static_cast<uint32_t>(static_cast<unsigned char>(head[4]))
             << 24) |
            (static_cast<uint32_t>(static_cast<unsigned char>(head[5]))
             << 16) |
            (static_cast<uint32_t>(static_cast<unsigned char>(head[6]))
             << 8) |
            static_cast<uint32_t>(static_cast<unsigned char>(head[7]));
        sv7 = frames > 0;
    }
    if (!sv8 && !sv7) return {};
    return try_selected<TagLib::MPC::File>(stream, TL_FORMAT_MPC);
}

taglib_wasm::SelectedFile try_weak_wavpack(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, 0, 10, head) || head.size() < 4) return {};
    if (!matches_at(head.data(), head.size(), 0, "wvpk", 4)) return {};
    if (head.size() >= 10) {
        const unsigned version = static_cast<unsigned char>(head[8]) |
                                 (static_cast<unsigned char>(head[9]) << 8);
        if (version != 0 && (version < 0x402 || version > 0x410)) {
            return {};
        }
    }
    return try_selected<TagLib::WavPack::File>(stream, TL_FORMAT_WV);
}

taglib_wasm::SelectedFile try_weak_ape(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, audio_start_offset(stream), 8, head) ||
        head.size() < 4) {
        return {};
    }
    if (!matches_at(head.data(), head.size(), 0, "MAC ", 4)) return {};
    return try_selected<TagLib::APE::File>(stream, TL_FORMAT_APE);
}

uint32_t tta_header_crc(const char* header) {
    uint32_t crc = 0xffffffffu;
    for (int i = 0; i < 18; ++i) {
        crc ^= static_cast<unsigned char>(header[i]);
        for (int bit = 0; bit < 8; ++bit) {
            crc = (crc >> 1) ^ ((crc & 1u) ? 0xedb88320u : 0u);
        }
    }
    return ~crc;
}

taglib_wasm::SelectedFile try_weak_trueaudio(TagLib::IOStream* stream) {
    const TagLib::offset_t start = audio_start_offset(stream);
    std::vector<char> magic;
    if (!read_at(stream, start, 4, magic) || magic.size() < 4) return {};
    if (!matches_at(magic.data(), magic.size(), 0, "TTA", 3)) return {};
    if (magic[3] != '1' && magic[3] != '2') return {};
    if (magic[3] == '1') {
        std::vector<char> head;
        if (!read_at(stream, start, 22, head) || head.size() < 4) return {};
        if (head.size() >= 18) {
            const unsigned channels =
                static_cast<unsigned char>(head[6]) |
                (static_cast<unsigned char>(head[7]) << 8);
            const unsigned bits = static_cast<unsigned char>(head[8]) |
                                  (static_cast<unsigned char>(head[9]) << 8);
            const unsigned rate =
                static_cast<unsigned char>(head[10]) |
                (static_cast<unsigned char>(head[11]) << 8) |
                (static_cast<unsigned char>(head[12]) << 16) |
                (static_cast<unsigned char>(head[13]) << 24);
            const unsigned frames =
                static_cast<unsigned char>(head[14]) |
                (static_cast<unsigned char>(head[15]) << 8) |
                (static_cast<unsigned char>(head[16]) << 16) |
                (static_cast<unsigned char>(head[17]) << 24);
            if (channels == 0 || bits == 0 || rate == 0 || frames == 0) {
                return {};
            }
        }
        if (head.size() >= 22) {
            const uint32_t stored =
                static_cast<unsigned char>(head[18]) |
                (static_cast<uint32_t>(
                     static_cast<unsigned char>(head[19]))
                 << 8) |
                (static_cast<uint32_t>(
                     static_cast<unsigned char>(head[20]))
                 << 16) |
                (static_cast<uint32_t>(
                     static_cast<unsigned char>(head[21]))
                 << 24);
            if (tta_header_crc(head.data()) != stored) return {};
        }
    }
    return try_selected<TagLib::TrueAudio::File>(stream, TL_FORMAT_TTA);
}

taglib_wasm::SelectedFile try_weak_probes(TagLib::IOStream* stream) {
    if (auto found = try_weak_mpc(stream); found.ref) return found;
    if (auto found = try_weak_wavpack(stream); found.ref) return found;
    if (auto found = try_weak_ape(stream); found.ref) return found;
    if (auto found = try_weak_trueaudio(stream); found.ref) return found;
    return {};
}

}  // namespace

namespace taglib_wasm {

SelectedFile select_file(TagLib::IOStream* stream,
                         const char* filename_hint) {
    if (stream == nullptr || !stream->isOpen()) return {};

    // 1. Structural container detection over the extension-neutral stream.
    //    Upstream's permissive substring probes are gated by our own canonical
    //    magic checks inside detect_structural.
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    if (auto found = detect_structural(stream); found.ref) return found;

    // 2. Fixed-offset tracker signatures are structural evidence and win over
    //    weak prefix probes, whose parsed properties are derived from the same
    //    ambiguous bytes (a MOD title can look like an MPC/TTA header).
    if (auto found = try_trackers(stream); found.ref) return found;
    if (auto found = try_weak_probes(stream); found.ref) return found;

    // 3. Filename only when content is inconclusive. Extension-selected
    //    parses must still yield audio evidence: an extension alone never
    //    admits junk bytes (junk.mp3).
    const std::string ext = extension_of(filename_hint);
    if (!ext.empty()) {
        const tl_format fmt = format_for_extension(ext);
        if (auto found = try_format_selected(stream, fmt); found.ref) {
            if (has_audio_evidence(found.ref->file())) return found;
        }
        if (ext == "OGA") {
            if (auto found =
                    try_format_selected(stream, TL_FORMAT_OGG);
                found.ref && has_audio_evidence(found.ref->file())) {
                return found;
            }
        }
    }

    // 4. Speculative prefix fallback (ID3 tag-only files, MPEG sync junk).
    {
        std::vector<char> head;
        if (read_at(stream, 0, 12, head) && head.size() >= 12) {
            const bool id3 = head.size() >= 3 && head[0] == 'I' &&
                             head[1] == 'D' && head[2] == '3';
            const bool sync = static_cast<unsigned char>(head[0]) == 0xFF &&
                              (static_cast<unsigned char>(head[1]) & 0xE0) == 0xE0;
            if (id3 || sync) {
                if (auto found = try_format_selected(stream, TL_FORMAT_MP3);
                    found.ref)
                    return found;
            }
        }
    }
    return {};
}

std::unique_ptr<TagLib::FileRef> reselect_file(TagLib::IOStream* stream,
                                               tl_format format) {
    if (stream == nullptr || !stream->isOpen()) return nullptr;
    return std::move(try_format_selected(stream, format).ref);
}

}  // namespace taglib_wasm
