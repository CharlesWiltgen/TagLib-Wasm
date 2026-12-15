/**
 * @fileoverview Shared content-first file-class selection.
 *
 * Every candidate must establish its own structural evidence: container magic
 * backed by a valid chunk/box/stream structure, a tracker signature at its
 * fixed offset with a valid tracker layout, or a weak probe with a validated
 * header. Signatures inside a recognized ID3v2 metadata region are never
 * container evidence. Conflicting validated candidates are refused rather
 * than resolved by detector precedence. A reparse after save keeps the
 * established parser instead of running selection again.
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
#include <mpegheader.h>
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

TagLib::offset_t stream_length(TagLib::IOStream* stream) {
    stream->clear();
    return stream->length();
}

unsigned u8(const char* p) { return static_cast<unsigned char>(*p); }

uint16_t read_u16le(const char* p) {
    return static_cast<uint16_t>(u8(p) | (u8(p + 1) << 8));
}

uint32_t read_u32le(const char* p) {
    return static_cast<uint32_t>(u8(p)) |
           (static_cast<uint32_t>(u8(p + 1)) << 8) |
           (static_cast<uint32_t>(u8(p + 2)) << 16) |
           (static_cast<uint32_t>(u8(p + 3)) << 24);
}

uint32_t read_u32be(const char* p) {
    return (static_cast<uint32_t>(u8(p)) << 24) |
           (static_cast<uint32_t>(u8(p + 1)) << 16) |
           (static_cast<uint32_t>(u8(p + 2)) << 8) |
           static_cast<uint32_t>(u8(p + 3));
}

/** Offset of the audio stream after a valid ID3v2 header, or 0. */
TagLib::offset_t audio_start_offset(TagLib::IOStream* stream) {
    std::vector<char> header;
    if (!read_at(stream, 0, 10, header) || header.size() < 10) return 0;
    if (header[0] != 'I' || header[1] != 'D' || header[2] != '3') return 0;
    const unsigned major = u8(&header[3]);
    const unsigned revision = u8(&header[4]);
    if (major < 2 || major > 4 || revision == 0xFF) return 0;
    for (int i = 6; i < 10; ++i) {
        if (u8(&header[i]) & 0x80) return 0;
    }
    const TagLib::offset_t tagSize =
        (static_cast<TagLib::offset_t>(u8(&header[6])) << 21) |
        (static_cast<TagLib::offset_t>(u8(&header[7])) << 14) |
        (static_cast<TagLib::offset_t>(u8(&header[8])) << 7) |
        static_cast<TagLib::offset_t>(u8(&header[9]));
    const TagLib::offset_t footer =
        (major == 4 && (u8(&header[5]) & 0x10)) ? 10 : 0;
    const TagLib::offset_t offset = 10 + tagSize + footer;
    const TagLib::offset_t length = stream_length(stream);
    if (length > 0 && offset > length) return 0;
    return offset;
}

bool inside_metadata(TagLib::offset_t offset, TagLib::offset_t id3End) {
    return id3End > 0 && offset < id3End;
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

/** Channel count from the full upstream Mod::File signature inventory. */
int mod_channels(const char* s) {
    if (matches_at(s, 4, 0, "M.K.", 4) ||
        matches_at(s, 4, 0, "M!K!", 4) ||
        matches_at(s, 4, 0, "M&K!", 4) ||
        matches_at(s, 4, 0, "N.T.", 4)) {
        return 4;
    }
    if (matches_at(s, 4, 0, "CD81", 4) ||
        matches_at(s, 4, 0, "OKTA", 4)) {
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

class MpegHeaderFile : public TagLib::File {
public:
    explicit MpegHeaderFile(TagLib::IOStream* stream)
        : TagLib::File(stream) {}
    TagLib::Tag* tag() const override { return nullptr; }
    TagLib::AudioProperties* audioProperties() const override { return nullptr; }
    bool save() override { return false; }
};

/**
 * Walk a consecutive MPEG frame chain from \a start: every frame header must be
 * valid and agree on version, layer and sample rate, and the next frame must sit
 * exactly at the previous frame's end. Stops after \a maxFrames frames,
 * reporting the chain extent so callers can tell a stream that spans the file
 * from a short accidental patch of frame-like bytes.
 */
bool mpeg_frame_chain(TagLib::IOStream* stream, TagLib::offset_t start,
                      int maxFrames, int& frames, TagLib::offset_t& end) {
    frames = 0;
    end = start;
    if (start < 0) return false;
    const TagLib::offset_t length = stream_length(stream);
    if (length <= start) return false;
    MpegHeaderFile file(stream);
    const TagLib::MPEG::Header first(&file, start, false);
    if (!first.isValid() || first.frameLength() <= 0) {
        stream->clear();
        stream->seek(0, TagLib::IOStream::Beginning);
        return false;
    }
    const int version = first.version();
    const int layer = first.layer();
    const int sampleRate = first.sampleRate();
    TagLib::offset_t at = start;
    while (frames < maxFrames) {
        const TagLib::MPEG::Header header(&file, at, false);
        if (!header.isValid() || header.frameLength() <= 0) break;
        if (header.version() != version || header.layer() != layer ||
            header.sampleRate() != sampleRate) {
            break;
        }
        frames++;
        at += static_cast<TagLib::offset_t>(header.frameLength());
        end = at;
        if (at >= length) break;
    }
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    return frames > 0;
}

/** How a verified MPEG stream frames its evidence for candidate ranking. */
enum class MpegEvidence { None, Incidental, Padded, Anchored };

/**
 * Classify MPEG frame evidence. An anchored chain at the audio start is
 * structural. A consecutive stream after a small leading padding window is
 * structural too, but only when the chain spans the file (or reaches the
 * frame-chain cap): a short embedded patch inside another container does not
 * qualify. Anything else remains incidental/speculative.
 */
MpegEvidence mpeg_stream_evidence(TagLib::IOStream* stream,
                                  TagLib::offset_t start) {
    if (start < 0) return MpegEvidence::None;
    int frames = 0;
    TagLib::offset_t end = start;
    if (mpeg_frame_chain(stream, start, 2, frames, end) && frames >= 2) {
        return MpegEvidence::Anchored;
    }
    const TagLib::offset_t length = stream_length(stream);
    if (length <= start) return MpegEvidence::None;
    constexpr TagLib::offset_t kMaxPadding = 64;
    const TagLib::offset_t prefixSize =
        std::min<TagLib::offset_t>(kMaxPadding + 4, length - start);
    std::vector<char> prefix;
    if (!read_at(stream, start, static_cast<size_t>(prefixSize), prefix)) {
        return MpegEvidence::None;
    }
    for (TagLib::offset_t pad = 1; pad <= kMaxPadding; ++pad) {
        if (pad + 4 > static_cast<TagLib::offset_t>(prefix.size())) break;
        if (u8(&prefix[static_cast<size_t>(pad)]) != 0xff) continue;
        if ((u8(&prefix[static_cast<size_t>(pad) + 1]) & 0xe0) != 0xe0) {
            continue;
        }
        int chainFrames = 0;
        TagLib::offset_t chainEnd = 0;
        if (!mpeg_frame_chain(stream, start + pad, 512, chainFrames,
                              chainEnd)) {
            continue;
        }
        if (chainFrames < 2) continue;
        if (chainFrames >= 512 || chainEnd >= length - 128) {
            return MpegEvidence::Padded;
        }
    }
    return MpegEvidence::None;
}

bool is_printable_fourcc(const char* p) {
    for (int i = 0; i < 4; ++i) {
        const unsigned c = u8(p + i);
        if (c < 32 || c > 126) return false;
    }
    return true;
}

/** RIFF/RF64/BW64 WAVE with at least one structurally valid positive chunk. */
bool wav_structure_valid(TagLib::IOStream* stream) {
    std::vector<char> header;
    if (!read_at(stream, 0, 12, header) || header.size() < 12) return false;
    const bool longForm = std::memcmp(header.data(), "RF64", 4) == 0 ||
                          std::memcmp(header.data(), "BW64", 4) == 0;
    if (!longForm && std::memcmp(header.data(), "RIFF", 4) != 0) return false;
    if (std::memcmp(header.data() + 8, "WAVE", 4) != 0) return false;
    const TagLib::offset_t length = stream_length(stream);
    if (length < 20) return true;
    TagLib::offset_t offset = 12;
    bool hasContent = false;
    while (offset >= 0 && length - offset >= 8) {
        std::vector<char> chunk;
        if (!read_at(stream, offset, 8, chunk) || chunk.size() < 8) break;
        if (!is_printable_fourcc(chunk.data())) break;
        const uint32_t declared = read_u32le(chunk.data() + 4);
        if (declared == 0xffffffffu) {
            // Long-form WAVE data sentinel; ds64 supplied the earlier chunk
            // evidence, so there is nothing more to verify here.
            break;
        }
        const TagLib::offset_t available = length - offset - 8;
        if (static_cast<TagLib::offset_t>(declared) > available) break;
        if (declared > 0) hasContent = true;
        offset += 8 + static_cast<TagLib::offset_t>(declared) +
                  (declared & 1u);
    }
    return hasContent;
}

/** FORM AIFF/AIFC with at least one recognized audio chunk inside bounds. */
bool aiff_structure_valid(TagLib::IOStream* stream) {
    std::vector<char> header;
    if (!read_at(stream, 0, 12, header) || header.size() < 12) return false;
    if (std::memcmp(header.data(), "FORM", 4) != 0) return false;
    if (std::memcmp(header.data() + 8, "AIFF", 4) != 0 &&
        std::memcmp(header.data() + 8, "AIFC", 4) != 0) {
        return false;
    }
    static const char* const kKnownChunks[] = {
        "COMM", "SSND", "FVER", "MARK", "INST", "AUTH", "NAME",
        "(c) ", "ANNO", "COMT", "ID3 ", "id3 ", "TEST",
    };
    const TagLib::offset_t length = stream_length(stream);
    TagLib::offset_t offset = 12;
    bool hasKnownChunk = false;
    while (offset >= 0 && length - offset >= 8) {
        std::vector<char> chunk;
        if (!read_at(stream, offset, 8, chunk) || chunk.size() < 8) break;
        if (!is_printable_fourcc(chunk.data())) break;
        const uint32_t declared = read_u32be(chunk.data() + 4);
        const TagLib::offset_t available = length - offset - 8;
        if (static_cast<TagLib::offset_t>(declared) > available) break;
        for (const char* known : kKnownChunks) {
            if (std::memcmp(chunk.data(), known, 4) == 0) {
                hasKnownChunk = true;
                break;
            }
        }
        offset += 8 + static_cast<TagLib::offset_t>(declared) +
                  (declared & 1u);
    }
    return hasKnownChunk;
}

enum class CandidateStrength {
    Structural,
    Compatibility,
    Speculative,
};

struct Candidate {
    tl_format format;
    std::unique_ptr<TagLib::FileRef> ref;
    CandidateStrength strength = CandidateStrength::Structural;
};

void push_candidate(std::vector<Candidate>& candidates, tl_format format,
                    taglib_wasm::SelectedFile&& found,
                    CandidateStrength strength = CandidateStrength::Structural) {
    if (found.ref == nullptr) return;
    for (const Candidate& existing : candidates) {
        if (existing.format == format) return;
    }
    Candidate candidate;
    candidate.format = format;
    candidate.ref = std::move(found.ref);
    candidate.strength = strength;
    candidates.push_back(std::move(candidate));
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

void collect_structural(TagLib::IOStream* stream, TagLib::offset_t id3End,
                        std::vector<Candidate>& candidates) {
    if (matches_at_offset(stream, 0, "OggS", 4) &&
        !inside_metadata(0, id3End)) {
        push_candidate(candidates, TL_FORMAT_OGG,
                       try_selected<TagLib::Ogg::Vorbis::File>(
                           stream, TL_FORMAT_OGG));
        push_candidate(candidates, TL_FORMAT_OGG_FLAC,
                       try_selected<TagLib::Ogg::FLAC::File>(
                           stream, TL_FORMAT_OGG_FLAC));
        push_candidate(candidates, TL_FORMAT_SPEEX,
                       try_selected<TagLib::Ogg::Speex::File>(
                           stream, TL_FORMAT_SPEEX));
        push_candidate(candidates, TL_FORMAT_OPUS,
                       try_selected<TagLib::Ogg::Opus::File>(
                           stream, TL_FORMAT_OPUS));
    }
    if (matches_at_offset(stream, id3End, "fLaC", 4)) {
        push_candidate(candidates, TL_FORMAT_FLAC,
                       try_selected<TagLib::FLAC::File>(stream, TL_FORMAT_FLAC));
    }
    if (!inside_metadata(4, id3End) &&
        matches_at_offset(stream, 4, "ftyp", 4)) {
        push_candidate(candidates, TL_FORMAT_M4A,
                       try_selected<TagLib::MP4::File>(stream, TL_FORMAT_M4A));
    }
    push_candidate(candidates, TL_FORMAT_ASF,
                   try_selected<TagLib::ASF::File>(stream, TL_FORMAT_ASF));
    if (aiff_structure_valid(stream)) {
        push_candidate(candidates, TL_FORMAT_AIFF,
                       try_selected<TagLib::RIFF::AIFF::File>(
                           stream, TL_FORMAT_AIFF));
    }
    if (wav_structure_valid(stream)) {
        push_candidate(candidates, TL_FORMAT_WAV,
                       try_selected<TagLib::RIFF::WAV::File>(
                           stream, TL_FORMAT_WAV));
    }
    if (matches_at_offset(stream, 0, "DSD ", 4)) {
        push_candidate(candidates, TL_FORMAT_DSF,
                       try_selected<TagLib::DSF::File>(stream, TL_FORMAT_DSF));
    }
    if (matches_at_offset(stream, 0, "FRM8", 4) &&
        matches_at_offset(stream, 12, "DSD ", 4)) {
        push_candidate(candidates, TL_FORMAT_DSDIFF,
                       try_selected<TagLib::DSDIFF::File>(
                           stream, TL_FORMAT_DSDIFF));
    }
    if (matches_at_offset(stream, 0, "ajkg", 4)) {
        push_candidate(candidates, TL_FORMAT_SHN,
                       try_selected<TagLib::Shorten::File>(stream,
                                                           TL_FORMAT_SHN));
    }
    if (matches_at_offset(stream, 0, "\x1A\x45\xDF\xA3", 4)) {
        push_candidate(candidates, TL_FORMAT_MATROSKA,
                       try_selected<TagLib::Matroska::File>(
                           stream, TL_FORMAT_MATROSKA));
    }
    // A verified consecutive MPEG stream at the audio start (or after a small
    // leading padding window) is structural evidence; an incidental frame
    // header found elsewhere by the permissive scan is only speculative.
    const MpegEvidence mpeg = mpeg_stream_evidence(stream, id3End);
    const bool credibleMpeg =
        mpeg == MpegEvidence::Anchored || mpeg == MpegEvidence::Padded;
    push_candidate(candidates, TL_FORMAT_MP3,
                   try_selected<TagLib::MPEG::File>(stream, TL_FORMAT_MP3),
                   credibleMpeg ? CandidateStrength::Structural
                                : CandidateStrength::Speculative);
}

enum class TrackerLayout { Invalid, Truncated, Valid };

TrackerLayout mod_layout(TagLib::IOStream* stream, const std::vector<char>& head,
                         TagLib::offset_t id3End) {
    if (head.size() < 1084 || inside_metadata(1080, id3End)) {
        return TrackerLayout::Invalid;
    }
    const char* signature = head.data() + 1080;
    const int channels = mod_channels(signature);
    if (channels <= 0) return TrackerLayout::Invalid;
    const unsigned songLength = u8(&head[950]);
    if (songLength == 0 || songLength > 128) return TrackerLayout::Invalid;
    unsigned maxOrder = 0;
    for (unsigned i = 0; i < songLength; ++i) {
        const unsigned order = u8(&head[952 + i]);
        if (order >= 128) return TrackerLayout::Invalid;
        if (order > maxOrder) maxOrder = order;
    }
    const uint64_t patterns = static_cast<uint64_t>(maxOrder) + 1;
    // One pattern row is 64 rows * channels * 4 bytes: the declared channel
    // count is part of the geometry (a 2-channel module is smaller than a
    // four-channel one; an 8-channel one requires more). A header whose file
    // is shorter than its declared geometry is admitted only as compatibility
    // evidence (TagLib's parser still opens truncated modules), never as
    // strong evidence competing with another structural candidate.
    const uint64_t minimum =
        1084ULL + patterns * 64ULL * static_cast<uint64_t>(channels) * 4ULL;
    const TagLib::offset_t length = stream_length(stream);
    if (length < 0) return TrackerLayout::Invalid;
    return static_cast<uint64_t>(length) >= minimum ? TrackerLayout::Valid
                                                    : TrackerLayout::Truncated;
}

bool it_layout_valid(const std::vector<char>& head, TagLib::offset_t length) {
    if (head.size() < 64 || !matches_at(head.data(), head.size(), 0, "IMPM", 4)) {
        return false;
    }
    const unsigned orders = read_u16le(head.data() + 32);
    const unsigned instruments = read_u16le(head.data() + 34);
    const unsigned samples = read_u16le(head.data() + 36);
    const unsigned patterns = read_u16le(head.data() + 38);
    const unsigned createdWith = read_u16le(head.data() + 40);
    const unsigned compatibleWith = read_u16le(head.data() + 42);
    if (orders == 0 || orders > 256) return false;
    if (patterns == 0 || patterns > 256) return false;
    if (instruments > 256 || samples > 256) return false;
    if (createdWith < 0x0100 || createdWith > 0x0FFF) return false;
    if (compatibleWith > 0x0FFF) return false;
    const uint64_t tables =
        192ULL + orders + 4ULL * (instruments + samples + patterns);
    return length >= 0 && static_cast<uint64_t>(length) >= tables;
}

bool xm_layout_valid(TagLib::IOStream* stream, const std::vector<char>& head) {
    if (head.size() < 80 ||
        !matches_at(head.data(), head.size(), 0, "Extended Module: ", 17)) {
        return false;
    }
    if (u8(&head[37]) != 0x1A) return false;
    const uint32_t headerSize = read_u32le(head.data() + 60);
    if (headerSize < 20) return false;
    const TagLib::offset_t length = stream_length(stream);
    if (length < 0 ||
        static_cast<uint64_t>(60) + headerSize > static_cast<uint64_t>(length)) {
        return false;
    }
    const unsigned channels = read_u16le(head.data() + 68);
    const unsigned patterns = read_u16le(head.data() + 70);
    return channels > 0 && patterns > 0;
}

bool s3m_layout_valid(const std::vector<char>& head,
                      TagLib::offset_t length) {
    if (head.size() < 48 || !matches_at(head.data(), head.size(), 44, "SCRM", 4)) {
        return false;
    }
    if (u8(&head[28]) != 0x1A || u8(&head[29]) != 0x10) return false;
    const unsigned orders = read_u16le(head.data() + 32);
    const unsigned instruments = read_u16le(head.data() + 34);
    const unsigned patterns = read_u16le(head.data() + 36);
    if (orders == 0 || orders > 256) return false;
    if (patterns == 0 || patterns > 256) return false;
    if (instruments > 256) return false;
    const uint64_t minimum = 96ULL + orders;
    return length >= 0 && static_cast<uint64_t>(length) >= minimum;
}

void collect_trackers(TagLib::IOStream* stream, TagLib::offset_t id3End,
                      std::vector<Candidate>& candidates) {
    std::vector<char> head;
    if (!read_at(stream, 0, 1084, head) || head.empty()) return;
    const TagLib::offset_t length = stream_length(stream);
    if (!inside_metadata(0, id3End) &&
        matches_at(head.data(), head.size(), 0, "IMPM", 4) &&
        it_layout_valid(head, length)) {
        push_candidate(candidates, TL_FORMAT_IT,
                       try_format_selected(stream, TL_FORMAT_IT));
    }
    if (!inside_metadata(0, id3End) && xm_layout_valid(stream, head)) {
        push_candidate(candidates, TL_FORMAT_XM,
                       try_format_selected(stream, TL_FORMAT_XM));
    }
    if (!inside_metadata(44, id3End) && s3m_layout_valid(head, length)) {
        push_candidate(candidates, TL_FORMAT_S3M,
                       try_format_selected(stream, TL_FORMAT_S3M));
    }
    if (const TrackerLayout layout = mod_layout(stream, head, id3End);
        layout != TrackerLayout::Invalid) {
        push_candidate(candidates, TL_FORMAT_MOD,
                       try_format_selected(stream, TL_FORMAT_MOD),
                       layout == TrackerLayout::Valid
                           ? CandidateStrength::Structural
                           : CandidateStrength::Compatibility);
    }
}

bool mpc_sv8_prefix_valid(TagLib::IOStream* stream, TagLib::offset_t start) {
    // Degenerate prefix probe: admits a weak Musepack candidate so a lone
    // "MPCK" file still opens as MPC, but never establishes the stream header.
    std::vector<char> bytes;
    if (!read_at(stream, start, 64, bytes) || bytes.size() < 6) return false;
    if (bytes.size() == 6) return true;
    size_t at = 6;
    size_t sizeLength = 0;
    uint64_t size = 0;
    bool terminated = false;
    while (at < bytes.size()) {
        const unsigned char byte = static_cast<unsigned char>(bytes[at++]);
        sizeLength++;
        size = (size << 7) | (byte & 0x7f);
        if ((byte & 0x80) == 0) {
            terminated = true;
            break;
        }
    }
    if (!terminated) return true;
    const uint64_t headerSize = 2 + sizeLength;
    return size >= headerSize;
}

/**
 * Actual SV8 stream-header evidence: the first packet is "SH" with a bounded
 * payload that parses like TagLib's readSV8 (version, sample frames, begin
 * silence, flags with a known sample rate). Degenerate prefixes stay
 * speculative.
 */
bool mpc_sv8_stream_header_valid(TagLib::IOStream* stream,
                                 TagLib::offset_t start) {
    const TagLib::offset_t length = stream_length(stream);
    if (length <= start + 6) return false;
    std::vector<char> packetType;
    if (!read_at(stream, start + 4, 2, packetType) ||
        packetType.size() < 2 || packetType[0] != 'S' ||
        packetType[1] != 'H') {
        return false;
    }
    std::vector<char> sizeBytes;
    if (!read_at(stream, start + 6, 10, sizeBytes) || sizeBytes.empty()) {
        return false;
    }
    uint64_t packetSize = 0;
    uint64_t sizeLength = 0;
    bool terminated = false;
    for (const char raw : sizeBytes) {
        const unsigned char byte = static_cast<unsigned char>(raw);
        sizeLength++;
        if (packetSize > (UINT64_MAX >> 7)) return false;
        packetSize = (packetSize << 7) | (byte & 0x7f);
        if ((byte & 0x80) == 0) {
            terminated = true;
            break;
        }
    }
    if (!terminated) return false;
    const uint64_t headerSize = 2 + sizeLength;
    if (packetSize < headerSize) return false;
    const uint64_t dataSize = packetSize - headerSize;
    if (dataSize <= 5 || dataSize > (1ULL << 20)) return false;
    const TagLib::offset_t payloadStart =
        start + 4 + static_cast<TagLib::offset_t>(headerSize);
    if (payloadStart < 0 ||
        static_cast<uint64_t>(payloadStart) + dataSize >
            static_cast<uint64_t>(length)) {
        return false;
    }
    std::vector<char> data;
    if (!read_at(stream, payloadStart, static_cast<size_t>(dataSize), data) ||
        data.size() < dataSize) {
        return false;
    }
    unsigned pos = 4;
    const unsigned version = u8(&data[pos]);
    pos += 1;
    auto readVarint = [&](uint64_t& value) -> bool {
        value = 0;
        unsigned count = 0;
        while (pos < dataSize && count < 10) {
            const unsigned char byte =
                static_cast<unsigned char>(data[pos++]);
            count++;
            if (value > (UINT64_MAX >> 7)) return false;
            value = (value << 7) | (byte & 0x7f);
            if ((byte & 0x80) == 0) return true;
        }
        return false;
    };
    uint64_t sampleFrames = 0;
    if (!readVarint(sampleFrames)) return false;
    if (pos > dataSize - 3) return false;
    uint64_t beginSilence = 0;
    if (!readVarint(beginSilence)) return false;
    if (pos > dataSize - 2) return false;
    const uint16_t flags = read_u16le(data.data() + pos);
    static const uint32_t kSampleRates[] = {44100, 48000, 37800, 32000,
                                            0,     0,     0,     0};
    const uint32_t sampleRate = kSampleRates[(flags >> 13) & 0x07];
    return sampleRate > 0 && version > 0;
}

/** Actual SV7 fixed-header evidence: usable version and a bounded duration. */
bool mpc_sv7_stream_header_valid(TagLib::IOStream* stream,
                                 TagLib::offset_t start) {
    std::vector<char> head;
    if (!read_at(stream, start, 22, head) || head.size() < 12) return false;
    if (!matches_at(head.data(), head.size(), 0, "MP+", 3)) return false;
    const unsigned version = u8(&head[3]) & 15;
    if (version < 7) return false;
    const uint32_t totalFrames = read_u32le(head.data() + 4);
    if (totalFrames == 0) return false;
    const TagLib::offset_t length = stream_length(stream);
    if (length < 56) return false;
    const uint32_t flags = read_u32le(head.data() + 8);
    static const uint32_t kSampleRates[] = {44100, 48000, 37800, 32000};
    const uint32_t sampleRate = kSampleRates[(flags >> 16) & 0x03];
    if (sampleRate == 0) return false;
    const double lengthMs = static_cast<double>(totalFrames) * 1152.0 *
                            1000.0 / static_cast<double>(sampleRate);
    return lengthMs > 0.0 && lengthMs + 0.5 <= 2147483647.0;
}

void collect_weak_probes(TagLib::IOStream* stream, TagLib::offset_t start,
                         std::vector<Candidate>& candidates) {
    std::vector<char> head;
    if (!read_at(stream, start, 22, head) || head.size() < 4) return;

    // Musepack: a genuine SV8 "SH" stream header or usable SV7 header is
    // structural; degenerate magic/prefix probes stay speculative so they
    // cannot outrank real tracker or container evidence (frame count is
    // little-endian, matching mpcproperties.cpp:298).
    if (matches_at(head.data(), head.size(), 0, "MPCK", 4)) {
        if (mpc_sv8_prefix_valid(stream, start)) {
            push_candidate(candidates, TL_FORMAT_MPC,
                           try_selected<TagLib::MPC::File>(
                               stream, TL_FORMAT_MPC),
                           mpc_sv8_stream_header_valid(stream, start)
                               ? CandidateStrength::Structural
                               : CandidateStrength::Speculative);
        }
    } else if (matches_at(head.data(), head.size(), 0, "MP+", 3) &&
               head.size() >= 12 &&
               (static_cast<unsigned>(u8(&head[3])) & 15) >= 7) {
        const uint32_t frames = read_u32le(head.data() + 4);
        if (frames > 0) {
            push_candidate(candidates, TL_FORMAT_MPC,
                           try_selected<TagLib::MPC::File>(
                               stream, TL_FORMAT_MPC),
                           mpc_sv7_stream_header_valid(stream, start)
                               ? CandidateStrength::Structural
                               : CandidateStrength::Speculative);
        }
    }

    // WavPack block header. A head too short to carry the version field is
    // still accepted as the magic-only degenerate head the contract pins.
    if (matches_at(head.data(), head.size(), 0, "wvpk", 4)) {
        const TagLib::offset_t length = stream_length(stream);
        if (length < 32) {
            push_candidate(candidates, TL_FORMAT_WV,
                           try_selected<TagLib::WavPack::File>(
                               stream, TL_FORMAT_WV));
        } else if (head.size() >= 10) {
            const uint16_t version = read_u16le(head.data() + 8);
            const uint32_t blockSize = read_u32le(head.data() + 4);
            if (version >= 0x402 && version <= 0x410 && blockSize >= 24) {
                push_candidate(candidates, TL_FORMAT_WV,
                               try_selected<TagLib::WavPack::File>(
                                   stream, TL_FORMAT_WV));
            }
        }
    }

    // Monkey's Audio: "MAC " plus a non-zero descriptor version; a short
    // header is the pinned degenerate head.
    if (matches_at(head.data(), head.size(), 0, "MAC ", 4)) {
        const TagLib::offset_t length = stream_length(stream);
        if (length < 32) {
            push_candidate(candidates, TL_FORMAT_APE,
                           try_selected<TagLib::APE::File>(
                               stream, TL_FORMAT_APE));
        } else if (head.size() >= 6) {
            const uint16_t version = read_u16le(head.data() + 4);
            if (version > 0 && version <= 0x0FFF) {
                push_candidate(candidates, TL_FORMAT_APE,
                               try_selected<TagLib::APE::File>(
                                   stream, TL_FORMAT_APE));
            }
        }
    }

    // TrueAudio: validated TTA1 header with CRC, with the truncated degenerate
    // head preserved for very short streams. A non-empty TTA2 prefix is never
    // validated structural evidence: it is admitted only speculatively, like
    // an incidental signature, so it cannot outrank a real container/tracker.
    if (matches_at(head.data(), head.size(), 0, "TTA", 3) &&
        head.size() >= 4 && (head[3] == '1' || head[3] == '2')) {
        const char version = head[3];
        bool valid = false;
        if (head.size() < 22) {
            valid = stream_length(stream) < 22;
        } else if (version == '1') {
            const unsigned channels = read_u16le(head.data() + 6);
            const unsigned bits = read_u16le(head.data() + 8);
            const uint32_t rate = read_u32le(head.data() + 10);
            const uint32_t frames = read_u32le(head.data() + 14);
            const uint32_t stored = read_u32le(head.data() + 18);
            uint32_t crc = 0xffffffffu;
            for (int i = 0; i < 18; ++i) {
                crc ^= static_cast<unsigned char>(head[i]);
                for (int bit = 0; bit < 8; ++bit) {
                    crc = (crc >> 1) ^
                          ((crc & 1u) ? 0xedb88320u : 0u);
                }
            }
            crc = ~crc;
            valid = channels != 0 && bits != 0 && rate != 0 &&
                    frames != 0 && crc == stored;
        } else {
            for (int i = 4; i < 22; ++i) {
                if (head[i] != 0) {
                    valid = true;
                    break;
                }
            }
        }
        if (valid) {
            push_candidate(candidates, TL_FORMAT_TTA,
                           try_selected<TagLib::TrueAudio::File>(
                               stream, TL_FORMAT_TTA),
                           version == '1'
                               ? CandidateStrength::Structural
                               : CandidateStrength::Speculative);
        }
    }
}

}  // namespace

namespace taglib_wasm {

SelectedFile select_file(TagLib::IOStream* stream,
                         const char* filename_hint) {
    if (stream == nullptr || !stream->isOpen()) return {};

    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    const TagLib::offset_t id3End = audio_start_offset(stream);

    std::vector<Candidate> candidates;
    collect_structural(stream, id3End, candidates);
    collect_trackers(stream, id3End, candidates);
    collect_weak_probes(stream, id3End, candidates);

    // Keep only the strongest evidence tier: structural evidence beats
    // compatibility admission (truncated modules), which beats speculative
    // frame/prefix scans. Two candidates in the winning tier remain a genuine
    // conflict and are refused below.
    const bool hasStructural = std::any_of(
        candidates.begin(), candidates.end(),
        [](const Candidate& candidate) {
            return candidate.strength == CandidateStrength::Structural;
        });
    const bool hasCompatibility = std::any_of(
        candidates.begin(), candidates.end(),
        [](const Candidate& candidate) {
            return candidate.strength == CandidateStrength::Compatibility;
        });
    const CandidateStrength preferred =
        hasStructural
            ? CandidateStrength::Structural
            : (hasCompatibility ? CandidateStrength::Compatibility
                                : CandidateStrength::Speculative);
    candidates.erase(
        std::remove_if(candidates.begin(), candidates.end(),
                       [preferred](const Candidate& candidate) {
                           return candidate.strength != preferred;
                       }),
        candidates.end());

    if (candidates.size() == 1) {
        return {std::move(candidates[0].ref), candidates[0].format};
    }
    if (candidates.size() > 1) {
        // Genuinely unresolved structural conflict: never pick a writer by
        // detector precedence.
        return {};
    }

    // Filename only when content is inconclusive. Extension-selected parses
    // must still yield audio evidence: an extension alone never admits junk
    // bytes (junk.mp3).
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

    // Speculative prefix fallback (ID3 tag-only files, MPEG sync junk).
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
