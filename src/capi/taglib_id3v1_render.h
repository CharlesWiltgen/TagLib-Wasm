/**
 * @fileoverview What a save's ID3v1 rendering loses, kept for every format
 * that carries ID3v1: MPEG, APE, MPC, WavPack, TrueAudio and FLAC
 * (taglib-mfmy.16, taglib-kabx.21).
 *
 * THE TAGLIB BEHAVIOR.
 * 1. ID3v1::Tag::render() always writes the v1.1 layout: a 28-byte comment, a
 *    NUL and the track byte (id3v1tag.cpp:109-111). A v1.0 tag's 30-byte
 *    comment loses its last two bytes on any save that renders the tag, an
 *    unrelated title edit included. The rest moves where it starts with white space,
 *    which TagLib strips from what it reads.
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
 * - The v1.0 comment's bytes are written back when the caller
 *   changed neither the comment nor the track (the live tag still reads the
 *   on-disk comment, and its track is 0), and the last two are not padding. On
 *   MPEG the duplicate pass then fills no track into the place of these.
 *
 * Both steps act only on TagLib's lossy output, so they go inert, not wrong,
 * if TagLib changes. No TypeScript test can observe TagLib's raw rendering, so
 * the "delete this guard" test is native: tests/capi_taglib_guards.test.cpp.
 */
#ifndef TAGLIB_ID3V1_RENDER_H
#define TAGLIB_ID3V1_RENDER_H

#include <apefile.h>
#include <apetag.h>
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
inline constexpr unsigned int kId3v1YearOffset = 93;
inline constexpr unsigned int kId3v1YearSize = 4;
inline constexpr unsigned int kId3v1CommentOffset = 97;
inline constexpr unsigned int kId3v1CommentPrefix = 28;
inline constexpr unsigned int kId3v1CommentSize = 30;

/**
 * The file's trailing ID3v1 block, or an empty vector when it has none. The
 * "TAG" of an APE header's "APETAGEX" is not one (tagutils.cpp findID3v1).
 */
inline TagLib::ByteVector trailing_id3v1_block(TagLib::File* file) {
    if (file->length() < kId3v1BlockSize) return {};
    constexpr TagLib::offset_t kApePrefix = 3;
    if (file->length() >= kId3v1BlockSize + kApePrefix) {
        file->seek(-(kId3v1BlockSize + kApePrefix), TagLib::File::End);
        if (file->readBlock(8) == TagLib::APE::Tag::fileIdentifier()) return {};
    }
    file->seek(-kId3v1BlockSize, TagLib::File::End);
    TagLib::ByteVector block =
        file->readBlock(static_cast<size_t>(kId3v1BlockSize));
    if (block.size() != kId3v1BlockSize || !block.startsWith("TAG")) return {};
    return block;
}

/**
 * The year ID3v1 stores, or "". year() narrows a stored "????" to 0, so the tag's
 * own rendering is asked instead: an empty year renders as four NULs.
 */
inline TagLib::String id3v1_year_text(const TagLib::ID3v1::Tag* v1) {
    const TagLib::ByteVector year =
        v1->render().mid(kId3v1YearOffset, kId3v1YearSize);
    const int end = year.find('\0');
    return TagLib::String(end < 0 ? year : year.mid(0, end));
}

/** True when ID3v1 stores no year. */
inline bool id3v1_year_is_empty(const TagLib::ID3v1::Tag* v1) {
    return id3v1_year_text(v1).isEmpty();
}

/** What the save may lose, read before it. */
struct Id3v1Capture {
    bool onDisk = false;
    /**
     * The bytes of an unchanged v1.0 comment that the save would lose, for
     * settle_id3v1 to restore: all 30, or 28 where the last two hold nothing. Else empty.
     */
    TagLib::ByteVector comment;
    /**
     * The one verdict on "an unchanged v1.0 comment holds the track byte's place": the
     * MPEG duplicate pass then fills no track.
     */
    bool holds_track_byte() const { return comment.size() == kId3v1CommentSize; }
};

/** The text that TagLib reads from \a comment, up to a NUL. */
inline TagLib::String id3v1_shown(const TagLib::ByteVector& comment) {
    return TagLib::String(comment).stripWhiteSpace();
}

/** True when \a bytes hold only padding (spaces or NULs). */
inline bool id3v1_is_padding(const TagLib::ByteVector& bytes) {
    for (const char byte : bytes) {
        if (byte != ' ' && byte != '\0') return false;
    }
    return true;
}

inline Id3v1Capture capture_id3v1(TagLib::File* file) {
    Id3v1Capture capture;
    const Id3v1Presence presence = id3v1_presence(file);
    if (!presence.onDisk) return capture;
    const TagLib::ByteVector block = trailing_id3v1_block(file);
    if (block.isEmpty()) return capture;
    capture.onDisk = true;
    // A track in the last byte (v1.1), or one that the caller has set, or another comment.
    const unsigned int marker = kId3v1CommentOffset + kId3v1CommentPrefix;
    if (block[marker] == 0 && block[marker + 1] != 0) return capture;
    const TagLib::ByteVector comment =
        block.mid(kId3v1CommentOffset, kId3v1CommentSize);
    if (presence.tag == nullptr || presence.tag->track() != 0 ||
        presence.tag->comment() != id3v1_shown(comment)) {
        return capture;
    }
    // A NUL ends the comment, and spaces behind it are padding.
    const int end = comment.find('\0');
    TagLib::ByteVector text = end < 0 ? comment : comment.mid(0, end);
    while (text.endsWith(" ")) text.resize(text.size() - 1);
    const bool reachesBehind = end < 0 || end > static_cast<int>(kId3v1CommentPrefix);
    if (reachesBehind && !id3v1_is_padding(block.mid(marker, 2))) {
        capture.comment = comment;
    } else if (text != id3v1_shown(comment).data(TagLib::String::Latin1)) {
        capture.comment = comment.mid(0, kId3v1CommentPrefix);
    }
    return capture;
}

/** Undo what the save's ID3v1 rendering lost; see the file comment. */
inline void settle_id3v1(TagLib::File* file, const Id3v1Capture& before) {
    if (!before.onDisk) return;
    // Asked of the bytes: TagLib's own idea of where the block is goes wrong
    // with an APEv2 footer that overstates its size (taglib_ape_tag.h).
    if (trailing_id3v1_block(file).isEmpty()) {
        const TagLib::ID3v1::Tag* tag = id3v1_presence(file).tag;
        if (tag == nullptr) return;
        const TagLib::ByteVector rendered = tag->render();
        if (rendered == TagLib::ID3v1::Tag().render()) return;
        file->seek(0, TagLib::File::End);
        file->writeBlock(rendered);
    }
    if (before.comment.isEmpty()) return;
    const TagLib::ByteVector block = trailing_id3v1_block(file);
    if (block.isEmpty()) return;
    const unsigned int marker = kId3v1CommentOffset + kId3v1CommentPrefix;
    if (before.holds_track_byte() && (block[marker] != 0 || block[marker + 1] != 0)) return;
    TagLib::ByteVector shown =
        id3v1_shown(before.comment).data(TagLib::String::Latin1);
    if (block.mid(kId3v1CommentOffset, kId3v1CommentPrefix) !=
        shown.resize(kId3v1CommentPrefix)) {
        return;
    }
    file->seek(static_cast<TagLib::offset_t>(kId3v1CommentOffset) - kId3v1BlockSize,
               TagLib::File::End);
    file->writeBlock(before.comment);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V1_RENDER_H
