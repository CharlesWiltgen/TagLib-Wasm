/**
 * @fileoverview What a save's ID3v1 rendering loses, kept for every format
 * that carries ID3v1: MPEG, APE, MPC, WavPack, TrueAudio and FLAC
 * (taglib-mfmy.16, taglib-kabx.21).
 *
 * THE TAGLIB BEHAVIOR.
 * 1. ID3v1::Tag::render() always writes the v1.1 layout: a 28-byte comment, a
 *    NUL and the track byte (id3v1tag.cpp:109-111). A v1.0 tag's 30-byte
 *    comment loses its last two bytes on any save that renders the tag, an
 *    unrelated title edit included.
 * 2. Each format's save writes the tag only when !isEmpty() and otherwise
 *    truncates it (mpegfile.cpp:261-283, apefile.cpp:138-162, and the same
 *    block in mpcfile, wavpackfile, trueaudiofile and flacfile). isEmpty()
 *    asks the typed getters (tag.cpp:43-52), which read a genre byte outside
 *    the list (250) as "" and a year such as "????" as 0, so a footer holding
 *    only such a value is deleted.
 *
 * TagLib-Wasm captures the trailing block before the save and settles it
 * after, before the reparse:
 * - A footer that was on disk, that TagLib dropped although the live tag still
 *   renders stored values, is appended again, rendered by TagLib. An explicit
 *   removal frees the tag object, so it is never undone.
 * - The v1.0 comment's last two bytes are written back when the saved
 *   comment's first 28 bytes equal the captured ones and the saved track byte
 *   is 0: the caller changed neither the comment nor the track.
 *
 * Both steps act only on TagLib's lossy output, so they go inert, not wrong,
 * if TagLib changes; taglib-mfmy.22 adds the native drift test.
 */
#ifndef TAGLIB_ID3V1_RENDER_H
#define TAGLIB_ID3V1_RENDER_H

#include <apefile.h>
#include <flacfile.h>
#include <id3v1tag.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <tbytevector.h>
#include <tfile.h>
#include <trueaudiofile.h>
#include <wavpackfile.h>

namespace taglib_wasm {

/** The live ID3v1 tag object and whether a block is on disk. */
struct Id3v1Presence {
    TagLib::ID3v1::Tag* tag = nullptr;
    bool onDisk = false;
};

template <typename Format>
inline Id3v1Presence id3v1_presence_of(Format* format) {
    return {format->ID3v1Tag(false), format->hasID3v1Tag()};
}

/** ID3v1 presence for every TagLib class that carries the tag. */
inline Id3v1Presence id3v1_presence(TagLib::File* file) {
    if (auto* f = dynamic_cast<TagLib::MPEG::File*>(file)) {
        return id3v1_presence_of(f);
    }
    if (auto* f = dynamic_cast<TagLib::APE::File*>(file)) {
        return id3v1_presence_of(f);
    }
    if (auto* f = dynamic_cast<TagLib::MPC::File*>(file)) {
        return id3v1_presence_of(f);
    }
    if (auto* f = dynamic_cast<TagLib::WavPack::File*>(file)) {
        return id3v1_presence_of(f);
    }
    if (auto* f = dynamic_cast<TagLib::TrueAudio::File*>(file)) {
        return id3v1_presence_of(f);
    }
    if (auto* f = dynamic_cast<TagLib::FLAC::File*>(file)) {
        return id3v1_presence_of(f);
    }
    return {};
}

inline constexpr TagLib::offset_t kId3v1BlockSize = 128;
inline constexpr unsigned int kId3v1CommentOffset = 97;
inline constexpr unsigned int kId3v1CommentPrefix = 28;
inline constexpr unsigned int kId3v1CommentSize = 30;

/** The file's trailing ID3v1 block, or an empty vector when it has none. */
inline TagLib::ByteVector trailing_id3v1_block(TagLib::File* file) {
    if (file->length() < kId3v1BlockSize) return {};
    file->seek(-kId3v1BlockSize, TagLib::File::End);
    TagLib::ByteVector block =
        file->readBlock(static_cast<size_t>(kId3v1BlockSize));
    if (block.size() != kId3v1BlockSize || !block.startsWith("TAG")) return {};
    return block;
}

/** What the save may lose, read before it. */
struct Id3v1Capture {
    bool onDisk = false;
    /** The 30-byte v1.0 comment; empty unless its last two bytes matter. */
    TagLib::ByteVector comment30;
};

inline Id3v1Capture capture_id3v1(TagLib::File* file) {
    Id3v1Capture capture;
    if (!id3v1_presence(file).onDisk) return capture;
    const TagLib::ByteVector block = trailing_id3v1_block(file);
    if (block.isEmpty()) return capture;
    capture.onDisk = true;
    // v1.1 (a NUL at byte 125) and a short v1.0 comment both render intact.
    if (block[kId3v1CommentOffset + kId3v1CommentPrefix] != 0) {
        capture.comment30 = block.mid(kId3v1CommentOffset, kId3v1CommentSize);
    }
    return capture;
}

/** Undo what the save's ID3v1 rendering lost; see the file comment. */
inline void settle_id3v1(TagLib::File* file, const Id3v1Capture& before) {
    if (!before.onDisk) return;
    const Id3v1Presence after = id3v1_presence(file);
    if (!after.onDisk) {
        if (after.tag == nullptr) return;
        const TagLib::ByteVector rendered = after.tag->render();
        if (rendered == TagLib::ID3v1::Tag().render()) return;
        file->seek(0, TagLib::File::End);
        file->writeBlock(rendered);
    }
    if (before.comment30.isEmpty()) return;
    const TagLib::ByteVector block = trailing_id3v1_block(file);
    if (block.isEmpty()) return;
    const unsigned int marker = kId3v1CommentOffset + kId3v1CommentPrefix;
    if (block[marker] != 0 || block[marker + 1] != 0) return;
    if (block.mid(kId3v1CommentOffset, kId3v1CommentPrefix) !=
        before.comment30.mid(0, kId3v1CommentPrefix)) {
        return;
    }
    file->seek(static_cast<TagLib::offset_t>(marker) - kId3v1BlockSize,
               TagLib::File::End);
    file->writeBlock(before.comment30.mid(kId3v1CommentPrefix));
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V1_RENDER_H
