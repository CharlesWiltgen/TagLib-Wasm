/**
 * @fileoverview Emscripten binding: the same computed-diff boundary as WASI.
 *
 * The native metadata model lives in the shared C API (`taglib_read.cpp` /
 * `taglib_write.cpp`): read returns the MessagePack snapshot with per-owner
 * `_tags`, write applies exactly the `_owners` diff. This file only stores the
 * current bytes and forwards both calls; the JS structure is the authority.
 */

#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "core/taglib_core.h"

extern "C" {
uint8_t* tl_read_tags(const char* path, const uint8_t* buf, size_t len,
                      size_t* out_size);
uint8_t* tl_read_id3v2_frames(const char* path, const uint8_t* buf, size_t len,
                              const char* id, size_t* out_size);
int tl_write_tags(const char* path, const uint8_t* buf, size_t len,
                       const uint8_t* tags, size_t tags_size,
                       uint8_t** out_buf, size_t* out_size);
}

using emscripten::val;

namespace {

std::vector<uint8_t> toBytes(const val& data)
{
    if (data.isNull() || data.isUndefined()) return {};
    return emscripten::convertJSArrayToNumberVector<uint8_t>(data);
}

val copyBytes(const uint8_t* data, size_t size)
{
    val out = val::global("Uint8Array").new_(static_cast<unsigned int>(size));
    if (size > 0) {
        out.call<void>("set",
                       val(emscripten::typed_memory_view(size, data)));
    }
    return out;
}

} // namespace

class FileHandle {
public:
    bool loadFromBuffer(const val& data)
    {
        bytes_ = toBytes(data);
        valid_ = !bytes_.empty();
        return valid_;
    }

    bool isValid() const { return valid_; }

    /** The MessagePack read snapshot, copied out of Wasm memory. */
    val readShim()
    {
        if (!valid_) return val::null();
        size_t size = 0;
        uint8_t* out =
            tl_read_tags(nullptr, bytes_.data(), bytes_.size(), &size);
        if (out == nullptr) return val::null();
        val copy = copyBytes(out, size);
        std::free(out);
        return copy;
    }

    /** Apply a computed structure diff; returns a tl_error_code (0 = ok). */
    int writeShim(const val& tags)
    {
        if (!valid_) return TL_ERROR_INVALID_INPUT;
        const std::vector<uint8_t> payload = toBytes(tags);
        uint8_t* written = nullptr;
        size_t writtenSize = 0;
        const tl_error_code code =
            static_cast<tl_error_code>(
                tl_write_tags(nullptr, bytes_.data(), bytes_.size(),
                              payload.data(), payload.size(), &written,
                              &writtenSize));
        if (code != TL_SUCCESS) return static_cast<int>(code);
        bytes_.assign(written, written + writtenSize);
        std::free(written);
        return TL_SUCCESS;
    }

    /** Raw ID3v2 frames as MessagePack, for the storage-only transport. */
    val readId3v2Frames(const std::string& id)
    {
        if (!valid_) return val::null();
        size_t size = 0;
        uint8_t* out = tl_read_id3v2_frames(
            nullptr, bytes_.data(), bytes_.size(),
            id.empty() ? nullptr : id.c_str(), &size);
        if (out == nullptr) return val::null();
        val copy = copyBytes(out, size);
        std::free(out);
        return copy;
    }

    val getBuffer() const { return copyBytes(bytes_.data(), bytes_.size()); }

    int getWriteProtocol() const { return TAGLIB_WASM_WRITE_PROTOCOL; }

    void destroy()
    {
        bytes_.clear();
        valid_ = false;
    }

private:
    std::vector<uint8_t> bytes_;
    bool valid_ = false;
};

EMSCRIPTEN_BINDINGS(taglib_wasm) {
    emscripten::class_<FileHandle>("FileHandle")
        .constructor<>()
        .function("loadFromBuffer", &FileHandle::loadFromBuffer)
        .function("isValid", &FileHandle::isValid)
        .function("readShim", &FileHandle::readShim)
        .function("writeShim", &FileHandle::writeShim)
        .function("readId3v2Frames", &FileHandle::readId3v2Frames)
        .function("getBuffer", &FileHandle::getBuffer)
        .function("getWriteProtocol", &FileHandle::getWriteProtocol)
        .function("destroy", &FileHandle::destroy);

    emscripten::function("createFileHandle", +[]() {
        return new FileHandle();
    }, emscripten::allow_raw_pointers());

    emscripten::function("getVersion", +[]() -> std::string {
        return std::string(tl_version());
    });

    emscripten::function("getWriteProtocol", +[]() -> int {
        return TAGLIB_WASM_WRITE_PROTOCOL;
    });
}
