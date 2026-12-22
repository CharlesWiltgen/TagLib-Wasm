/**
 * @fileoverview Live TagLib handle.
 *
 * The parsed TagLib file object is the state. Every read calls a TagLib
 * accessor and every write calls a TagLib setter; save calls File::save().
 * There is no metadata snapshot, no diff and no write protocol: a handle is
 * one live TagLib::FileRef, reached by an integer id on WASI and owned by the
 * Embind object on Emscripten.
 *
 * Map-shaped values (the property map, a picture list, an atom-edit log) still
 * cross the C ABI as MessagePack because a C function cannot hand JS an
 * object. That is an argument format for the complex verbs, not file state:
 * reads project the live object on demand, and writes apply their value
 * immediately.
 */
#ifndef TAGLIB_LIVE_H
#define TAGLIB_LIVE_H

#include "core/overlay_stream.h"
#include "core/taglib_core.h"
#include "taglib_live_save.h"

#include <cstddef>
#include <cstdint>
#include <memory>
#include <span>
#include <string_view>

namespace TagLib {
class File;
class FileRef;
class FileStream;
}

namespace taglib_wasm {
class VectorStream;
class WindowStream;
}

namespace taglib_live {

class LiveFile {
public:
    /** Parse the bytes into a live file object (taglib_select.h selection). */
    static std::unique_ptr<LiveFile> openBuffer(
        std::span<const char> bytes, const char* filenameHint = nullptr);
    /**
     * Parse a partial file: head at offset 0, tail at its real file offsets,
     * and the true total length over an opaque read-only gap.
     */
    static std::unique_ptr<LiveFile> openWindow(std::span<const char> head,
                                                std::span<const char> tail,
                                                std::int64_t totalSize,
                                                const char* filenameHint = nullptr);
    /** Null when it cannot be read or is no audio, which \a error then tells. */
    static std::unique_ptr<LiveFile> openPath(const char* path,
                                              tl_error_code& error);
    /**
     * Parse complete bytes with an established native class instead of
     * running selection: a partial save's replay must keep the class its
     * window chose, whatever the full bytes would select (slice 1b).
     */
    static std::unique_ptr<LiveFile> openBufferAs(std::span<const char> bytes,
                                                  tl_format format);
    /** openWindow with an established native class (a settle, slice 1b). */
    static std::unique_ptr<LiveFile> openWindowAs(std::span<const char> head,
                                                  std::span<const char> tail,
                                                  std::int64_t totalSize,
                                                  tl_format format);
    ~LiveFile();

    LiveFile(const LiveFile&) = delete;
    LiveFile& operator=(const LiveFile&) = delete;

    bool isValid() const;
    /** Drop the parsed file: only a failed save settles the handle this way. */
    void invalidate();
    bool isMp4() const;
    /** The native class established at open. */
    tl_format format() const { return format_; }

    /**
     * Apply one live write map to the open file: structured channels, raw
     * ID3v2 frames and exact MP4 atom edits. Properties use setPropertiesMap().
     */
    tl_error_code applyWriteMap(std::span<const uint8_t> msgpack);

    /** Apply a property patch; its outcome goes to \a outBuf (apply_live_property_map). */
    tl_error_code setPropertiesMap(std::span<const uint8_t> msgpack, uint8_t** outBuf,
                                   size_t* outSize);

    /** Replace the pictures ({pictures: [...]}); \a changed as set_pictures gives it. */
    tl_error_code setPicturesMap(std::span<const uint8_t> msgpack, bool* changed);

    /** FLAC ID3v1/v2 strip; inert on every other format. */
    tl_error_code stripId3Tags(bool v1, bool v2, uint8_t** outBuf, size_t* outSize);

    /** taglib_holds.h; the file must be valid. */
    bool holds(const char* what) const;

    /** Raw ID3v2 frames as msgpack [{id, data, flags}] (MP3 only). */
    tl_error_code readId3v2Frames(const char* id,
                                  uint8_t** outBuf,
                                  size_t* outSize) const;

    LiveSaveOutcome save(const SaveOptions& options);

    /**
     * A file opened by path is read where it is, and its saves are held in
     * memory (overlay_stream.h). The publisher reads the content in parts and
     * writes it. Where that was into the source, the source is settled after.
     */
    TagLib::offset_t contentSize() const;
    bool copyContent(TagLib::offset_t at, std::span<char> to);
    std::vector<taglib_wasm::OverlayStream::Range> contentRanges() const;
    bool settleSource();

    /** Borrowed view of the resident file bytes (empty for a path-backed handle). */
    std::span<const char> buffer() const;

    /**
     * The read projection of the live object, in the same MessagePack shape
     * the WASI read boundary emits. Generated on every call from TagLib
     * accessors; never stored and never used as write input.
     */
    tl_error_code encodeState(uint8_t** outBuf, size_t* outSize) const;

private:
    LiveFile() = default;
    bool reparseBuffer();
    bool reparsePath();

    /** The native class selected at open; reparse keeps this parser. */
    tl_format format_ = TL_FORMAT_AUTO;
    /**
     * Backings: full buffer bytes (`stream_`), a path-backed stream
     * (`pathStream_`), or a partial window (`window_`). A handle holds at most
     * one of them.
     */
    std::unique_ptr<taglib_wasm::VectorStream> stream_;
    std::unique_ptr<taglib_wasm::OverlayStream> pathStream_;
    std::unique_ptr<taglib_wasm::WindowStream> window_;
    std::unique_ptr<TagLib::FileRef> ref_;
};

} // namespace taglib_live

#endif // TAGLIB_LIVE_H
