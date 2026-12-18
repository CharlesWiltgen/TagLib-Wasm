/**
 * @fileoverview How the bytes of an ID3v2 tag divide into frames.
 *
 * The one place that answers it for TagLib-Wasm: the frame factory asks for a
 * frame's size, the reader of a file's tag (taglib_id3v2_file.h) and the
 * several-tags code (taglib_later_id3v2.h) for a whole tag's frames.
 */
#ifndef TAGLIB_ID3V2_LAYOUT_H
#define TAGLIB_ID3V2_LAYOUT_H

#include <id3v2header.h>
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

inline bool is_zero(const ByteVector& bytes) {
    return std::all_of(bytes.begin(), bytes.end(),
                       [](char byte) { return byte == 0; });
}

/** The size of a frame's header in an ID3v2.\a version tag. */
inline unsigned int frame_header_size(unsigned int version) {
    return version == 2 ? 6 : 10;
}

/**
 * Whether a frame ID stands at \a at. iTunes wrote ID3v2.2 names, three
 * characters and a NUL or space, into ID3v2.3 tags; TagLib reads them.
 */
inline bool is_frame_id(const ByteVector& body, unsigned int at,
                        unsigned int version) {
    const unsigned int idSize = version == 2 ? 3 : 4;
    if (at > body.size() || body.size() - at < idSize) return false;
    for (unsigned int i = 0; i < idSize; ++i) {
        const char c = body[at + i];
        const bool named = (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
        const bool oldName = version == 3 && i == 3 && (c == 0 || c == ' ');
        if (!named && !oldName) return false;
    }
    return true;
}

/** The sizes the frame header at \a at can state, the standard one first. */
inline std::vector<unsigned int> stated_sizes(const ByteVector& body,
                                              unsigned int at,
                                              unsigned int version) {
    const unsigned int idSize = version == 2 ? 3 : 4;
    const ByteVector field = body.mid(at + idSize, idSize);
    std::vector<unsigned int> sizes;
    if (version == 4 && std::all_of(field.begin(), field.end(),
                                    [](char byte) { return byte >= 0; })) {
        sizes.push_back(TagLib::ID3v2::SynchData::toUInt(field));
    }
    const unsigned int size = field.toUInt();
    if (sizes.empty() || sizes.front() != size) sizes.push_back(size);
    return sizes;
}

/**
 * Whether a frame may end at \a at: in front of \a following more, at least
 * one, or of fewer and then only padding.
 */
inline bool is_frame_end(const ByteVector& body, unsigned int at,
                         unsigned int version, unsigned int following) {
    if (at >= body.size()) return at == body.size();
    if (body[at] == 0) return is_zero(body.mid(at));
    const unsigned int headerSize = frame_header_size(version);
    if (!is_frame_id(body, at, version) || body.size() - at < headerSize) {
        return false;
    }
    const unsigned int available = body.size() - at - headerSize;
    const auto sizes = stated_sizes(body, at, version);
    return std::any_of(sizes.begin(), sizes.end(), [&](unsigned int size) {
        return size <= available &&
               (following == 1 || is_frame_end(body, at + headerSize + size,
                                               version, following - 1));
    });
}

/**
 * The size of the frame at \a at in an ID3v2.\a version body, its header
 * included, or nothing. iTunes also wrote plain sizes into ID3v2.4 tags, where
 * they are syncsafe. The reading that leads to further frames is the right
 * one: to several, as a picture can hold what looks like a frame, or to one in
 * front of damage.
 */
inline std::optional<unsigned int> frame_size(const ByteVector& body,
                                              unsigned int at,
                                              unsigned int version) {
    const unsigned int headerSize = frame_header_size(version);
    if (!is_frame_id(body, at, version) || body.size() - at < headerSize) {
        return std::nullopt;
    }
    const unsigned int available = body.size() - at - headerSize;
    const auto sizes = stated_sizes(body, at, version);
    for (const unsigned int following : {4U, 1U}) {
        for (const unsigned int size : sizes) {
            const unsigned int end = at + headerSize + size;
            if (size > available || !is_frame_end(body, end, version, following)) {
                continue;
            }
            // Damage behind the frame spoils the first reading; the second may
            // then end in the padding by chance.
            const unsigned int first = at + headerSize + sizes.front();
            const bool chance = end != first && end < body.size() &&
                                body[end] == 0 && body[end - 1] == 0 &&
                                first < body.size() &&
                                (body[first] == 0 ||
                                 is_frame_id(body, first, version));
            if (!chance) return headerSize + size;
        }
    }
    return std::nullopt;
}

/** A tag without what its header describes: what is left is frames. */
struct TagBody {
    unsigned int version = 0;
    /** The experimental indicator, the one header flag that stays. */
    char flags = 0;
    /** An ID3v2.4 tag unsynchronises frame by frame; those are not undone. */
    bool framesUnsynchronised = false;
    /** Whether TagLib starts elsewhere; see tag_body. */
    bool misreadByTagLib = false;
    ByteVector frames;
};

/**
 * The body of \a raw, a whole tag: no header, footer or extended header, and
 * unsynchronisation undone where it spans the tag. Nothing when the header has
 * an unknown flag or \a raw is cut short.
 *
 * An extended header's size field counts itself in ID3v2.4 and does not in
 * ID3v2.3. TagLib counts it in both, so it starts an ID3v2.3 tag four bytes
 * early, on the padding size: a zero there ends the tag, and all is lost.
 */
inline std::optional<TagBody> tag_body(const ByteVector& raw) {
    const TagLib::ID3v2::Header header(raw);
    TagBody body;
    body.version = header.majorVersion();
    body.flags = static_cast<char>(raw[5] & kExperimental);
    constexpr char kAllVersions = kUnsynchronised;
    constexpr char kSince3 = kAllVersions | kExtended | kExperimental;
    const char known = body.version == 4   ? kSince3 | kFooter
                       : body.version == 3 ? kSince3
                                           : kAllVersions;
    if (body.version < 2 || body.version > 4 || (raw[5] & ~known) != 0) {
        return std::nullopt;
    }
    body.frames = raw.mid(TagLib::ID3v2::Header::size(), header.tagSize());
    if (body.frames.size() != header.tagSize()) return std::nullopt;
    if ((raw[5] & kUnsynchronised) != 0) {
        if (body.version == 4) {
            body.framesUnsynchronised = true;
        } else {
            body.frames = TagLib::ID3v2::SynchData::decode(body.frames);
        }
    }
    if ((raw[5] & kExtended) != 0) {
        const ByteVector field = body.frames.mid(0, 4);
        if (field.size() < 4) return std::nullopt;
        const unsigned int stated = body.version == 4
                                        ? TagLib::ID3v2::SynchData::toUInt(field)
                                        : field.toUInt();
        const unsigned int own = body.version == 4 ? 0 : field.size();
        if (stated > body.frames.size() - own) return std::nullopt;
        body.misreadByTagLib = body.version == 3;
        body.frames = body.frames.mid(stated + own);
    }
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
    PlainTag plain;
    plain.version = body.version;
    plain.flags = body.flags;
    unsigned int at = 0;
    while (at < body.frames.size() && body.frames[at] != 0) {
        const auto size = frame_size(body.frames, at, plain.version);
        if (!size) return std::nullopt;
        ByteVector frame = body.frames.mid(at, *size);
        if (plain.version == 4) {
            frame = frame.mid(0, 4) +
                    TagLib::ID3v2::SynchData::fromUInt(*size - 10) + frame.mid(8);
        }
        // ID3v2.4 unsynchronises frame by frame, and flags each one.
        constexpr char kFrameUnsynchronised = 0x02;
        if (body.framesUnsynchronised) frame[9] |= kFrameUnsynchronised;
        plain.frames.push_back(frame);
        at += *size;
    }
    if (!is_zero(body.frames.mid(at))) return std::nullopt;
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
        return write_tag(body->version, flags, body->frames, kReadPadding);
    }
    ByteVector frames;
    for (const ByteVector& frame : plain->frames) frames.append(frame);
    return write_tag(plain->version, plain->flags, frames, kReadPadding);
}

/**
 * Whether TagLib's parse of \a raw never gets to some of its frames: those
 * behind an ID3v2.3 extended header, or a last one too short for its loop. It
 * stops ten bytes before the end (id3v2tag.cpp, Tag::parse), the size of an
 * ID3v2.3 frame header but more than a whole short ID3v2.2 frame, and takes
 * off ten more for a footer that the tag's size does not include.
 */
inline bool taglib_stops_early(const ByteVector& raw) {
    const auto body = tag_body(raw);
    if (!body) return false;
    if (body->misreadByTagLib) return true;
    const bool footer = (raw[5] & kFooter) != 0;
    if (body->version != 2 && !footer) return false;
    const unsigned int unread = footer ? 20 : 10;
    unsigned int at = 0;
    while (at < body->frames.size() && body->frames[at] != 0) {
        if (body->frames.size() - at <= unread) return true;
        const auto size = frame_size(body->frames, at, body->version);
        if (!size) return false;
        at += *size;
    }
    return false;
}

}  // namespace id3v2_layout
}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_LAYOUT_H
