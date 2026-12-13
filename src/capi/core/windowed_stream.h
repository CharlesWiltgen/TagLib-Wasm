/**
 * @fileoverview IOStream over an editable head, an opaque gap and an editable
 * tail.
 *
 * A partial load keeps only the file's first H bytes and its last F bytes. The
 * spliced image (head + tail) is not the file: it has no address space for the
 * bytes in between, so writing it back destroys every byte of audio it dropped.
 * This stream restores the address space: its logical length is
 * head + gap + tail and positional access maps into the real regions.
 *
 * The gap is never manufactured. Reads that need it return what is resident
 * (the gap is opaque); any mutation that would write, remove or truncate across
 * it is refused and latched, so a save can fail instead of publishing bytes it
 * could not produce. TagLib's mutation methods return void and a format writer
 * can still report success, so the latch — not the return value — decides.
 */
#pragma once

#include <algorithm>
#include <cstring>
#include <memory>
#include <span>
#include <vector>

#include <taglib.h>
#include <tbytevector.h>
#include <tfile.h>
#include <tiostream.h>

namespace taglib_wasm {

class WindowedStream : public TagLib::IOStream {
public:
    WindowedStream(std::span<const char> head, std::span<const char> tail,
                   size_t gapSize)
        : head_(head.begin(), head.end()),
          tail_(tail.begin(), tail.end()),
          gap_(gapSize) {}

    WindowedStream(std::vector<char> head, std::vector<char> tail,
                   size_t gapSize)
        : head_(std::move(head)), tail_(std::move(tail)), gap_(gapSize) {}

    TagLib::FileName name() const override { return ""; }

    TagLib::ByteVector readBlock(size_t length) override {
        if (length == 0 || position_ < 0) return {};
        const size_t pos = static_cast<size_t>(position_);
        if (pos < head_.size()) {
            const size_t take = std::min(length, head_.size() - pos);
            TagLib::ByteVector block(head_.data() + pos,
                                     static_cast<unsigned int>(take));
            position_ += static_cast<TagLib::offset_t>(take);
            return block;
        }
        const size_t tailStart = tailStartOffset();
        if (pos < tailStart) {
            // The gap is opaque: bytes that were never loaded cannot be read.
            fail();
            return {};
        }
        const size_t at = pos - tailStart;
        if (at >= tail_.size()) return {};
        const size_t take = std::min(length, tail_.size() - at);
        TagLib::ByteVector block(tail_.data() + at,
                                 static_cast<unsigned int>(take));
        position_ += static_cast<TagLib::offset_t>(take);
        return block;
    }

    void writeBlock(const TagLib::ByteVector& data) override {
        if (data.isEmpty()) return;
        if (position_ < 0) {
            fail();
            return;
        }
        const size_t pos = static_cast<size_t>(position_);
        const size_t headLen = head_.size();
        if (pos < headLen) {
            if (data.size() <= headLen - pos) {
                std::memcpy(head_.data() + pos, data.data(), data.size());
                position_ += static_cast<TagLib::offset_t>(data.size());
                return;
            }
            fail();
            return;
        }
        const size_t tailStart = tailStartOffset();
        if (pos < tailStart) {
            fail();
            return;
        }
        const size_t at = pos - tailStart;
        if (at > tail_.size()) {
            fail();
            return;
        }
        // Writing at logical EOF (a new ID3v1/APE trailer) appends to the tail:
        // the opaque gap is untouched, so the file only grows at its end.
        if (data.size() > tail_.size() - at)
            tail_.resize(at + data.size());
        std::memcpy(tail_.data() + at, data.data(), data.size());
        position_ += static_cast<TagLib::offset_t>(data.size());
    }

    void insert(const TagLib::ByteVector& data, TagLib::offset_t start = 0,
                size_t replace = 0) override {
        if (start < 0) {
            fail();
            return;
        }
        const size_t at = static_cast<size_t>(start);
        const size_t headLen = head_.size();
        if (at <= headLen) {
            if (replace > headLen - at) {
                fail();
                return;
            }
            head_.erase(head_.begin() + static_cast<std::ptrdiff_t>(at),
                        head_.begin() +
                            static_cast<std::ptrdiff_t>(at + replace));
            head_.insert(head_.begin() + static_cast<std::ptrdiff_t>(at),
                         data.begin(), data.end());
            position_ = static_cast<TagLib::offset_t>(at + data.size());
            return;
        }
        const size_t tailStart = tailStartOffset();
        if (at < tailStart) {
            fail();
            return;
        }
        const size_t tailAt = at - tailStart;
        if (tailAt > tail_.size() || replace > tail_.size() - tailAt) {
            fail();
            return;
        }
        tail_.erase(tail_.begin() + static_cast<std::ptrdiff_t>(tailAt),
                    tail_.begin() +
                        static_cast<std::ptrdiff_t>(tailAt + replace));
        tail_.insert(tail_.begin() + static_cast<std::ptrdiff_t>(tailAt),
                     data.begin(), data.end());
        position_ = static_cast<TagLib::offset_t>(at + data.size());
    }

    void removeBlock(TagLib::offset_t start = 0, size_t length = 0) override {
        if (length == 0) return;
        if (start < 0) {
            fail();
            return;
        }
        const size_t at = static_cast<size_t>(start);
        const size_t headLen = head_.size();
        if (at < headLen) {
            if (length > headLen - at) {
                fail();
                return;
            }
            head_.erase(head_.begin() + static_cast<std::ptrdiff_t>(at),
                        head_.begin() +
                            static_cast<std::ptrdiff_t>(at + length));
            position_ = static_cast<TagLib::offset_t>(totalSize());
            return;
        }
        const size_t tailStart = tailStartOffset();
        if (at < tailStart) {
            fail();
            return;
        }
        const size_t tailAt = at - tailStart;
        if (tailAt > tail_.size() || length > tail_.size() - tailAt) {
            fail();
            return;
        }
        tail_.erase(tail_.begin() + static_cast<std::ptrdiff_t>(tailAt),
                    tail_.begin() +
                        static_cast<std::ptrdiff_t>(tailAt + length));
        position_ = static_cast<TagLib::offset_t>(totalSize());
    }

    bool readOnly() const override { return false; }
    bool isOpen() const override { return true; }

    void seek(TagLib::offset_t offset, Position p = Beginning) override {
        switch (p) {
        case Beginning:
            position_ = offset;
            break;
        case Current:
            position_ += offset;
            break;
        case End:
            position_ =
                static_cast<TagLib::offset_t>(totalSize()) + offset;
            break;
        }
    }

    void clear() override {}

    TagLib::offset_t tell() const override { return position_; }
    TagLib::offset_t length() override {
        return static_cast<TagLib::offset_t>(totalSize());
    }

    void truncate(TagLib::offset_t length) override {
        if (length < 0) {
            fail();
            return;
        }
        const size_t len = static_cast<size_t>(length);
        const size_t tailStart = tailStartOffset();
        if (len > totalSize() || len < tailStart) {
            fail();
            return;
        }
        tail_.resize(len - tailStart);
    }

    /** Reset the latch for a save; the next save must prove itself again. */
    void beginSave() { failed_ = false; }
    /** The save's verdict: false when any operation needed the opaque gap. */
    bool endSave() { return !failed_; }
    bool failed() const { return failed_; }

    const char* headData() const { return head_.data(); }
    size_t headSize() const { return head_.size(); }
    const char* tailData() const { return tail_.data(); }
    size_t tailSize() const { return tail_.size(); }
    size_t gapSize() const { return gap_; }

    std::vector<char> headCopy() const { return head_; }
    std::vector<char> tailCopy() const { return tail_; }

    /** The trailer region holds the file's real last bytes (ID3v1/APE). */
    std::span<const char> tailSpan() const {
        return std::span<const char>(tail_.data(), tail_.size());
    }
    std::span<char> mutableTailSpan() {
        return std::span<char>(tail_.data(), tail_.size());
    }

private:
    void fail() { failed_ = true; }

    size_t tailStartOffset() const { return head_.size() + gap_; }
    size_t totalSize() const { return head_.size() + gap_ + tail_.size(); }

    std::vector<char> head_;
    std::vector<char> tail_;
    size_t gap_ = 0;
    TagLib::offset_t position_ = 0;
    bool failed_ = false;
};

} // namespace taglib_wasm
