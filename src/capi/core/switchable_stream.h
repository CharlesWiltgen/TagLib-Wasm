/**
 * @fileoverview IOStream whose delegate can be swapped without reparsing.
 *
 * A path-backed live file must be parsed through a caller-owned stream: the
 * FileRef reads the stream's NAME for extension detection, and an ordinary
 * save keeps writing straight to disk. A save cannot redirect an already
 * parsed file to another destination — upstream establishes the stream at
 * construction and exposes no setter (taglib/toolkit/tfile.h). Swapping the
 * delegate keeps the parsed object and its stream address stable: detach
 * copies the path-backed bytes into a private VectorStream (preserving the
 * cursor) and closes the FileStream, so the parsed object saves into private
 * memory.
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
    // TagLib::FileName is a raw const char* on non-Windows: copy it, never
    // keep the delegate's pointer (the delegate is replaced on detach).
#ifndef _WIN32
    explicit SwitchableStream(std::unique_ptr<TagLib::IOStream> delegate)
        : delegate_(std::move(delegate)),
          name_(delegate_->name() != nullptr ? delegate_->name() : "") {}

    TagLib::FileName name() const override { return name_.c_str(); }
#else
    explicit SwitchableStream(std::unique_ptr<TagLib::IOStream> delegate)
        : delegate_(std::move(delegate)), name_(delegate_->name()) {}

    TagLib::FileName name() const override { return name_; }
#endif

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
     * the caller-owned stream.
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
#ifndef _WIN32
    std::string name_;
#else
    TagLib::FileName name_;
#endif
};

} // namespace taglib_wasm
