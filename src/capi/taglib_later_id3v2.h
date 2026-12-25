/**
 * @fileoverview ID3v2 tags stacked at the start of an MP3, FLAC or TrueAudio file
 * (taglib-mfmy.85), and writing a file's first ID3v2 tag back on save.
 *
 * THE TAGLIB BEHAVIOR. TagLib reads the first of several tags and counts the
 * others as its padding: they are never shown, and every save overwrites them
 * with zeros. A later tag whose header claims a size into the audio takes that
 * audio along. TagLib also writes a tag anew from the frames it has read: it
 * writes every flag of a frame as zero, so an encrypted or grouped frame turns
 * into other content, unpacks a compressed one, and drops what it did not read.
 *
 * At open the later tags are folded into the first (owner rulings, 2026-12-21):
 * the first takes every frame a read shows, the first tag that holds a field
 * winning, and a value composed across tags (a number in one, its total in
 * another) is given to it whole. Copies of one chapter merge inside it. The
 * handle is not edited by this. A save writes the tags' own bytes back as they
 * were while what the folded tag holds is unchanged; once it changes, one tag
 * is written, and the bytes the fold did not read (the rest of a damaged tag,
 * tags past the limits) stay behind it. Appended ID3v2 tags are not read.
 *
 * A WAV or AIFF can have its tags in several chunks, as "id3 " and "ID3 ". TagLib reads the
 * first and deletes all at a save (taglib-mfmy.164). They fold by the same rules, also
 * several tags in one chunk. What the fold did not read stays behind the folded tag, in its
 * chunk, and a chunk that it did not read at all stays behind that.
 *
 * A save compares the first tag with its stored form: its own bytes, or the
 * fold's. Only the frames of a field that differs are replaced; everything else,
 * frames TagLib cannot represent included, keeps its bytes (saved_frames).
 * TagLib still places the tag, in every container: hold_id3v2_frames() gives it
 * one frame of the same size, and settle_id3v2_frames() writes what it stands
 * for. TagLib writes a tag of another version anew. A frame that it would give less
 * content than it had then keeps its own (keep_own_contents): text behind a NUL, or in
 * UTF-16 without its mark, is not in what TagLib read (taglib-mfmy.165).
 * How a tag's bytes divide into frames is taglib_id3v2_layout.h's to say.
 */
#ifndef TAGLIB_LATER_ID3V2_H
#define TAGLIB_LATER_ID3V2_H

#include "taglib_id3v2_factory.h"
#include "taglib_id3v2_file.h"
#include "taglib_id3v2_layout.h"
#include "taglib_id3v2_tags.h"
#include "taglib_id3v23_text.h"
#include "taglib_property_read.h"
#include "taglib_tag_bounds.h"
#include "taglib_tag_removal.h"

#include <id3v2header.h>
#include <id3v2tag.h>
#include <mpeg/id3v2/frames/chapterframe.h>
#include <mpeg/id3v2/frames/tableofcontentsframe.h>
#include <mpeg/id3v2/frames/unknownframe.h>
#include <rifffile.h>
#include <tfile.h>
#include <trueaudiofile.h>
#include <tstring.h>

#include <map>
#include <memory>
#include <optional>
#include <queue>
#include <set>
#include <string>
#include <utility>
#include <variant>
#include <vector>

namespace taglib_wasm {

template <typename Format>
class WithStackedId3v2Tags final : public Id3v2File<Format>, public StackedId3v2Tags {
public:
    using Id3v2File<Format>::Id3v2File;
};

namespace later_id3v2_detail {

using namespace id3v2_layout;
using namespace id3v2_tags_detail;
using TagLib::ByteVector;

/** More tags than any tagger leaves; the rest are only kept. */
inline constexpr size_t kMaxTags = 16;
/** More frames than real tags hold; a hostile file pays no more than this. */
inline constexpr unsigned int kMaxFrames = 2000;

/** The frames in \a raw, counted without reading them, to just past the limit. */
inline unsigned int count_frames(const ByteVector& raw) {
    const auto body = tag_body(raw);
    if (!body) return 0;
    unsigned int count = 0;
    for (unsigned int at = 0; count <= kMaxFrames && !body->frames.ends(at);) {
        const auto end = frame_end(body->frames, at);
        if (!end) break;
        at = *end;
        ++count;
    }
    return count;
}

/** The first \a extent bytes of \a raw as a whole tag. */
inline ByteVector read_part(const ByteVector& raw, unsigned int extent) {
    if (extent >= raw.size()) return raw;
    const auto body = tag_body(raw);
    const unsigned int start = TagLib::ID3v2::Header::size() +
                               TagLib::ID3v2::Header(raw).tagSize() -
                               body->frames.size();
    const char flags = static_cast<char>(
        body->flags | (body->framesUnsynchronised ? kUnsynchronised : 0));
    return write_tag(body->frames.version, flags,
                     body->frames.bytes.mid(0, extent - start), kReadPadding);
}

/** The later tags a fold reads, each as the part of it that it reads. */
struct LaterTags {
    std::vector<std::unique_ptr<ParsedId3v2Tag>> parsed;
    std::vector<PlainTag> plain;

    /** The tags behind the one that \a file was opened with. */
    explicit LaterTags(const TagLib::File* file) {
        const auto* owner = dynamic_cast<const OwnsFrameFactory*>(file);
        if (owner != nullptr) budget_ = owner->frameFactory.budget();
    }

    /**
     * Read \a raw, the next whole tag. Returns how many of its bytes that covers; nothing
     * if it stays as it is: it cannot be read, or not \a partly, or is past the limits.
     */
    std::optional<unsigned int> read(const ByteVector& raw, bool partly) {
        const auto extent = isFull_ ? std::nullopt : read_size(raw);
        if (!extent || (*extent < raw.size() && !partly)) return std::nullopt;
        const ByteVector part = read_part(raw, *extent);
        frames_ += count_frames(part);
        // Past the limits, every tag stays as it is.
        isFull_ = parsed.size() >= kMaxTags || frames_ > kMaxFrames;
        if (isFull_) return std::nullopt;
        parsed.push_back(std::make_unique<ParsedId3v2Tag>(part, budget_));
        budget_ = parsed.back()->factory.budget();
        if (const auto form = plain_form(part)) plain.push_back(*form);
        return extent;
    }

private:
    /** What the frames may still inflate to: one limit for all tags of the file. */
    unsigned int budget_ = kMaxInflated;
    unsigned int frames_ = 0;
    bool isFull_ = false;
};

/**
 * Note in \a stack where \a file's tags stand, and read those behind \a first.
 * A tag the fold cannot read stays whole and unread; so does a damaged one in a
 * file whose audio must follow its tags directly (TrueAudio).
 */
inline LaterTags read_later_tags(TagLib::File* file, const Tag* first,
                                 StackedId3v2Tags& stack) {
    using TagLib::ID3v2::Header;
    LaterTags later(file);
    // A tag that was not read from the file has no size.
    if (first->header()->tagSize() == 0) return later;
    TagLib::offset_t location = 0;
    if (const auto place = id3v2_tag_place(file, first)) {
        location = place->location;
    } else if (!is_tag_header(read_at(file, 0, Header::size()))) {
        // An empty first tag is never parsed, so its place is not noted. TagLib
        // accepts other bytes in front of an MPEG file's tag.
        location = file->find(Header::fileIdentifier());
        if (location < 0) return later;
    }
    const Header own(read_at(file, location, Header::size()));
    // The live header states the first tag's size plus all those behind it.
    if (own.tagSize() >= first->header()->tagSize()) return later;
    stack.stacked = true;
    stack.location = location;
    stack.version = own.majorVersion();
    stack.end = location + first->header()->completeTagSize();
    stack.readSize = own.completeTagSize();
    const bool partly = dynamic_cast<TagLib::TrueAudio::File*>(file) == nullptr;
    TagLib::offset_t at = location + own.completeTagSize();
    while (at < stack.end) {
        const ByteVector head = read_at(file, at, Header::size());
        if (!is_tag_header(head)) break;
        const unsigned int size = Header(head).completeTagSize();
        const unsigned int footer = Header(head).footerPresent() ? Header::size() : 0;
        const ByteVector raw = read_at(file, at, size);
        // Bytes left behind the one tag would stand between a TrueAudio file's
        // tags and its audio.
        if (const auto extent = later.read(raw, partly)) {
            stack.readSize += *extent;
            // The footer goes with the header: a damaged one can be a copy of it,
            // which would read as a tag that takes in the audio.
            unsigned int from = *extent;
            // Players do not find the start of audio that its padding stands in front of.
            const unsigned int behind = tag_bounds_detail::skip_zeros(raw, from);
            if (tag_bounds_detail::audio_starts(file, at + behind)) from = behind;
            if (from < size - footer) {
                stack.unread.emplace_back(at + from, at + size - footer);
            }
        } else {
            stack.unread.emplace_back(at, at + size);
        }
        at += size;
    }
    return later;
}

/**
 * The field \a frame is replaced with in a tag's bytes. The credits are one:
 * ID3v2.3 has a single frame for them, and TagLib moves entries between the two
 * of ID3v2.4. The day and time of an ID3v2.3 tag are part of its date.
 */
inline std::string stored_field(Frame* frame) {
    const std::string field = frame_field(frame);
    if (field == "TDAT" || field == "TIME") return std::string(kPropertyField) + "|DATE";
    return field == "TMCL" ? "TIPL" : field;
}

/**
 * The field of the frame with these \a bytes in the tag with this \a header. Nothing when
 * TagLib leaves it out of the tag that it reads, as it does with an empty frame.
 */
inline std::string raw_field(const Id3v2FrameFactory& factory, const ByteVector& bytes,
                             const TagLib::ID3v2::Header* header) {
    const std::unique_ptr<Frame> frame(factory.createFrame(bytes, header));
    return frame == nullptr || frame->size() == 0 ? std::string()
                                                  : stored_field(frame.get());
}

/** The frames that TagLib writes for \a tag, one of its own, in one of \a version. */
inline ByteVector render_tag(Tag* tag, TagLib::ID3v2::Version version) {
    if (version == TagLib::ID3v2::v3) return render_id3v23(tag);
    ByteVector bytes;
    if (const auto plain = plain_form(tag->render(version))) {
        for (const ByteVector& frame : plain->frames) bytes.append(frame);
    }
    return bytes;
}

/** \a frames as bytes of an ID3v2.\a version tag. */
inline ByteVector render_frames(const std::vector<Frame*>& frames,
                                TagLib::ID3v2::Version version) {
    Tag fresh;
    ByteVector bytes;
    for (Frame* frame : frames) {
        // As TagLib's own render. A copy does not have the mark.
        if (!is_renderable(frame)) continue;
        const ByteVector id = frame->frameID();
        // Not text, and left out of an ID3v2.3 tag by TagLib.
        const bool leftOut = version == TagLib::ID3v2::v3 &&
                             (id == "RVA2" || id == "EQU2" || id == "ASPI" ||
                              id == "SEEK" || id == "SIGN");
        if (leftOut) {
            const ByteVector v24 = frame_bytes(frame);
            bytes.append(id + ByteVector::fromUInt(v24.size() - 10) + v24.mid(8));
        } else if (Frame* clone = clone_frame(frame)) {
            fresh.addFrame(clone);
        }
    }
    return fresh.isEmpty() ? bytes : bytes + render_tag(&fresh, version);
}

/** The frames of \a tag, by the field each is replaced with. */
inline FramesByField written_fields(const Tag* tag) {
    FramesByField fields;
    for (Frame* frame : frames_of(tag)) fields[stored_field(frame)].push_back(frame);
    return fields;
}

inline bool same_bytes(const std::vector<Frame*>& a, const std::vector<Frame*>& b) {
    return std::equal(a.begin(), a.end(), b.begin(), b.end(),
                      [](Frame* x, Frame* y) {
                          return frame_bytes(x) == frame_bytes(y);
                      });
}

/** The fields whose frames differ between \a stored and \a tag. */
inline std::set<std::string> edited_fields(const Tag* stored, const Tag* tag) {
    const FramesByField before = written_fields(stored);
    const FramesByField after = written_fields(tag);
    std::set<std::string> edited;
    for (const auto& [field, frames] : before) {
        const auto now = after.find(field);
        if (now == after.end() || !same_bytes(frames, now->second)) {
            edited.insert(field);
        }
    }
    for (const auto& [field, _] : after) {
        if (!before.contains(field)) edited.insert(field);
    }
    return edited;
}

/**
 * The frames of \a tag, whose stored form is \a plain: those of the \a edited
 * fields as they are now, and all others as they are stored. They have the order of
 * the live tag; what it does not hold comes last. No value when TagLib would have
 * to write a frame that it cannot.
 */
inline std::optional<ByteVector> saved_frames(PlainTag plain, const Tag* tag,
                                              std::set<std::string> edited) {
    const Id3v2FrameFactory factory;
    TagLib::ID3v2::Header header;
    header.setMajorVersion(plain.version);
    std::map<std::string, std::queue<size_t>> stored;
    for (size_t at = 0; at < plain.frames.size(); ++at) {
        const std::string field = raw_field(factory, plain.frames[at], &header);
        if (edited.contains(field)) {
            plain.frames[at].clear();
        } else {
            stored[field].push(at);
        }
    }
    FramesByField fresh = written_fields(tag);
    // The frames to write: new bytes, or the place of a stored frame.
    std::vector<std::variant<ByteVector, size_t>> written;
    std::vector<bool> isWritten(plain.frames.size());
    for (Frame* frame : frames_of(tag)) {
        const std::string field = stored_field(frame);
        if (edited.contains(field)) {
            if (is_opaque(frame)) return std::nullopt;
            // ID3v2.3 can state a text of several frames in one, or in others.
            const bool asOne = plain.version == 3 &&
                               (field == "TIPL" || field.starts_with(kPropertyField));
            written.emplace_back(render_frames(
                asOne ? std::exchange(fresh[field], {}) : std::vector{frame},
                plain.version == 3 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4));
            continue;
        }
        auto& own = stored[field];
        if (own.empty()) continue;
        written.emplace_back(own.front());
        isWritten[own.front()] = true;
        own.pop();
    }
    ByteVector frames;
    // A frame that the tag does not show stays behind the one it stands behind.
    const auto append_unshown = [&](size_t at) {
        for (; at < plain.frames.size() && !isWritten[at]; ++at) {
            frames.append(plain.frames[at]);
        }
    };
    append_unshown(0);
    for (const auto& each : written) {
        if (const auto* bytes = std::get_if<ByteVector>(&each)) {
            frames.append(*bytes);
            continue;
        }
        const size_t at = std::get<size_t>(each);
        frames.append(plain.frames[at]);
        append_unshown(at + 1);
    }
    return frames;
}

/** All that \a tag holds, as bytes: what a fold left, and an edit changes. */
inline ByteVector content_of(const Tag* tag) {
    ByteVector bytes;
    for (Frame* frame : frames_of(tag)) bytes.append(frame_bytes(frame));
    return bytes;
}

/** The element ID of a chapter or table of contents, or nothing. */
inline std::optional<ByteVector> element_id(const Frame* frame) {
    using namespace TagLib::ID3v2;
    if (const auto* f = dynamic_cast<const ChapterFrame*>(frame)) return f->elementID();
    if (const auto* f = dynamic_cast<const TableOfContentsFrame*>(frame)) {
        return f->elementID();
    }
    return std::nullopt;
}

/** The frames a chapter or table of contents holds. */
inline std::vector<Frame*> embedded_frames(Frame* frame) {
    using namespace TagLib::ID3v2;
    TagLib::ID3v2::FrameList list;
    if (auto* f = dynamic_cast<ChapterFrame*>(frame)) list = f->embeddedFrameList();
    if (auto* f = dynamic_cast<TableOfContentsFrame*>(frame)) {
        list = f->embeddedFrameList();
    }
    return {list.begin(), list.end()};
}

/**
 * The bytes of \a frame, a chapter or table of contents the fold merged, as its
 * copies in \a sources hold it: the fields of the first copy, and each frame
 * inside with the bytes it has in a copy. Nothing when it is no such chapter, or
 * a frame inside it has no bytes there and cannot be rendered.
 */
inline std::optional<ByteVector> merged_chapter(Frame* frame, unsigned int version,
                                                const std::vector<PlainTag>& sources) {
    const auto id = element_id(frame);
    if (!id) return std::nullopt;
    const bool chapter = frame->frameID() == "CHAP";
    // Its ID and times, or entries, as its copies state them.
    const ByteVector rendered = frame_bytes(frame).mid(TagLib::ID3v2::Header::size());
    const ByteVector fieldsOwn = rendered.mid(0, embedded_start(rendered, chapter));
    const Id3v2FrameFactory factory;
    TagLib::ID3v2::Header header;
    header.setMajorVersion(version);
    std::optional<ByteVector> own;
    std::multimap<ByteVector, ByteVector> inside;
    for (const PlainTag& plain : sources) {
        if (plain.version != version) continue;
        for (const ByteVector& bytes : plain.frames) {
            // Unsynchronised, its bytes are not those of the frames inside.
            constexpr char kUnsynchronisedFrame = 0x02;
            if (bytes.mid(0, 4) != frame->frameID() || (bytes[9] & kUnsynchronisedFrame)) {
                continue;
            }
            const std::unique_ptr<Frame> copy(factory.createFrame(bytes, &header));
            if (copy == nullptr || element_id(copy.get()) != id) continue;
            const ByteVector body = bytes.mid(TagLib::ID3v2::Header::size());
            const unsigned int start = embedded_start(body, chapter);
            // The fields are the copy's whose they are; the frames, any copy's.
            if (!own && body.mid(0, start) == fieldsOwn) {
                own = bytes.mid(8, 2) + body.mid(0, start);
            }
            TagBody embedded;
            embedded.frames = FrameArea(version, body.mid(start));
            const auto frames = plain_form(embedded);
            if (!frames) continue;
            for (const ByteVector& each : frames->frames) {
                const std::unique_ptr<Frame> parsed(factory.createFrame(each, &header));
                if (parsed != nullptr) inside.emplace(frame_bytes(parsed.get()), each);
            }
        }
    }
    if (!own) return std::nullopt;
    ByteVector fields = own->mid(2);
    for (Frame* each : embedded_frames(frame)) {
        const auto held = inside.find(frame_bytes(each));
        if (held != inside.end()) {
            fields.append(held->second);
            inside.erase(held);
        } else if (!is_opaque(each)) {
            fields.append(render_frames(
                {each}, version == 3 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4));
        } else {
            return std::nullopt;
        }
    }
    const ByteVector size = version == 4 ? TagLib::ID3v2::SynchData::fromUInt(fields.size())
                                         : ByteVector::fromUInt(fields.size());
    return frame->frameID() + size + own->mid(0, 2) + fields;
}

/** The content in \a bytes, a frame of an ID3v2.\a version tag; nothing if it is packed. */
inline std::optional<ByteVector> plain_content(const ByteVector& bytes, unsigned int version) {
    const unsigned int header = frame_header_size(version);
    if (bytes.size() <= header || (version > 2 && bytes[9] != 0)) return std::nullopt;
    return bytes.mid(header);
}

/**
 * Whether TagLib would write less for \a frame than \a content, which it was read from, and
 * that content can stand in a tag of every version. Zeros at the end say nothing.
 */
inline bool loses_content(Frame* frame, const ByteVector& content) {
    static const std::set<ByteVector> same{"COMM", "USLT", "GEOB", "SYLT", "OWNE", "POPM"};
    const ByteVector id = frame->frameID();
    if (dynamic_cast<const TagLib::ID3v2::UnknownFrame*>(frame) != nullptr ||
        (!same.contains(id) && !id.startsWith("W"))) {
        return false;
    }
    const auto without_zeros = [](const ByteVector& bytes) {
        unsigned int size = bytes.size();
        while (size > 0 && bytes[static_cast<int>(size) - 1] == 0) --size;
        return bytes.mid(0, size);
    };
    return without_zeros(frame_bytes(frame).mid(TagLib::ID3v2::Header::size())) !=
           without_zeros(content);
}

/**
 * Before TagLib writes \a tag anew: give each frame that no edit concerns, and that would
 * lose content, the content that it has in \a plain, the tag's stored form. Returns whether
 * there was any.
 */
inline bool keep_own_contents(Tag* tag, const PlainTag& plain,
                              const std::set<std::string>& edited) {
    using namespace TagLib::ID3v2;
    const Id3v2FrameFactory factory;
    TagLib::ID3v2::Header header;
    header.setMajorVersion(plain.version);
    std::map<std::string, std::queue<const ByteVector*>> own;
    for (const ByteVector& bytes : plain.frames) {
        own[raw_field(factory, bytes, &header)].push(&bytes);
    }
    bool isAny = false;
    // All are taken out and put back, to keep their order.
    for (Frame* frame : frames_of(tag)) {
        const std::string field = stored_field(frame);
        tag->removeFrame(frame, false);
        auto& candidates = own[field];
        std::optional<ByteVector> content;
        if (!edited.contains(field) && !candidates.empty()) {
            content = plain_content(*candidates.front(), plain.version);
            candidates.pop();
        }
        if (content && loses_content(frame, *content)) {
            const ByteVector kept = frame->frameID() + SynchData::fromUInt(content->size()) +
                                    ByteVector(2, '\0') + *content;
            delete frame;
            frame = new UnknownFrame(kept);
            isAny = true;
        }
        tag->addFrame(frame);
    }
    return isAny;
}

/**
 * The frames of \a tag as an ID3v2.\a version tag stores them: each one with
 * the bytes it has in one of \a sources, a chapter the fold merged as its copies
 * hold it, others rendered. A frame that cannot be
 * rendered and is in none of them is left out; a save that writes the tag then
 * has to render it, and refuses to.
 */
inline ByteVector stored_frames(const Tag* tag, unsigned int version,
                                const std::vector<PlainTag>& sources) {
    const Id3v2FrameFactory factory;
    TagLib::ID3v2::Header header;
    std::multimap<ByteVector, ByteVector> stored;
    for (const PlainTag& plain : sources) {
        header.setMajorVersion(plain.version);
        for (const ByteVector& bytes : plain.frames) {
            const std::unique_ptr<Frame> frame(factory.createFrame(bytes, &header));
            if (frame == nullptr) continue;
            if (plain.version == version) {
                stored.emplace(frame_bytes(frame.get()), bytes);
                continue;
            }
            if (!plain_content(bytes, plain.version)) continue;
            // As TagLib writes it, but for what that would lose.
            Tag alone;
            alone.addFrame(factory.createFrame(bytes, &header));
            const PlainTag own{plain.version, plain.flags, {bytes}};
            if (keep_own_contents(&alone, own, {})) {
                stored.emplace(frame_bytes(frame.get()),
                               render_tag(&alone, version == 3 ? TagLib::ID3v2::v3
                                                               : TagLib::ID3v2::v4));
            }
        }
    }
    ByteVector frames;
    for (Frame* frame : frames_of(tag)) {
        const auto held = stored.find(frame_bytes(frame));
        if (held != stored.end()) {
            frames.append(held->second);
            stored.erase(held);
        } else if (const auto merged = merged_chapter(frame, version, sources)) {
            frames.append(*merged);
        } else if (!is_opaque(frame)) {
            frames.append(render_frames(
                {frame}, version == 3 ? TagLib::ID3v2::v3 : TagLib::ID3v2::v4));
        }
    }
    return frames;
}

/**
 * Give \a own, a chapter or table of contents, what only \a later, a copy of
 * it, holds: a subtitle, a picture, a link. What both hold stays \a own's.
 */
inline void merge_embedded(Frame* own, Frame* later) {
    using namespace TagLib::ID3v2;
    for (Frame* frame : embedded_frames(later)) {
        if (!holds_value(frame)) continue;
        const std::string field = frame_field(frame);
        bool held = false;
        for (Frame* mine : embedded_frames(own)) {
            if (frame_field(mine) != field) continue;
            if (holds_value(mine)) {
                held = true;
            } else if (auto* f = dynamic_cast<ChapterFrame*>(own)) {
                f->removeEmbeddedFrame(mine);
            } else if (auto* t = dynamic_cast<TableOfContentsFrame*>(own)) {
                t->removeEmbeddedFrame(mine);
            }
        }
        if (held) continue;
        // Moved, not copied: a frame TagLib cannot write keeps its form.
        if (auto* f = dynamic_cast<ChapterFrame*>(later)) {
            f->removeEmbeddedFrame(frame, false);
        } else if (auto* t = dynamic_cast<TableOfContentsFrame*>(later)) {
            t->removeEmbeddedFrame(frame, false);
        }
        if (auto* f = dynamic_cast<ChapterFrame*>(own)) {
            f->addEmbeddedFrame(frame);
        } else if (auto* t = dynamic_cast<TableOfContentsFrame*>(own)) {
            t->addEmbeddedFrame(frame);
        }
    }
}

/** What the folded tag holds that a moved frame meets: empty fields, chapters. */
struct FoldTarget {
    Tag* tag = nullptr;
    std::map<std::string, std::vector<Frame*>> empty;
    /**
     * Chapters and tables of contents by frame and element ID, in order: several
     * can share one.
     */
    std::map<ByteVector, std::vector<Frame*>> elements;
    /** Whether the tag has chapters; a table of contents alone hides none. */
    bool chapters = false;

    static std::optional<ByteVector> key_of(const Frame* frame) {
        const auto id = element_id(frame);
        return id ? std::optional(frame->frameID() + *id) : std::nullopt;
    }

    explicit FoldTarget(Tag* first) : tag(first) {
        for (Frame* frame : frames_of(first)) {
            if (!holds_value(frame)) empty[frame_field(frame)].push_back(frame);
            if (const auto key = key_of(frame)) elements[*key].push_back(frame);
            chapters = chapters ||
                       dynamic_cast<const TagLib::ID3v2::ChapterFrame*>(frame) != nullptr;
        }
    }

    /**
     * The chapter \a frame, the copy-th of its ID in its tag, is a copy of: the
     * one of that ID in the same place here. None when it is no chapter.
     */
    Frame* original(const Frame* frame, size_t copy) const {
        const auto key = key_of(frame);
        const auto held = key ? elements.find(*key) : elements.end();
        return held != elements.end() && copy < held->second.size() ? held->second[copy]
                                                                     : nullptr;
    }

    /**
     * Move \a frame in, in place of an empty frame of its field. A chapter is
     * the copy-th of its ID in its tag.
     */
    void move(Frame* frame, size_t copy) {
        if (Frame* own = original(frame, copy)) {
            if (chapters) {
                // A copy of a chapter the tag has; older, so it goes.
                merge_embedded(own, frame);
                delete frame;
                return;
            }
            // The table of contents of the tag that has the chapters is theirs;
            // the tag's own, without chapters, gives it only what it lacks.
            merge_embedded(frame, own);
            auto& held = elements[*key_of(frame)];
            *std::find(held.begin(), held.end(), own) = frame;
            tag->removeFrame(own);
            tag->addFrame(frame);
            return;
        }
        const auto key = key_of(frame);
        if (const auto held = empty.extract(frame_field(frame))) {
            for (Frame* mine : held.mapped()) tag->removeFrame(mine);
        }
        tag->addFrame(frame);
        if (key) elements[*key].push_back(frame);
    }
};

/** The pairs, track and disc, whose number or total \a frame states. */
inline std::vector<const pair_totals_detail::PairKeys*> pairs_of(Frame* frame) {
    using namespace pair_totals_detail;
    const std::set<std::string> fields = property_fields(frame);
    std::vector<const PairKeys*> pairs;
    for (const PairKeys& pair : kPairs) {
        if (fields.contains(pair.numberKey) || fields.contains(pair.totalKey)) {
            pairs.push_back(&pair);
        }
    }
    return pairs;
}

/**
 * For each pair, the first of \a tags that holds its number or total. Which of a
 * pair's fields a read shows follows rules of its own (merge_tag in
 * taglib_property_read.h): a pair one tag holds moves with that tag's frames,
 * and one held across tags is given through the edit path (fold).
 */
inline std::map<const pair_totals_detail::PairKeys*, const Tag*> pair_owners(
    const std::vector<Tag*>& tags) {
    std::map<const pair_totals_detail::PairKeys*, const Tag*> owners;
    for (const Tag* tag : tags) {
        for (Frame* frame : frames_of(tag)) {
            if (!holds_value(frame)) continue;
            for (const auto* pair : pairs_of(frame)) owners.emplace(pair, tag);
        }
    }
    return owners;
}

/** Fold \a later into \a first, a file's first tag; see the file comment. */
inline void fold(Tag* first, const LaterTags& later) {
    using namespace tag_removal_detail;
    std::vector<Tag*> tags{first};
    for (const auto& parsed : later.parsed) tags.push_back(parsed->tag());
    // Of these tags alone: a field another kind of tag repeats must stay in them.
    const TagLib::PropertyMap before = read_tags({tags.begin(), tags.end()});
    const std::vector<ShownFrame> shown = shown_frames(tags);
    std::map<Frame*, Tag*> owners;
    for (Tag* tag : tags) {
        for (Frame* frame : frames_of(tag)) owners[frame] = tag;
    }
    FoldTarget target(first);
    const auto pairOwners = pair_owners(tags);
    const auto ownsPairs = [&](const Tag* owner, Frame* frame) {
        const auto pairs = pairs_of(frame);
        // A pair no tag holds, as one of 0 totals only, has no owner to wait for.
        return std::all_of(pairs.begin(), pairs.end(), [&](const auto* pair) {
            const auto held = pairOwners.find(pair);
            return held == pairOwners.end() || held->second == owner;
        });
    };
    // How many chapters of each kind and ID came before, in each tag.
    std::map<const Tag*, std::map<ByteVector, size_t>> copies;
    const auto copy_of = [&](const Tag* tag, const Frame* frame) -> size_t {
        const auto key = FoldTarget::key_of(frame);
        return key ? copies[tag][*key]++ : 0;
    };
    for (const ShownFrame& each : shown) {
        Tag* owner = owners[each.frame];
        const size_t copy = copy_of(owner, each.frame);
        if (owner == first || !ownsPairs(owner, each.frame)) continue;
        owner->removeFrame(each.frame, false);
        // It is rendered, and listed, as a frame of the tag it is in.
        each.frame->header()->setVersion(first->header()->majorVersion());
        target.move(each.frame, copy);
    }
    for (size_t i = 1; i < tags.size(); ++i) {
        std::map<ByteVector, size_t> seen;
        for (Frame* frame : frames_of(tags[i])) {
            const auto key = FoldTarget::key_of(frame);
            if (!key) continue;
            if (Frame* own = target.original(frame, copies[tags[i]][*key] + seen[*key]++)) {
                merge_embedded(own, frame);
            }
        }
    }
    const TagLib::PropertyMap lost = lost_fields(before, read_tags({first}));
    if (!lost.isEmpty()) give_fields(first, lost, before);
}

/** \a raw, the start of a tag that states more than there is, as a whole one. */
inline ByteVector cut_off_tag(const ByteVector& raw) {
    ByteVector tag = raw;
    tag[5] = static_cast<char>(tag[5] & ~kFooter);
    return tag.mid(0, 6) +
           TagLib::ID3v2::SynchData::fromUInt(tag.size() - TagLib::ID3v2::Header::size()) +
           tag.mid(TagLib::ID3v2::Header::size());
}

/**
 * Read the tags in \a data, that of a chunk, from \a at on into \a later. Returns what was
 * not read of them; nothing if no tag was.
 */
inline std::optional<ByteVector> read_chunk(const ByteVector& data, unsigned int at,
                                            LaterTags& later) {
    using TagLib::ID3v2::Header;
    ByteVector unread;
    bool isRead = false;
    while (at < data.size() && is_tag_header(data.mid(at, Header::size()))) {
        const Header header(data.mid(at, Header::size()));
        const ByteVector own = data.mid(at, header.completeTagSize());
        const bool isWhole = own.size() == header.completeTagSize();
        const ByteVector raw = isWhole ? own : cut_off_tag(own);
        if (const auto extent = later.read(raw, true)) {
            isRead = true;
            const unsigned int footer = isWhole && header.footerPresent() ? Header::size() : 0;
            const unsigned int from = tag_bounds_detail::skip_zeros(raw, *extent);
            if (from + footer < raw.size()) unread.append(raw.mid(from, raw.size() - footer - from));
        } else {
            unread.append(own);
        }
        at += own.size();
    }
    unread.append(data.mid(tag_bounds_detail::skip_zeros(data, at)));
    return isRead ? std::optional(unread) : std::nullopt;
}

/** The tags in the chunks of a WAV or AIFF behind the first one. */
inline LaterTags read_later_chunks(TagLib::RIFF::File& file, StackedId3v2Tags& stack) {
    using TagLib::ID3v2::Header;
    LaterTags later(&file);
    RiffChunks::Chunks chunks = RiffChunks::id3v2_chunks(file);
    if (chunks.empty()) return later;
    const ByteVector& first = chunks.front().second;
    const bool isTag = is_tag_header(first.mid(0, Header::size()));
    stack.version = isTag ? Header(first.mid(0, Header::size())).majorVersion() : 4;
    // TagLib has read that one.
    const unsigned int size =
        isTag ? std::min(Header(first.mid(0, Header::size())).completeTagSize(), first.size()) : 0;
    if (isTag) {
        const auto unread = read_chunk(first, size, later);
        stack.unreadBytes = unread ? *unread
                                   : first.mid(tag_bounds_detail::skip_zeros(first, size));
    } else {
        stack.unreadChunks.push_back(chunks.front());
    }
    for (size_t i = 1; i < chunks.size(); ++i) {
        if (const auto unread = read_chunk(chunks[i].second, 0, later)) {
            stack.unreadBytes.append(*unread);
        } else {
            stack.unreadChunks.push_back(chunks[i]);
        }
    }
    stack.stacked = chunks.size() > 1 || !later.parsed.empty() || !stack.unreadBytes.isEmpty();
    if (stack.stacked) stack.chunks = std::move(chunks);
    return later;
}

/**
 * Note in \a stack the form the folded \a first is stored in, and what it holds.
 * \a wasEmpty says that it had no frame itself.
 */
inline void note_folded(TagLib::File* file, const Tag* first, bool wasEmpty,
                        LaterTags& later, StackedId3v2Tags& stack) {
    stack.content = content_of(first);
    const auto place = id3v2_tag_place(file, first);
    const auto own = place ? plain_form(read_at(file, place->location,
                                                TagLib::ID3v2::Header::size() +
                                                    place->size))
                           : std::nullopt;
    if (!own && !wasEmpty) return;
    if (own) later.plain.insert(later.plain.begin(), *own);
    // TagLib writes no ID3v2.2.
    const unsigned int version = stack.version == 3 ? 3 : 4;
    stack.stored = write_tag(version, own && own->version == version ? own->flags : '\0',
                             stored_frames(first, version, later.plain), 0);
}

}  // namespace later_id3v2_detail

/** Fold the ID3v2 tags behind the first one of a freshly opened \a file into it. */
inline void fold_later_id3v2_tags(TagLib::File* file) {
    using namespace later_id3v2_detail;
    auto* stack = dynamic_cast<StackedId3v2Tags*>(file);
    auto* first = stack == nullptr ? nullptr : file_id3v2_tag(*file, false);
    if (first == nullptr) return;
    auto* riff = dynamic_cast<TagLib::RIFF::File*>(file);
    LaterTags later = riff != nullptr ? read_later_chunks(*riff, *stack)
                                      : read_later_tags(file, first, *stack);
    if (!stack->stacked) return;
    const bool wasEmpty = first->isEmpty();
    fold(first, later);
    note_folded(file, first, wasEmpty, later, *stack);
}

/** \a file's record of its stacked tags, or nullptr when it has one tag. */
inline StackedId3v2Tags* stacked_id3v2_tags(TagLib::File* file) {
    auto* stack = dynamic_cast<StackedId3v2Tags*>(file);
    return stack != nullptr && stack->stacked ? stack : nullptr;
}


/** The stored form of \a file's first ID3v2 tag: its own bytes, or the fold's. */
inline TagLib::ByteVector stored_id3v2_tag(TagLib::File* file) {
    if (const StackedId3v2Tags* stack = stacked_id3v2_tags(file)) return stack->stored;
    const auto place = id3v2_tag_place(file, file_id3v2_tag(*file, false));
    if (!place) return {};
    return read_at(file, place->location, TagLib::ID3v2::Header::size() + place->size);
}

/**
 * The frames a save as ID3v2.\a version writes in \a file's first tag. No value
 * when TagLib has to write them all: the tag is new, damaged, or of another
 * version, or has a protected frame inside an edited one.
 */
inline std::optional<TagLib::ByteVector> first_id3v2_frames(
    TagLib::File* file, TagLib::ID3v2::Version version) {
    using namespace later_id3v2_detail;
    const Tag* tag = file_id3v2_tag(*file, false);
    const ByteVector raw = stored_id3v2_tag(file);
    if (raw.isEmpty()) return std::nullopt;
    const auto plain = plain_form(raw);
    if (!plain || plain->version != static_cast<unsigned int>(version)) {
        return std::nullopt;
    }
    ParsedId3v2Tag stored(raw);
    return saved_frames(*plain, tag, edited_fields(stored.tag(), tag));
}

/** The ID of the frame that keeps the room of a tag's frames during a save. */
inline constexpr const char* kHeldFrame = "ZZZZ";

/**
 * Right before TagLib writes \a file as ID3v2.\a version: make the frames of its
 * first tag one frame of their size. Returns their bytes, for
 * settle_id3v2_frames; nothing when TagLib writes an ID3v2.4 tag anew, or removes a tag.
 */
inline std::optional<TagLib::ByteVector> hold_id3v2_frames(
    TagLib::File* file, TagLib::ID3v2::Version version) {
    auto* tag = file_id3v2_tag(*file, false);
    auto frames = first_id3v2_frames(file, version);
    if (!frames) {
        const TagLib::ByteVector raw = stored_id3v2_tag(file);
        if (const auto plain = id3v2_layout::plain_form(raw)) {
            using namespace later_id3v2_detail;
            ParsedId3v2Tag stored(raw);
            keep_own_contents(tag, *plain, edited_fields(stored.tag(), tag));
        }
        if (version != TagLib::ID3v2::v3) return std::nullopt;
        frames = render_id3v23(tag);
    }
    for (auto* frame : frames_of(tag)) tag->removeFrame(frame);
    if (frames->isEmpty()) return std::nullopt;
    // A single empty frame: TagLib does not write one, so the one that keeps the
    // room takes a byte of padding along.
    if (frames->size() == TagLib::ID3v2::Header::size()) frames->append('\0');
    tag->addFrame(new TagLib::ID3v2::UnknownFrame(
        TagLib::ByteVector(kHeldFrame) +
        TagLib::ID3v2::SynchData::fromUInt(frames->size() - 10) +
        TagLib::ByteVector(2, '\0') + frames->mid(10)));
    return frames;
}

/**
 * After TagLib's save, on \a file read anew: write \a frames in place of the frame
 * that kept their room. False when it is not there.
 */
inline bool settle_id3v2_frames(TagLib::File* file,
                                const TagLib::ByteVector& frames) {
    const auto place = id3v2_tag_place(file, file_id3v2_tag(*file, false));
    if (!place || place->size < frames.size()) return false;
    const auto at = place->location + TagLib::ID3v2::Header::size();
    if (read_at(file, at, 4) != kHeldFrame) return false;
    file->seek(at);
    file->writeBlock(frames);
    return true;
}

/**
 * Whether a save as ID3v2.\a version writes back \a file's stacked tags as they
 * are: nothing the folded tag holds has changed.
 */
inline bool keeps_stacked_id3v2(TagLib::File* file, TagLib::ID3v2::Version version) {
    const StackedId3v2Tags* stack = stacked_id3v2_tags(file);
    const auto* first = file_id3v2_tag(*file, false);
    return stack != nullptr && first != nullptr &&
           stack->version == static_cast<unsigned int>(version) &&
           later_id3v2_detail::content_of(first) == stack->content;
}

/** What settle_stacked_id3v2 writes after TagLib's save. */
struct StackedId3v2Save {
    bool active = false;
    /** Whether \a bytes are all the tags, to stand in place of the one TagLib wrote. */
    bool whole = false;
    TagLib::ByteVector bytes;
};

/**
 * Right before TagLib writes \a file's first ID3v2 tag as ID3v2.\a version: the
 * bytes that go back after it. The tag gets the room of what the fold read.
 */
inline StackedId3v2Save prepare_stacked_id3v2(TagLib::File* file,
                                              TagLib::ID3v2::Version version) {
    StackedId3v2Save save;
    const StackedId3v2Tags* stack = stacked_id3v2_tags(file);
    auto* first = file_id3v2_tag(*file, false);
    if (stack == nullptr || first == nullptr) return save;
    save.active = true;
    save.whole = keeps_stacked_id3v2(file, version);
    if (!stack->chunks.empty()) return save;
    if (save.whole) {
        save.bytes = read_at(file, stack->location,
                             static_cast<unsigned int>(stack->end - stack->location));
        return save;
    }
    for (const auto& [from, to] : stack->unread) {
        save.bytes.append(read_at(file, from, static_cast<unsigned int>(to - from)));
    }
    first->header()->setTagSize(
        static_cast<unsigned int>(stack->readSize) - TagLib::ID3v2::Header::size());
    return save;
}

/** After TagLib's save of \a file: write back what \a save holds. */
inline void settle_stacked_id3v2(TagLib::File* file, const StackedId3v2Save& save) {
    using TagLib::ID3v2::Header;
    const StackedId3v2Tags* stack = stacked_id3v2_tags(file);
    const auto* first = file_id3v2_tag(*file, false);
    if (!save.active || stack == nullptr || first == nullptr) return;
    if (auto* riff = dynamic_cast<TagLib::RIFF::File*>(file)) {
        RiffChunks::Chunks chunks = stack->chunks;
        if (!save.whole) {
            chunks = first->isEmpty() ? RiffChunks::Chunks() : RiffChunks::id3v2_chunks(*riff);
            if (!stack->unreadBytes.isEmpty()) {
                if (chunks.empty()) chunks.emplace_back("ID3 ", TagLib::ByteVector());
                chunks.front().second.append(stack->unreadBytes);
            }
            chunks.insert(chunks.end(), stack->unreadChunks.begin(), stack->unreadChunks.end());
        }
        RiffChunks::write_id3v2_chunks(*riff, chunks);
        return;
    }
    const TagLib::offset_t at = stack->location;
    const TagLib::ByteVector head = read_at(file, at, Header::size());
    const unsigned int written =
        !first->isEmpty() && id3v2_layout::is_tag_header(head) ? Header(head).completeTagSize() : 0;
    if (save.whole) {
        file->insert(save.bytes, at, written);
    } else {
        file->insert(save.bytes, at + written, 0);
    }
}


}  // namespace taglib_wasm

#endif  // TAGLIB_LATER_ID3V2_H
