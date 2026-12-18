/**
 * @fileoverview How the bytes of an ID3v2 tag divide into frames.
 *
 * The one place that answers it for TagLib-Wasm: the reader of a file's tag
 * (taglib_id3v2_file.h) and the several-tags code (taglib_later_id3v2.h) ask
 * it for a whole tag's frames.
 */
#ifndef TAGLIB_ID3V2_LAYOUT_H
#define TAGLIB_ID3V2_LAYOUT_H

#include <id3v2header.h>
#include <mpeg/id3v2/id3v2frame.h>
#include <mpeg/id3v2/id3v2synchdata.h>
#include <tbytevector.h>

#include <algorithm>
#include <optional>
#include <vector>

namespace taglib_wasm {
namespace id3v2_layout {

using TagLib::ByteVector;

inline constexpr char kUnsynchronised = '\x80';
inline constexpr char kExtended = '\x40';
inline constexpr char kExperimental = '\x20';
inline constexpr char kFooter = '\x10';

inline bool is_tag_header(const ByteVector& bytes) {
    return bytes.size() >= TagLib::ID3v2::Header::size() &&
           bytes.startsWith(TagLib::ID3v2::Header::fileIdentifier());
}

/** The bytes of a tag that hold its frames, and zeros behind them. */
struct FrameArea {
    unsigned int version = 0;
    ByteVector bytes;
    /** Where the zeros start that run to the end. */
    unsigned int padding = 0;

    FrameArea() = default;
    FrameArea(unsigned int tagVersion, const ByteVector& data)
        : version(tagVersion), bytes(data), padding(data.size()) {
        while (padding > 0 && data[static_cast<int>(padding) - 1] == 0) --padding;
    }
    unsigned int size() const { return bytes.size(); }
    /** Whether nothing but zeros, or nothing, is left at \a at. */
    bool ends(unsigned int at) const { return at >= padding; }
};

/** The size of a frame's header in an ID3v2.\a version tag. */
inline unsigned int frame_header_size(unsigned int version) {
    return version == 2 ? 6 : 10;
}

/**
 * Whether a frame ID stands at \a at. iTunes wrote ID3v2.2 names, three
 * characters and a NUL or space, into ID3v2.3 tags; TagLib reads them.
 */
inline bool is_frame_id(const FrameArea& area, unsigned int at) {
    const unsigned int idSize = area.version == 2 ? 3 : 4;
    if (at > area.size() || area.size() - at < idSize) return false;
    for (unsigned int i = 0; i < idSize; ++i) {
        const char c = area.bytes[static_cast<int>(at + i)];
        const bool named = (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
        const bool oldName = area.version == 3 && i == 3 && (c == 0 || c == ' ');
        if (!named && !oldName) return false;
    }
    return true;
}

/**
 * Where the frame at \a at can end, as its header states its size, the
 * standard reading first; none when no frame that fits stands there.
 */
inline std::vector<unsigned int> stated_ends(const FrameArea& area,
                                             unsigned int at) {
    const unsigned int headerSize = frame_header_size(area.version);
    std::vector<unsigned int> ends;
    if (!is_frame_id(area, at) || area.size() - at < headerSize) return ends;
    const unsigned int idSize = area.version == 2 ? 3 : 4;
    const ByteVector field = area.bytes.mid(at + idSize, idSize);
    const unsigned int start = at + headerSize;
    const auto add = [&](unsigned int size) {
        if (size > area.size() - start) return;
        if (ends.empty() || ends.front() != start + size) ends.push_back(start + size);
    };
    if (area.version == 4 && std::all_of(field.begin(), field.end(),
                                         [](char byte) { return byte >= 0; })) {
        add(TagLib::ID3v2::SynchData::toUInt(field));
    }
    add(field.toUInt());
    return ends;
}

/**
 * Whether a frame may end at \a at: in front of \a following more, at least
 * one, or of fewer and then only padding.
 */
inline bool is_frame_end(const FrameArea& area, unsigned int at,
                         unsigned int following) {
    if (area.ends(at)) return true;
    const auto next = stated_ends(area, at);
    return std::any_of(next.begin(), next.end(), [&](unsigned int end) {
        return following == 1 || is_frame_end(area, end, following - 1);
    });
}

/**
 * Where the frame at \a at ends, or nothing. iTunes also wrote plain sizes
 * into ID3v2.4 tags, where they are syncsafe. The reading that leads to
 * further frames is the right one. The standard one needs two: a picture can
 * hold what looks like one frame, hardly one that leads to another. The plain
 * one needs more, as it can end at the end of the tag by chance, over frames
 * in front of damage. One frame is enough where nothing better is found.
 */
inline std::optional<unsigned int> frame_end(const FrameArea& area,
                                             unsigned int at) {
    const auto ends = stated_ends(area, at);
    for (const unsigned int needed : {2U, 1U}) {
        for (const unsigned int end : ends) {
            const unsigned int following = end == ends.front() ? needed : needed * 2;
            if (!is_frame_end(area, end, following)) continue;
            // With junk behind the frame the standard reading leads nowhere,
            // and the other one into the padding by chance. A frame's content
            // does not end in this many zeros but for rare exceptions, which
            // TagLib then reads.
            constexpr unsigned int kChance = 4;
            const bool chance = end != ends.front() && end < area.size() &&
                                end >= area.padding + kChance;
            if (!chance) return end;
        }
    }
    return std::nullopt;
}

/** A tag without what its header describes: what is left is frames. */
struct TagBody {
    /** The experimental indicator, the one header flag that stays. */
    char flags = 0;
    /** An ID3v2.4 tag unsynchronises frame by frame; those are not undone. */
    bool framesUnsynchronised = false;
    /** Whether TagLib starts elsewhere; see frames_start. */
    bool misreadByTagLib = false;
    FrameArea frames;
};

/**
 * Where the frames start in \a data, behind an extended header, or nothing.
 * Its size field counts itself in ID3v2.4 and does not in ID3v2.3; some may
 * have it the other way round, so the reading that leads to a frame counts.
 */
inline std::optional<unsigned int> frames_start(const ByteVector& data,
                                                unsigned int version) {
    const ByteVector field = data.mid(0, 4);
    if (field.size() < 4) return std::nullopt;
    const unsigned int stated = version == 4
                                    ? TagLib::ID3v2::SynchData::toUInt(field)
                                    : field.toUInt();
    if (stated > data.size()) return std::nullopt;
    const unsigned int with = stated + field.size();
    const unsigned int standard = version == 4 ? stated : with;
    const unsigned int other = version == 4 ? with : stated;
    for (const unsigned int start : {standard, other}) {
        // Not inside the size field and the flags, which no header lacks.
        if (start < field.size() + 2 || start > data.size()) continue;
        if (frame_end(FrameArea(version, data.mid(start)), 0)) return start;
    }
    if (standard > data.size()) return std::nullopt;
    return standard;
}

/**
 * The body of \a raw, a whole tag: no header, footer or extended header, and
 * unsynchronisation undone where it spans the tag. Nothing when the header has
 * an unknown flag or \a raw is cut short.
 */
inline std::optional<TagBody> tag_body(const ByteVector& raw) {
    const TagLib::ID3v2::Header header(raw);
    const unsigned int version = header.majorVersion();
    TagBody body;
    body.flags = static_cast<char>(raw[5] & kExperimental);
    constexpr char kAllVersions = kUnsynchronised;
    constexpr char kSince3 = kAllVersions | kExtended | kExperimental;
    const char known = version == 4   ? kSince3 | kFooter
                       : version == 3 ? kSince3
                                      : kAllVersions;
    if (version < 2 || version > 4 || (raw[5] & ~known) != 0) {
        return std::nullopt;
    }
    ByteVector data = raw.mid(TagLib::ID3v2::Header::size(), header.tagSize());
    if (data.size() != header.tagSize()) return std::nullopt;
    if ((raw[5] & kUnsynchronised) != 0) {
        if (version == 4) {
            body.framesUnsynchronised = true;
        } else {
            data = TagLib::ID3v2::SynchData::decode(data);
        }
    }
    if ((raw[5] & kExtended) != 0) {
        const auto start = frames_start(data, version);
        if (!start) return std::nullopt;
        // TagLib takes the field for syncsafe and counting itself in both
        // versions. In ID3v2.3 it so starts on the padding size, and a zero
        // there ends the tag: all is lost.
        const unsigned int taglibs =
            TagLib::ID3v2::SynchData::toUInt(data.mid(0, 4));
        body.misreadByTagLib = *start != taglibs;
        data = data.mid(*start);
    }
    body.frames = FrameArea(version, data);
    return body;
}

/** A tag whose every byte is accounted for: header, frames, zero padding. */
struct PlainTag {
    unsigned int version = 0;
    /** See TagBody. */
    char flags = 0;
    /** Each frame's bytes, its header included, sizes as the standard says. */
    std::vector<ByteVector> frames;
};

/**
 * \a body's frames. Nothing when bytes stay unexplained: junk in the padding,
 * or sizes that do not lead from frame to frame.
 */
inline std::optional<PlainTag> plain_form(const TagBody& body) {
    const FrameArea& area = body.frames;
    PlainTag plain;
    plain.version = area.version;
    plain.flags = body.flags;
    unsigned int at = 0;
    while (!area.ends(at)) {
        const auto end = frame_end(area, at);
        if (!end) return std::nullopt;
        ByteVector frame = area.bytes.mid(at, *end - at);
        if (plain.version == 4) {
            frame = frame.mid(0, 4) +
                    TagLib::ID3v2::SynchData::fromUInt(*end - at - 10) +
                    frame.mid(8);
        }
        // ID3v2.4 unsynchronises frame by frame, and flags each one.
        constexpr char kFrameUnsynchronised = 0x02;
        if (body.framesUnsynchronised) frame[9] |= kFrameUnsynchronised;
        plain.frames.push_back(frame);
        at = *end;
    }
    return plain;
}

/** The plain form of \a raw, a whole tag. */
inline std::optional<PlainTag> plain_form(const ByteVector& raw) {
    const auto body = tag_body(raw);
    return body ? plain_form(*body) : std::nullopt;
}

/** An ID3v2.\a version tag of \a frames, \a padding zeros after them. */
inline ByteVector write_tag(unsigned int version, char flags,
                            const ByteVector& frames, unsigned int padding) {
    ByteVector tag(TagLib::ID3v2::Header::fileIdentifier());
    tag.append(static_cast<char>(version));
    tag.append('\0');
    tag.append(flags);
    tag.append(TagLib::ID3v2::SynchData::fromUInt(frames.size() + padding));
    tag.append(frames);
    tag.append(ByteVector(padding, '\0'));
    return tag;
}

/** More padding than the last frame needs for TagLib to read it. */
inline constexpr unsigned int kReadPadding = 32;

/**
 * \a raw, a whole tag, as TagLib reads all of it. A damaged tag keeps its
 * frames as they are; TagLib reads them up to the damage.
 */
inline ByteVector readable_form(const ByteVector& raw) {
    const auto body = tag_body(raw);
    if (!body) return raw;
    const auto plain = plain_form(*body);
    if (!plain) {
        const char flags = static_cast<char>(
            body->flags | (body->framesUnsynchronised ? kUnsynchronised : 0));
        return write_tag(body->frames.version, flags, body->frames.bytes,
                         kReadPadding);
    }
    ByteVector frames;
    for (const ByteVector& frame : plain->frames) frames.append(frame);
    return write_tag(plain->version, plain->flags, frames, kReadPadding);
}

/**
 * Whether TagLib's parse of \a raw reads all there is:
 *   - not when it starts elsewhere than the frames do (tag_body);
 *   - not when a last frame is too short for its loop. It stops ten bytes
 *     before the end (id3v2tag.cpp, Tag::parse), the size of an ID3v2.3 frame
 *     header but more than a whole short ID3v2.2 frame, and takes off ten more
 *     for a footer, which the tag's size does not include;
 *   - not when it takes a plain size for a syncsafe one. It recognizes those by
 *     the frame that follows, so not in a last frame, often the picture.
 * A damaged tag is TagLib's to read, up to the damage.
 */
inline bool taglib_reads_all(const ByteVector& raw) {
    const auto body = tag_body(raw);
    if (!body) return true;
    if (body->misreadByTagLib) return false;
    const FrameArea& area = body->frames;
    const bool footer = (raw[5] & kFooter) != 0;
    const unsigned int unread = footer ? 20 : area.version == 2 ? 10 : 0;
    bool whole = true;
    unsigned int at = 0;
    while (!area.ends(at)) {
        const auto end = frame_end(area, at);
        if (!end) return true;
        const TagLib::ID3v2::Frame::Header read(area.bytes.mid(at), area.version);
        whole = whole && area.size() - at > unread &&
                at + frame_header_size(area.version) + read.frameSize() == *end;
        at = *end;
    }
    return whole;
}

}  // namespace id3v2_layout
}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_LAYOUT_H
