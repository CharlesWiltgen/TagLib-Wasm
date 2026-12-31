/**
 * @fileoverview A file on disk that is read where it is, with what TagLib writes in memory.
 *
 * The content is a list of pieces: ranges of the source file, which is open for reading
 * only, and bytes that were written. An edit splits and replaces pieces, so it takes the
 * memory of what it writes and not that of the recording. A save renders into the pieces;
 * the publisher then reads through this stream what is not in its place yet, and writes
 * it into the file.
 *
 * It behaves like VectorStream, down to the cursor (tests/capi_overlay_stream.test.cpp
 * compares them). Offsets have 64 bits, which those of TagLib's FileStream do not have
 * on wasm32.
 */
#pragma once

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <memory>
#include <utility>
#include <vector>

#include <taglib.h>
#include <tbytevector.h>

#include "live_stream.h"

namespace taglib_wasm {

class OverlayStream : public LiveStream {
public:
    explicit OverlayStream(const char* path) : source_(std::fopen(path, "rb")) {
        // copySource() reads ahead. The C library would do so with a second read each time.
        if (source_ != nullptr) std::setvbuf(source_.get(), nullptr, _IONBF, 0);
        readSourceFromStart();
    }

    /** Empty: selection gets the path as a hint, so FileRef has no second one. */
    TagLib::FileName name() const override { return ""; }

    TagLib::ByteVector read(size_t length) override {
        if (length == 0 || position_ < 0 || position_ >= length_) return {};
        const auto wanted = static_cast<unsigned int>(
            std::min<TagLib::offset_t>(static_cast<TagLib::offset_t>(length),
                                       length_ - position_));
        TagLib::ByteVector data(wanted, '\0');
        if (!copy(position_, data.data(), wanted)) {
            failed_ = true;
            return {};
        }
        position_ += wanted;
        return data;
    }

    /** \a size bytes of the content from \a at; false when the source cannot give them. */
    bool copy(TagLib::offset_t at, char* to, size_t size) {
        if (at < 0 || static_cast<TagLib::offset_t>(size) > length_ - at) return false;
        size_t i = find(at);
        TagLib::offset_t skip = at - start_;
        while (size > 0) {
            const Piece& piece = pieces_[i++];
            const auto part = static_cast<size_t>(std::min<TagLib::offset_t>(
                static_cast<TagLib::offset_t>(size), piece.length - skip));
            if (piece.inSource) {
                if (!copySource(piece.source + skip, to, part)) return false;
            } else {
                std::memcpy(to, piece.bytes.data() + skip, part);
            }
            to += part;
            size -= part;
            skip = 0;
        }
        return true;
    }

    void writeBlock(const TagLib::ByteVector& data) override {
        if (position_ < 0) return;
        const TagLib::offset_t at = std::min(position_, length_);
        splice(at, data.size(), data);
        position_ = at + data.size();
    }

    void insert(const TagLib::ByteVector& data, TagLib::offset_t start = 0,
                size_t replace = 0) override {
        if (start < 0) return;
        const TagLib::offset_t at = std::min(start, length_);
        splice(at, static_cast<TagLib::offset_t>(replace), data);
        position_ = at + data.size();
    }

    void removeBlock(TagLib::offset_t start = 0, size_t length = 0) override {
        if (start < 0) return;
        splice(std::min(start, length_), static_cast<TagLib::offset_t>(length), {});
        position_ = length_;
    }

    void truncate(TagLib::offset_t length) override {
        if (length < 0 || length >= length_) return;
        splice(length, length_ - length, {});
    }

    bool readOnly() const override { return false; }
    bool isOpen() const override { return source_ != nullptr; }

    void seek(TagLib::offset_t offset, Position p = Beginning) override {
        switch (p) {
        case Beginning: position_ = offset; break;
        case Current:   position_ += offset; break;
        case End:       position_ = length_ + offset; break;
        }
    }

    void clear() override {
        // A source that could not be read stays so; there is no other state to reset.
    }

    TagLib::offset_t tell() const override { return position_; }
    TagLib::offset_t length() override { return length_; }

    /** Whether a read() failed. TagLib takes that for the end of the file. */
    bool failed() const { return failed_; }

    /** A range of the content, and where the source has it: -1 for what was written. */
    struct Range {
        TagLib::offset_t at;
        TagLib::offset_t length;
        TagLib::offset_t source;
    };

    /** All of the content, in order. The source has its ranges in the same order. */
    std::vector<Range> ranges() const {
        std::vector<Range> list;
        list.reserve(pieces_.size());
        TagLib::offset_t at = 0;
        for (const Piece& piece : pieces_) {
            list.push_back({at, piece.length, piece.inSource ? piece.source : -1});
            at += piece.length;
        }
        return list;
    }

    /** The source file was given this content: read all of it from there. */
    bool settle() {
        const TagLib::offset_t expected = length_;
        readSourceFromStart();
        return isOpen() && length_ == expected;
    }

private:
    struct Piece {
        bool inSource;
        TagLib::offset_t source;
        TagLib::offset_t length;
        std::vector<char> bytes;
    };

    struct CloseFile {
        void operator()(std::FILE* file) const { std::fclose(file); }
    };

    /** Take the source as it is now for all of the content. */
    void readSourceFromStart() {
        length_ = 0;
        failed_ = false;
        pieces_.clear();
        toFront();
        if (source_ == nullptr) return;
        if (fseeko(source_.get(), 0, SEEK_END) == 0) length_ = ftello(source_.get());
        sourceAt_ = -1;
        sourceLength_ = length_;
        ahead_.clear();
        if (length_ < 0) {
            length_ = 0;
            source_.reset();
        } else if (length_ > 0) {
            pieces_.push_back({true, 0, length_, {}});
        }
    }

    /**
     * TagLib reads a byte or two and jumps, for each block of a long recording. A jump would
     * drop what the C library has read ahead, so that is done here.
     */
    bool copySource(TagLib::offset_t at, char* to, size_t size) {
        constexpr size_t kAhead = 16384;
        const auto wanted = static_cast<TagLib::offset_t>(size);
        const auto held = static_cast<TagLib::offset_t>(ahead_.size());
        if (at < aheadAt_ || wanted > aheadAt_ + held - at) {
            if (size >= kAhead || wanted > sourceLength_ - at) return readSource(at, to, size);
            ahead_.resize(static_cast<size_t>(std::min<TagLib::offset_t>(
                static_cast<TagLib::offset_t>(kAhead), sourceLength_ - at)));
            aheadAt_ = at;
            if (!readSource(at, ahead_.data(), ahead_.size())) {
                ahead_.clear();
                return readSource(at, to, size);
            }
        }
        std::memcpy(to, ahead_.data() + (at - aheadAt_), size);
        return true;
    }

    bool readSource(TagLib::offset_t at, char* to, size_t size) {
        if (source_ == nullptr ||
            (sourceAt_ != at && fseeko(source_.get(), at, SEEK_SET) != 0) ||
            std::fread(to, 1, size, source_.get()) != size) {
            sourceAt_ = -1;
            return false;
        }
        sourceAt_ = at + static_cast<TagLib::offset_t>(size);
        return true;
    }

    void toFront() {
        index_ = 0;
        start_ = 0;
    }

    /**
     * The piece that holds the byte at \a at, or the end; start_ is where it starts.
     * The walk goes on from the last one: TagLib reads and writes nearby, and an Ogg
     * file can have a piece for each of its pages.
     */
    size_t find(TagLib::offset_t at) {
        if (at < start_ / 2) toFront();
        if (at - start_ > length_ - at) {
            index_ = pieces_.size();
            start_ = length_;
        }
        while (index_ > 0 && at < start_) start_ -= pieces_[--index_].length;
        while (index_ < pieces_.size() && at >= start_ + pieces_[index_].length) {
            start_ += pieces_[index_++].length;
        }
        return index_;
    }

    /** Make a piece start at \a at, and give its index. */
    size_t split(TagLib::offset_t at) {
        const size_t i = find(at);
        const TagLib::offset_t head = at - start_;
        if (head == 0) return i;
        Piece& piece = pieces_[i];
        Piece tail{piece.inSource, piece.source + head, piece.length - head, {}};
        if (!piece.inSource) {
            tail.bytes.assign(piece.bytes.begin() + static_cast<std::ptrdiff_t>(head),
                              piece.bytes.end());
            piece.bytes.resize(static_cast<size_t>(head));
        }
        piece.length = head;
        pieces_.insert(pieces_.begin() + static_cast<std::ptrdiff_t>(i) + 1,
                       std::move(tail));
        return i + 1;
    }

    /** Put \a data where the next \a removed bytes from \a at are. */
    void splice(TagLib::offset_t at, TagLib::offset_t removed,
                const TagLib::ByteVector& data) {
        removed = std::min(removed, length_ - at);
        const auto added = static_cast<TagLib::offset_t>(data.size());
        if (removed == added && overwrite(at, data)) return;
        const size_t first = split(at);
        const size_t last = split(at + removed);
        const auto from = pieces_.begin() + static_cast<std::ptrdiff_t>(first);
        const auto to = pieces_.begin() + static_cast<std::ptrdiff_t>(last);
        if (added == 0) {
            pieces_.erase(from, to);
        } else {
            Piece piece{false, 0, added, std::vector<char>(data.begin(), data.end())};
            if (from == to) {
                pieces_.insert(from, std::move(piece));
            } else {
                *from = std::move(piece);
                pieces_.erase(from + 1, to);
            }
        }
        length_ += added - removed;
        index_ = first;
        start_ = at;
    }

    /** Write \a data into the written piece that holds all of its place, if one does. */
    bool overwrite(TagLib::offset_t at, const TagLib::ByteVector& data) {
        if (data.isEmpty()) return true;
        const size_t i = find(at);
        if (i == pieces_.size() || pieces_[i].inSource) return false;
        const TagLib::offset_t skip = at - start_;
        if (pieces_[i].length - skip < static_cast<TagLib::offset_t>(data.size())) {
            return false;
        }
        std::memcpy(pieces_[i].bytes.data() + skip, data.data(), data.size());
        return true;
    }

    std::unique_ptr<std::FILE, CloseFile> source_;
    /** Where the next read of the source starts, or -1 when that is not known. */
    TagLib::offset_t sourceAt_ = -1;
    TagLib::offset_t sourceLength_ = 0;
    /** The bytes of the source from aheadAt_ on that were read last. */
    std::vector<char> ahead_;
    TagLib::offset_t aheadAt_ = 0;
    std::vector<Piece> pieces_;
    TagLib::offset_t length_ = 0;
    TagLib::offset_t position_ = 0;
    bool failed_ = false;
    /** The last piece that find() gave, and where it starts. */
    size_t index_ = 0;
    TagLib::offset_t start_ = 0;
};

}  // namespace taglib_wasm
