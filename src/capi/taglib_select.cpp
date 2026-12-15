/**
 * @fileoverview Native file-class selection delegated to TagLib.
 *
 * The content decision is TagLib's own: the probes and order of
 * TagLib::FileRef's detectByContent (each format class's isSupported() plus a
 * valid construction), run on the extension-neutral stream first so a
 * mislabeled extension never picks the writer ahead of recognizable content.
 * The filename is consulted only when content is inconclusive: tracker modules
 * (the only classes TagLib has no content detector for) then TagLib's own
 * extension list. A reparse after save keeps the established parser class
 * instead of running selection again.
 */

#include "taglib_select.h"
#include "taglib_shim_common.h"
#include "taglib_mp4_genre.h"

#include <aifffile.h>
#include <apefile.h>
#include <asffile.h>
#include <dsffile.h>
#include <dsdifffile.h>
#include <fileref.h>
#include <flacfile.h>
#include <itfile.h>
#include <matroskafile.h>
#include <modfile.h>
#include <mp4file.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <oggflacfile.h>
#include <opusfile.h>
#include <s3mfile.h>
#include <shortenfile.h>
#include <speexfile.h>
#include <tagutils.h>
#include <tbytevector.h>
#include <tiostream.h>
#include <trueaudiofile.h>
#include <vorbisfile.h>
#include <wavfile.h>
#include <wavpackfile.h>
#include <xmfile.h>

#include <cctype>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

namespace {

using taglib_wasm::SelectedFile;

void rewind(TagLib::IOStream* stream) {
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
}

std::unique_ptr<TagLib::FileRef> wrap_file(
    std::unique_ptr<TagLib::File> file) {
    if (file == nullptr) return nullptr;
    taglib_wasm::resolve_mp4_genre_precedence(file.get());
    return std::make_unique<TagLib::FileRef>(file.release());
}

/**
 * TagLib content probe: 0 = not this format (keep looking), 1 = accepted,
 * -1 = TagLib's probe matched and the parsed file is invalid (TagLib's
 * detectByContent rule: the first supported match decides; an invalid file
 * means content detection found nothing).
 */
template <typename T>
int probe_content(TagLib::IOStream* stream, tl_format format,
                  SelectedFile* out) {
    rewind(stream);
    if (!T::isSupported(stream)) return 0;
    rewind(stream);
    auto file = std::make_unique<T>(stream);
    if (!file->isValid()) return -1;
    out->format = format;
    out->ref = wrap_file(std::move(file));
    return 1;
}

/**
 * Whether the audio stream (after an optional ID3v2 tag, using TagLib's own
 * readHeader offset rule) starts with \a magic.
 */
bool header_matches(TagLib::IOStream* stream, const char* magic, size_t len) {
    TagLib::offset_t offset = 0;
    const TagLib::ByteVector header =
        TagLib::Utils::readHeader(stream, static_cast<unsigned int>(len),
                                  true, &offset);
    return header.size() >= static_cast<int>(len) &&
           std::memcmp(header.data(), magic, len) == 0;
}

/**
 * TagLib's own content detection: the format list and order of
 * TagLib::FileRef::detectByContent (lib/taglib/taglib/fileref.cpp) using each
 * class's isSupported() and a valid parse.
 *
 * FLAC's and APE's isSupported() search the first 1 KB for their magic
 * anywhere (flacfile.cpp, apefile.cpp), so a WAV INFO chunk or an MP4
 * carrying a FLAC track can trip them. Both formats are header-first
 * (libtag's FLAC parse reads the "fLaC" header at the audio offset), so those
 * two probes additionally require the magic at the header position.
 */
bool detect_content(TagLib::IOStream* stream, SelectedFile* out) {
#define TRY_CONTENT(TYPE, FORMAT)                                \
    do {                                                         \
        const int r = probe_content<TYPE>(stream, FORMAT, out);  \
        if (r != 0) return r > 0;                                \
    } while (0)
    TRY_CONTENT(TagLib::Ogg::Vorbis::File, TL_FORMAT_OGG);
    TRY_CONTENT(TagLib::Ogg::FLAC::File, TL_FORMAT_OGG_FLAC);
    if (header_matches(stream, "fLaC", 4)) {
        TRY_CONTENT(TagLib::FLAC::File, TL_FORMAT_FLAC);
    }
    TRY_CONTENT(TagLib::Ogg::Speex::File, TL_FORMAT_SPEEX);
    TRY_CONTENT(TagLib::Ogg::Opus::File, TL_FORMAT_OPUS);
    TRY_CONTENT(TagLib::MPC::File, TL_FORMAT_MPC);
    TRY_CONTENT(TagLib::WavPack::File, TL_FORMAT_WV);
    if (header_matches(stream, "MAC ", 4)) {
        TRY_CONTENT(TagLib::APE::File, TL_FORMAT_APE);
    }
    TRY_CONTENT(TagLib::TrueAudio::File, TL_FORMAT_TTA);
    TRY_CONTENT(TagLib::MP4::File, TL_FORMAT_M4A);
    TRY_CONTENT(TagLib::ASF::File, TL_FORMAT_ASF);
    TRY_CONTENT(TagLib::RIFF::AIFF::File, TL_FORMAT_AIFF);
    TRY_CONTENT(TagLib::RIFF::WAV::File, TL_FORMAT_WAV);
    TRY_CONTENT(TagLib::DSF::File, TL_FORMAT_DSF);
    TRY_CONTENT(TagLib::DSDIFF::File, TL_FORMAT_DSDIFF);
    TRY_CONTENT(TagLib::Shorten::File, TL_FORMAT_SHN);
    TRY_CONTENT(TagLib::Matroska::File, TL_FORMAT_MATROSKA);
    TRY_CONTENT(TagLib::MPEG::File, TL_FORMAT_MP3);
#undef TRY_CONTENT
    return false;
}

bool matches_at(const char* data, size_t size, size_t at, const char* sig,
                size_t sigLen) {
    return at + sigLen <= size && std::memcmp(data + at, sig, sigLen) == 0;
}

bool read_at(TagLib::IOStream* stream, TagLib::offset_t offset, size_t length,
             std::vector<char>& out) {
    stream->clear();
    stream->seek(offset, TagLib::IOStream::Beginning);
    const TagLib::ByteVector bytes = stream->readBlock(length);
    rewind(stream);
    if (bytes.isEmpty()) {
        out.clear();
        return false;
    }
    out.assign(bytes.data(), bytes.data() + bytes.size());
    return true;
}

bool is_digit(char c) { return c >= '0' && c <= '9'; }

/** Channel count from TagLib's Mod::File signature inventory. */
int mod_channels(const char* s) {
    if (matches_at(s, 4, 0, "M.K.", 4) || matches_at(s, 4, 0, "M!K!", 4) ||
        matches_at(s, 4, 0, "M&K!", 4) || matches_at(s, 4, 0, "N.T.", 4)) {
        return 4;
    }
    if (matches_at(s, 4, 0, "CD81", 4) || matches_at(s, 4, 0, "OKTA", 4)) {
        return 8;
    }
    if ((matches_at(s, 4, 0, "FLT", 3) || matches_at(s, 4, 0, "TDZ", 3)) &&
        is_digit(s[3])) {
        const int channels = s[3] - '0';
        return channels > 0 ? channels : 0;
    }
    if (s[1] == 'C' && s[2] == 'H' && s[3] == 'N' && is_digit(s[0])) {
        const int channels = s[0] - '0';
        return channels > 0 ? channels : 0;
    }
    if (s[2] == 'C' && (s[3] == 'H' || s[3] == 'N') && is_digit(s[0]) &&
        is_digit(s[1])) {
        const int channels = (s[0] - '0') * 10 + (s[1] - '0');
        return channels > 0 ? channels : 0;
    }
    return 0;
}

bool is_tracker_format(tl_format format) {
    return format == TL_FORMAT_MOD || format == TL_FORMAT_S3M ||
           format == TL_FORMAT_IT || format == TL_FORMAT_XM;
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

/** Whether a parser read real audio evidence (not just any bytes). */
bool has_audio_evidence(const TagLib::File* file) {
    const TagLib::AudioProperties* props = file->audioProperties();
    return props != nullptr &&
           (props->bitrate() > 0 || props->sampleRate() > 0 ||
            props->channels() > 0 || props->lengthInMilliseconds() > 0);
}

SelectedFile try_format_selected(TagLib::IOStream* stream,
                                 tl_format format) {
    if (format == TL_FORMAT_AUTO) return {};
    rewind(stream);
    std::unique_ptr<TagLib::File> file(create_file_for_format(format, stream));
    if (file == nullptr || !file->isValid()) return {};
    return {wrap_file(std::move(file)), format};
}

/**
 * Trackers are the only TagLib classes with no content detector. Use the
 * filename's tracker extension when one is supplied; a buffer with no hint
 * falls back to the tracker signature at its fixed offset.
 */
bool detect_tracker(TagLib::IOStream* stream, const std::string& ext,
                    SelectedFile* out) {
    const tl_format by_ext = format_for_extension(ext);
    if (is_tracker_format(by_ext)) {
        SelectedFile found = try_format_selected(stream, by_ext);
        if (found.ref == nullptr) return false;
        *out = std::move(found);
        return true;
    }
    if (!ext.empty()) return false;

    std::vector<char> head;
    if (!read_at(stream, 0, 1084, head)) return false;
    tl_format detected = TL_FORMAT_AUTO;
    if (matches_at(head.data(), head.size(), 0, "IMPM", 4)) {
        detected = TL_FORMAT_IT;
    } else if (matches_at(head.data(), head.size(), 44, "SCRM", 4)) {
        detected = TL_FORMAT_S3M;
    } else if (matches_at(head.data(), head.size(), 0, "Extended Module: ",
                          17)) {
        detected = TL_FORMAT_XM;
    } else if (head.size() >= 1084 && mod_channels(head.data() + 1080) > 0) {
        detected = TL_FORMAT_MOD;
    }
    if (detected == TL_FORMAT_AUTO) return false;
    SelectedFile found = try_format_selected(stream, detected);
    if (found.ref == nullptr) return false;
    *out = std::move(found);
    return true;
}

/** TagLib's filename admission (FileRef's detectByExtension list). */
SelectedFile try_extension(TagLib::IOStream* stream, const std::string& ext) {
    if (ext.empty()) return {};
    SelectedFile found =
        try_format_selected(stream, format_for_extension(ext));
    if (found.ref != nullptr && has_audio_evidence(found.ref->file())) {
        return found;
    }
    if (ext == "OGA") {
        SelectedFile second = try_format_selected(stream, TL_FORMAT_OGG);
        if (second.ref != nullptr &&
            has_audio_evidence(second.ref->file())) {
            return second;
        }
    }
    return {};
}

/** An ID3 tag with no detectable audio frames still opens as MPEG. */
bool detect_tag_only_mpeg(TagLib::IOStream* stream, SelectedFile* out) {
    std::vector<char> head;
    if (!read_at(stream, 0, 12, head) || head.size() < 12) return false;
    const bool id3 =
        head[0] == 'I' && head[1] == 'D' && head[2] == '3';
    const bool sync = static_cast<unsigned char>(head[0]) == 0xFF &&
                      (static_cast<unsigned char>(head[1]) & 0xE0) == 0xE0;
    if (!id3 && !sync) return false;
    SelectedFile found = try_format_selected(stream, TL_FORMAT_MP3);
    if (found.ref == nullptr) return false;
    *out = std::move(found);
    return true;
}

}  // namespace

namespace taglib_wasm {

SelectedFile select_file(TagLib::IOStream* stream,
                         const char* filename_hint) {
    if (stream == nullptr || !stream->isOpen()) return {};
    rewind(stream);

    // 1. TagLib's own content detection decides first.
    SelectedFile out;
    if (detect_content(stream, &out)) return out;

    // 2. Trackers have no TagLib content detector: extension, else signature.
    const std::string ext = extension_of(filename_hint);
    if (detect_tracker(stream, ext, &out)) return out;

    // 3. Filename admission when content is inconclusive (TagLib's extension
    //    list), requiring real audio evidence so an extension never admits
    //    junk bytes.
    if (SelectedFile found = try_extension(stream, ext); found.ref != nullptr) {
        return found;
    }

    // 4. Tag-only MPEG (an ID3 tag without a detectable audio frame).
    if (detect_tag_only_mpeg(stream, &out)) return out;
    return {};
}

std::unique_ptr<TagLib::FileRef> reselect_file(TagLib::IOStream* stream,
                                               tl_format format) {
    if (stream == nullptr || !stream->isOpen()) return nullptr;
    SelectedFile found = try_format_selected(stream, format);
    return std::move(found.ref);
}

}  // namespace taglib_wasm
