/**
 * @fileoverview IOStream whose delegate can be swapped without reparsing.
 *
 * A path-backed live file must be parsed through a caller-owned stream: the
 * FileRef reads the stream's NAME for extension detection, and an ordinary
 * save keeps writing straight to disk. A save-as cannot redirect an already
 * parsed file to another destination — upstream establishes the stream at
 * construction and exposes no setter (taglib/toolkit/tfile.h). Rebuilding the
 * file elsewhere would mean a metadata transfer, which is the model the live
 * handle replaced.
 *
 * Swapping the delegate keeps the parsed object and its stream address stable:
 * the first distinct-target save detaches the backing bytes into a private
 * VectorStream (preserving the cursor) and the ordinary native save then writes
 * there. Nothing but bytes crosses the save boundary.
 */
#pragma once

#include <memory>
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
        : delegate_(std::move(delegate)), name_(delegate_->name()) {}

    TagLib::FileName name() const override { return name_; }

    TagLib::ByteVector readBlock(size_t length) override {
        return delegate_->readBlock(length);
    }

    void writeBlock(const TagLib::ByteVector& data) override {
        delegate_->writeBlock(data);
    }

    void insert(const TagLib::ByteVector& data, TagLib::offset_t start = 0,
                size_t replace = 0) override {
        delegate_->insert(data, start, replace);
    }

    void removeBlock(TagLib::offset_t start = 0, size_t length = 0) override {
        delegate_->removeBlock(start, length);
    }

    bool readOnly() const override { return delegate_->readOnly(); }
    bool isOpen() const override { return delegate_->isOpen(); }

    void seek(TagLib::offset_t offset, Position p = Beginning) override {
        delegate_->seek(offset, p);
    }

    void clear() override { delegate_->clear(); }
    TagLib::offset_t tell() const override { return delegate_->tell(); }
    TagLib::offset_t length() override { return delegate_->length(); }

    void truncate(TagLib::offset_t length) override {
        delegate_->truncate(length);
    }

    /** Adopt `bytes` as the delegate, keeping the stream cursor. */
    bool switchToMemory(std::vector<char> bytes) {
        const TagLib::offset_t position = delegate_->tell();
        auto memory = std::make_unique<VectorStream>(std::move(bytes));
        memory->seek(position, Beginning);
        delegate_ = std::move(memory);
        return true;
    }

    /** Replace the memory delegate (a verified reparse of the same bytes). */
    void replaceMemory(std::unique_ptr<VectorStream> memory) {
        delegate_ = std::move(memory);
    }

    /**
     * Replace the delegate with an unrelated stream. Dropping the old
     * FileStream is what flushes and closes it: the parsed file never owned
     * the caller-owned stream, so a save's stdio buffer would otherwise stay
     * invisible to a path read until much later.
     */
    void replaceDelegate(std::unique_ptr<TagLib::IOStream> delegate) {
        delegate_ = std::move(delegate);
    }

    VectorStream* memory() {
        return dynamic_cast<VectorStream*>(delegate_.get());
    }

    const VectorStream* memory() const {
        return dynamic_cast<const VectorStream*>(delegate_.get());
    }

    bool isMemory() const { return memory() != nullptr; }

private:
    std::unique_ptr<TagLib::IOStream> delegate_;
    TagLib::FileName name_;
};

} // namespace taglib_wasm
