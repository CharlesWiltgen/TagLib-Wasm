/**
 * @fileoverview WASI exports for the live handle.
 *
 * A handle table over taglib_live::LiveFile. Scalar verbs cross as plain
 * strings; values that a C ABI cannot express (a property map, a picture list,
 * an atom-edit log) cross as MessagePack arguments. The read projection is
 * generated per call from the live object.
 */

#include "taglib_live.h"

#include "core/taglib_core.h"

#include <mpack/mpack.h>

#include <cstdlib>
#include <cstring>
#include <exception>
#include <memory>
#include <string>
#include <vector>

extern "C" void tl_set_error(tl_error_code code, const char* message);

namespace {

std::vector<std::unique_ptr<taglib_live::LiveFile>> g_liveHandles;

int storeHandle(std::unique_ptr<taglib_live::LiveFile> file) {
    if (file == nullptr) return 0;
    for (size_t i = 0; i < g_liveHandles.size(); ++i) {
        if (g_liveHandles[i] == nullptr) {
            g_liveHandles[i] = std::move(file);
            return static_cast<int>(i) + 1;
        }
    }
    g_liveHandles.push_back(std::move(file));
    return static_cast<int>(g_liveHandles.size());
}

taglib_live::LiveFile* liveHandle(int handle) {
    if (handle <= 0 || static_cast<size_t>(handle) > g_liveHandles.size())
        return nullptr;
    return g_liveHandles[static_cast<size_t>(handle) - 1].get();
}

/** Action verbs: 0 is success, the negative tl_error_code is the failure. */
int fail(tl_error_code code, const char* message) {
    tl_set_error(code, message);
    return static_cast<int>(code);
}

/**
 * Opens return a handle ID, so their one failure convention is 0: a negative
 * error code would be a positive-looking slot to a caller that only rejects 0,
 * and the original (path/buffer) error would be overwritten by a later
 * `bad handle`. The error code itself is still published for the caller.
 */
int failOpen(tl_error_code code, const std::string& message) {
    tl_set_error(code, message.c_str());
    return 0;
}

taglib_live::SaveOptions saveOptions(int version, int id3v1Mode,
                                     int explicitVersion, int explicitId3v1) {
    taglib_live::SaveOptions options;
    options.id3v2Version = version == 3 ? 3 : 4;
    options.id3v1Mode = id3v1Mode >= 0 && id3v1Mode <= 2 ? id3v1Mode : 0;
    options.explicitVersion = explicitVersion != 0;
    options.explicitId3v1 = explicitId3v1 != 0;
    return options;
}

/** Decode a MessagePack array of strings (the LYRICS PropertyMap value). */
bool decodeStringArray(const uint8_t* data, size_t len,
                       std::vector<std::string>& out) {
    mpack_reader_t reader;
    mpack_reader_init_data(&reader, reinterpret_cast<const char*>(data), len);
    const uint32_t count = mpack_expect_array(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return false;
    }
    for (uint32_t i = 0; i < count; ++i) {
        const uint32_t size = mpack_expect_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) break;
        std::string text(size, '\0');
        mpack_read_bytes(&reader, text.data(), size);
        mpack_done_str(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) break;
        out.push_back(std::move(text));
    }
    mpack_done_array(&reader);
    return mpack_reader_destroy(&reader) == mpack_ok;
}

} // namespace

extern "C" {

int tl_live_open_buffer(const uint8_t* buf, size_t len) {
    if (buf == nullptr || len == 0)
        return failOpen(TL_ERROR_INVALID_INPUT, "live open: empty buffer");
    try {
        auto file = taglib_live::LiveFile::openBuffer(
            std::span<const char>(reinterpret_cast<const char*>(buf), len));
        if (file == nullptr)
            return failOpen(TL_ERROR_PARSE_FAILED,
                            "live open: unsupported audio");
        return storeHandle(std::move(file));
    } catch (const std::exception&) {
        return failOpen(TL_ERROR_PARSE_FAILED, "live open: parse threw");
    }
}

int tl_live_open_path(const char* path) {
    if (path == nullptr || path[0] == '\0')
        return failOpen(TL_ERROR_INVALID_INPUT, "live open: empty path");
    try {
        auto file = taglib_live::LiveFile::openPath(path);
        if (file == nullptr)
            return failOpen(TL_ERROR_IO_READ,
                            std::string("live open: cannot read path: ") + path);
        return storeHandle(std::move(file));
    } catch (const std::exception&) {
        return failOpen(TL_ERROR_PARSE_FAILED,
                        std::string("live open: parse threw for ") + path);
    }
}

int tl_live_open_window(const uint8_t* head, size_t headLen,
                        const uint8_t* tail, size_t tailLen, size_t gapSize) {
    if (head == nullptr || headLen == 0)
        return failOpen(TL_ERROR_INVALID_INPUT, "live open: empty head window");
    if (tail == nullptr && tailLen != 0)
        return failOpen(TL_ERROR_INVALID_INPUT, "live open: bad tail window");
    try {
        auto file = taglib_live::LiveFile::openWindow(
            std::span<const char>(reinterpret_cast<const char*>(head), headLen),
            std::span<const char>(reinterpret_cast<const char*>(tail), tailLen),
            gapSize);
        if (file == nullptr)
            return failOpen(TL_ERROR_PARSE_FAILED,
                            "live open: unsupported audio in window");
        return storeHandle(std::move(file));
    } catch (const std::exception&) {
        return failOpen(TL_ERROR_PARSE_FAILED, "live open: window parse threw");
    }
}

int tl_live_detach(int handle) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live detach: bad handle");
    return file->detachBacking()
               ? 0
               : fail(TL_ERROR_IO_READ, "live detach: cannot read the source");
}

int tl_live_is_valid(int handle) {
    const auto* file = liveHandle(handle);
    return file != nullptr && file->isValid() ? 1 : 0;
}

int tl_live_is_mp4(int handle) {
    const auto* file = liveHandle(handle);
    return file != nullptr && file->isMp4() ? 1 : 0;
}

void tl_live_dispose(int handle) {
    if (handle <= 0 || static_cast<size_t>(handle) > g_liveHandles.size())
        return;
    g_liveHandles[static_cast<size_t>(handle) - 1].reset();
}

int tl_live_handle_count() {
    int count = 0;
    for (const auto& slot : g_liveHandles) {
        if (slot != nullptr) ++count;
    }
    return count;
}

char* tl_live_get_scalar(int handle, const char* field) {
    const auto* file = liveHandle(handle);
    if (file == nullptr) {
        tl_set_error(TL_ERROR_INVALID_INPUT, "live get: bad handle");
        return nullptr;
    }
    const auto value = file->scalar(field);
    if (!value.has_value()) return nullptr;
    auto* out = static_cast<char*>(std::malloc(value->size() + 1));
    if (out == nullptr) {
        tl_set_error(TL_ERROR_MEMORY_ALLOCATION, "live get: allocation failed");
        return nullptr;
    }
    std::memcpy(out, value->data(), value->size());
    out[value->size()] = '\0';
    return out;
}

/*!
 * Values are length-delimited, never NUL-terminated: a tag value may legitimately
 * contain an embedded NUL (a single-string multi-value like "Pop\0Rock"), and a
 * C string would silently truncate it.
 */
int tl_live_set_scalar(int handle, const char* field, const char* value,
                       size_t valueLen) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live set: bad handle");
    return file->setScalar(
               field, std::string_view(value == nullptr ? "" : value,
                                       value == nullptr ? 0 : valueLen))
               ? 0
               : fail(TL_ERROR_INVALID_INPUT, "live set: unknown field");
}

int tl_live_set_property(int handle, const char* key, const char* value,
                         size_t valueLen) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live property: bad handle");
    return file->setProperty(
               key, std::string_view(value == nullptr ? "" : value,
                                     value == nullptr ? 0 : valueLen))
               ? 0
               : fail(TL_ERROR_INVALID_INPUT, "live property: write failed");
}

uint8_t* tl_live_get_state(int handle, size_t* outSize) {
    const auto* file = liveHandle(handle);
    if (file == nullptr || outSize == nullptr) {
        tl_set_error(TL_ERROR_INVALID_INPUT, "live state: bad handle");
        return nullptr;
    }
    uint8_t* out = nullptr;
    const tl_error_code rc = file->encodeState(&out, outSize);
    if (rc != TL_SUCCESS) {
        // A failed encoding must publish its own error code: otherwise a stale
        // earlier failure decides the caller's exception.
        tl_set_error(rc, "live state: encode failed");
        return nullptr;
    }
    if (out == nullptr) {
        tl_set_error(TL_ERROR_SERIALIZE_FAILED, "live state: empty encoding");
        return nullptr;
    }
    return out;
}

int tl_live_apply_write(int handle, const uint8_t* data, size_t len) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live write: bad handle");
    if (data == nullptr || len == 0)
        return fail(TL_ERROR_INVALID_INPUT, "live write: empty payload");
    try {
        const tl_error_code rc = file->applyWriteMap(
            std::span<const uint8_t>(data, len));
        if (rc != TL_SUCCESS)
            return fail(rc, "live write: apply failed");
        return 0;
    } catch (const std::exception&) {
        return fail(TL_ERROR_PARSE_FAILED, "live write: apply threw");
    }
}

int tl_live_set_properties(int handle, const uint8_t* data, size_t len) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live properties: bad handle");
    if (data == nullptr || len == 0)
        return fail(TL_ERROR_INVALID_INPUT, "live properties: empty payload");
    try {
        const tl_error_code rc = file->setPropertiesMap(
            std::span<const uint8_t>(data, len));
        if (rc != TL_SUCCESS)
            return fail(rc, "live properties: apply failed");
        return 0;
    } catch (const std::exception&) {
        return fail(TL_ERROR_PARSE_FAILED, "live properties: apply threw");
    }
}

int tl_live_set_lyrics(int handle, const uint8_t* data, size_t len) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live lyrics: bad handle");
    if (data == nullptr || len == 0)
        return fail(TL_ERROR_INVALID_INPUT, "live lyrics: empty payload");
    std::vector<std::string> texts;
    if (!decodeStringArray(data, len, texts))
        return fail(TL_ERROR_INVALID_INPUT, "live lyrics: bad payload");
    return file->setLyrics(texts)
               ? 0
               : fail(TL_ERROR_IO_WRITE, "live lyrics: write failed");
}

uint8_t* tl_live_get_id3v2_frames(int handle, const char* id,
                                  size_t* outSize) {
    const auto* file = liveHandle(handle);
    if (file == nullptr || outSize == nullptr) {
        tl_set_error(TL_ERROR_INVALID_INPUT, "live frames: bad handle");
        return nullptr;
    }
    uint8_t* out = nullptr;
    const tl_error_code rc = file->readId3v2Frames(id, &out, outSize);
    if (rc != TL_SUCCESS) {
        tl_set_error(rc, "live frames: read failed");
        return nullptr;
    }
    return out;
}

int tl_live_strip_id3(int handle, int stripV1, int stripV2) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live strip: bad handle");
    return file->stripId3Tags(stripV1 != 0, stripV2 != 0)
               ? 0
               : fail(TL_ERROR_IO_WRITE, "live strip: failed");
}

int tl_live_save(int handle, int version, int id3v1Mode, int explicitVersion,
                 int explicitId3v1) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live save: bad handle");
    try {
        return file->save(saveOptions(version, id3v1Mode, explicitVersion,
                                      explicitId3v1))
                   ? 0
                   : fail(TL_ERROR_IO_WRITE, "live save: save failed");
    } catch (const std::exception&) {
        return fail(TL_ERROR_PARSE_FAILED, "live save: threw");
    }
}

int tl_live_save_detached(int handle, int version, int id3v1Mode,
                          int explicitVersion, int explicitId3v1) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live save backing: bad handle");
    try {
        return file->saveToBacking(saveOptions(version, id3v1Mode,
                                               explicitVersion, explicitId3v1))
                   ? 0
                   : fail(TL_ERROR_IO_WRITE, "live save backing failed");
    } catch (const std::exception&) {
        return fail(TL_ERROR_PARSE_FAILED, "live save backing: threw");
    }
}

uint8_t* tl_live_get_window(int handle, size_t* headLen, size_t* tailLen,
                            size_t* gapSize) {
    const auto* file = liveHandle(handle);
    if (file == nullptr || headLen == nullptr || tailLen == nullptr ||
        gapSize == nullptr) {
        tl_set_error(TL_ERROR_INVALID_INPUT, "live window: bad handle");
        return nullptr;
    }
    if (!file->isWindowed()) {
        tl_set_error(TL_ERROR_INVALID_INPUT, "live window: handle is not partial");
        return nullptr;
    }
    const std::span<const char> head = file->windowHead();
    const std::span<const char> tail = file->windowTail();
    const size_t total = head.size() + tail.size();
    if (total == 0) {
        tl_set_error(TL_ERROR_SERIALIZE_FAILED, "live window: empty regions");
        return nullptr;
    }
    auto* out = static_cast<uint8_t*>(std::malloc(total));
    if (out == nullptr) {
        tl_set_error(TL_ERROR_MEMORY_ALLOCATION, "live window: allocation failed");
        return nullptr;
    }
    if (!head.empty()) std::memcpy(out, head.data(), head.size());
    if (!tail.empty()) std::memcpy(out + head.size(), tail.data(), tail.size());
    *headLen = head.size();
    *tailLen = tail.size();
    *gapSize = file->windowGapSize();
    return out;
}

uint8_t* tl_live_get_buffer(int handle, size_t* outSize) {
    const auto* file = liveHandle(handle);
    if (file == nullptr || outSize == nullptr) {
        tl_set_error(TL_ERROR_INVALID_INPUT, "live buffer: bad handle");
        return nullptr;
    }
    const std::vector<char> bytes = file->buffer();
    if (bytes.empty()) {
        tl_set_error(TL_ERROR_IO_READ, "live buffer: empty");
        return nullptr;
    }
    auto* copy = static_cast<uint8_t*>(std::malloc(bytes.size()));
    if (copy == nullptr) {
        tl_set_error(TL_ERROR_MEMORY_ALLOCATION, "live buffer: allocation failed");
        return nullptr;
    }
    std::memcpy(copy, bytes.data(), bytes.size());
    *outSize = bytes.size();
    return copy;
}

int tl_live_get_audio_properties(int handle, uint32_t* lengthMs, int* bitrate,
                                 int* sampleRate, int* channels) {
    const auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live audio: bad handle");
    const auto props = file->audioProperties();
    if (!props.has_value())
        return fail(TL_ERROR_UNSUPPORTED_FORMAT, "live audio: no properties");
    if (lengthMs != nullptr) *lengthMs = props->lengthMs;
    if (bitrate != nullptr) *bitrate = props->bitrate;
    if (sampleRate != nullptr) *sampleRate = props->sampleRate;
    if (channels != nullptr) *channels = props->channels;
    return 0;
}

} // extern "C"
