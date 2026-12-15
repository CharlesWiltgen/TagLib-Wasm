/**
 * @fileoverview Native file-class selection delegated to TagLib.
 *
 * Content detection is TagLib's own: TagLib::FileRef's detectByContent runs
 * over the stream as-is (the wrapper's streams carry no filename, so FileRef
 * skips its extension step and probes content). Tracker modules are the only
 * classes TagLib has no content detector for: they are recognized by the
 * filename hint's extension. When content detection is inconclusive, the
 * filename extension admits a parse only when it carries audio evidence, and
 * a tag-only MPEG stream (ID3/sync prefix) still opens as MPEG. A reparse
 * after save keeps the established parser class instead of running selection
 * again.
 */

#include "taglib_select.h"
#include "taglib_file_type.h"
#include "taglib_mp4_genre.h"
#include "taglib_shim_common.h"

#include <fileref.h>
#include <tfile.h>
#include <tiostream.h>

#include <cctype>
#include <memory>
#include <string>
#include <vector>

namespace {

using taglib_wasm::SelectedFile;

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

SelectedFile try_format_selected(TagLib::IOStream* stream,
                                 tl_format format) {
    if (format == TL_FORMAT_AUTO) return {};
    rewind(stream);
    std::unique_ptr<TagLib::File> file(create_file_for_format(format, stream));
    if (file == nullptr || !file->isValid()) return {};
    taglib_wasm::resolve_mp4_genre_precedence(file.get());
    SelectedFile out;
    out.format = format;
    out.ref = std::make_unique<TagLib::FileRef>(file.release());
    return out;
}

/**
 * TagLib's filename admission (FileRef's extension list): an extension selects
 * a class only when the parsed file carries real audio evidence.
 */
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
    if (stream == nullptr || !stream->isOpen()) return {};
    rewind(stream);

    // 1. TagLib's own content detection, as-is.
    auto ref = std::make_unique<TagLib::FileRef>(
        stream, true, TagLib::AudioProperties::Average);
    if (!ref->isNull() && ref->file() != nullptr && ref->file()->isValid()) {
        resolve_mp4_genre_precedence(ref->file());
        SelectedFile out;
        out.format = native_format(ref->file());
        out.ref = std::move(ref);
        return out;
    }

    // 2. Trackers have no TagLib content detector: filename extension only.
    const std::string ext = extension_of(filename_hint);
    const tl_format by_ext = format_for_extension(ext);
    if (is_tracker_format(by_ext)) {
        SelectedFile tracker = try_format_selected(stream, by_ext);
        if (tracker.ref != nullptr) return tracker;
    }

    // 3. Filename admission when content is inconclusive (TagLib's extension
    //    list), requiring real audio evidence so an extension never admits
    //    junk bytes.
    if (SelectedFile found = try_extension(stream, ext); found.ref != nullptr) {
        return found;
    }

    // 4. Tag-only MPEG (an ID3 tag without a detectable audio frame).
    SelectedFile out;
    if (detect_tag_only_mpeg(stream, &out)) return out;
    return {};
}

std::unique_ptr<TagLib::FileRef> reselect_file(TagLib::IOStream* stream,
                                               tl_format format) {
    if (stream == nullptr || !stream->isOpen() || format == TL_FORMAT_AUTO) {
        return nullptr;
    }
    SelectedFile found = try_format_selected(stream, format);
    return std::move(found.ref);
}

}  // namespace taglib_wasm
