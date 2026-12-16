/**
 * @fileoverview Live TagLib handle: the parsed file object is the state.
 *
 * Reads project the live object; writes call TagLib setters directly and
 * apply the structured channel helpers; save calls File::save() (or the MPEG
 * save mask selected by SaveOptions) and reparses the rendered bytes.
 */

#include "taglib_live.h"

#include "core/switchable_stream.h"
#include "core/vector_stream.h"
#include "taglib_id3v2_frames.h"
#include "taglib_live_bridge.h"
#include "taglib_select.h"
#include "taglib_tag_scalar.h"

#include <apetag.h>
#include <fileref.h>
#include <flacfile.h>
#include <mpegfile.h>
#include <mp4file.h>
#include <tfile.h>
#include <tfilestream.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <limits>
#include <vector>

namespace taglib_live {

namespace {

/**
 * Decode the canonical non-negative decimal integer the shared JS setter sends
 * for year/track. Rejects any other spelling instead of coercing (the public
 * setter owns normalization so both bindings receive the same value).
 */
bool parseUnsignedField(const std::string& text, unsigned int& out) {
    if (text.empty()) return false;
    const unsigned long long max =
        std::numeric_limits<unsigned int>::max();
    unsigned long long value = 0;
    for (char c : text) {
        if (c < '0' || c > '9') return false;
        const unsigned digit = static_cast<unsigned>(c - '0');
        if (value > (max - digit) / 10) return false;
        value = value * 10 + digit;
    }
    out = static_cast<unsigned int>(value);
    return true;
}

bool adoptSelected(TagLib::IOStream* stream, const char* filenameHint,
                   tl_format* format,
                   std::unique_ptr<TagLib::FileRef>* ref) {
    if (stream == nullptr) return false;
    taglib_wasm::SelectedFile selected =
        taglib_wasm::select_file(stream, filenameHint);
    if (selected.ref == nullptr || selected.ref->isNull() ||
        selected.ref->file() == nullptr || !selected.ref->file()->isValid()) {
        return false;
    }
    *format = selected.format;
    *ref = std::move(selected.ref);
    return true;
}

} // namespace

LiveFile::~LiveFile() = default;

bool LiveFile::isValid() const {
    return ref_ != nullptr && !ref_->isNull() && ref_->file() != nullptr &&
           ref_->file()->isValid();
}

bool LiveFile::isMp4() const {
    return ref_ != nullptr && ref_->file() != nullptr &&
           dynamic_cast<TagLib::MP4::File*>(ref_->file()) != nullptr;
}

void LiveFile::invalidate() {
    ref_.reset();
    stream_.reset();
    pathStream_.reset();
    window_.reset();
    detached_ = false;
    format_ = TL_FORMAT_AUTO;
}

std::unique_ptr<LiveFile> LiveFile::openBuffer(std::span<const char> bytes,
                                               const char* filenameHint) {
    if (bytes.empty()) return nullptr;
    auto stream = std::make_unique<taglib_wasm::VectorStream>(bytes);
    tl_format format = TL_FORMAT_AUTO;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptSelected(stream.get(), filenameHint, &format, &ref))
        return nullptr;
    std::unique_ptr<LiveFile> live(new LiveFile());
    live->format_ = format;
    live->ref_ = std::move(ref);
    live->stream_ = std::move(stream);
    return live;
}

std::unique_ptr<LiveFile> LiveFile::openBufferAs(std::span<const char> bytes,
                                                 tl_format format) {
    if (bytes.empty() || format == TL_FORMAT_AUTO) return nullptr;
    auto stream = std::make_unique<taglib_wasm::VectorStream>(bytes);
    std::unique_ptr<TagLib::FileRef> ref =
        taglib_wasm::reselect_file(stream.get(), format);
    if (ref == nullptr || ref->isNull() || ref->file() == nullptr ||
        !ref->file()->isValid()) {
        return nullptr;
    }
    std::unique_ptr<LiveFile> live(new LiveFile());
    live->format_ = format;
    live->ref_ = std::move(ref);
    live->stream_ = std::move(stream);
    return live;
}

std::unique_ptr<LiveFile> LiveFile::openWindowAs(std::span<const char> head,
                                                 std::span<const char> tail,
                                                 std::int64_t totalSize,
                                                 tl_format format) {
    if (head.empty() || format == TL_FORMAT_AUTO || totalSize <= 0 ||
        totalSize < static_cast<std::int64_t>(head.size() + tail.size())) {
        return nullptr;
    }
    auto window = std::make_unique<taglib_wasm::WindowStream>(
        head, tail, static_cast<TagLib::offset_t>(totalSize));
    std::unique_ptr<TagLib::FileRef> ref =
        taglib_wasm::reselect_file(window.get(), format);
    if (ref == nullptr || ref->isNull() || ref->file() == nullptr ||
        !ref->file()->isValid()) {
        return nullptr;
    }
    std::unique_ptr<LiveFile> live(new LiveFile());
    live->format_ = format;
    live->ref_ = std::move(ref);
    live->window_ = std::move(window);
    return live;
}

std::unique_ptr<LiveFile> LiveFile::openWindow(std::span<const char> head,
                                               std::span<const char> tail,
                                               std::int64_t totalSize,
                                               const char* filenameHint) {
    if (head.empty()) return nullptr;
    if (totalSize <= 0 ||
        totalSize < static_cast<std::int64_t>(head.size() + tail.size())) {
        return nullptr;
    }
    auto window = std::make_unique<taglib_wasm::WindowStream>(
        head, tail, static_cast<TagLib::offset_t>(totalSize));
    tl_format format = TL_FORMAT_AUTO;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptSelected(window.get(), filenameHint, &format, &ref))
        return nullptr;
    std::unique_ptr<LiveFile> live(new LiveFile());
    live->format_ = format;
    live->ref_ = std::move(ref);
    live->window_ = std::move(window);
    return live;
}

std::unique_ptr<LiveFile> LiveFile::openPath(const char* path) {
    if (path == nullptr || path[0] == '\0') return nullptr;
    std::unique_ptr<LiveFile> live(new LiveFile());
    // The stream is caller-owned; SwitchableStream keeps the parsed object
    // stable while a save detaches the delegate into private bytes.
    live->pathStream_ = std::make_unique<taglib_wasm::SwitchableStream>(
        std::make_unique<TagLib::FileStream>(TagLib::FileName(path), true));
    if (!live->pathStream_->isOpen()) return nullptr;
    tl_format format = TL_FORMAT_AUTO;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptSelected(live->pathStream_.get(), path, &format, &ref)) {
        return nullptr;
    }
    live->format_ = format;
    live->ref_ = std::move(ref);
    return live;
}

bool LiveFile::detachBacking() {
    if (pathStream_ == nullptr) return false;
    if (detached_) return true;
    // Copy through the OPEN stream, not the path: the stream is bound to the
    // inode the parsed object describes, while the path may name a replacement.
    const TagLib::offset_t position = pathStream_->tell();
    const TagLib::offset_t length = pathStream_->length();
    if (length <= 0) return false;
    std::vector<char> bytes(static_cast<size_t>(length));
    pathStream_->seek(0, TagLib::IOStream::Beginning);
    size_t got = 0;
    // Bounded chunks: File::readBlock allocates a temporary ByteVector of the
    // requested size, so asking for the whole recording doubles peak memory.
    constexpr size_t kDetachChunk = 64 * 1024;
    while (got < bytes.size()) {
        const size_t want = std::min(bytes.size() - got, kDetachChunk);
        const TagLib::ByteVector chunk = pathStream_->readBlock(want);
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

std::span<const char> LiveFile::residentBytes() const {
    if (detached_ && pathStream_ != nullptr) {
        const auto* memory = pathStream_->memory();
        if (memory == nullptr) return {};
        return std::span<const char>(memory->bufData(), memory->bufSize());
    }
    if (window_ != nullptr) return {};
    if (stream_ == nullptr) return {};
    return std::span<const char>(stream_->bufData(), stream_->bufSize());
}

bool LiveFile::reparseBuffer() {
    if (stream_ == nullptr) return false;
    // Transfer the resident storage into the fresh stream instead of copying
    // the whole recording for every reparse.
    std::vector<char> resident = stream_->takeBuffer();
    auto fresh =
        std::make_unique<taglib_wasm::VectorStream>(std::move(resident));
    std::unique_ptr<TagLib::FileRef> ref =
        taglib_wasm::reselect_file(fresh.get(), format_);
    if (ref == nullptr || ref->isNull() || ref->file() == nullptr ||
        !ref->file()->isValid()) {
        return false;
    }
    ref_ = std::move(ref);
    stream_ = std::move(fresh);
    return true;
}

bool LiveFile::reparseDetached() {
    auto* memory = pathStream_ != nullptr ? pathStream_->memory() : nullptr;
    if (memory == nullptr) return false;
    // The detached delegate already holds the rendered bytes: reparse through
    // the same stream in place, no copy and no replacement VectorStream.
    std::unique_ptr<TagLib::FileRef> ref =
        taglib_wasm::reselect_file(pathStream_.get(), format_);
    if (ref == nullptr || ref->isNull() || ref->file() == nullptr ||
        !ref->file()->isValid()) {
        return false;
    }
    ref_ = std::move(ref);
    return true;
}

bool LiveFile::setScalar(const char* field, std::string_view value) {
    if (field == nullptr || !isValid()) return false;
    TagLib::Tag* tag = ref_->tag();
    if (tag == nullptr) return false;

    const std::string text(value);
    const TagLib::String stringValue(text, TagLib::String::UTF8);
    if (std::strcmp(field, "title") == 0) {
        tag->setTitle(stringValue);
        return true;
    }
    if (std::strcmp(field, "artist") == 0) {
        tag->setArtist(stringValue);
        return true;
    }
    if (std::strcmp(field, "album") == 0) {
        tag->setAlbum(stringValue);
        return true;
    }
    if (std::strcmp(field, "comment") == 0) {
        taglib_wasm::write_file_comment(ref_->file(), stringValue);
        return true;
    }
    if (std::strcmp(field, "genre") == 0) {
        tag->setGenre(stringValue);
        return true;
    }
    if (std::strcmp(field, "year") == 0) {
        unsigned int year = 0;
        if (!parseUnsignedField(text, year)) return false;
        tag->setYear(year);
        return true;
    }
    if (std::strcmp(field, "track") == 0) {
        unsigned int track = 0;
        if (!parseUnsignedField(text, track)) return false;
        tag->setTrack(track);
        return true;
    }
    return false;
}

tl_error_code LiveFile::applyWriteMap(std::span<const uint8_t> msgpack) {
    if (!isValid()) return TL_ERROR_INVALID_INPUT;
    return taglib_wasm::apply_live_write_map(ref_->file(), msgpack);
}

tl_error_code LiveFile::setPropertiesMap(std::span<const uint8_t> msgpack) {
    if (!isValid()) return TL_ERROR_INVALID_INPUT;
    return taglib_wasm::apply_live_property_map(ref_->file(), msgpack);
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

LiveSaveOutcome LiveFile::save(const SaveOptions& options) {
    if (!isValid()) return {};
    // Native render writes only into private resident bytes. A path-backed
    // handle must detach first; the publisher is the sole filesystem write
    // authority, so a direct native save refuses before rendering.
    const bool privateResident =
        detached_ ? (pathStream_ != nullptr &&
                     pathStream_->memory() != nullptr)
                  : (stream_ != nullptr && window_ == nullptr);
    if (!privateResident) return {};
    auto outcome = save_live_file(
        ref_, options,
        [this] { return detached_ ? reparseDetached() : reparseBuffer(); });
    if (outcome.status == LiveSaveStatus::Failed) invalidate();
    return outcome;
}

std::span<const char> LiveFile::buffer() const {
    return residentBytes();
}

tl_error_code LiveFile::encodeState(uint8_t** outBuf, size_t* outSize) const {
    if (!isValid()) return TL_ERROR_INVALID_INPUT;
    return taglib_wasm::encode_snapshot(ref_->file(), outBuf, outSize);
}

} // namespace taglib_live
