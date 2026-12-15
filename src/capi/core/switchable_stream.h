/**
 * @fileoverview IOStream whose delegate can be swapped without reparsing.
 *
 * A path-backed live file must be parsed through a caller-owned stream so an
 * ordinary save keeps writing straight to disk. A save cannot redirect an
 * already parsed file to another destination — upstream establishes the stream
 * at construction and exposes no setter (taglib/toolkit/tfile.h). Swapping the
 * delegate keeps the parsed object and its stream address stable: detach
 * copies the path-backed bytes into a private VectorStream (preserving the
 * cursor) and closes the FileStream, so the parsed object saves into private
 * memory.
 *
 * `name()` is deliberately empty: class selection is content-first through
 * TagLib's content detection, with the path hint consulted only when content
 * is inconclusive (taglib_select.cpp), never through FileRef's extension
 * route.
 */
#pragma once

#include <memory>
#include <string>
#include <utility>
#include <vector>

#include <taglib.h>
#include <tbytevector.h>
#include <tfile.h>
#include <tiostream.h>

#include "vector_stream.h"

namespace taglib_wasm {

class SwitchableStream : public TagLib::IOStream {
public:
    explicit SwitchableStream(std::unique_ptr<TagLib::IOStream> delegate)
        : delegate_(std::move(delegate)) {}

    TagLib::FileName name() const override { return ""; }

    TagLib::ByteVector readBlock(size_t length) override {
        return delegate_->readBlock(length);
    }

    // Only the private in-memory delegate is writable. Until detach swaps in
    // a VectorStream, the path-backed delegate is reference-only and every
    // mutating stream verb is refused locally (FileStream::removeBlock and
    // truncate do not check readOnly themselves).
    void writeBlock(const TagLib::ByteVector& data) override {
        if (memory() != nullptr) delegate_->writeBlock(data);
    }

    void insert(const TagLib::ByteVector& data, TagLib::offset_t start = 0,
                size_t replace = 0) override {
        if (memory() != nullptr) delegate_->insert(data, start, replace);
    }

    void removeBlock(TagLib::offset_t start = 0, size_t length = 0) override {
        if (memory() != nullptr) delegate_->removeBlock(start, length);
    }

    bool readOnly() const override {
        return memory() == nullptr || delegate_->readOnly();
    }
    bool isOpen() const override { return delegate_->isOpen(); }

    void seek(TagLib::offset_t offset, Position p = Beginning) override {
        delegate_->seek(offset, p);
    }

    void clear() override { delegate_->clear(); }
    TagLib::offset_t tell() const override { return delegate_->tell(); }
    TagLib::offset_t length() override { return delegate_->length(); }

    void truncate(TagLib::offset_t length) override {
        if (memory() != nullptr) delegate_->truncate(length);
    }

    /** Adopt `bytes` as the delegate, keeping the stream cursor. */
    bool switchToMemory(std::vector<char> bytes) {
        const TagLib::offset_t position = delegate_->tell();
        auto memory = std::make_unique<VectorStream>(std::move(bytes));
        memory->seek(position, Beginning);
        delegate_ = std::move(memory);
        return true;
    }

    VectorStream* memory() {
        return dynamic_cast<VectorStream*>(delegate_.get());
    }

    const VectorStream* memory() const {
        return dynamic_cast<const VectorStream*>(delegate_.get());
    }

private:
    std::unique_ptr<TagLib::IOStream> delegate_;
};

} // namespace taglib_wasm
