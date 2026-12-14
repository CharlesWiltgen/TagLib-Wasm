/**
 * @fileoverview IOStream whose delegate can be swapped without reparsing.
 *
 * A path-backed live file must be parsed through a caller-owned stream: the
 * FileRef reads the stream's NAME for extension detection. The delegate is
 * replaced after a native save so the old FileStream is dropped — and thus
 * flushed and closed — before anything reads the path back (the parsed file
 * never owned the caller-owned stream).
 */
#pragma once

#include <memory>
#include <string>
#include <utility>

#include <taglib.h>
#include <tbytevector.h>
#include <tfile.h>
#include <tiostream.h>

namespace taglib_wasm {

class SwitchableStream : public TagLib::IOStream {
public:
    // TagLib::FileName is a raw const char* on non-Windows: copy it, never
    // keep the delegate's pointer (the delegate is replaced after a save).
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

    /**
     * Replace the delegate with an unrelated stream. Dropping the old
     * FileStream is what flushes and closes it: the parsed file never owned
     * the caller-owned stream, so a save's stdio buffer would otherwise stay
     * invisible to a path read until much later.
     */
    void replaceDelegate(std::unique_ptr<TagLib::IOStream> delegate) {
        delegate_ = std::move(delegate);
    }

private:
    std::unique_ptr<TagLib::IOStream> delegate_;
#ifndef _WIN32
    std::string name_;
#else
    TagLib::FileName name_;
#endif
};

} // namespace taglib_wasm
