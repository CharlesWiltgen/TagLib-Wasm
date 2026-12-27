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
#include <mpeg/mpegheader.h>
#include <tbytevector.h>
#include <tbytevectorstream.h>
#include <tfile.h>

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
 * Where what stands at \a at can end if it is a frame, whatever its ID, as its
 * header states its size, the standard reading first; none when it does not fit.
 */
inline std::vector<unsigned int> ends_by_size(const FrameArea& area,
                                              unsigned int at) {
    const unsigned int headerSize = frame_header_size(area.version);
    std::vector<unsigned int> ends;
    if (at > area.size() || area.size() - at < headerSize) return ends;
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

/** Where the frame at \a at can end; none when no frame that fits stands there. */
inline std::vector<unsigned int> stated_ends(const FrameArea& area,
                                             unsigned int at) {
    return is_frame_id(area, at) ? ends_by_size(area, at) : std::vector<unsigned int>();
}

/**
 * More zeros than the content of a frame ends in, but for rare exceptions: a size that
 * leads this far into the padding does so by chance.
 */
inline constexpr unsigned int kChance = 4;

/**
 * Where the frame at \a at ends whose ID is not valid, such as one in lower case, or
 * nothing. TagLib stops there and loses all behind it. Only the size tells that it is a
 * frame: it has to lead to one with a valid ID or to the padding, over some more of its
 * kind at most. \a left bounds how many are looked at.
 */
inline std::optional<unsigned int> unnamed_frame_end(const FrameArea& area,
                                                     unsigned int at, int& left) {
    if (--left < 0 || area.ends(at) || is_frame_id(area, at) ||
        area.bytes[static_cast<int>(at)] == 0) {
        return std::nullopt;
    }
    for (const unsigned int end : ends_by_size(area, at)) {
        const bool isEmpty = end == at + frame_header_size(area.version);
        const bool leadsOn = area.ends(end)
                                 ? !isEmpty && end < area.padding + kChance
                                 : !stated_ends(area, end).empty() ||
                                       unnamed_frame_end(area, end, left).has_value();
        if (leadsOn) return end;
    }
    return std::nullopt;
}

inline std::optional<unsigned int> unnamed_frame_end(const FrameArea& area,
                                                     unsigned int at) {
    // More in a row than real tags hold; a hostile tag pays no more than this.
    int left = 32;
    return unnamed_frame_end(area, at, left);
}

/**
 * Whether a frame may end at \a at: in front of \a following more, at least
 * one, or of fewer and then only padding. Where \a unnamed counts, one whose ID is not
 * valid is enough, as it leads to another itself.
 */
inline bool is_frame_end(const FrameArea& area, unsigned int at,
                         unsigned int following, bool unnamed) {
    if (area.ends(at)) return true;
    if (!is_frame_id(area, at)) {
        return unnamed && unnamed_frame_end(area, at).has_value();
    }
    const auto next = stated_ends(area, at);
    return std::any_of(next.begin(), next.end(), [&](unsigned int end) {
        return following == 1 || is_frame_end(area, end, following - 1, unnamed);
    });
}

/**
 * Where the frame at \a at ends, or nothing. iTunes also wrote plain sizes
 * into ID3v2.4 tags, where they are syncsafe. The reading that leads to
 * further frames is the right one. The standard one needs two: a picture can
 * hold what looks like one frame, hardly one that leads to another. The plain
 * one needs more, as it can end at the end of the tag by chance, over frames
 * in front of damage. One frame is enough where nothing better is found, and one
 * whose ID is not valid only after that: any content can look like it.
 */
inline std::optional<unsigned int> frame_end(const FrameArea& area,
                                             unsigned int at) {
    if (!is_frame_id(area, at)) return unnamed_frame_end(area, at);
    const auto ends = stated_ends(area, at);
    for (const bool unnamed : {false, true}) {
        for (const unsigned int needed : {2U, 1U}) {
            for (const unsigned int end : ends) {
                const unsigned int following = end == ends.front() ? needed : needed * 2;
                if (!is_frame_end(area, end, following, unnamed)) continue;
                // With junk behind the frame the standard reading leads nowhere,
                // and the other one into the padding by chance. TagLib then reads
                // the exceptions.
                const bool chance = end != ends.front() && end < area.size() &&
                                    end >= area.padding + kChance;
                if (!chance) return end;
            }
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
 * Where TagLib reads the frames of \a data, a tag with an extended header, to
 * start: behind the header where the size it takes for it fits, else at the start
 * (id3v2tag.cpp, Tag::parse). It takes the size for syncsafe and counting itself
 * in both versions.
 */
inline unsigned int taglib_frames_start(const ByteVector& data) {
    const unsigned int stated = TagLib::ID3v2::SynchData::toUInt(data.mid(0, 4));
    return stated <= data.size() ? stated : 0;
}

/**
 * Where the frames start in \a data, behind an extended header, or nothing.
 * Its size field counts itself in ID3v2.4 and does not in ID3v2.3; some may
 * have it the other way round, so the reading that leads to a frame counts.
 * Where neither does, a frame ID tells: first behind the standard size, as
 * TagLib starts on the CRC of an ID3v2.3 header, whose bytes can look like one.
 * Where the size cannot fit, the frames start where TagLib reads them.
 */
inline std::optional<unsigned int> frames_start(const ByteVector& data,
                                                unsigned int version) {
    const ByteVector field = data.mid(0, 4);
    if (field.size() < 4) return std::nullopt;
    const unsigned int stated = version == 4
                                    ? TagLib::ID3v2::SynchData::toUInt(field)
                                    : field.toUInt();
    if (stated > data.size()) return taglib_frames_start(data);
    const unsigned int with = stated + field.size();
    const unsigned int standard = version == 4 ? stated : with;
    const unsigned int other = version == 4 ? with : stated;
    for (const unsigned int start : {standard, other}) {
        // Not inside the size field and the flags, which no header lacks.
        if (start < field.size() + 2 || start > data.size()) continue;
        const FrameArea frames(version, data.mid(start));
        if (is_frame_id(frames, 0) && frame_end(frames, 0)) return start;
    }
    // Neither does, as in front of damage: they start where a frame stands.
    const unsigned int taglibs = taglib_frames_start(data);
    for (const unsigned int start : {standard, taglibs, other}) {
        if (start <= data.size() && is_frame_id(FrameArea(version, data.mid(start)), 0)) {
            return start;
        }
    }
    return standard > data.size() ? taglibs : standard;
}

/**
 * The header flags of \a raw, a whole tag, that its version defines and that say
 * how to read its body. The others state nothing. TagLib passes over them, but for
 * the footer's, which it counts in every version (core/live_stream.h).
 */
inline char defined_flags(const ByteVector& raw) {
    constexpr char kAllVersions = kUnsynchronised;
    constexpr char kSince3 = kAllVersions | kExtended | kExperimental;
    const unsigned char version = raw[3];
    const char defined = version >= 3 ? kSince3 : kAllVersions;
    return static_cast<char>(raw[5] & defined);
}

/**
 * The body of \a raw, a whole tag: no header, footer or extended header, and
 * unsynchronisation undone where it spans the tag. Nothing when \a raw is cut
 * short, or is an ID3v2.2 tag that states it is compressed, which no program can
 * read: the standard asks to pass such a tag over.
 */
inline std::optional<TagBody> tag_body(const ByteVector& raw) {
    if (raw.size() < TagLib::ID3v2::Header::size()) return std::nullopt;
    const TagLib::ID3v2::Header header(raw);
    const unsigned int version = header.majorVersion();
    constexpr char kCompressed = '\x40';
    if (version < 2 || version > 4 || (version == 2 && (raw[5] & kCompressed) != 0)) {
        return std::nullopt;
    }
    const char flags = defined_flags(raw);
    TagBody body;
    body.flags = static_cast<char>(flags & kExperimental);
    ByteVector data = raw.mid(TagLib::ID3v2::Header::size(), header.tagSize());
    if (data.size() != header.tagSize()) return std::nullopt;
    if ((flags & kUnsynchronised) != 0) {
        if (version == 4) {
            body.framesUnsynchronised = true;
        } else {
            data = TagLib::ID3v2::SynchData::decode(data);
        }
    }
    if ((flags & kExtended) != 0) {
        const auto start = frames_start(data, version);
        if (!start) return std::nullopt;
        // In ID3v2.3, TagLib's reading of the field starts on the padding size,
        // and a zero there ends the tag: all is lost.
        body.misreadByTagLib = *start != taglib_frames_start(data);
        data = data.mid(*start);
    }
    body.frames = FrameArea(version, data);
    return body;
}

inline bool flags_footer(const ByteVector& head) {
    return is_tag_header(head) && TagLib::ID3v2::Header(head).footerPresent();
}

/** Whether \a bytes start with the mark of a tag, or of a file that can hold one. */
inline bool mark_starts(const ByteVector& bytes) {
    if (is_tag_header(bytes)) return true;
    for (const char* mark : {"fLaC", "TTA1", "OggS", "MAC ", "MPCK", "MP+", "wvpk", "RIFF",
                             "FORM", "TAG", "APETAGEX"}) {
        if (bytes.startsWith(mark)) return true;
    }
    return false;
}

/** The same, or the start of an MPEG or AAC frame, which any bytes can look like. */
inline bool content_starts(const ByteVector& bytes) {
    if (mark_starts(bytes)) return true;
    // An MPEG or AAC frame, as TagLib tells one (mpegutils.h, isFrameSync).
    if (bytes.size() < 2) return false;
    const auto second = static_cast<unsigned char>(bytes[1]);
    return bytes[0] == '\xFF' && second != 0xFF && (second & 0xE0) == 0xE0;
}

/** Bytes as the File that MPEG::Header reads a frame's header from. */
class BytesFile : public TagLib::File {
public:
    explicit BytesFile(TagLib::ByteVectorStream* stream) : File(stream) {}
    [[nodiscard]] TagLib::Tag* tag() const override { return nullptr; }
    [[nodiscard]] TagLib::AudioProperties* audioProperties() const override {
        return nullptr;
    }
    bool save() override { return false; }
};

/**
 * Whether \a bytes start with an MPEG frame that leads to the header of another, which
 * is TagLib's own proof of one. ADTS frames do not count, as in isMpegFrameSync()
 * (src/taglib/metadata-extent-mpeg.ts), the same check on the bytes TypeScript has.
 */
inline bool mpeg_frames_start(const ByteVector& bytes) {
    TagLib::ByteVectorStream stream(bytes);
    BytesFile file(&stream);
    const TagLib::MPEG::Header frame(&file, 0, true);
    return frame.isValid() && !frame.isADTS();
}

/**
 * How many bytes behind a tag's frames footer_follows() asks for: a footer, the longest
 * MPEG frame (2881 bytes: MPEG-2.5 layer II, 160 kbit/s at 8 kHz, padded) and the header
 * behind it.
 */
inline constexpr unsigned int kBehindFrames = 10 + 2881 + 4;

/**
 * Whether the footer that the header \a head flags is there, where \a behind follows
 * the tag's frames. A damaged one is known by what starts right behind it and not in its
 * place: a mark or MPEG frames, for a copy of the header also what looks like one frame.
 * All other bytes can be audio of a kind that TagLib does not know (AC-3, DTS), and are
 * not the tag's.
 * The same rule is in src/taglib/metadata-extent-id3.ts (footerAt), which has the
 * bytes before any C++ code; the test named in core/live_stream.h holds the two
 * together.
 */
inline bool footer_follows(const ByteVector& head, const ByteVector& behind) {
    if (behind.startsWith("3DI")) return true;
    const ByteVector next = behind.mid(TagLib::ID3v2::Header::size());
    if (behind.startsWith(head)) return content_starts(next);
    const auto known = [](const ByteVector& bytes) {
        return mark_starts(bytes) || mpeg_frames_start(bytes);
    };
    return !known(behind) && known(next);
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

/**
 * How many bytes of \a raw, a whole tag, a reading of it covers: all
 * of one that divides into frames and padding, and its footer; of a
 * damaged one, the frames up to the damage, as TagLib reads them, which takes the
 * frame in front of the damage where it fits. Nothing when that cannot be told
 * in \a raw (a damaged tag unsynchronised as a whole), or no frame is read.
 */
inline std::optional<unsigned int> read_size(const ByteVector& raw) {
    using TagLib::ID3v2::Header;
    const auto body = tag_body(raw);
    // A tag that states no size, as TagLib reads one that is not syncsafe, holds
    // nothing TagLib reads.
    if (!body || Header(raw).tagSize() == 0) return std::nullopt;
    if (plain_form(*body)) return raw.size();
    const bool decoded = body->frames.version < 4 && (defined_flags(raw) & kUnsynchronised) != 0;
    if (decoded) return std::nullopt;
    const FrameArea& area = body->frames;
    unsigned int at = 0;
    while (!area.ends(at)) {
        const auto end = frame_end(area, at);
        if (!end) {
            const auto stated = stated_ends(area, at);
            if (!stated.empty()) at = stated.front();
            break;
        }
        at = *end;
    }
    if (at == 0) return std::nullopt;
    return Header::size() + Header(raw).tagSize() - area.size() + at;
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
 * \a raw, a whole tag, as TagLib reads all of it: without the frames whose ID is not
 * valid, where it would stop. A damaged tag keeps the others as they are; TagLib reads
 * them up to the damage.
 */
inline ByteVector readable_form(const ByteVector& raw) {
    const auto body = tag_body(raw);
    if (!body) return raw;
    const auto plain = plain_form(*body);
    if (!plain) {
        const char flags = static_cast<char>(
            body->flags | (body->framesUnsynchronised ? kUnsynchronised : 0));
        const FrameArea& area = body->frames;
        ByteVector frames;
        unsigned int at = 0;
        while (const auto end = frame_end(area, at)) {
            if (is_frame_id(area, at)) frames.append(area.bytes.mid(at, *end - at));
            at = *end;
        }
        frames.append(area.bytes.mid(at));
        return write_tag(area.version, flags, frames, kReadPadding);
    }
    ByteVector frames;
    for (const ByteVector& frame : plain->frames) {
        if (is_frame_id(FrameArea(plain->version, frame), 0)) frames.append(frame);
    }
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
 *     the frame that follows, so not in a last frame, often the picture;
 *   - not behind a frame whose ID is not valid.
 * A damaged tag is TagLib's to read, up to the damage, but for the last of these.
 */
inline bool taglib_reads_all(const ByteVector& raw) {
    const auto body = tag_body(raw);
    if (!body) return true;
    if (body->misreadByTagLib) return false;
    const FrameArea& area = body->frames;
    const bool footer = (raw[5] & kFooter) != 0;
    const unsigned int unread = footer ? 20 : area.version == 2 ? 10 : 0;
    bool whole = true;
    bool allNamed = true;
    unsigned int at = 0;
    while (!area.ends(at)) {
        const auto end = frame_end(area, at);
        if (!end) return allNamed;
        allNamed = allNamed && is_frame_id(area, at);
        const TagLib::ID3v2::Frame::Header read(area.bytes.mid(at), area.version);
        whole = whole && allNamed && area.size() - at > unread &&
                at + frame_header_size(area.version) + read.frameSize() == *end;
        at = *end;
    }
    return whole;
}

}  // namespace id3v2_layout
}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_LAYOUT_H
