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
#include <cstring>
#include <span>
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

private:
    size_t clampToSize(TagLib::offset_t offset) const {
        return static_cast<size_t>(std::min<unsigned long long>(
            static_cast<unsigned long long>(offset), buf_.size()));
    }

    std::vector<char> buf_;
    TagLib::offset_t position_ = 0;
};

} // namespace taglib_wasm
