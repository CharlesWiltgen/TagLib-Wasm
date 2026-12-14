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

#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <set>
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
}

namespace taglib_live {

/** Save controls (ID3 only; ignored by every other format). */
struct SaveOptions {
    int id3v2Version = 4;   // 3 or 4
    int id3v1Mode = 0;      // 0=write, 1=keep, 2=remove
    bool explicitVersion = false;
    bool explicitId3v1 = false;

    bool explicitAny() const { return explicitVersion || explicitId3v1; }
};

class LiveFile {
public:
    /** Parse the bytes into a live file object (content detection). */
    static std::unique_ptr<LiveFile> openBuffer(std::span<const char> bytes);
    static std::unique_ptr<LiveFile> openPath(const char* path);
    ~LiveFile();

    LiveFile(const LiveFile&) = delete;
    LiveFile& operator=(const LiveFile&) = delete;

    bool isValid() const;
    /** Drop the parsed file: only a failed save settles the handle this way. */
    void invalidate();
    bool isMp4() const { return mp4_; }

    /** Write a basic tag field; an empty value clears it. */
    bool setScalar(const char* field, std::string_view value);

    /**
     * Write one Text-protocol key. Basic single-value fields go through their
     * typed Tag setter (never a replace-style PropertyMap write, which would
     * copy the union projection into every secondary tag); DATE/TRACKNUMBER
     * keep the raw string; a comment keeps the described-COMM guard; MP4 is a
     * per-field delta.
     */
    bool setProperty(const char* key, std::string_view value);

    /**
     * Apply a MessagePack map of the same shape the snapshot save used:
     * properties (camel or wire keys) plus the structured channels and the
     * write-time directives (`_mp4ItemNames`, `_mp4AtomEdits`).
     *
     * Unlike the snapshot save this applies only what the map names. The
     * caller sends one operation's value at a time.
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

    bool save(const SaveOptions& options);
    /** Why the last save returned false without writing (empty when generic). */
    const std::string& lastSaveError() const { return lastSaveError_; }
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
    /** Complete resident bytes, empty for path mode. */
    std::span<const char> residentBytes() const;
    std::span<char> mutableResidentBytes();
    void noteTagMutation();
    /** Note property fields an operation named, then the value comparison. */
    void noteFieldsWritten(const std::set<std::string>& keys);
    void resetId3Tracking();

    /** The ID3v2 comment/track as last observed by a write. */
    std::string id3v2Comment_;
    unsigned int id3v2Track_ = 0;
    /** A pre-write refusal (e.g. unrepresentable ASF order), for the caller. */
    std::string lastSaveError_;

    bool mp4_ = false;
    /** False once a write may legitimately re-render the ID3v1 comment/track. */
    bool id3v1CommentEditable_ = true;
    /**
     * ID3V1-mapped frame IDs currently holding a raw-written value on this
     * handle (Embind's rawMappedFrameIds twin). Non-empty => save() must skip
     * MPEG::File's destructive Duplicate pass. An ID enters on a non-empty raw
     * write and leaves on a raw removal, so an unrelated raw write or a
     * removed frame no longer disables the normal ID3v1/ID3v2 sync.
     */
    std::set<std::string> rawMappedFrameIds_;
    /**
     * Two mutually exclusive backings: buffer bytes (`stream_` for a
     * buffer-opened handle) and path (`pathStream_` for a path-opened one).
     */
    std::unique_ptr<taglib_wasm::VectorStream> stream_;
    std::unique_ptr<taglib_wasm::SwitchableStream> pathStream_;
    bool detached_ = false;
    std::unique_ptr<TagLib::FileRef> ref_;
};

} // namespace taglib_live

#endif // TAGLIB_LIVE_H
