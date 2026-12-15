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

#include "core/taglib_core.h"
#include "taglib_id3v2_raw_ownership.h"
#include "taglib_live_save.h"

#include <cstddef>
#include <cstdint>
#include <memory>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#include <tpropertymap.h>

namespace TagLib {
class File;
class FileRef;
class FileStream;
}

namespace taglib_wasm {
class SwitchableStream;
class VectorStream;
class WindowStream;
}

namespace taglib_live {

class LiveFile {
public:
    /** Parse the bytes into a live file object (content detection). */
    static std::unique_ptr<LiveFile> openBuffer(std::span<const char> bytes);
    /**
     * Parse a partial file: head at offset 0, tail at its real file offsets,
     * and the true total length over an opaque read-only gap.
     */
    static std::unique_ptr<LiveFile> openWindow(std::span<const char> head,
                                                std::span<const char> tail,
                                                std::int64_t totalSize);
    static std::unique_ptr<LiveFile> openPath(const char* path);
    ~LiveFile();

    LiveFile(const LiveFile&) = delete;
    LiveFile& operator=(const LiveFile&) = delete;

    bool isValid() const;
    /** Drop the parsed file: only a failed save settles the handle this way. */
    void invalidate();
    bool isMp4() const { return mp4_; }
    /** True unless the last mutation was suppressed by pending raw frames. */
    bool lastWriteAccepted() const { return rawOwnership_.writeAccepted(); }

    /** Property keys the physical owner accepted in the last write. */
    const std::vector<std::string>& acceptedPropertyKeys() const {
        return rawOwnership_.acceptedPropertyKeys();
    }

    /** MessagePack array of the last write's accepted property keys. */
    tl_error_code encodeAcceptedProperties(uint8_t** outBuf,
                                           size_t* outSize) const;

    /** Write a basic tag field; an empty value clears it. */
    bool setScalar(const char* field, std::string_view value);

    /**
     * Write one Text-protocol key. Basic single-value fields go through their
     * typed Tag setter (never a replace-style PropertyMap write, which would
     * copy the union projection into every secondary tag); DATE/TRACKNUMBER
     * keep the raw string; MP4 is a per-field delta.
     */
    bool setProperty(const char* key, std::string_view value);

    /**
     * Apply a MessagePack write map: properties (camel or wire keys) plus the
     * structured channels and the write-time directives (`_mp4ItemNames`,
     * `_mp4AtomEdits`).
     *
     * The map is a delta: only what it names is applied. The caller sends one
     * operation's value at a time.
     */
    tl_error_code applyWriteMap(std::span<const uint8_t> msgpack);

    /**
     * Apply an explicit PropertyMap delta (named keys change; an empty list
     * clears that key; omitted keys are untouched).
     */
    tl_error_code setPropertiesMap(std::span<const uint8_t> msgpack);

    /** FLAC ID3v1/v2 strip; inert on every other format. */
    bool stripId3Tags(bool v1, bool v2);

    /** Raw ID3v2 frames as msgpack [{id, data, flags}] (MP3 only). */
    tl_error_code readId3v2Frames(const char* id,
                                  uint8_t** outBuf,
                                  size_t* outSize) const;

    LiveSaveOutcome save(const SaveOptions& options);
    /**
     * Copy the open path stream's bytes into a private in-memory vector and
     * switch the handle to it, preserving the cursor. Idempotent; false for a
     * handle that is not path-backed.
     */
    bool detachBacking();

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
    bool reparseDetached();
    /** Drop all per-parsed-file mutation state for a fresh generation. */
    void resetGenerationState();
    /** Complete resident bytes, empty for path mode. */
    std::span<const char> residentBytes() const;
    std::span<char> mutableResidentBytes();

    bool mp4_ = false;
    /** Physical ID3v1 comment/track mutation intent (shared save policy). */
    taglib_wasm::Id3v1MutationTracker id3v1Tracker_;
    /**
     * Pending raw ID3v2 frame IDs written in this parsed-file generation
     * (the single record shared with Embind). A raw ID wins over every typed
     * mutation of that ID until removed or until a save adopts a fresh parse.
     */
    taglib_wasm::Id3v2RawOwnership rawOwnership_;
    /**
     * Backings: full buffer bytes (`stream_`), a path-backed stream
     * (`pathStream_`), or a partial window (`window_`). A handle holds at most
     * one of them.
     */
    std::unique_ptr<taglib_wasm::VectorStream> stream_;
    std::unique_ptr<taglib_wasm::SwitchableStream> pathStream_;
    std::unique_ptr<taglib_wasm::WindowStream> window_;
    bool detached_ = false;
    std::unique_ptr<TagLib::FileRef> ref_;
};

} // namespace taglib_live

#endif // TAGLIB_LIVE_H
