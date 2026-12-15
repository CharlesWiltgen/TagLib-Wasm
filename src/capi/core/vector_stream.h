/**
 * @fileoverview IOStream backed by std::vector<char> instead of ByteVector.
 *
 * ByteVectorStream::readBlock() uses ByteVector::mid(), which creates
 * copy-on-write slices. Metadata blocks parsed during file loading hold those
 * shared references, so when save() calls insert() -> truncate() -> resize() ->
 * detach(), the stream must deep-copy the entire file buffer.
 *
 * VectorStream::readBlock() constructs ByteVectors from raw pointers instead,
 * producing independent copies of only the small metadata blocks. Extracted
 * from build/taglib_embind.cpp so both backends use the same stream
 * (taglib-d3c).
 */
#pragma once

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <span>
#include <utility>
#include <vector>

#include <taglib.h>
#include <tbytevector.h>
#include <tfile.h>
#include <tiostream.h>

namespace taglib_wasm {

class VectorStream : public TagLib::IOStream {
public:
    explicit VectorStream(std::span<const char> data)
        : buf_(data.begin(), data.end()) {}

    explicit VectorStream(std::vector<char>&& data)
        : buf_(std::move(data)) {}

    TagLib::FileName name() const override { return ""; }

    TagLib::ByteVector readBlock(size_t length) override {
        if (length == 0 || position_ < 0 ||
            position_ >= static_cast<TagLib::offset_t>(buf_.size()))
            return TagLib::ByteVector();

        size_t avail = buf_.size() - static_cast<size_t>(position_);
        size_t toRead = std::min(length, avail);
        TagLib::ByteVector v(buf_.data() + position_,
                             static_cast<unsigned int>(toRead));
        position_ += static_cast<TagLib::offset_t>(toRead);
        return v;
    }

    // Offsets past EOF clamp to EOF: a malformed tag (e.g. an APE footer whose
    // 32-bit size wraps) must not grow the buffer toward, or write at, the
    // lying offset.
    void writeBlock(const TagLib::ByteVector& data) override {
        if (position_ < 0)
            return;
        const size_t at = clampToSize(position_);
        if (data.size() > buf_.size() - at)
            buf_.resize(at + data.size());
        std::memcpy(buf_.data() + at, data.data(), data.size());
        position_ = static_cast<TagLib::offset_t>(at + data.size());
    }

    void insert(const TagLib::ByteVector& data,
                TagLib::offset_t start = 0, size_t replace = 0) override {
        if (start < 0)
            return;
        const size_t at = clampToSize(start);
        const size_t removed = std::min(replace, buf_.size() - at);
        const auto first = buf_.begin() + static_cast<std::ptrdiff_t>(at);
        buf_.erase(first, first + static_cast<std::ptrdiff_t>(removed));
        buf_.insert(buf_.begin() + static_cast<std::ptrdiff_t>(at),
                    data.begin(), data.end());
        position_ = static_cast<TagLib::offset_t>(at + data.size());
    }

    void removeBlock(TagLib::offset_t start = 0, size_t length = 0) override {
        if (start < 0)
            return;
        const size_t at = clampToSize(start);
        const size_t removed = std::min(length, buf_.size() - at);
        const auto first = buf_.begin() + static_cast<std::ptrdiff_t>(at);
        buf_.erase(first, first + static_cast<std::ptrdiff_t>(removed));
        position_ = static_cast<TagLib::offset_t>(buf_.size());
    }

    bool readOnly() const override { return false; }
    bool isOpen() const override { return true; }

    void seek(TagLib::offset_t offset, Position p = Beginning) override {
        switch (p) {
        case Beginning: position_ = offset; break;
        case Current:   position_ += offset; break;
        case End:       position_ = static_cast<TagLib::offset_t>(buf_.size()) + offset; break;
        }
    }

    void clear() override {
        // No error or end-of-stream flags to reset: this stream has no such state.
    }

    TagLib::offset_t tell() const override { return position_; }
    TagLib::offset_t length() override {
        return static_cast<TagLib::offset_t>(buf_.size());
    }

    void truncate(TagLib::offset_t length) override {
        if (length < 0)
            return;
        buf_.resize(clampToSize(length));
    }

    const char* bufData() const { return buf_.data(); }
    /** Mutable view for a verified in-place patch of the saved bytes. */
    char* mutableBufData() { return buf_.data(); }
    size_t bufSize() const { return buf_.size(); }

    /** Transfer the backing storage out; the stream is left empty at 0. */
    std::vector<char> takeBuffer() {
        position_ = 0;
        std::vector<char> out = std::move(buf_);
        buf_.clear();
        return out;
    }

private:
    size_t clampToSize(TagLib::offset_t offset) const {
        return static_cast<size_t>(std::min<unsigned long long>(
            static_cast<unsigned long long>(offset), buf_.size()));
    }

    std::vector<char> buf_;
    TagLib::offset_t position_ = 0;
};

/**
 * A partial file's header and footer at their REAL file offsets, with an
 * opaque gap between them. `length()` is the true source size and tail bytes
 * live at [total - tail.size(), total), so TagLib's position/length-based
 * measurements (FLAC bitrate, Ogg last-page granule and bitrate, trailing tag
 * locations) are truthful without reading the middle. Reads wholly inside the
 * gap return nothing (a forward scan stops); a read that crosses into the
 * tail zero-fills the gap prefix so virtual offsets stay aligned.
 *
 * Read-only: a partial handle is never saved natively (its edits are replayed
 * on a fresh full handle).
 */
class WindowStream : public TagLib::IOStream {
public:
    WindowStream(std::span<const char> head, std::span<const char> tail,
                 TagLib::offset_t totalSize)
        : head_(head.begin(), head.end()),
          tail_(tail.begin(), tail.end()),
          totalSize_(totalSize) {}

    WindowStream(std::vector<char>&& head, std::vector<char>&& tail,
                 TagLib::offset_t totalSize)
        : head_(std::move(head)),
          tail_(std::move(tail)),
          totalSize_(totalSize) {}

    TagLib::FileName name() const override { return ""; }

    TagLib::ByteVector readBlock(size_t length) override {
        if (length == 0 || position_ < 0) return {};
        const uint64_t total = static_cast<uint64_t>(totalSize_);
        const uint64_t pos = static_cast<uint64_t>(position_);
        if (pos >= total) return {};
        const uint64_t headLen = head_.size();
        if (pos < headLen) {
            const uint64_t n =
                std::min<uint64_t>(length, headLen - pos);
            TagLib::ByteVector v(head_.data() + pos,
                                 static_cast<unsigned int>(n));
            position_ += static_cast<TagLib::offset_t>(n);
            return v;
        }
        const uint64_t tailStart = total - tail_.size();
        if (pos >= tailStart) {
            const uint64_t off = pos - tailStart;
            const uint64_t n =
                std::min<uint64_t>(length, tail_.size() - off);
            if (n == 0) return {};
            TagLib::ByteVector v(tail_.data() + off,
                                 static_cast<unsigned int>(n));
            position_ += static_cast<TagLib::offset_t>(n);
            return v;
        }
        // In the opaque gap. A read contained in it yields nothing; a read
        // crossing into the tail keeps virtual offsets aligned.
        if (pos + static_cast<uint64_t>(length) <= tailStart) return {};
        const uint64_t end =
            std::min<uint64_t>(total, pos + static_cast<uint64_t>(length));
        const uint64_t size = end - pos;
        TagLib::ByteVector v(static_cast<unsigned int>(size), 0);
        const uint64_t tailFrom = tailStart - pos;
        const uint64_t tailBytes =
            std::min<uint64_t>(size - tailFrom, tail_.size());
        if (tailBytes > 0) {
            std::memcpy(v.data() + tailFrom, tail_.data(),
                        static_cast<size_t>(tailBytes));
        }
        position_ += static_cast<TagLib::offset_t>(size);
        return v;
    }

    void writeBlock(const TagLib::ByteVector&) override {}
    void insert(const TagLib::ByteVector&, TagLib::offset_t = 0,
                size_t = 0) override {}
    void removeBlock(TagLib::offset_t = 0, size_t = 0) override {}
    bool readOnly() const override { return true; }
    bool isOpen() const override { return true; }

    void seek(TagLib::offset_t offset, Position p = Beginning) override {
        switch (p) {
        case Beginning: position_ = offset; break;
        case Current:   position_ += offset; break;
        case End:       position_ = totalSize_ + offset; break;
        }
    }

    void clear() override {}
    TagLib::offset_t tell() const override { return position_; }
    TagLib::offset_t length() override { return totalSize_; }
    void truncate(TagLib::offset_t) override {}

private:
    std::vector<char> head_;
    std::vector<char> tail_;
    TagLib::offset_t totalSize_;
    TagLib::offset_t position_ = 0;
};

} // namespace taglib_wasm
