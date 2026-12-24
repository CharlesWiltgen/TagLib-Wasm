/**
 * @fileoverview The functions that JavaScript calls, the same ones in both backends.
 *
 * Arguments and results are numbers and places in memory that the caller took itself
 * and saw to be there. Nothing here hands text or objects to JavaScript, so no memory
 * is taken that nobody checks (taglib-mfmy.137).
 *
 * A handle table over taglib_live::LiveFile. Scalar verbs cross as plain
 * strings; values that a C ABI cannot express (a property map, a picture list,
 * an atom-edit log) cross as MessagePack arguments. The read projection is
 * generated per call from the live object.
 */

#include "taglib_live.h"
#include "taglib_property_patch_decode.h"
#include "taglib_select.h"

#include "core/taglib_core.h"

#include <taglib.h>

#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <memory>
#include <string>
#include <utility>
#include <vector>

extern "C" void tl_set_error(tl_error_code code, const char* message);

namespace {

std::vector<std::unique_ptr<taglib_live::LiveFile>> g_liveHandles;

/** The bytes that tl_live_input() made room for, until an open takes them over. */
std::vector<char> g_input;

/** The bytes of a file to open: g_input itself, or a copy of any others. */
std::vector<char> takeInput(const uint8_t* buf, size_t len) {
    std::vector<char> input = std::exchange(g_input, {});
    const auto* bytes = reinterpret_cast<const char*>(buf);
    if (input.data() == bytes && input.size() == len) return input;
    return std::vector<char>(bytes, bytes + len);
}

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
int fail(tl_error_code code, const char* message = nullptr) {
    tl_set_error(code, message);
    return static_cast<int>(code);
}

/**
 * Opens return a handle ID, so their one failure convention is 0: a negative
 * error code would be a positive-looking slot to a caller that only rejects 0,
 * and the original (path/buffer) error would be overwritten by a later
 * `bad handle`. The error code itself is still published for the caller.
 */
int failOpen(tl_error_code code, const char* message = nullptr) {
    // A selection tie is its own typed failure, whatever the open verb.
    if (const char* tie = taglib_wasm::last_selection_ambiguity();
        tie[0] != '\0') {
        tl_set_error(TL_ERROR_AMBIGUOUS_FORMAT, tie);
        return 0;
    }
    tl_set_error(code, message);
    return 0;
}

/** Reads: null is the failure. */
std::nullptr_t failRead(tl_error_code code, const char* message = nullptr) {
    tl_set_error(code, message);
    return nullptr;
}

taglib_live::SaveOptions saveOptions(int version, int id3v1Mode) {
    taglib_live::SaveOptions options;
    options.id3v2Version = version;
    options.id3v1Mode = id3v1Mode;
    return options;
}

} // namespace

extern "C" {

/**
 * Room for a file of \a len bytes, which the next open from memory takes over: a copy
 * would need the memory twice. Null where there is none, as from tl_malloc(); a vector
 * says so with std::length_error from 2 GiB on.
 */
uint8_t* tl_live_input(size_t len) {
    try {
        g_input = std::vector<char>();
        g_input.resize(len);
        return reinterpret_cast<uint8_t*>(g_input.data());
    } catch (const std::exception&) {
        return nullptr;
    }
}

int tl_live_open_buffer(const uint8_t* buf, size_t len, const char* filename) {
    taglib_wasm::reset_selection_ambiguity();
    if (buf == nullptr || len == 0)
        return failOpen(TL_ERROR_NOT_AUDIO);
    try {
        auto file = taglib_live::LiveFile::openBuffer(takeInput(buf, len), filename);
        if (file == nullptr) return failOpen(TL_ERROR_NOT_AUDIO);
        return storeHandle(std::move(file));
    } catch (const std::exception& error) {
        return failOpen(taglib_wasm::exception_code(error, TL_ERROR_NOT_AUDIO));
    }
}

int tl_live_open_buffer_like(const uint8_t* buf, size_t len, int like) {
    taglib_wasm::reset_selection_ambiguity();
    try {
        // First of all, so that a refusal gives the room back.
        std::vector<char> input = takeInput(buf, len);
        const auto* established = liveHandle(like);
        if (established == nullptr) return failOpen(TL_ERROR_DEAD_HANDLE);
        auto file = taglib_live::LiveFile::openBufferAs(std::move(input),
                                                        established->format());
        if (file == nullptr) return failOpen(TL_ERROR_NOT_AUDIO);
        return storeHandle(std::move(file));
    } catch (const std::exception& error) {
        return failOpen(taglib_wasm::exception_code(error, TL_ERROR_NOT_AUDIO));
    }
}

int tl_live_open_window_like(const uint8_t* head, size_t headLen,
                             const uint8_t* tail, size_t tailLen,
                             double totalSize, int like) {
    taglib_wasm::reset_selection_ambiguity();
    const auto* established = liveHandle(like);
    if (established == nullptr)
        return failOpen(TL_ERROR_DEAD_HANDLE);
    if (head == nullptr || headLen == 0 ||
        (tail == nullptr && tailLen > 0) || !std::isfinite(totalSize) ||
        totalSize <= static_cast<double>(headLen + tailLen)) {
        return failOpen(TL_ERROR_INTERNAL, "invalid window");
    }
    try {
        auto file = taglib_live::LiveFile::openWindowAs(
            std::span<const char>(reinterpret_cast<const char*>(head), headLen),
            std::span<const char>(reinterpret_cast<const char*>(tail), tailLen),
            static_cast<std::int64_t>(totalSize), established->format());
        if (file == nullptr) return failOpen(TL_ERROR_NOT_AUDIO);
        return storeHandle(std::move(file));
    } catch (const std::exception& error) {
        return failOpen(taglib_wasm::exception_code(error, TL_ERROR_NOT_AUDIO));
    }
}

int tl_live_open_window(const uint8_t* head, size_t headLen,
                        const uint8_t* tail, size_t tailLen,
                        double totalSize, const char* filename) {
    taglib_wasm::reset_selection_ambiguity();
    if (head == nullptr || headLen == 0 ||
        (tail == nullptr && tailLen > 0) || !std::isfinite(totalSize) ||
        totalSize <= static_cast<double>(headLen + tailLen)) {
        return failOpen(TL_ERROR_INTERNAL, "invalid window");
    }
    try {
        auto file = taglib_live::LiveFile::openWindow(
            std::span<const char>(reinterpret_cast<const char*>(head),
                                  headLen),
            std::span<const char>(reinterpret_cast<const char*>(tail),
                                  tailLen),
            static_cast<std::int64_t>(totalSize), filename);
        if (file == nullptr) return failOpen(TL_ERROR_NOT_AUDIO);
        return storeHandle(std::move(file));
    } catch (const std::exception& error) {
        return failOpen(taglib_wasm::exception_code(error, TL_ERROR_NOT_AUDIO));
    }
}

int tl_live_open_path(const char* path) {
    taglib_wasm::reset_selection_ambiguity();
    if (path == nullptr || path[0] == '\0')
        return failOpen(TL_ERROR_INTERNAL, "empty path");
    try {
        tl_error_code code = TL_SUCCESS;
        auto file = taglib_live::LiveFile::openPath(path, code);
        if (file == nullptr) return failOpen(code);
        return storeHandle(std::move(file));
    } catch (const std::exception& error) {
        return failOpen(taglib_wasm::exception_code(error, TL_ERROR_NOT_AUDIO));
    }
}

/** The size of a file opened by path; a double, as it can be past 4 GB. */
double tl_live_content_size(int handle) {
    const auto* file = liveHandle(handle);
    return file == nullptr ? 0 : static_cast<double>(file->contentSize());
}

int tl_live_copy_content(int handle, double at, uint8_t* to, size_t size) {
    auto* file = liveHandle(handle);
    if (file == nullptr) return fail(TL_ERROR_DEAD_HANDLE);
    const std::span<char> out(reinterpret_cast<char*>(to), size);
    return file->copyContent(static_cast<TagLib::offset_t>(at), out)
               ? 0
               : fail(TL_ERROR_READ_FAILED);
}

/** Three doubles for each range: where it is, its length, and its place in the source. */
uint8_t* tl_live_content_ranges(int handle, size_t* outSize) {
    const auto* file = liveHandle(handle);
    if (file == nullptr) return failRead(TL_ERROR_DEAD_HANDLE);
    if (outSize == nullptr) return failRead(TL_ERROR_INTERNAL, "no place for the size");
    try {
        const auto ranges = file->contentRanges();
        const size_t size = ranges.size() * 3 * sizeof(double);
        auto* out = static_cast<double*>(tl_malloc(size));
        if (out == nullptr) return failRead(TL_ERROR_OUT_OF_MEMORY);
        size_t i = 0;
        for (const auto& range : ranges) {
            out[i++] = static_cast<double>(range.at);
            out[i++] = static_cast<double>(range.length);
            out[i++] = static_cast<double>(range.source);
        }
        *outSize = size;
        return reinterpret_cast<uint8_t*>(out);
    } catch (const std::exception& error) {
        return failRead(taglib_wasm::exception_code(error, TL_ERROR_INTERNAL));
    }
}

int tl_live_settle_source(int handle) {
    auto* file = liveHandle(handle);
    if (file == nullptr) return fail(TL_ERROR_DEAD_HANDLE);
    return file->settleSource() ? 0 : fail(TL_ERROR_READ_FAILED);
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
    if (file == nullptr || !file->isValid()) return fail(TL_ERROR_DEAD_HANDLE);
    return file->isMp4() ? 1 : 0;
}

void tl_live_dispose(int handle) {
    if (handle <= 0 || static_cast<size_t>(handle) > g_liveHandles.size())
        return;
    g_liveHandles[static_cast<size_t>(handle) - 1].reset();
}

/** The table of each field's spellings, handed over when the module loads. */
int tl_set_property_spellings(const uint8_t* data, size_t len) {
    const tl_error_code rc = taglib_wasm::set_property_spellings(data, len);
    return rc == TL_SUCCESS ? 0 : fail(rc, "malformed spellings table");
}

/** The version of TagLib, such as "2.3.1". */
const char* tl_version() {
    static const std::string version = std::to_string(TAGLIB_MAJOR_VERSION) + "." +
                                       std::to_string(TAGLIB_MINOR_VERSION) + "." +
                                       std::to_string(TAGLIB_PATCH_VERSION);
    return version.c_str();
}

/** The extensions of the files that TagLib opens, in small letters, one space between. */
const char* tl_file_extensions() {
    static const std::string extensions =
        TagLib::FileRef::defaultFileExtensions().toString(" ").to8Bit();
    return extensions.c_str();
}

int tl_live_handle_count() {
    int count = 0;
    for (const auto& slot : g_liveHandles) {
        if (slot != nullptr) ++count;
    }
    return count;
}

uint8_t* tl_live_get_state(int handle, size_t* outSize) {
    const auto* file = liveHandle(handle);
    if (file == nullptr) return failRead(TL_ERROR_DEAD_HANDLE);
    if (outSize == nullptr) return failRead(TL_ERROR_INTERNAL, "no place for the size");
    uint8_t* out = nullptr;
    const tl_error_code rc = file->encodeState(&out, outSize);
    if (rc != TL_SUCCESS) return failRead(rc, "the tags could not be encoded");
    if (out == nullptr) return failRead(TL_ERROR_INTERNAL, "empty encoding");
    return out;
}

int tl_live_apply_write(int handle, const uint8_t* data, size_t len) {
    auto* file = liveHandle(handle);
    if (file == nullptr) return fail(TL_ERROR_DEAD_HANDLE);
    if (data == nullptr || len == 0)
        return fail(TL_ERROR_INTERNAL, "empty payload");
    try {
        const tl_error_code rc = file->applyWriteMap(
            std::span<const uint8_t>(data, len));
        return rc == TL_SUCCESS ? 0 : fail(rc, "the edit was refused");
    } catch (const std::exception& error) {
        return fail(taglib_wasm::exception_code(error, TL_ERROR_INTERNAL), "the edit threw");
    }
}

uint8_t* tl_live_set_properties(int handle, const uint8_t* data, size_t len,
                                size_t* outSize) {
    auto* file = liveHandle(handle);
    if (file == nullptr) return failRead(TL_ERROR_DEAD_HANDLE);
    if (outSize == nullptr) return failRead(TL_ERROR_INTERNAL, "no place for the size");
    try {
        uint8_t* out = nullptr;
        const tl_error_code rc = file->setPropertiesMap(
            std::span<const uint8_t>(data, len), &out, outSize);
        return rc == TL_SUCCESS ? out : failRead(rc, "the property patch was refused");
    } catch (const std::exception& error) {
        return failRead(taglib_wasm::exception_code(error, TL_ERROR_INTERNAL),
                        "the property patch threw");
    }
}

int tl_live_set_pictures(int handle, const uint8_t* data, size_t len) {
    auto* file = liveHandle(handle);
    if (file == nullptr) return fail(TL_ERROR_DEAD_HANDLE);
    try {
        bool changed = true;
        const tl_error_code rc = file->setPicturesMap(
            std::span<const uint8_t>(data, len), &changed);
        if (rc != TL_SUCCESS) return fail(rc, "the picture list was refused");
        return changed ? 0 : 1;
    } catch (const std::exception& error) {
        return fail(taglib_wasm::exception_code(error, TL_ERROR_INTERNAL), "the pictures threw");
    }
}

uint8_t* tl_live_get_id3v2_frames(int handle, const char* id,
                                  size_t* outSize) {
    const auto* file = liveHandle(handle);
    if (file == nullptr) return failRead(TL_ERROR_DEAD_HANDLE);
    if (outSize == nullptr) return failRead(TL_ERROR_INTERNAL, "no place for the size");
    uint8_t* out = nullptr;
    const tl_error_code rc = file->readId3v2Frames(id, &out, outSize);
    return rc == TL_SUCCESS ? out : failRead(rc, "the frames could not be encoded");
}

int tl_live_holds(int handle, const char* what) {
    const auto* file = liveHandle(handle);
    if (file == nullptr || !file->isValid()) return fail(TL_ERROR_DEAD_HANDLE);
    if (what == nullptr) return fail(TL_ERROR_INTERNAL, "no name of what to hold");
    try {
        return file->holds(what) ? 1 : 0;
    } catch (const std::exception& error) {
        return fail(taglib_wasm::exception_code(error, TL_ERROR_INTERNAL));
    }
}

uint8_t* tl_live_strip_id3(int handle, int stripV1, int stripV2, size_t* outSize) {
    auto* file = liveHandle(handle);
    if (file == nullptr) return failRead(TL_ERROR_DEAD_HANDLE);
    if (outSize == nullptr) return failRead(TL_ERROR_INTERNAL, "no place for the size");
    try {
        uint8_t* out = nullptr;
        const tl_error_code rc =
            file->stripId3Tags(stripV1 != 0, stripV2 != 0, &out, outSize);
        return rc == TL_SUCCESS ? out : failRead(rc, "the tags could not be removed");
    } catch (const std::exception& error) {
        return failRead(taglib_wasm::exception_code(error, TL_ERROR_INTERNAL),
                        "the removal threw");
    }
}

int tl_live_save(int handle, int version, int id3v1Mode) {
    auto* file = liveHandle(handle);
    if (file == nullptr || !file->isValid()) return fail(TL_ERROR_DEAD_HANDLE);
    try {
        const taglib_live::LiveSaveOutcome outcome =
            file->save(saveOptions(version, id3v1Mode));
        if (outcome.status == taglib_live::LiveSaveStatus::Saved) return 0;
        if (outcome.status == taglib_live::LiveSaveStatus::Refused) {
            return fail(TL_ERROR_SAVE_REFUSED, outcome.message.c_str());
        }
        return fail(TL_ERROR_SAVE_FAILED);
    } catch (const std::exception& error) {
        return fail(taglib_wasm::exception_code(error, TL_ERROR_SAVE_FAILED));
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
    if (file == nullptr || !file->isValid()) return failRead(TL_ERROR_DEAD_HANDLE);
    const std::span<const char> bytes = file->buffer();
    if (bytes.empty()) return failRead(TL_ERROR_INTERNAL, "no bytes in memory");
    return reinterpret_cast<const uint8_t*>(bytes.data());
}

} // extern "C"
