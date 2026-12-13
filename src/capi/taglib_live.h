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

struct AudioProps {
    uint32_t lengthMs = 0;
    int bitrate = 0;
    int sampleRate = 0;
    int channels = 0;
};

/** One property-map / item-map entry. `type` is the MP4 item type (0 else). */
struct NamedValues {
    std::string key;
    std::vector<std::string> values;
    int type = 0;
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
    bool fromPath() const { return fromPath_; }
    bool isMp4() const { return mp4_; }

    /** A basic tag field as UTF-8; nullopt when the file has no tag/value. */
    std::optional<std::string> scalar(const char* field) const;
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
     * write-time directives (`_mp4ItemNames`, `_mp4ItemRemovals`,
     * `_mp4ItemValues`, `_mp4AtomEdits`, `_id3v2Version`, `_id3v1Mode`).
     *
     * Unlike the snapshot save this applies only what the map names. The
     * caller sends one operation's value at a time.
     */
    tl_error_code applyWriteMap(std::span<const uint8_t> msgpack);

    /** Write the LYRICS property (text-only; TagLib has no complex lyrics). */
    /** Apply an explicit PropertyMap write (replace semantics; empty clears). */
    tl_error_code setPropertiesMap(std::span<const uint8_t> msgpack);

    bool setLyrics(const std::vector<std::string>& texts);

    /** FLAC ID3v1/v2 strip; inert on every other format. */
    bool stripId3Tags(bool v1, bool v2);

    /** Raw ID3v2 frames as msgpack [{id, data, flags}] (MP3 only). */
    tl_error_code readId3v2Frames(const char* id,
                                  uint8_t** outBuf,
                                  size_t* outSize) const;

    bool save(const SaveOptions& options);
    /**
     * Save the current state into the handle's private backing without
     * publishing it to the origin path. A buffer handle already writes into
     * private bytes; a path handle detaches its backing first, so the same
     * edited FileRef is saved and the source is never touched.
     */
    bool saveToBacking(const SaveOptions& options);
    /**
     * Copy the source's complete bytes into a private writable stream and
     * switch the handle to it, preserving the cursor. Idempotent; false for a
     * handle that is not path-backed.
     */
    bool detachBacking();
    /** Whether the backing is private bytes (buffer or detached path). */
    bool isDetached() const { return detached_; }

    /**
     * The differences between `other` and this handle, in terms of physical
     * owner + key + values, as MessagePack. Only changed keys are reported;
     * `other` is the baseline. See taglib_live_diff.h for the wire shape.
     */
    tl_error_code diffWith(const LiveFile& other, uint8_t** outBuf,
                           size_t* outSize) const;
    /**
     * Apply a diff produced by diffWith to this handle. The write is exact:
     * every named owner/key changes and nothing else does. A successful apply
     * disables MPEG's Duplicate pass for the next save, because the diff
     * already carries ID3v1's own changes.
     */
    tl_error_code applyDiff(std::span<const uint8_t> data);

    /** The current file bytes (reads the path for a path-backed handle). */
    std::vector<char> buffer() const;

    std::optional<AudioProps> audioProperties() const;

    /**
     * The read projection of the live object, in the same MessagePack shape
     * the WASI read boundary emits. Generated on every call from TagLib
     * accessors; never stored and never used as write input.
     */
    tl_error_code encodeState(uint8_t** outBuf, size_t* outSize) const;

private:
    LiveFile() = default;
    bool adopt(TagLib::File* file);
    bool save(const SaveOptions& options, bool publish);
    /** The MPEG tag mask matching the owners an applied diff named. */
    int diffSaveMask() const;
    bool reparseBuffer();
    bool reparsePath();
    bool reparseDetached();
    /** Complete resident bytes, empty for path mode. */
    std::span<const char> residentBytes() const;
    std::span<char> mutableResidentBytes();
    /**
     * Settlement for a failed save. TagLib may have written part of the file
     * before returning false (MP4 saves tag data before chapters), so the
     * parsed object is never provably current: drop it and the stream, which
     * makes every later verb fail instead of replaying a stale tree.
     */
    void invalidate();
    bool applyWriteMapUnchecked(const uint8_t* data, size_t len);
    void noteTagMutation();
    /** Note property fields an operation named, then the value comparison. */
    void noteFieldsWritten(const std::set<std::string>& keys);
    void resetId3Tracking();

    /** The ID3v2 comment/track as last observed by a write. */
    std::string id3v2Comment_;
    unsigned int id3v2Track_ = 0;

    bool fromPath_ = false;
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
     * A diff apply owns the whole metadata difference, so MPEG's Duplicate
     * pass (which resyncs ID3v1 from typed ID3v2 getters) must stand down:
     * it would re-derive values the diff never named. Cleared per save.
     */
    bool skipDuplicate_ = false;
    /** Physical owners the applied diff named; MPEG saves only those tags. */
    uint32_t changedOwners_ = 0;
    std::string path_;
    /**
     * Two mutually exclusive backings: buffer bytes (`stream_` for a
     * buffer-opened handle) and path (`pathStream_` delegates to FileStream
     * until a save-as detaches it to private bytes).
     */
    std::unique_ptr<taglib_wasm::VectorStream> stream_;
    std::unique_ptr<taglib_wasm::SwitchableStream> pathStream_;
    bool detached_ = false;
    std::unique_ptr<TagLib::FileRef> ref_;
};

} // namespace taglib_live

#endif // TAGLIB_LIVE_H
