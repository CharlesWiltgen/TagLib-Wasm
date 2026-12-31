/**
 * @fileoverview Native file-class selection (owner decision D1).
 *
 * TagLib's FileRef stops at the first content probe that matches, and some
 * probes match incidental bytes: FLAC and APE look for their magic anywhere in
 * the first KB, the Ogg classes do too and without skipping an ID3v2 tag,
 * TrueAudio checks only "TTA", and TagLib has no tracker probe at all. Selection here runs TagLib's probes and parsers itself and weighs
 * what they find (select_file). The filename hint breaks a tie among anchored
 * evidence, outranks weaker evidence, and is the fallback when content
 * carries none. A file whose start proves a format (start_proves) is never
 * opened as another, whatever its name or what stands further in: when TagLib
 * cannot read it as that format, it does not open. A reparse after save keeps
 * the established parser class instead of running selection again.
 */

#include "taglib_select.h"
#include "taglib_ape_tag.h"
#include "taglib_file_type.h"
#include "taglib_id3v23_text.h"
#include "taglib_id3v2_file.h"
#include "taglib_later_id3v2.h"
#include "taglib_matroska_several.h"
#include "taglib_matroska_sizes.h"
#include "taglib_mp4_keyed.h"
#include "taglib_ogg_streams.h"
#include "taglib_pictures_support.h"
#include "taglib_riff_sizes.h"
#include "taglib_shim_common.h"
#include "taglib_wav_file.h"
#include "taglib_xiph_fields.h"

#include <apefile.h>
#include <aifffile.h>
#include <asffile.h>
#include <dsdifffile.h>
#include <dsffile.h>
#include <fileref.h>
#include <flacfile.h>
#include <id3v2header.h>
#include <matroskafile.h>
#include <modfile.h>
#include <modtag.h>
#include <mp4file.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <mpegheader.h>
#include <shortenfile.h>
#include <tfile.h>
#include <tiostream.h>
#include <trueaudiofile.h>
#include <wavfile.h>
#include <wavpackfile.h>

#include <algorithm>
#include <cctype>
#include <memory>
#include <string>
#include <vector>

namespace {

using taglib_wasm::SelectedFile;

/** The last select_file call's tie message (see last_selection_ambiguity). */
std::string g_last_ambiguity;

void rewind(TagLib::IOStream* stream) {
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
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

bool is_tracker_format(tl_format format) {
    return format == TL_FORMAT_MOD || format == TL_FORMAT_S3M ||
           format == TL_FORMAT_IT || format == TL_FORMAT_XM;
}

/** Whether a parser read real audio evidence (not just any bytes). */
bool has_audio_evidence(const TagLib::File* file) {
    const TagLib::AudioProperties* props = file->audioProperties();
    return props != nullptr &&
           (props->bitrate() > 0 || props->sampleRate() > 0 ||
            props->channels() > 0 || props->lengthInMilliseconds() > 0);
}

TagLib::ByteVector read_at(TagLib::IOStream* stream, TagLib::offset_t at,
                           unsigned int length) {
    stream->clear();
    stream->seek(at, TagLib::IOStream::Beginning);
    const TagLib::ByteVector out = stream->readBlock(length);
    rewind(stream);
    return out;
}

/** The bytes TagLib's content probes look at (File::bufferSize()). */
constexpr unsigned int kProbeWindow = 1024;

/** The marker TagLib's Ogg probe for \a format looks for, or "". */
TagLib::ByteVector ogg_codec_marker(tl_format format) {
    switch (format) {
        case TL_FORMAT_OGG: return "\x01vorbis";
        case TL_FORMAT_OGG_FLAC: return "fLaC";
        case TL_FORMAT_SPEEX: return "Speex   ";
        case TL_FORMAT_OPUS: return "OpusHead";
        default: return {};
    }
}

/** Offset of the first byte after the leading ID3v2 tags. */
TagLib::offset_t after_id3v2_tags(TagLib::IOStream* stream) {
    return taglib_wasm::end_of_id3v2_tags(
        [stream](TagLib::offset_t at, unsigned int length) {
            return read_at(stream, at, length);
        });
}

/**
 * TagLib's Ogg probes ("OggS" and the codec's marker anywhere in the first KB,
 * e.g. vorbisfile.cpp:55-61), asked of the bytes after the leading ID3v2 tags.
 * TagLib's own do not skip a tag, so an MP3 whose tag carries an Ogg file
 * (GEOB) was claimed by them, and an Ogg file behind a long tag was not
 * (taglib-mfmy.19). \a anchored also requires the first page to start there.
 */
bool ogg_probe(tl_format format, TagLib::IOStream* stream, bool anchored) {
    const TagLib::ByteVector marker = ogg_codec_marker(format);
    if (marker.isEmpty()) return false;
    const TagLib::ByteVector window =
        read_at(stream, after_id3v2_tags(stream), kProbeWindow);
    const int page = window.find("OggS");
    return (anchored ? page == 0 : page >= 0) && window.find(marker) >= 0;
}

/**
 * Whether the Ogg stream follows ID3v2 tags that carry another Ogg file.
 * TagLib's Ogg classes start at the first page in the file, so they would
 * read and edit the carried one.
 */
bool tags_shadow_ogg(TagLib::IOStream* stream) {
    const TagLib::offset_t start = after_id3v2_tags(stream);
    return start > 0 && read_at(stream, start, 4) == "OggS" &&
           read_at(stream, 0, static_cast<unsigned int>(start)).find("OggS") >= 0;
}

std::unique_ptr<TagLib::File> parse_as(tl_format format, TagLib::IOStream* stream) {
    rewind(stream);
    return std::unique_ptr<TagLib::File>(create_file_for_format(format, stream));
}

SelectedFile try_format_selected(TagLib::IOStream* stream,
                                 tl_format format) {
    if (format == TL_FORMAT_AUTO) return {};
    if (!ogg_codec_marker(format).isEmpty() && tags_shadow_ogg(stream)) return {};
    std::unique_ptr<TagLib::File> file = parse_as(format, stream);
    auto* live = dynamic_cast<taglib_wasm::LiveStream*>(stream);
    // Each round finds one thing, or all in a FLAC or Ogg. A real file takes three at most.
    std::vector<taglib_wasm::LiveStream::Reading> readings;
    for (int round = 0; live != nullptr && round < 16; round++) {
        auto more = taglib_wasm::riff_readings(file.get());
        if (round == 0 && more.empty()) more = taglib_wasm::flac_readings(file.get());
        if (round == 0 && more.empty()) more = taglib_wasm::ogg_readings(file.get());
        if (more.empty()) break;
        readings.insert(readings.end(), more.begin(), more.end());
        const taglib_wasm::LiveStream::Rereading rereading(*live, readings);
        file = parse_as(format, stream);
    }
    const auto matroska = taglib_wasm::matroska_opening_layout(file.get());
    if (auto clusters = taglib_wasm::matroska_readings(matroska.clusters);
        live != nullptr && !clusters.empty()) {
        const taglib_wasm::LiveStream::Rereading rereading(*live, std::move(clusters));
        // What stands behind the clusters can be damaged, or more than TagLib reads.
        auto whole = parse_as(format, stream);
        if (whole != nullptr && whole->isValid()) file = std::move(whole);
    }
    if (file == nullptr || !file->isValid()) return {};
    taglib_wasm::read_named_mp4_atoms(file.get());
    taglib_wasm::read_older_matroska_parts(file.get(), matroska);
    taglib_wasm::resolve_mp4_genre_precedence(file.get());
    taglib_wasm::recover_ape_items(file.get());
    taglib_wasm::read_whole_id3v2_tag(file.get());
    taglib_wasm::restore_id3v23_text(file.get());
    taglib_wasm::fold_later_id3v2_tags(file.get());
    taglib_wasm::keep_unread_xiph_fields(file.get());
    taglib_wasm::note_opened_riff(file.get());
    taglib_wasm::settle_legacy_cover_art(file.get());
    taglib_wasm::note_opened_flac(file.get());
    SelectedFile out;
    out.format = format;
    out.ref = std::make_unique<TagLib::FileRef>(file.release());
    return out;
}

/**
 * TagLib's filename admission (FileRef's extension list): an extension selects
 * a class only when the parsed file carries real audio evidence.
 */
SelectedFile try_extension(TagLib::IOStream* stream, const std::string& ext,
                           tl_format by_ext) {
    SelectedFile found = try_format_selected(stream, by_ext);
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

/** CRC-32 (IEEE, reflected), as the TTA1 header stores it. */
uint32_t crc32_ieee(const TagLib::ByteVector& data) {
    uint32_t crc = 0xFFFFFFFFu;
    for (const char byte : data) {
        crc ^= static_cast<unsigned char>(byte);
        for (int bit = 0; bit < 8; bit++) {
            crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
        }
    }
    return ~crc;
}

/**
 * TagLib's TrueAudio probe checks only "TTA" (trueaudiofile.cpp:69-75), which
 * a tracker title can carry. A TTA1 header ends in a CRC-32 of its first 18
 * bytes; require it.
 */
bool tta1_header_valid(TagLib::IOStream* stream) {
    const TagLib::ByteVector header =
        read_at(stream, after_id3v2_tags(stream), 22);
    if (header.size() < 22 || !header.startsWith("TTA1")) return false;
    return header.toUInt(18, false) == crc32_ieee(header.mid(0, 18));
}

/** Lets TagLib's MPEG::Header read a stream, as mpegfile.cpp's own does. */
class HeaderSource final : public TagLib::File {
public:
    explicit HeaderSource(TagLib::IOStream* stream) : File(stream) {}
    TagLib::Tag* tag() const override { return nullptr; }
    TagLib::AudioProperties* audioProperties() const override { return nullptr; }
    bool save() override { return false; }
};

/** Whether an MPEG frame, and a second one after it, follow the ID3v2 tags. */
bool mpeg_at_start(TagLib::IOStream* stream) {
    const TagLib::offset_t start = after_id3v2_tags(stream);
    HeaderSource source(stream);
    const bool valid = TagLib::MPEG::Header(&source, start, true).isValid();
    rewind(stream);
    return valid;
}

/**
 * Anchored content evidence: TagLib's probes, in detectByContent's order
 * (fileref.cpp:244-313), tightened where TagLib's probe does not anchor.
 * FLAC and APE magic may sit anywhere in the first KB (flacfile.cpp:89-95,
 * apefile.cpp:73-79), so an MP4 or WAV that merely contains "fLaC" or "MAC "
 * was claimed by them; so may Ogg's (ogg_probe); TrueAudio checks only "TTA".
 * MPEG's probe scans for any frame and is the catch-all; only frames at the
 * start are evidence.
 */
bool anchored_probe(tl_format format, TagLib::IOStream* stream) {
    switch (format) {
        case TL_FORMAT_OGG:
        case TL_FORMAT_OGG_FLAC:
        case TL_FORMAT_SPEEX:
        case TL_FORMAT_OPUS:
            return ogg_probe(format, stream, true);
        case TL_FORMAT_FLAC:
            return read_at(stream, after_id3v2_tags(stream), 4) == "fLaC";
        case TL_FORMAT_MPC: return TagLib::MPC::File::isSupported(stream);
        case TL_FORMAT_WV: return TagLib::WavPack::File::isSupported(stream);
        case TL_FORMAT_APE:
            return read_at(stream, after_id3v2_tags(stream), 4) == "MAC ";
        case TL_FORMAT_TTA: return tta1_header_valid(stream);
        case TL_FORMAT_M4A: return TagLib::MP4::File::isSupported(stream);
        case TL_FORMAT_ASF: return TagLib::ASF::File::isSupported(stream);
        case TL_FORMAT_AIFF: return TagLib::RIFF::AIFF::File::isSupported(stream);
        case TL_FORMAT_WAV: return TagLib::RIFF::WAV::File::isSupported(stream);
        case TL_FORMAT_DSF: return TagLib::DSF::File::isSupported(stream);
        case TL_FORMAT_DSDIFF: return TagLib::DSDIFF::File::isSupported(stream);
        case TL_FORMAT_SHN: return TagLib::Shorten::File::isSupported(stream);
        case TL_FORMAT_MATROSKA: return TagLib::Matroska::File::isSupported(stream);
        case TL_FORMAT_MP3: return mpeg_at_start(stream);
        default: return false;
    }
}

constexpr tl_format kContentOrder[] = {
    TL_FORMAT_OGG,  TL_FORMAT_OGG_FLAC, TL_FORMAT_FLAC,   TL_FORMAT_SPEEX,
    TL_FORMAT_OPUS, TL_FORMAT_MPC,      TL_FORMAT_WV,     TL_FORMAT_APE,
    TL_FORMAT_TTA,  TL_FORMAT_M4A,      TL_FORMAT_ASF,    TL_FORMAT_AIFF,
    TL_FORMAT_WAV,  TL_FORMAT_DSF,      TL_FORMAT_DSDIFF, TL_FORMAT_SHN,
    TL_FORMAT_MATROSKA, TL_FORMAT_MP3,
};

/** Whether \a header goes on with a RIFF chunk that holds data and fits. */
bool riff_chunk_follows(const TagLib::ByteVector& header, bool big_endian,
                        TagLib::offset_t file_length) {
    const TagLib::ByteVector id = header.mid(12, 4);
    return header.size() >= 20 &&
           std::all_of(id.begin(), id.end(),
                       [](char byte) { return byte >= 0x20 && byte < 0x7F; }) &&
           header.toUInt(16, big_endian) > 0 &&
           header.toUInt(16, big_endian) <= file_length;
}

/**
 * Whether the file's start proves \a format. A MOD or S3M starts with its
 * title, which can spell a marker ("MAC ATTACK", taglib-mfmy.20), so a marker
 * made of text counts only with the numbers its format puts behind it.
 */
bool start_proves(tl_format format, TagLib::IOStream* stream) {
    if (!anchored_probe(format, stream)) return false;
    const TagLib::ByteVector header =
        read_at(stream, after_id3v2_tags(stream), 20);
    if (header.size() < 20) return false;
    const auto byte = [&header](unsigned int at) {
        return static_cast<unsigned char>(header[at]);
    };
    switch (format) {
        case TL_FORMAT_OGG:
        case TL_FORMAT_OGG_FLAC:
        case TL_FORMAT_SPEEX:
        case TL_FORMAT_OPUS:
            return byte(4) == 0 && byte(5) < 8 && !tags_shadow_ogg(stream);
        case TL_FORMAT_FLAC: return (header.toUInt(4, true) & 0x7FFFFFFF) == 34;
        case TL_FORMAT_MPC:
            return header.startsWith("MPCKSH") ||
                   (byte(3) < 0x20 && (byte(3) & 0x0F) == 7);
        case TL_FORMAT_WV: return byte(9) == 4;
        case TL_FORMAT_APE: return byte(5) >= 0x0B && byte(5) <= 0x10;
        case TL_FORMAT_M4A: return byte(0) == 0;
        case TL_FORMAT_AIFF:
            return riff_chunk_follows(header, true, stream->length());
        case TL_FORMAT_WAV:
            return riff_chunk_follows(header, false, stream->length());
        case TL_FORMAT_DSF: return header.toLongLong(4, false) == 28;
        case TL_FORMAT_DSDIFF: return byte(4) == 0;
        case TL_FORMAT_SHN: return byte(4) >= 1 && byte(4) <= 3;
        default: return true;
    }
}

/** An ID3v2 tag, by its version and size: a module's title can spell "ID3". */
bool starts_with_id3v2(TagLib::IOStream* stream) {
    const TagLib::ByteVector head = read_at(stream, 0, 10);
    return head.size() == 10 && head.startsWith("ID3") && head[3] >= 2 &&
           head[3] <= 4 &&
           std::all_of(head.begin() + 6, head.end(),
                       [](char byte) { return byte >= 0; });
}

/** TagLib's own rule where anchored_probe is stricter; otherwise none. */
bool unanchored_probe(tl_format format, TagLib::IOStream* stream) {
    switch (format) {
        case TL_FORMAT_OGG:
        case TL_FORMAT_OGG_FLAC:
        case TL_FORMAT_SPEEX:
        case TL_FORMAT_OPUS:
            return ogg_probe(format, stream, false);
        case TL_FORMAT_FLAC: return TagLib::FLAC::File::isSupported(stream);
        case TL_FORMAT_APE: return TagLib::APE::File::isSupported(stream);
        case TL_FORMAT_TTA: return TagLib::TrueAudio::File::isSupported(stream);
        default: return false;
    }
}

/**
 * A MOD's patterns must fit in the file: 1084 header bytes, then 64 rows of
 * 4 bytes per channel for each pattern the 128-entry order table at offset
 * 952 references. A signature at offset 1080 alone is a 4-byte coincidence
 * an MPEG stream or a tag can carry.
 */
bool mod_patterns_fit(TagLib::IOStream* stream, const TagLib::File* file) {
    const TagLib::AudioProperties* props = file->audioProperties();
    if (props == nullptr || props->channels() <= 0) return false;
    const TagLib::ByteVector orders = read_at(stream, 952, 128);
    if (orders.size() < 128) return false;
    unsigned int patterns = 0;
    for (const char order : orders) {
        patterns = std::max(patterns,
                            static_cast<unsigned int>(
                                static_cast<unsigned char>(order)) + 1);
    }
    const TagLib::offset_t needed =
        1084 + static_cast<TagLib::offset_t>(patterns) * 64 * 4 *
                   props->channels();
    return stream->length() >= needed;
}

/**
 * TagLib's MOD parse always succeeds; it counts only when a signature at
 * offset 1080 named the tracker (modfile.cpp:117-157 falls back to
 * "NoiseTracker") and the patterns fit.
 */
bool mod_recognized(TagLib::IOStream* stream, const SelectedFile& found) {
    if (found.ref == nullptr) return false;
    const auto* mod = dynamic_cast<const TagLib::Mod::File*>(found.ref->file());
    return mod != nullptr && mod->tag() != nullptr &&
           mod->tag()->trackerName() != "NoiseTracker" &&
           mod_patterns_fit(stream, mod);
}

/**
 * Anchored evidence (D1's strongest tier): container magic at the header
 * position, or a self-validating tracker parse (IT/S3M/XM: itfile.cpp:199,
 * s3mfile.cpp:168, xmfile.cpp:504). Several candidates here are a tie.
 */
std::vector<SelectedFile> anchored_candidates(TagLib::IOStream* stream,
                                              bool may_be_module) {
    std::vector<SelectedFile> found;
    for (const tl_format format : kContentOrder) {
        if (!anchored_probe(format, stream)) continue;
        SelectedFile parsed = try_format_selected(stream, format);
        if (parsed.ref != nullptr) found.push_back(std::move(parsed));
    }
    if (!may_be_module) return found;
    for (const tl_format format : {TL_FORMAT_IT, TL_FORMAT_S3M, TL_FORMAT_XM}) {
        SelectedFile parsed = try_format_selected(stream, format);
        if (parsed.ref != nullptr) found.push_back(std::move(parsed));
    }
    return found;
}

/**
 * Whether \a found may be a module whose title spells the format's magic. An XM
 * has its version and header size at offset 58, where a MOD has a sample name:
 * text holds no control bytes, and those numbers do, a stripped XM's size
 * included.
 */
bool may_be_module_title(TagLib::IOStream* stream, const SelectedFile& found) {
    if (found.format == TL_FORMAT_XM) {
        const TagLib::ByteVector numbers = read_at(stream, 58, 6);
        return std::none_of(numbers.begin(), numbers.end(),
                            [](char byte) { return byte > 0 && byte < 0x20; });
    }
    return !is_tracker_format(found.format) &&
           !start_proves(found.format, stream);
}

/**
 * Weaker content evidence, below the filename: a recognized MOD, then
 * TagLib's own unanchored probes.
 */
SelectedFile weaker_candidate(TagLib::IOStream* stream, bool may_be_module) {
    // A MOD signature counts only when TagLib's MPEG probe does not claim the
    // stream: "M.K." at offset 1080 can sit in MPEG audio.
    if (may_be_module && !TagLib::MPEG::File::isSupported(stream)) {
        SelectedFile mod = try_format_selected(stream, TL_FORMAT_MOD);
        if (mod_recognized(stream, mod)) return mod;
    }
    for (const tl_format format : kContentOrder) {
        if (!unanchored_probe(format, stream)) continue;
        SelectedFile parsed = try_format_selected(stream, format);
        if (parsed.ref != nullptr) return parsed;
    }
    return {};
}

/**
 * The class a filename names, when TagLib's own probe for it agrees (a
 * tracker has no probe; its parse decides). The name outranks weaker content
 * evidence: an .mp3 whose audio happens to hold a MOD signature stays MPEG.
 */
SelectedFile named_candidate(TagLib::IOStream* stream, tl_format by_ext) {
    if (by_ext == TL_FORMAT_AUTO) return {};
    // A MOD parse succeeds for any 1084 bytes, so a .mod name takes the stream
    // only when its signature is recognized or TagLib's MPEG probe does not
    // claim it: an MP3 named .mod stays MP3.
    if (by_ext == TL_FORMAT_MOD) {
        SelectedFile mod = try_format_selected(stream, TL_FORMAT_MOD);
        if (mod_recognized(stream, mod) ||
            !TagLib::MPEG::File::isSupported(stream)) {
            return mod;
        }
        return {};
    }
    if (is_tracker_format(by_ext)) return try_format_selected(stream, by_ext);
    if (by_ext == TL_FORMAT_MP3) {
        return TagLib::MPEG::File::isSupported(stream)
                   ? try_format_selected(stream, by_ext)
                   : SelectedFile{};
    }
    if (!anchored_probe(by_ext, stream) && !unanchored_probe(by_ext, stream)) {
        return {};
    }
    return try_format_selected(stream, by_ext);
}

/**
 * Drop the candidates that are better explained as a module's title, when the
 * file is a module by its own evidence: a valid S3M or IT, a recognized MOD, or
 * a tracker's filename. Returns the module when no candidate is left. Without
 * such evidence the candidates stand, as does one the filename names. A recognized
 * MOD is no XM, which can start with the zeros of a MOD without a title.
 */
SelectedFile settle_module_titles(TagLib::IOStream* stream, tl_format by_ext,
                                  std::vector<SelectedFile>& candidates) {
    bool isMod = false;
    const auto doubtful = [&](const SelectedFile& found) {
        return found.format != by_ext && ((isMod && found.format == TL_FORMAT_XM) ||
                                          may_be_module_title(stream, found));
    };
    if (std::none_of(candidates.begin(), candidates.end(), [&](const SelectedFile& found) {
            return found.format == TL_FORMAT_XM || doubtful(found);
        })) {
        return {};
    }
    SelectedFile module = try_format_selected(stream, TL_FORMAT_MOD);
    isMod = mod_recognized(stream, module);
    if (!isMod) {
        module = is_tracker_format(by_ext)
                     ? named_candidate(stream, by_ext)
                     : SelectedFile{};
    }
    const bool otherTracker = std::any_of(
        candidates.begin(), candidates.end(), [&](const SelectedFile& found) {
            return is_tracker_format(found.format) && !doubtful(found);
        });
    if (module.ref == nullptr && !otherTracker) return {};
    if (std::erase_if(candidates, doubtful) == 0) return {};
    return candidates.empty() ? std::move(module) : SelectedFile{};
}

/** An ID3 tag with no detectable audio frames still opens as MPEG. */
bool detect_tag_only_mpeg(TagLib::IOStream* stream, SelectedFile* out) {
    stream->clear();
    stream->seek(0, TagLib::IOStream::Beginning);
    const TagLib::ByteVector head = stream->readBlock(12);
    rewind(stream);
    if (head.isEmpty() || head.size() < 12) return false;
    const char* data = head.data();
    const bool id3 = data[0] == 'I' && data[1] == 'D' && data[2] == '3';
    const bool sync = static_cast<unsigned char>(data[0]) == 0xFF &&
                      (static_cast<unsigned char>(data[1]) & 0xE0) == 0xE0;
    if (!id3 && !sync) return false;
    SelectedFile found = try_format_selected(stream, TL_FORMAT_MP3);
    if (found.ref == nullptr) return false;
    *out = std::move(found);
    return true;
}

}  // namespace

namespace taglib_wasm {

SelectedFile select_file(TagLib::IOStream* stream, const char* filename_hint) {
    g_last_ambiguity.clear();
    if (stream == nullptr || !stream->isOpen()) return {};
    rewind(stream);
    const std::string ext = extension_of(filename_hint);
    const bool proven = std::any_of(
        std::begin(kContentOrder), std::end(kContentOrder),
        [stream](tl_format format) { return start_proves(format, stream); });
    const bool may_be_module = !proven && !starts_with_id3v2(stream);
    const tl_format named_by_ext = format_for_extension(ext);
    const tl_format by_ext = is_tracker_format(named_by_ext) && !may_be_module
                                 ? TL_FORMAT_AUTO
                                 : named_by_ext;

    // 1. Anchored content evidence decides (D1). One candidate wins; between
    //    several, the filename breaks the tie, and a nameless tie is reported.
    std::vector<SelectedFile> candidates =
        anchored_candidates(stream, may_be_module);
    if (SelectedFile module =
            may_be_module ? settle_module_titles(stream, by_ext, candidates)
                          : SelectedFile{};
        module.ref != nullptr) {
        return module;
    }
    if (candidates.size() == 1) return std::move(candidates.front());
    if (candidates.size() > 1) {
        for (SelectedFile& candidate : candidates) {
            if (candidate.format == by_ext) return std::move(candidate);
        }
        g_last_ambiguity = "It is a valid";
        for (size_t i = 0; i < candidates.size(); i++) {
            g_last_ambiguity += i == 0 ? " "
                                : i + 1 == candidates.size() ? " and "
                                                             : ", ";
            g_last_ambiguity += native_file_type(candidates[i].ref->file());
        }
        g_last_ambiguity +=
            " file, and no file name extension chooses between them";
        return {};
    }
    if (proven) return {};

    // 2. The filename's class, when TagLib's probe for it agrees (a tracker
    //    named by its extension needs no signature: NoiseTracker has none).
    if (SelectedFile named = named_candidate(stream, by_ext);
        named.ref != nullptr) {
        return named;
    }

    // 3. Weaker content evidence, then MPEG, TagLib's catch-all probe.
    if (SelectedFile weaker = weaker_candidate(stream, may_be_module);
        weaker.ref != nullptr) {
        return weaker;
    }
    if (TagLib::MPEG::File::isSupported(stream)) {
        SelectedFile mpeg = try_format_selected(stream, TL_FORMAT_MP3);
        if (mpeg.ref != nullptr) return mpeg;
    }

    // 4. Filename admission when content is inconclusive (TagLib's extension
    //    list), requiring real audio evidence so an extension never admits
    //    junk bytes.
    if (SelectedFile found = try_extension(stream, ext, by_ext);
        found.ref != nullptr) {
        return found;
    }

    // 5. Tag-only MPEG (an ID3 tag without a detectable audio frame).
    SelectedFile out;
    if (detect_tag_only_mpeg(stream, &out)) return out;
    return {};
}

const char* last_selection_ambiguity() { return g_last_ambiguity.c_str(); }

void reset_selection_ambiguity() { g_last_ambiguity.clear(); }

std::unique_ptr<TagLib::FileRef> reselect_file(TagLib::IOStream* stream,
                                               tl_format format) {
    if (stream == nullptr || !stream->isOpen() || format == TL_FORMAT_AUTO) {
        return nullptr;
    }
    SelectedFile found = try_format_selected(stream, format);
    return std::move(found.ref);
}

}  // namespace taglib_wasm
