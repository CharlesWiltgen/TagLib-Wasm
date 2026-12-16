/**
 * @fileoverview WASI exports for the live handle.
 *
 * A handle table over taglib_live::LiveFile. Scalar verbs cross as plain
 * strings; values that a C ABI cannot express (a property map, a picture list,
 * an atom-edit log) cross as MessagePack arguments. The read projection is
 * generated per call from the live object.
 */

#include "taglib_live.h"
#include "taglib_select.h"

#include "core/taglib_core.h"

#include <cmath>
#include <cstdint>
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
    // A selection tie is its own typed failure, whatever the open verb.
    if (const char* tie = taglib_wasm::last_selection_ambiguity();
        tie[0] != '\0') {
        tl_set_error(TL_ERROR_AMBIGUOUS_FORMAT, tie);
        return 0;
    }
    tl_set_error(code, message.c_str());
    return 0;
}

taglib_live::SaveOptions saveOptions(int version, int id3v1Mode) {
    taglib_live::SaveOptions options;
    options.id3v2Version = version == 3 ? 3 : 4;
    options.id3v1Mode = id3v1Mode >= 0 && id3v1Mode <= 2 ? id3v1Mode : 0;
    return options;
}

} // namespace

extern "C" {

int tl_live_open_buffer(const uint8_t* buf, size_t len, const char* filename) {
    taglib_wasm::reset_selection_ambiguity();
    if (buf == nullptr || len == 0)
        return failOpen(TL_ERROR_INVALID_INPUT, "live open: empty buffer");
    try {
        auto file = taglib_live::LiveFile::openBuffer(
            std::span<const char>(reinterpret_cast<const char*>(buf), len),
            filename);
        if (file == nullptr)
            return failOpen(TL_ERROR_PARSE_FAILED,
                            "live open: unsupported audio");
        return storeHandle(std::move(file));
    } catch (const std::exception&) {
        return failOpen(TL_ERROR_PARSE_FAILED, "live open: parse threw");
    }
}

int tl_live_open_buffer_like(const uint8_t* buf, size_t len, int like) {
    taglib_wasm::reset_selection_ambiguity();
    const auto* established = liveHandle(like);
    if (established == nullptr)
        return failOpen(TL_ERROR_INVALID_INPUT, "live open like: bad handle");
    if (buf == nullptr || len == 0)
        return failOpen(TL_ERROR_INVALID_INPUT, "live open like: empty buffer");
    try {
        auto file = taglib_live::LiveFile::openBufferAs(
            std::span<const char>(reinterpret_cast<const char*>(buf), len),
            established->format());
        if (file == nullptr)
            return failOpen(TL_ERROR_PARSE_FAILED,
                            "live open like: the bytes do not parse as the "
                            "established class");
        return storeHandle(std::move(file));
    } catch (const std::exception&) {
        return failOpen(TL_ERROR_PARSE_FAILED, "live open like: parse threw");
    }
}

int tl_live_open_window_like(const uint8_t* head, size_t headLen,
                             const uint8_t* tail, size_t tailLen,
                             double totalSize, int like) {
    taglib_wasm::reset_selection_ambiguity();
    const auto* established = liveHandle(like);
    if (established == nullptr)
        return failOpen(TL_ERROR_INVALID_INPUT, "live open window like: bad handle");
    if (head == nullptr || headLen == 0 ||
        (tail == nullptr && tailLen > 0) || !std::isfinite(totalSize) ||
        totalSize <= static_cast<double>(headLen + tailLen)) {
        return failOpen(TL_ERROR_INVALID_INPUT,
                        "live open window like: invalid window");
    }
    try {
        auto file = taglib_live::LiveFile::openWindowAs(
            std::span<const char>(reinterpret_cast<const char*>(head), headLen),
            std::span<const char>(reinterpret_cast<const char*>(tail), tailLen),
            static_cast<std::int64_t>(totalSize), established->format());
        if (file == nullptr)
            return failOpen(TL_ERROR_PARSE_FAILED,
                            "live open window like: the window does not parse "
                            "as the established class");
        return storeHandle(std::move(file));
    } catch (const std::exception&) {
        return failOpen(TL_ERROR_PARSE_FAILED,
                        "live open window like: parse threw");
    }
}

int tl_live_open_window(const uint8_t* head, size_t headLen,
                        const uint8_t* tail, size_t tailLen,
                        double totalSize, const char* filename) {
    taglib_wasm::reset_selection_ambiguity();
    if (head == nullptr || headLen == 0 ||
        (tail == nullptr && tailLen > 0) || !std::isfinite(totalSize) ||
        totalSize <= static_cast<double>(headLen + tailLen)) {
        return failOpen(TL_ERROR_INVALID_INPUT,
                        "live open window: invalid window");
    }
    try {
        auto file = taglib_live::LiveFile::openWindow(
            std::span<const char>(reinterpret_cast<const char*>(head),
                                  headLen),
            std::span<const char>(reinterpret_cast<const char*>(tail),
                                  tailLen),
            static_cast<std::int64_t>(totalSize), filename);
        if (file == nullptr)
            return failOpen(TL_ERROR_PARSE_FAILED,
                            "live open window: unsupported audio");
        return storeHandle(std::move(file));
    } catch (const std::exception&) {
        return failOpen(TL_ERROR_PARSE_FAILED, "live open window: parse threw");
    }
}

int tl_live_open_path(const char* path) {
    taglib_wasm::reset_selection_ambiguity();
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

int tl_live_detach(int handle) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live detach: bad handle");
    return file->detachBacking()
               ? 0
               : fail(TL_ERROR_IO_READ, "live detach: cannot read the source");
}

void tl_live_invalidate(int handle) {
    auto* file = liveHandle(handle);
    if (file != nullptr) file->invalidate();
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
               : fail(TL_ERROR_INVALID_INPUT,
                      "live set: unknown field or invalid value");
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

int tl_live_save(int handle, int version, int id3v1Mode) {
    auto* file = liveHandle(handle);
    if (file == nullptr)
        return fail(TL_ERROR_INVALID_INPUT, "live save: bad handle");
    try {
        const taglib_live::LiveSaveOutcome outcome =
            file->save(saveOptions(version, id3v1Mode));
        if (outcome.status == taglib_live::LiveSaveStatus::Saved) return 0;
        if (outcome.status == taglib_live::LiveSaveStatus::Refused) {
            return fail(TL_ERROR_SAVE_REFUSED, outcome.message.c_str());
        }
        return fail(TL_ERROR_IO_WRITE, "live save: save failed");
    } catch (const std::exception&) {
        return fail(TL_ERROR_PARSE_FAILED, "live save: threw");
    }
}


size_t tl_live_buffer_size(int handle) {
    const auto* file = liveHandle(handle);
    if (file == nullptr) return 0;
    return file->buffer().size();
}

/**
 * Borrowed view of the resident recording (no allocation, no copy). The
 * pointer is valid only until the next mutation, save, load, or dispose of
 * the handle, so the caller must copy from it into JS-owned storage before
 * any further native call on this handle.
 */
const uint8_t* tl_live_buffer_ptr(int handle) {
    const auto* file = liveHandle(handle);
    if (file == nullptr) {
        tl_set_error(TL_ERROR_INVALID_INPUT, "live buffer: bad handle");
        return nullptr;
    }
    const std::span<const char> bytes = file->buffer();
    if (bytes.empty()) {
        tl_set_error(TL_ERROR_IO_READ, "live buffer: empty");
        return nullptr;
    }
    return reinterpret_cast<const uint8_t*>(bytes.data());
}

} // extern "C"
