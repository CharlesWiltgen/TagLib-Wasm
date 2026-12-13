/**
 * @fileoverview Live TagLib handle: the parsed file object is the state.
 *
 * Reads project the live object; writes call TagLib setters and apply the
 * format-specific write helpers; save calls File::save() with the preservation
 * policy the project already requires (the non-destructive ID3v1<->ID3v2
 * duplicate pass and the ID3v1 v1.0 30-byte comment restore).
 */

#include "taglib_live.h"

#include "core/switchable_stream.h"
#include "core/vector_stream.h"
#include "core/windowed_stream.h"
#include "taglib_asf_multi_value.h"
#include "taglib_id3_duplicate.h"
#include "taglib_id3v1_comment.h"
#include "taglib_id3v2_encoding.h"
#include "taglib_id3v2_frames.h"
#include "taglib_intpair.h"
#include "taglib_live_bridge.h"
#include "taglib_live_property_delta.h"
#include "taglib_mp4_genre.h"
#include "taglib_mp4_properties.h"
#include "taglib_shim_common.h"

#include <apetag.h>
#include <audioproperties.h>
#include <fileref.h>
#include <flacfile.h>
#include <id3v1tag.h>
#include <id3v2tag.h>
#include <mpegfile.h>
#include <mp4file.h>
#include <tfile.h>
#include <tfilestream.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <array>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>


namespace taglib_live {

namespace {

enum class ScalarKind { Title, Artist, Album, Comment, Genre, Year, Track };

struct ScalarEntry {
    const char* name;
    ScalarKind kind;
};

constexpr ScalarEntry kScalars[] = {
    {"title", ScalarKind::Title},     {"artist", ScalarKind::Artist},
    {"album", ScalarKind::Album},     {"comment", ScalarKind::Comment},
    {"genre", ScalarKind::Genre},     {"year", ScalarKind::Year},
    {"track", ScalarKind::Track},
};

std::string toUtf8(const TagLib::String& s) { return s.to8Bit(true); }

constexpr size_t kId3v1CommentSize = taglib_wasm::kId3v1CommentSize;

bool writePathBytes(const char* path, const std::vector<char>& bytes) {
    // A zero-byte write is never success: the destination would be truncated.
    if (bytes.empty()) return false;
    std::FILE* file = std::fopen(path, "wb");
    if (file == nullptr) return false;
    const size_t wrote = std::fwrite(bytes.data(), 1, bytes.size(), file);
    const bool flushed = std::fflush(file) == 0;
    return std::fclose(file) == 0 && flushed && wrote == bytes.size();
}

/** Read the whole file into memory; empty vector on failure. */
std::vector<char> readPathBytes(const char* path) {
    std::vector<char> out;
    std::FILE* file = std::fopen(path, "rb");
    if (file == nullptr) return out;
    if (std::fseek(file, 0, SEEK_END) == 0) {
        const long size = std::ftell(file);
        if (size > 0 && std::fseek(file, 0, SEEK_SET) == 0) {
            out.resize(static_cast<size_t>(size));
            const size_t got = std::fread(out.data(), 1, out.size(), file);
            if (got != out.size()) out.clear();
        }
    }
    std::fclose(file);
    return out;
}

bool isMp4Bytes(std::span<const char> bytes) {
    return bytes.size() >= 12 && std::memcmp(bytes.data() + 4, "ftyp", 4) == 0;
}

TagLib::StringList toValues(const std::string& value) {
    TagLib::StringList values;
    if (!value.empty())
        values.append(TagLib::String(value, TagLib::String::UTF8));
    return values;
}

/**
 * Parse `stream` into `ref`/`mp4`. Content detection runs exactly as the read
 * boundary does it: the boundary's format detector first (the only route to
 * the tracker modules and a named format class), then FileRef.
 */
bool adoptStream(TagLib::IOStream* stream, std::span<const char> bytes,
                 bool* mp4, std::unique_ptr<TagLib::FileRef>* ref) {
    if (stream == nullptr || bytes.empty()) return false;
    stream->seek(0, TagLib::IOStream::Beginning);

    if (isMp4Bytes(bytes)) {
        std::unique_ptr<TagLib::MP4::File> file(
            new TagLib::MP4::File(stream));
        if (file->isValid()) {
            taglib_wasm::resolve_mp4_genre_precedence(file.get());
            *mp4 = true;
            *ref = std::make_unique<TagLib::FileRef>(file.release());
            return true;
        }
    }

    const tl_format format = tl_detect_format(
        reinterpret_cast<const uint8_t*>(bytes.data()), bytes.size());
    if (format != TL_FORMAT_AUTO) {
        std::unique_ptr<TagLib::File> file(
            create_file_for_format(format, stream));
        if (file != nullptr && file->isValid()) {
            taglib_wasm::resolve_mp4_genre_precedence(file.get());
            *mp4 = dynamic_cast<TagLib::MP4::File*>(file.get()) != nullptr;
            *ref = std::make_unique<TagLib::FileRef>(file.release());
            return true;
        }
    }

    std::unique_ptr<TagLib::FileRef> fallback =
        std::make_unique<TagLib::FileRef>(stream);
    if (fallback->isNull() || fallback->file() == nullptr ||
        !fallback->file()->isValid()) {
        return false;
    }
    taglib_wasm::resolve_mp4_genre_precedence(fallback->file());
    *mp4 = dynamic_cast<TagLib::MP4::File*>(fallback->file()) != nullptr;
    *ref = std::move(fallback);
    return true;
}

} // namespace

LiveFile::~LiveFile() = default;

bool LiveFile::isValid() const {
    return ref_ != nullptr && !ref_->isNull() && ref_->file() != nullptr &&
           ref_->file()->isValid();
}

void LiveFile::invalidate() {
    ref_.reset();
    stream_.reset();
    pathStream_.reset();
    window_.reset();
    detached_ = false;
    rawMappedFrameIds_.clear();
    id3v1CommentEditable_ = true;
    id3v2Comment_.clear();
    id3v2Track_ = 0;
}

bool LiveFile::adopt(TagLib::File* file) {
    if (file == nullptr) return false;
    if (!file->isValid()) {
        delete file;
        return false;
    }
    taglib_wasm::resolve_mp4_genre_precedence(file);
    ref_ = std::make_unique<TagLib::FileRef>(file);
    mp4_ = dynamic_cast<TagLib::MP4::File*>(ref_->file()) != nullptr;
    return true;
}

std::unique_ptr<LiveFile> LiveFile::openBuffer(std::span<const char> bytes) {
    if (bytes.empty()) return nullptr;
    auto stream = std::make_unique<taglib_wasm::VectorStream>(bytes);
    bool mp4 = false;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptStream(stream.get(), bytes, &mp4, &ref)) return nullptr;
    std::unique_ptr<LiveFile> live(new LiveFile());
    live->mp4_ = mp4;
    live->ref_ = std::move(ref);
    live->stream_ = std::move(stream);
    live->resetId3Tracking();
    return live;
}

std::unique_ptr<LiveFile> LiveFile::openPath(const char* path) {
    if (path == nullptr || path[0] == '\0') return nullptr;
    std::unique_ptr<LiveFile> live(new LiveFile());
    live->fromPath_ = true;
    live->path_ = path;
    // Caller-owned so a first distinct-target save can detach the bytes into a
    // private stream without re-establishing (and reparsing) the file. The
    // FileStream is the initial delegate, so ordinary saves still go to disk
    // and the name keeps extension detection (fileref.cpp:593-614).
    live->pathStream_ = std::make_unique<taglib_wasm::SwitchableStream>(
        std::make_unique<TagLib::FileStream>(TagLib::FileName(path)));
    live->ref_ = std::make_unique<TagLib::FileRef>(live->pathStream_.get());
    if (live->ref_->isNull() || live->ref_->file() == nullptr ||
        !live->ref_->file()->isValid())
        return nullptr;
    taglib_wasm::resolve_mp4_genre_precedence(live->ref_->file());
    live->mp4_ = dynamic_cast<TagLib::MP4::File*>(live->ref_->file()) != nullptr;
    live->resetId3Tracking();
    return live;
}

std::unique_ptr<LiveFile> LiveFile::openWindow(std::span<const char> head,
                                               std::span<const char> tail,
                                               size_t gapSize) {
    if (head.empty()) return nullptr;
    auto window =
        std::make_unique<taglib_wasm::WindowedStream>(head, tail, gapSize);
    bool mp4 = false;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptStream(window.get(), head, &mp4, &ref)) return nullptr;
    std::unique_ptr<LiveFile> live(new LiveFile());
    live->window_ = std::move(window);
    live->mp4_ = mp4;
    live->ref_ = std::move(ref);
    live->resetId3Tracking();
    return live;
}

bool LiveFile::detachBacking() {
    if (!fromPath_) return false;
    if (detached_) return true;
    if (pathStream_ == nullptr) return false;
    // Copy through the OPEN stream, not the path: the stream is bound to the
    // inode the parsed object describes, while the path may name a replacement.
    const TagLib::offset_t position = pathStream_->tell();
    const TagLib::offset_t length = pathStream_->length();
    if (length <= 0) return false;
    std::vector<char> bytes(static_cast<size_t>(length));
    pathStream_->seek(0, TagLib::IOStream::Beginning);
    size_t got = 0;
    while (got < bytes.size()) {
        const TagLib::ByteVector chunk =
            pathStream_->readBlock(bytes.size() - got);
        if (chunk.isEmpty()) break;
        std::memcpy(bytes.data() + got, chunk.data(), chunk.size());
        got += chunk.size();
    }
    pathStream_->seek(position, TagLib::IOStream::Beginning);
    if (got != bytes.size()) return false;
    pathStream_->switchToMemory(std::move(bytes));
    detached_ = true;
    return true;
}

bool LiveFile::reparseDetached() {
    auto* memory = pathStream_ != nullptr ? pathStream_->memory() : nullptr;
    if (memory == nullptr) return false;
    const std::span<const char> bytes(memory->bufData(), memory->bufSize());
    auto fresh = std::make_unique<taglib_wasm::VectorStream>(bytes);
    bool mp4 = false;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptStream(fresh.get(), bytes, &mp4, &ref)) return false;
    mp4_ = mp4;
    ref_ = std::move(ref);
    pathStream_->replaceMemory(std::move(fresh));
    return true;
}

bool LiveFile::reparseWindow() {
    if (window_ == nullptr || ref_ == nullptr) return false;
    const bool mpeg =
        dynamic_cast<TagLib::MPEG::File*>(ref_->file()) != nullptr;
    const bool flac =
        dynamic_cast<TagLib::FLAC::File*>(ref_->file()) != nullptr;
    auto fresh = std::make_unique<taglib_wasm::WindowedStream>(
        window_->headCopy(), window_->tailCopy(), window_->gapSize());
    fresh->seek(0, TagLib::IOStream::Beginning);
    std::unique_ptr<TagLib::File> file;
    if (mpeg) {
        file.reset(new TagLib::MPEG::File(fresh.get()));
    } else if (flac) {
        file.reset(new TagLib::FLAC::File(fresh.get()));
    } else {
        return false;
    }
    if (!file->isValid()) return false;
    taglib_wasm::resolve_mp4_genre_precedence(file.get());
    auto ref = std::make_unique<TagLib::FileRef>(file.release());
    ref_ = std::move(ref);
    mp4_ = false;
    window_ = std::move(fresh);
    return true;
}

std::span<const char> LiveFile::windowHead() const {
    return window_ != nullptr
               ? std::span<const char>(window_->headData(),
                                       window_->headSize())
               : std::span<const char>();
}

std::span<const char> LiveFile::windowTail() const {
    return window_ != nullptr ? window_->tailSpan()
                              : std::span<const char>();
}

size_t LiveFile::windowGapSize() const {
    return window_ != nullptr ? window_->gapSize() : 0;
}

std::span<const char> LiveFile::residentBytes() const {
    if (window_ != nullptr) return window_->tailSpan();
    if (detached_ && pathStream_ != nullptr) {
        const auto* memory = pathStream_->memory();
        if (memory == nullptr) return {};
        return std::span<const char>(memory->bufData(), memory->bufSize());
    }
    if (!fromPath_ && stream_ != nullptr) {
        return std::span<const char>(stream_->bufData(), stream_->bufSize());
    }
    return {};
}

std::span<char> LiveFile::mutableResidentBytes() {
    if (window_ != nullptr) return window_->mutableTailSpan();
    if (detached_ && pathStream_ != nullptr) {
        auto* memory = pathStream_->memory();
        if (memory == nullptr) return {};
        return std::span<char>(memory->mutableBufData(), memory->bufSize());
    }
    if (!fromPath_ && stream_ != nullptr) {
        return std::span<char>(stream_->mutableBufData(), stream_->bufSize());
    }
    return {};
}

bool LiveFile::reparseBuffer() {
    if (stream_ == nullptr) return false;
    auto fresh = std::make_unique<taglib_wasm::VectorStream>(
        std::span<const char>(stream_->bufData(), stream_->bufSize()));
    const std::span<const char> bytes(fresh->bufData(), fresh->bufSize());
    bool mp4 = false;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptStream(fresh.get(), bytes, &mp4, &ref)) return false;
    mp4_ = mp4;
    ref_ = std::move(ref);
    stream_ = std::move(fresh);
    return true;
}

bool LiveFile::reparsePath() {
    // Parse through the caller-owned stream: a FileRef(path) here would open a
    // second stream and leave pathStream_ pointing at the pre-save bytes.
    auto ref = std::make_unique<TagLib::FileRef>(pathStream_.get());
    if (ref->isNull() || ref->file() == nullptr || !ref->file()->isValid())
        return false;
    taglib_wasm::resolve_mp4_genre_precedence(ref->file());
    mp4_ = dynamic_cast<TagLib::MP4::File*>(ref->file()) != nullptr;
    ref_ = std::move(ref);
    return true;
}

void LiveFile::resetId3Tracking() {
    const taglib_wasm::Id3CommentTrack pair =
        taglib_wasm::read_id3v2_comment_track(
            ref_ != nullptr ? ref_->file() : nullptr);
    id3v2Comment_ = pair.comment;
    id3v2Track_ = pair.track;
}

/**
 * A comment or track change may legitimately re-render ID3v1's 30-byte
 * comment as the v1.1 28+NUL+track layout, so the v1.0 restore must stand
 * down. A title/artist/album/genre edit leaves both values alone.
 */
void LiveFile::noteTagMutation() {
    const taglib_wasm::Id3CommentTrack pair =
        taglib_wasm::read_id3v2_comment_track(
            ref_ != nullptr ? ref_->file() : nullptr);
    if (pair.comment != id3v2Comment_ || pair.track != id3v2Track_)
        id3v1CommentEditable_ = false;
    id3v2Comment_ = pair.comment;
    id3v2Track_ = pair.track;
}

/**
 * Note the property fields an operation named, before comparing tag values.
 *
 * The comparison in noteTagMutation() cannot see an explicit clear when the
 * ID3v2 field was already empty: the caller's `removeProperty("COMMENT")`
 * changes only ID3v1, and the captured 30-byte comment would then be restored
 * over the clear. The named field is the fact, so it decides.
 */
void LiveFile::noteFieldsWritten(const std::set<std::string>& keys) {
    if (keys.count("COMMENT") != 0 || keys.count("TRACKNUMBER") != 0)
        id3v1CommentEditable_ = false;
    noteTagMutation();
}

std::optional<std::string> LiveFile::scalar(const char* field) const {
    if (field == nullptr || !isValid()) return std::nullopt;
    TagLib::Tag* tag = ref_->tag();
    if (tag == nullptr) return std::nullopt;

    for (const auto& entry : kScalars) {
        if (std::strcmp(field, entry.name) != 0) continue;
        switch (entry.kind) {
        case ScalarKind::Title:
            return toUtf8(tag->title());
        case ScalarKind::Artist:
            return toUtf8(tag->artist());
        case ScalarKind::Album:
            return toUtf8(tag->album());
        case ScalarKind::Comment:
            return toUtf8(tag->comment());
        case ScalarKind::Genre:
            return toUtf8(tag->genre());
        case ScalarKind::Year: {
            const unsigned int year = tag->year();
            if (year == 0) return std::nullopt;
            return std::to_string(year);
        }
        case ScalarKind::Track: {
            const unsigned int track = tag->track();
            if (track == 0) return std::nullopt;
            return std::to_string(track);
        }
        }
    }
    return std::nullopt;
}

bool LiveFile::setScalar(const char* field, std::string_view value) {
    if (field == nullptr || !isValid()) return false;
    TagLib::Tag* tag = ref_->tag();
    if (tag == nullptr) return false;

    const std::string text(value);
    const TagLib::String stringValue(text, TagLib::String::UTF8);
    const unsigned int number =
        static_cast<unsigned int>(std::strtoul(text.c_str(), nullptr, 10));

    for (const auto& entry : kScalars) {
        if (std::strcmp(field, entry.name) != 0) continue;
        const char* frame = nullptr;
        switch (entry.kind) {
        case ScalarKind::Title:
            tag->setTitle(stringValue);
            frame = "TIT2";
            break;
        case ScalarKind::Artist:
            tag->setArtist(stringValue);
            frame = "TPE1";
            break;
        case ScalarKind::Album:
            tag->setAlbum(stringValue);
            frame = "TALB";
            break;
        case ScalarKind::Comment:
            return setProperty("COMMENT", text);
        case ScalarKind::Genre:
            tag->setGenre(stringValue);
            frame = "TCON";
            break;
        case ScalarKind::Year:
            tag->setYear(number);
            frame = "TDRC";
            break;
        case ScalarKind::Track:
            tag->setTrack(number);
            frame = "TRCK";
            break;
        }
        taglib_wasm::force_text_frame_utf8(ref_->file(), frame);
        if (entry.kind == ScalarKind::Track) id3v1CommentEditable_ = false;
        noteTagMutation();
        return true;
    }
    return false;
}

bool LiveFile::setProperty(const char* key, std::string_view value) {
    if (key == nullptr || !isValid()) return false;
    const std::string text(value);
    const std::string name(key);
    TagLib::File* file = ref_->file();

    if (mp4_) {
        TagLib::PropertyMap map;
        map[TagLib::String(name, TagLib::String::UTF8)] = toValues(text);
        taglib_wasm::apply_mp4_written_properties(file, map, {});
        noteTagMutation();
        return true;
    }
    // A DELTA: one key reaches the physical owner(s) that can hold it, and
    // no other field of any tag is rebuilt. DATE/TRACKNUMBER keep their raw
    // strings and COMMENT keeps the described-COMM guard in the engine.
    TagLib::PropertyMap map;
    map[TagLib::String(name, TagLib::String::UTF8)] = toValues(text);
    if (taglib_wasm::uses_intpair_format(file)) {
        // A total-only write needs the numerator it pairs with, exactly as
        // the adapter's engine supplies it; without one the fold writes
        // "0/total".
        if (name == "TRACKTOTAL" || name == "DISCTOTAL") {
            const char* rawKey =
                name == "TRACKTOTAL" ? "TRACKNUMBER" : "DISCNUMBER";
            const TagLib::PropertyMap live = file->properties();
            auto numerator = live.find(rawKey);
            if (numerator != live.end()) map[rawKey] = numerator->second;
        }
        taglib_wasm::merge_intpair_properties(map);
    }
    taglib_wasm::apply_live_property_delta(file, map);
    noteFieldsWritten({name});
    return true;
}

tl_error_code LiveFile::applyWriteMap(std::span<const uint8_t> msgpack) {
    if (!isValid()) return TL_ERROR_INVALID_INPUT;
    std::set<std::string> written;
    std::set<std::string> removed;
    std::set<std::string> writtenKeys;
    const tl_error_code rc =
        taglib_wasm::apply_live_write_map(ref_->file(), msgpack, &written,
                                          &removed, &writtenKeys);
    for (const auto& id : removed) rawMappedFrameIds_.erase(id);
    for (const auto& id : written) rawMappedFrameIds_.insert(id);
    noteFieldsWritten(writtenKeys);
    return rc;
}

tl_error_code LiveFile::setPropertiesMap(std::span<const uint8_t> msgpack) {
    if (!isValid()) return TL_ERROR_INVALID_INPUT;
    std::set<std::string> writtenKeys;
    const tl_error_code rc =
        taglib_wasm::apply_live_property_map(ref_->file(), msgpack,
                                             &writtenKeys);
    noteFieldsWritten(writtenKeys);
    return rc;
}

bool LiveFile::setLyrics(const std::vector<std::string>& texts) {
    if (!isValid()) return false;
    TagLib::StringList values;
    for (const auto& text : texts)
        values.append(TagLib::String(text, TagLib::String::UTF8));
    TagLib::File* file = ref_->file();
    if (mp4_) {
        TagLib::PropertyMap map;
        map[TagLib::String("LYRICS")] = values;
        taglib_wasm::apply_mp4_written_properties(file, map, {});
    } else {
        // LYRICS only: a clear is an empty list, and the engine erases the
        // key from the owner that can hold it.
        TagLib::PropertyMap map;
        map[TagLib::String("LYRICS")] = values;
        taglib_wasm::apply_live_property_delta(file, map);
    }
    noteTagMutation();
    return true;
}

bool LiveFile::stripId3Tags(bool v1, bool v2) {
    if (!isValid()) return false;
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(ref_->file());
    if (flac == nullptr) return true;  // No-op on every other format.
    int mask = 0;
    if (v1) mask |= TagLib::FLAC::File::ID3v1;
    if (v2) mask |= TagLib::FLAC::File::ID3v2;
    if (mask != 0) flac->strip(mask);
    return true;
}

tl_error_code LiveFile::readId3v2Frames(const char* id, uint8_t** outBuf,
                                        size_t* outSize) const {
    if (!isValid() || outBuf == nullptr || outSize == nullptr)
        return TL_ERROR_INVALID_INPUT;
    try {
        return read_id3v2_frames_to_msgpack(ref_->file(), id, outBuf, outSize);
    } catch (const std::exception&) {
        return TL_ERROR_PARSE_FAILED;
    }
}

bool LiveFile::save(const SaveOptions& options) { return save(options, true); }

bool LiveFile::saveToBacking(const SaveOptions& options) {
    // A buffer handle already writes into private bytes; a path handle must
    // detach first so the source is never saved, only read for its bytes.
    if (fromPath_ && !detached_ && !detachBacking()) return false;
    return save(options, false);
}

bool LiveFile::save(const SaveOptions& options, bool publish) {
    if (!isValid()) return false;

    // Save-preservation policy. Both rules exist because TagLib's save is not
    // byte-preserving on its own; they are the same rules the snapshot model
    // carried, not additions the live model makes unnecessary.
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(ref_->file());
    // Never capture for an explicit removal: no TAG block may survive to
    // restore into, and writing the captured bytes would land in audio.
    const bool removingId3v1 = options.explicitAny() && options.id3v1Mode == 2;
    std::optional<std::array<char, kId3v1CommentSize>> comment30;
    if (mpeg != nullptr && id3v1CommentEditable_ && !removingId3v1) {
        bool captured = true;
        const std::span<const char> resident = residentBytes();
        if (!resident.empty()) {
            // Memory, detached or windowed: the trailer is the resident end.
            comment30 = taglib_wasm::capture_id3v1_comment(resident);
        } else if (fromPath_) {
            captured = taglib_wasm::capture_id3v1_comment_path(path_.c_str(),
                                                               comment30);
        } else {
            captured = false;
        }
        if (!captured) {
            // An unreadable footer is never a reason to save blind: the
            // v1.0 comment would be silently truncated by the render, and a
            // failed read must never become write input. Nothing has been
            // written yet, so the parsed object is still current: keep it and
            // let a retry work once the footer is readable.
            return false;
        }
    }

    // ASF multi-value attributes are left-rotated by TagLib's render+parse
    // (taglib-ilrg); restore the caller's order after the save. The guard
    // must destruct before the reparse frees the file it references.
    std::optional<taglib_wasm::ASFMultiValueRotationGuard> asfGuard;
    asfGuard.emplace(ref_->file());
    // The window latches any operation that needed the opaque gap. Begin a
    // fresh save so an open-time probe cannot decide this save's verdict.
    if (window_ != nullptr) window_->beginSave();
    bool saved = false;
    if (mpeg == nullptr) {
        saved = ref_->save();
    } else if (options.explicitAny()) {
        const auto version = options.id3v2Version == 3 ? TagLib::ID3v2::v3
                                                       : TagLib::ID3v2::v4;
        switch (options.id3v1Mode) {
        case 2:  // remove: strip ID3v1, then write ID3v2 only
            mpeg->strip(TagLib::MPEG::File::ID3v1);
            saved = mpeg->save(TagLib::MPEG::File::ID3v2,
                               TagLib::File::StripNone, version,
                               TagLib::File::DoNotDuplicate);
            break;
        case 1:  // keep: write ID3v2 only, leaving ID3v1/APE untouched
            saved = mpeg->save(TagLib::MPEG::File::ID3v2,
                               TagLib::File::StripNone, version,
                               TagLib::File::DoNotDuplicate);
            break;
        case 0:
        default:  // write: sync ID3v1 from ID3v2
            if (!rawMappedFrameIds_.empty()) {
                saved = mpeg->save(TagLib::MPEG::File::AllTags,
                                   TagLib::File::StripOthers, version,
                                   TagLib::File::DoNotDuplicate);
            } else if (taglib_wasm::id3_duplicate_would_destroy(mpeg)) {
                taglib_wasm::duplicate_id3_tags_losslessly(mpeg);
                saved = mpeg->save(TagLib::MPEG::File::AllTags,
                                   TagLib::File::StripOthers, version,
                                   TagLib::File::DoNotDuplicate);
            } else {
                saved = mpeg->save(TagLib::MPEG::File::AllTags,
                                   TagLib::File::StripOthers, version,
                                   TagLib::File::Duplicate);
            }
            break;
        }
    } else {
        // Two separate reasons to suppress TagLib's Duplicate pass, handled in
        // this order because they are not interchangeable:
        //  - taglib-b67: a raw write to an ID3v1-mapped frame is unreadable to
        //    the typed getters, so ANY sync would clobber it;
        //  - taglib-9m0w: a hidden numeric value is deleted by the pass, so run
        //    the sync losslessly instead.
        if (!rawMappedFrameIds_.empty() ||
            taglib_wasm::id3_duplicate_would_destroy(mpeg)) {
            if (rawMappedFrameIds_.empty())
                taglib_wasm::duplicate_id3_tags_losslessly(mpeg);
            saved = mpeg->save(TagLib::MPEG::File::AllTags,
                               TagLib::File::StripOthers, TagLib::ID3v2::v4,
                               TagLib::File::DoNotDuplicate);
        } else {
            saved = ref_->save();
        }
    }
    asfGuard.reset();
    // TagLib's mutation methods return void and a writer can return true over a
    // refused mutation, so the stream's latch, not `saved`, is the truth.
    if (saved && window_ != nullptr) saved = window_->endSave();
    if (!saved) {
        // TagLib may have written part of the file before failing; the parsed
        // object is not provably current, so it must never be reused.
        invalidate();
        return false;
    }

    // TagLib's writes are stdio-buffered: the bytes reach the disk when the
    // file object closes. Close it before anything reads the path back, or
    // the ID3v1 comment patch and the reparse below both see the PRE-save
    // bytes. That stale reparse is what let a later save append a second
    // ID3v1 block and skip an ID3v1 strip (the on-disk location was unknown
    // to the new object). The stream is caller-owned, so closing it is OUR
    // job: replacing the delegate drops (and thus flushes) the old FileStream
    // before anything reads or patches the path. Emscripten's buffer handle
    // has the same lifetime rule even though a VectorStream needs no flush.
    ref_.reset();
    if (fromPath_ && !detached_ && pathStream_ != nullptr) {
        pathStream_->replaceDelegate(std::make_unique<TagLib::FileStream>(
            TagLib::FileName(path_.c_str())));
    }

    if (comment30.has_value()) {
        const std::span<char> mutableResident = mutableResidentBytes();
        if (!mutableResident.empty()) {
            // Checked shared primitive: the TAG block must still be there.
            taglib_wasm::restore_id3v1_comment(mutableResident, *comment30);
        } else if (fromPath_ &&
                   taglib_wasm::restore_id3v1_comment_path(path_.c_str(),
                                                          *comment30)) {
            // Bounded in-place patch through a checked read/write stream; a
            // failed read never becomes write input.
        } else {
            invalidate();
            return false;
        }
    }

    // A detached path backing is private: an ordinary save publishes it to the
    // origin, while a save-as publishes the requested destination through its
    // caller. The bytes are complete and settled either way.
    if (detached_ && publish) {
        if (!writePathBytes(path_.c_str(), buffer())) {
            invalidate();
            return false;
        }
    }

    // Upstream MP4::Tag::saveExisting leaves the ilst offset stale, so a
    // second save on the same object writes at the old location. Reparsing
    // after every save also gives the handle the state a reopen would: TagLib
    // may normalize a written value, and path mode must see the disk.
    bool reparsed = false;
    if (window_ != nullptr) {
        reparsed = reparseWindow();
    } else if (detached_) {
        reparsed = reparseDetached();
    } else if (fromPath_) {
        reparsed = reparsePath();
    } else {
        reparsed = reparseBuffer();
    }
    if (!reparsed) {
        // A save whose replacement handle cannot be built is not a success.
        invalidate();
        return false;
    }
    rawMappedFrameIds_.clear();
    id3v1CommentEditable_ = true;
    resetId3Tracking();
    return true;
}

std::vector<char> LiveFile::buffer() const {
    // A detached backing outlives the parsed object by design: the publish
    // step runs after ref_ is released so the written bytes are complete.
    if (window_ != nullptr) return {};  // A spliced image is never the file.
    if (detached_ && pathStream_ != nullptr) {
        const auto* memory = pathStream_->memory();
        if (memory == nullptr) return {};
        return std::vector<char>(memory->bufData(),
                                 memory->bufData() + memory->bufSize());
    }
    if (fromPath_) return readPathBytes(path_.c_str());
    if (stream_ == nullptr) return {};
    return std::vector<char>(stream_->bufData(),
                             stream_->bufData() + stream_->bufSize());
}

std::optional<AudioProps> LiveFile::audioProperties() const {
    if (!isValid()) return std::nullopt;
    TagLib::AudioProperties* props = ref_->file()->audioProperties();
    if (props == nullptr) return std::nullopt;
    AudioProps out;
    out.lengthMs = static_cast<uint32_t>(props->lengthInMilliseconds());
    out.bitrate = props->bitrate();
    out.sampleRate = props->sampleRate();
    out.channels = props->channels();
    return out;
}

tl_error_code LiveFile::encodeState(uint8_t** outBuf, size_t* outSize) const {
    if (!isValid()) return TL_ERROR_INVALID_INPUT;
    return taglib_wasm::encode_snapshot(ref_->file(), outBuf, outSize);
}

} // namespace taglib_live
