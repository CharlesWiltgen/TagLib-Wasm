/**
 * @fileoverview Shared content-first file-class selection.
 *
 * Structural container signatures and validated TagLib parsers choose the
 * writer before permissive upstream probes are considered; weak probes
 * (APE's anywhere "MAC ", TrueAudio's 3-byte prefix, etc.) must supply their
 * own structural header validation and cannot override tracker evidence.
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

template <typename T>
std::unique_ptr<TagLib::File> try_content_type(TagLib::IOStream* stream) {
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    if (!T::isSupported(stream)) return nullptr;
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    auto file = std::make_unique<T>(stream);
    if (!file->isValid()) return nullptr;
    return std::unique_ptr<TagLib::File>(file.release());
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

std::unique_ptr<TagLib::File> try_format(TagLib::IOStream* stream,
                                         tl_format format) {
    if (format == TL_FORMAT_AUTO) return nullptr;
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    std::unique_ptr<TagLib::File> file(create_file_for_format(format, stream));
    if (file == nullptr || !file->isValid()) return nullptr;
    return file;
}

std::unique_ptr<TagLib::FileRef> wrap_file(
    std::unique_ptr<TagLib::File> file) {
    if (file == nullptr) return nullptr;
    taglib_wasm::resolve_mp4_genre_precedence(file.get());
    return std::make_unique<TagLib::FileRef>(file.release());
}

/** Structural container identification, each gated by its own magic. */
std::unique_ptr<TagLib::File> detect_structural(TagLib::IOStream* stream) {
    if (matches_at_offset(stream, 0, "OggS", 4)) {
        if (auto f = try_content_type<TagLib::Ogg::Vorbis::File>(stream)) return f;
        if (auto f = try_content_type<TagLib::Ogg::FLAC::File>(stream)) return f;
        if (auto f = try_content_type<TagLib::Ogg::Speex::File>(stream)) return f;
        if (auto f = try_content_type<TagLib::Ogg::Opus::File>(stream)) return f;
    }
    if (matches_at_offset(stream, audio_start_offset(stream), "fLaC", 4)) {
        if (auto f = try_content_type<TagLib::FLAC::File>(stream)) return f;
    }
    if (auto f = try_content_type<TagLib::MP4::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::ASF::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::RIFF::AIFF::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::RIFF::WAV::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::DSF::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::DSDIFF::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::Shorten::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::Matroska::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::MPEG::File>(stream)) return f;
    return nullptr;
}

std::unique_ptr<TagLib::File> try_trackers(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, 0, 1084, head) || head.empty()) return nullptr;
    for (const tl_format format : tracker_candidates(head.data(), head.size())) {
        if (auto file = try_format(stream, format)) return file;
    }
    return nullptr;
}

std::unique_ptr<TagLib::File> try_weak_mpc(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, audio_start_offset(stream), 6, head) ||
        head.size() < 4) {
        return nullptr;
    }
    const bool sv8 = matches_at(head.data(), head.size(), 0, "MPCK", 4);
    const bool sv7 = matches_at(head.data(), head.size(), 0, "MP+", 3) &&
                     (static_cast<unsigned char>(head[3]) & 15) >= 7;
    if (!sv8 && !sv7) return nullptr;
    return try_content_type<TagLib::MPC::File>(stream);
}

std::unique_ptr<TagLib::File> try_weak_wavpack(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, 0, 10, head) || head.size() < 4) return nullptr;
    if (!matches_at(head.data(), head.size(), 0, "wvpk", 4)) return nullptr;
    if (head.size() >= 10) {
        const unsigned version = static_cast<unsigned char>(head[8]) |
                                 (static_cast<unsigned char>(head[9]) << 8);
        if (version != 0 && (version < 0x402 || version > 0x410)) {
            return nullptr;
        }
    }
    return try_content_type<TagLib::WavPack::File>(stream);
}

std::unique_ptr<TagLib::File> try_weak_ape(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, audio_start_offset(stream), 8, head) ||
        head.size() < 4) {
        return nullptr;
    }
    if (!matches_at(head.data(), head.size(), 0, "MAC ", 4)) return nullptr;
    return try_content_type<TagLib::APE::File>(stream);
}

std::unique_ptr<TagLib::File> try_weak_trueaudio(TagLib::IOStream* stream) {
    std::vector<char> magic;
    if (!read_at(stream, audio_start_offset(stream), 4, magic) ||
        magic.size() < 4) {
        return nullptr;
    }
    if (!matches_at(magic.data(), magic.size(), 0, "TTA", 3)) return nullptr;
    if (magic[3] != '1' && magic[3] != '2') return nullptr;
    if (magic[3] == '1') {
        std::vector<char> head;
        if (!read_at(stream, audio_start_offset(stream), 18, head) ||
            head.size() < 4) {
            return nullptr;
        }
        if (head.size() >= 18) {
            const unsigned channels = static_cast<unsigned char>(head[6]) |
                                      (static_cast<unsigned char>(head[7]) << 8);
            const unsigned bits = static_cast<unsigned char>(head[8]) |
                                  (static_cast<unsigned char>(head[9]) << 8);
            const unsigned rate = static_cast<unsigned char>(head[10]) |
                                  (static_cast<unsigned char>(head[11]) << 8) |
                                  (static_cast<unsigned char>(head[12]) << 16) |
                                  (static_cast<unsigned char>(head[13]) << 24);
            const unsigned frames = static_cast<unsigned char>(head[14]) |
                                    (static_cast<unsigned char>(head[15]) << 8) |
                                    (static_cast<unsigned char>(head[16]) << 16) |
                                    (static_cast<unsigned char>(head[17]) << 24);
            if (channels == 0 || bits == 0 || rate == 0 || frames == 0) {
                return nullptr;
            }
        }
    }
    return try_content_type<TagLib::TrueAudio::File>(stream);
}

std::unique_ptr<TagLib::File> try_weak_probes(TagLib::IOStream* stream) {
    if (auto f = try_weak_mpc(stream)) return f;
    if (auto f = try_weak_wavpack(stream)) return f;
    if (auto f = try_weak_ape(stream)) return f;
    if (auto f = try_weak_trueaudio(stream)) return f;
    return nullptr;
}

}  // namespace

namespace taglib_wasm {

std::unique_ptr<TagLib::FileRef> select_file(TagLib::IOStream* stream,
                                             const char* filename_hint) {
    if (stream == nullptr || !stream->isOpen()) return nullptr;

    // 1. Structural container detection over the extension-neutral stream.
    //    Upstream's permissive substring probes are gated by our own canonical
    //    magic checks inside detect_structural.
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    if (auto byContent = detect_structural(stream)) {
        return wrap_file(std::move(byContent));
    }

    // 2. Tracker signatures (fixed offsets) and structural weak probes are
    //    weighed together: a weak parse may win over a coincidental tracker
    //    signature only when it carries real audio evidence.
    auto tracker = try_trackers(stream);
    auto weak = try_weak_probes(stream);
    if (weak != nullptr &&
        (tracker == nullptr || has_audio_evidence(weak.get()))) {
        return wrap_file(std::move(weak));
    }
    if (tracker != nullptr) return wrap_file(std::move(tracker));

    // 3. Filename only when content is inconclusive. Extension-selected
    //    parses must still yield audio evidence: an extension alone never
    //    admits junk bytes (junk.mp3).
    const std::string ext = extension_of(filename_hint);
    if (!ext.empty()) {
        const tl_format fmt = format_for_extension(ext);
        if (auto file = try_format(stream, fmt)) {
            if (has_audio_evidence(file.get())) return wrap_file(std::move(file));
        }
        if (ext == "OGA") {
            if (auto file = try_format(stream, TL_FORMAT_OGG)) {
                if (has_audio_evidence(file.get())) {
                    return wrap_file(std::move(file));
                }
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
                if (auto file = try_format(stream, TL_FORMAT_MP3)) {
                    return wrap_file(std::move(file));
                }
            }
        }
    }
    return nullptr;
}

}  // namespace taglib_wasm
