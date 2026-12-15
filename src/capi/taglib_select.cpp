/**
 * @fileoverview Shared content-first file-class selection and custom detector.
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

/** Validated fixed-offset tracker signatures (no TagLib content detector). */
tl_format detect_tracker_bytes(const char* data, size_t size) {
    if (matches_at(data, size, 0, "IMPM", 4)) return TL_FORMAT_IT;
    if (matches_at(data, size, 0, "Extended Module:", 16)) return TL_FORMAT_XM;
    if (matches_at(data, size, 44, "SCRM", 4)) return TL_FORMAT_S3M;
    if (matches_at(data, size, 1080, "M.K.", 4) ||
        matches_at(data, size, 1080, "M!K!", 4) ||
        matches_at(data, size, 1080, "FLT4", 4) ||
        matches_at(data, size, 1080, "FLT8", 4) ||
        matches_at(data, size, 1080, "4CHN", 4) ||
        matches_at(data, size, 1080, "6CHN", 4) ||
        matches_at(data, size, 1080, "8CHN", 4)) {
        return TL_FORMAT_MOD;
    }
    return TL_FORMAT_AUTO;
}

tl_format detect_tracker_stream(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, 0, 1084, head)) return TL_FORMAT_AUTO;
    return detect_tracker_bytes(head.data(), head.size());
}

bool has_id3_header(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, 0, 12, head) || head.size() < 12) return false;
    return head[0] == 'I' && head[1] == 'D' && head[2] == '3';
}

bool has_mpeg_sync_prefix(TagLib::IOStream* stream) {
    std::vector<char> head;
    if (!read_at(stream, 0, 12, head) || head.size() < 12) return false;
    return static_cast<unsigned char>(head[0]) == 0xFF &&
           (static_cast<unsigned char>(head[1]) & 0xE0) == 0xE0;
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

/**
 * TagLib content detection, in FileRef's order, with one correction: an
 * isSupported() match that fails to parse is skipped so a substring false
 * positive (e.g. "fLaC" inside an MP4 mdat) cannot hide a later valid class.
 */
std::unique_ptr<TagLib::File> detect_by_content(TagLib::IOStream* stream) {
    if (auto f = try_content_type<TagLib::Ogg::Vorbis::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::Ogg::FLAC::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::FLAC::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::Ogg::Speex::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::Ogg::Opus::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::MPC::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::WavPack::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::APE::File>(stream)) return f;
    if (auto f = try_content_type<TagLib::TrueAudio::File>(stream)) return f;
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

}  // namespace

namespace taglib_wasm {

std::unique_ptr<TagLib::FileRef> select_file(TagLib::IOStream* stream,
                                             const char* filename_hint) {
    if (stream == nullptr || !stream->isOpen()) return nullptr;

    // 1. TagLib content detection over the extension-neutral stream. The
    //    caller's streams all report an empty name(), so FileRef-style
    //    content detection runs, never extension-first.
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    if (auto byContent = detect_by_content(stream)) {
        return wrap_file(std::move(byContent));
    }

    // 2. The custom detector covers formats TagLib cannot identify by content
    //    (tracker modules), validated at their fixed offsets. It runs before
    //    any speculative prefix so "ID3" in a MOD title cannot win.
    const tl_format tracker = detect_tracker_stream(stream);
    if (tracker != TL_FORMAT_AUTO) {
        if (auto file = try_format(stream, tracker)) return wrap_file(std::move(file));
    }

    // 3. Filename only when content is inconclusive. Extension-selected
    //    parses must still yield audio evidence: an extension alone never
    //    admits junk bytes (junk.mp3), while corrupt files the parser still
    //    measures (garbage.mp3) keep their historical path acceptance.
    const std::string ext = extension_of(filename_hint);
    if (!ext.empty()) {
        const tl_format fmt = format_for_extension(ext);
        if (auto file = try_format(stream, fmt)) {
            if (has_audio_evidence(file.get())) return wrap_file(std::move(file));
        }
        if (ext == "OGA") {
            // .oga may hold FLAC-in-Ogg; FileRef tries FLAC then Vorbis.
            if (auto file = try_format(stream, TL_FORMAT_OGG)) {
                if (has_audio_evidence(file.get())) {
                    return wrap_file(std::move(file));
                }
            }
        }
    }

    // 4. Speculative prefix fallback (ID3 tag-only files, MPEG sync junk).
    //    Validated container signatures and measuring extension parses win.
    if (has_id3_header(stream) || has_mpeg_sync_prefix(stream)) {
        if (auto file = try_format(stream, TL_FORMAT_MP3)) {
            return wrap_file(std::move(file));
        }
    }
    return nullptr;
}

}  // namespace taglib_wasm

extern "C" tl_format tl_detect_format(const uint8_t* buf, size_t len) {
    if (buf == nullptr || len < 12) return TL_FORMAT_AUTO;
    const char* data = reinterpret_cast<const char*>(buf);
    const tl_format tracker = detect_tracker_bytes(data, len);
    if (tracker != TL_FORMAT_AUTO) return tracker;
    if (std::memcmp(data, "ID3", 3) == 0) return TL_FORMAT_MP3;
    if (static_cast<uint8_t>(data[0]) == 0xFF &&
        (static_cast<uint8_t>(data[1]) & 0xE0) == 0xE0) {
        return TL_FORMAT_MP3;
    }
    return TL_FORMAT_AUTO;
}
