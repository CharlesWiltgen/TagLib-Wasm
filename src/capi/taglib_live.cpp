/**
 * @fileoverview Live TagLib handle: the parsed file object is the state.
 *
 * Reads project the live object; writes call TagLib setters directly and
 * apply the structured channel helpers; save calls File::save() (or the MPEG
 * save mask selected by SaveOptions) and reparses the rendered bytes.
 */

#include "taglib_live.h"

#include "core/vector_stream.h"
#include "taglib_holds.h"
#include "taglib_id3v2_frames.h"
#include "taglib_pictures.h"
#include "taglib_property_patch_decode.h"
#include "taglib_live_bridge.h"
#include "taglib_select.h"

#include <apetag.h>
#include <fileref.h>
#include <flacfile.h>
#include <mpegfile.h>
#include <mp4file.h>
#include <tfile.h>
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
    format_ = TL_FORMAT_AUTO;
}

std::unique_ptr<LiveFile> LiveFile::openBuffer(std::vector<char>&& bytes,
                                               const char* filenameHint) {
    if (bytes.empty()) return nullptr;
    auto stream = std::make_unique<taglib_wasm::VectorStream>(std::move(bytes));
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

std::unique_ptr<LiveFile> LiveFile::openBufferAs(std::vector<char>&& bytes,
                                                 tl_format format) {
    if (bytes.empty() || format == TL_FORMAT_AUTO) return nullptr;
    auto stream = std::make_unique<taglib_wasm::VectorStream>(std::move(bytes));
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

std::unique_ptr<LiveFile> LiveFile::openPath(const char* path,
                                             tl_error_code& error) {
    error = TL_ERROR_READ_FAILED;
    std::unique_ptr<LiveFile> live(new LiveFile());
    live->pathStream_ = std::make_unique<taglib_wasm::OverlayStream>(path);
    if (!live->pathStream_->isOpen()) return nullptr;
    error = TL_ERROR_NOT_AUDIO;
    // TagLib's Musepack class takes an empty file for one of its own.
    if (live->pathStream_->length() == 0) return nullptr;
    tl_format format = TL_FORMAT_AUTO;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptSelected(live->pathStream_.get(), path, &format, &ref)) {
        return nullptr;
    }
    live->format_ = format;
    live->ref_ = std::move(ref);
    return live;
}

TagLib::offset_t LiveFile::contentSize() const {
    return pathStream_ != nullptr ? pathStream_->length() : 0;
}

bool LiveFile::copyContent(TagLib::offset_t at, std::span<char> to) {
    return pathStream_ != nullptr && pathStream_->copy(at, to.data(), to.size());
}

std::vector<taglib_wasm::OverlayStream::Range> LiveFile::contentRanges() const {
    if (pathStream_ == nullptr) return {};
    return pathStream_->ranges();
}

bool LiveFile::settleSource() {
    return pathStream_ != nullptr && pathStream_->settle();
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

bool LiveFile::reparsePath() {
    std::unique_ptr<TagLib::FileRef> ref =
        taglib_wasm::reselect_file(pathStream_.get(), format_);
    if (ref == nullptr || ref->isNull() || ref->file() == nullptr ||
        !ref->file()->isValid()) {
        return false;
    }
    ref_ = std::move(ref);
    return true;
}

tl_error_code LiveFile::applyWriteMap(std::span<const uint8_t> msgpack) {
    if (!isValid()) return TL_ERROR_DEAD_HANDLE;
    return taglib_wasm::apply_live_write_map(ref_->file(), msgpack);
}

tl_error_code LiveFile::setPropertiesMap(std::span<const uint8_t> msgpack,
                                         uint8_t** outBuf, size_t* outSize) {
    if (!isValid()) return TL_ERROR_DEAD_HANDLE;
    return taglib_wasm::apply_live_property_map(ref_->file(), msgpack, outBuf, outSize);
}

tl_error_code LiveFile::setPicturesMap(std::span<const uint8_t> msgpack,
                                       bool* changed) {
    if (!isValid()) return TL_ERROR_DEAD_HANDLE;
    return apply_pictures_from_msgpack(ref_->file(), msgpack, changed);
}

tl_error_code LiveFile::stripId3Tags(bool v1, bool v2, uint8_t** outBuf,
                                     size_t* outSize) {
    if (!isValid()) return TL_ERROR_DEAD_HANDLE;
    return taglib_wasm::property_patch_decode::encode_property_outcome(
        taglib_wasm::strip_flac_id3_tags(ref_->file(), v1, v2), outBuf, outSize);
}

bool LiveFile::holds(const char* what) const {
    return taglib_wasm::file_holds(ref_->file(), what);
}

tl_error_code LiveFile::readId3v2Frames(const char* id, uint8_t** outBuf,
                                        size_t* outSize) const {
    if (!isValid()) return TL_ERROR_DEAD_HANDLE;
    if (outBuf == nullptr || outSize == nullptr) return TL_ERROR_INTERNAL;
    try {
        return read_id3v2_frames_to_msgpack(ref_->file(), id, outBuf, outSize);
    } catch (const std::exception& error) {
        return taglib_wasm::exception_code(error, TL_ERROR_INTERNAL);
    }
}

LiveSaveOutcome LiveFile::save(const SaveOptions& options) {
    if (!isValid()) return {};
    // A window has not all of the file. A save writes into memory only: what
    // becomes of the file on disk is the publisher's to decide.
    if (stream_ == nullptr && pathStream_ == nullptr) return {};
    auto outcome = save_live_file(ref_, options, [this] {
        return pathStream_ != nullptr ? reparsePath() : reparseBuffer();
    });
    // TagLib takes a read that fails for the end of the file.
    if (pathStream_ != nullptr && pathStream_->failed()) {
        outcome.status = LiveSaveStatus::Failed;
    }
    if (outcome.status == LiveSaveStatus::Failed) invalidate();
    return outcome;
}

std::span<const char> LiveFile::buffer() const {
    if (stream_ == nullptr) return {};
    return std::span<const char>(stream_->bufData(), stream_->bufSize());
}

tl_error_code LiveFile::encodeState(uint8_t** outBuf, size_t* outSize) const {
    if (!isValid()) return TL_ERROR_DEAD_HANDLE;
    return taglib_wasm::encode_snapshot(ref_->file(), outBuf, outSize);
}

} // namespace taglib_live
