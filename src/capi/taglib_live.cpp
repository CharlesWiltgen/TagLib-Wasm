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
#include "taglib_mp4_genre.h"
#include "taglib_shim_common.h"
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

bool isMp4Bytes(std::span<const char> bytes) {
    return bytes.size() >= 12 && std::memcmp(bytes.data() + 4, "ftyp", 4) == 0;
}

tl_format detectStreamFormat(TagLib::IOStream* stream,
                             std::span<const char> probe);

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

/**
 * Parse `stream` into `ref`/`mp4`. Recognized content always selects the
 * native file class, for path and buffer opens alike; upstream FileRef
 * resolution (extension, then content) is only the fallback when the content
 * detector is genuinely inconclusive.
 */
bool adoptStream(TagLib::IOStream* stream, std::span<const char> probe,
                 bool* mp4, std::unique_ptr<TagLib::FileRef>* ref) {
    if (stream == nullptr || probe.empty()) return false;
    stream->seek(0, TagLib::IOStream::Beginning);

    if (isMp4Bytes(probe)) {
        std::unique_ptr<TagLib::MP4::File> file(
            new TagLib::MP4::File(stream));
        if (file->isValid()) {
            taglib_wasm::resolve_mp4_genre_precedence(file.get());
            *mp4 = true;
            *ref = std::make_unique<TagLib::FileRef>(file.release());
            return true;
        }
    }

    const tl_format format = detectStreamFormat(stream, probe);
    if (format != TL_FORMAT_AUTO) {
        std::unique_ptr<TagLib::File> file(
            create_file_for_format(format, stream));
        if (file == nullptr || !file->isValid()) {
            // Recognized content the native parser rejects: an extension must
            // not redirect the stream to a different container class.
            return false;
        }
        taglib_wasm::resolve_mp4_genre_precedence(file.get());
        *mp4 = dynamic_cast<TagLib::MP4::File*>(file.get()) != nullptr;
        *ref = std::make_unique<TagLib::FileRef>(file.release());
        return true;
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

constexpr size_t kPathProbeBytes = 4096;

std::vector<char> readPathProbe(TagLib::IOStream* stream) {
    stream->seek(0, TagLib::IOStream::Beginning);
    const TagLib::ByteVector head = stream->readBlock(kPathProbeBytes);
    stream->seek(0, TagLib::IOStream::Beginning);
    if (head.isEmpty()) return {};
    return std::vector<char>(head.data(), head.data() + head.size());
}

/**
 * Detect the stream's content the way the buffer route does. The head probe
 * covers every detector rule, but an ID3v2 prefix larger than the probe hides
 * the inner stream: seek directly to the declared end of the tag and detect
 * from there (falling back to MP3 for the ID3 header itself when nothing inner
 * is recognized).
 */
tl_format detectStreamFormat(TagLib::IOStream* stream,
                             std::span<const char> probe) {
    constexpr size_t kId3HeaderBytes = 10;
    constexpr size_t kMinimumFormatBytes = 12;
    if (probe.size() >= kId3HeaderBytes &&
        std::memcmp(probe.data(), "ID3", 3) == 0) {
        const auto* bytes =
            reinterpret_cast<const uint8_t*>(probe.data());
        const size_t id3Size =
            (static_cast<size_t>(bytes[6] & 0x7F) << 21) |
            (static_cast<size_t>(bytes[7] & 0x7F) << 14) |
            (static_cast<size_t>(bytes[8] & 0x7F) << 7) |
            static_cast<size_t>(bytes[9] & 0x7F);
        size_t offset = kId3HeaderBytes + id3Size;
        if (bytes[5] & 0x10) offset += kId3HeaderBytes;
        if (offset + kMinimumFormatBytes > probe.size()) {
            stream->seek(static_cast<TagLib::offset_t>(offset),
                         TagLib::IOStream::Beginning);
            const TagLib::ByteVector inner = stream->readBlock(kPathProbeBytes);
            stream->seek(0, TagLib::IOStream::Beginning);
            if (!inner.isEmpty()) {
                const tl_format format = tl_detect_format(
                    reinterpret_cast<const uint8_t*>(inner.data()),
                    inner.size());
                if (format != TL_FORMAT_AUTO) return format;
            }
            return TL_FORMAT_MP3;
        }
    }
    return tl_detect_format(reinterpret_cast<const uint8_t*>(probe.data()),
                            probe.size());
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
    mp4_ = false;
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
    return live;
}

std::unique_ptr<LiveFile> LiveFile::openWindow(std::span<const char> head,
                                               std::span<const char> tail,
                                               std::int64_t totalSize) {
    if (head.empty()) return nullptr;
    if (totalSize <= 0 ||
        totalSize < static_cast<std::int64_t>(head.size() + tail.size())) {
        return nullptr;
    }
    auto window = std::make_unique<taglib_wasm::WindowStream>(
        head, tail, static_cast<TagLib::offset_t>(totalSize));
    bool mp4 = false;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptStream(window.get(), head, &mp4, &ref)) return nullptr;
    std::unique_ptr<LiveFile> live(new LiveFile());
    live->mp4_ = mp4;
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
        std::make_unique<TagLib::FileStream>(TagLib::FileName(path)));
    if (!live->pathStream_->isOpen()) return nullptr;
    const std::vector<char> probe = readPathProbe(live->pathStream_.get());
    bool mp4 = false;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptStream(
            live->pathStream_.get(),
            std::span<const char>(probe.data(), probe.size()), &mp4, &ref)) {
        return nullptr;
    }
    live->mp4_ = mp4;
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
    const std::span<const char> bytes(fresh->bufData(), fresh->bufSize());
    bool mp4 = false;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptStream(fresh.get(), bytes, &mp4, &ref)) return false;
    mp4_ = mp4;
    ref_ = std::move(ref);
    stream_ = std::move(fresh);
    return true;
}

bool LiveFile::reparseDetached() {
    auto* memory = pathStream_ != nullptr ? pathStream_->memory() : nullptr;
    if (memory == nullptr) return false;
    // The detached delegate already holds the rendered bytes: reparse through
    // the same stream in place, no copy and no replacement VectorStream.
    const std::span<const char> bytes(memory->bufData(), memory->bufSize());
    bool mp4 = false;
    std::unique_ptr<TagLib::FileRef> ref;
    if (!adoptStream(pathStream_.get(), bytes, &mp4, &ref)) return false;
    mp4_ = mp4;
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
