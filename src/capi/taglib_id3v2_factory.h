/**
 * @fileoverview The frame factory every ID3v2 tag is parsed with: TagLib's own
 * extension point, used where its reading of a frame loses data on a save.
 *
 * GENRES (taglib-mfmy.34). FrameFactory reads any leading "(...)" in a TCON as an
 * ID3v1 genre number and drops it when it is none (id3v2framefactory.cpp
 * updateGenre): "(Live)" became no genre, "(Live) Rock" became " Rock", and so
 * did "((Live)", ID3v2.3's own escape for text that starts with "(". The
 * parsed frame no longer holds the text, so the next save deleted it.
 *
 * Here only what ID3v2.3 4.2.1 defines as a reference, a number, "RX" or "CR",
 * is one, and the rest is text. "((" is an escaped "(" in tags older than
 * ID3v2.4, which dropped the syntax; there it is text too. References read as
 * TagLib reads them, except that "(255)" keeps its number as a bare "255"
 * does, where TagLib drops it.
 *
 * THE DISCARD FLAG (taglib-mfmy.38). A frame can ask programs that do not know
 * it to drop it when they alter the tag. TagLib reads the flag, and uses the
 * same one for frames it cannot write, so a save drops the frame whatever it
 * is. It is cleared here: after a parse the flag means "cannot be written".
 *
 * COMPRESSED FRAMES (taglib-mfmy.38). TagLib reads the size of the content,
 * a plain number in ID3v2.3, as syncsafe and cuts the content there, and
 * empties a frame that inflates to more than 64 times the bytes left in the
 * tag. The frame is inflated here, by TagLib's own zlib wrapper, and parsed
 * plain, with the size it turns out to have. The same goes for a frame that
 * only states its content's size. One that cannot be inflated keeps its
 * compression flag, and a save refuses to write it (opaque_id3v2_frame).
 *
 * A FRAME'S OWN BYTES (taglib-mfmy.88). TagLib makes a frame from the rest of
 * the tag, and an unreadable one keeps what its length field states: where a
 * group or encryption byte stands in front of that field, the rest of the tag.
 * Read once more, the frame held other bytes, so a save took it for edited and
 * refused to write it. Each frame of a tag gets only its own bytes here.
 *
 * GROUPED FRAMES (taglib-mfmy.86). TagLib reads the group byte in front of a
 * grouped frame's content as part of it: a text's encoding, so a title read as
 * garbage and was copied into ID3v1. Such a frame is read as of unknown content
 * here, as TagLib reads an encrypted one; a save keeps its bytes.
 *
 * FRAMES IN A CHAPTER (taglib-mfmy.35). TagLib parses the frames inside a CHAP
 * or CTOC with its default factory, so all of the above is lost there, and it
 * stops at a frame it has no class for: that one and all behind it, the
 * chapter's picture or link, are gone after a save. They are read again here.
 */
#ifndef TAGLIB_ID3V2_FACTORY_H
#define TAGLIB_ID3V2_FACTORY_H

#include "taglib_id3v2_layout.h"

#include <id3v1genres.h>
#include <id3v2framefactory.h>
#include <id3v2tag.h>
#include <mpeg/id3v2/frames/chapterframe.h>
#include <mpeg/id3v2/frames/tableofcontentsframe.h>
#include <mpeg/id3v2/frames/textidentificationframe.h>
#include <tiostream.h>
#include <tstring.h>
#include <tstringlist.h>
#include <toolkit/tzlib.h>

#include <algorithm>
#include <memory>
#include <optional>
#include <vector>

namespace taglib_wasm {

/**
 * The genres a TCON's raw \a fields state; see the file comment. \a escapes
 * says whether the tag is of a version that writes "((" for "(".
 */
inline TagLib::StringList read_genre_fields(const TagLib::StringList& fields,
                                            bool escapes) {
    using TagLib::String;
    TagLib::StringList genres;
    for (String text : fields) {
        while (text.startsWith("(")) {
            if (text.startsWith("((")) {
                if (escapes) text = text.substr(1);
                break;
            }
            const int close = text.find(")");
            if (close < 0) break;
            const String code = text.substr(1, close - 1);
            bool numeric = false;
            const int number = code.toInt(&numeric);
            const bool genre = numeric && number >= 0 && number <= 255;
            if (!genre && code != "RX" && code != "CR") break;
            text = text.substr(close + 1);
            // "(17)Rock" states one genre twice.
            const bool repeated =
                genre && !text.isEmpty() && TagLib::ID3v1::genre(number) == text;
            if (!repeated) genres.append(code);
        }
        if (!text.isEmpty()) genres.append(text);
    }
    return genres;
}

/** \a genre as an ID3v2.3 TCON states it as text: a leading "(" is escaped. */
inline TagLib::String escape_genre_text(const TagLib::String& genre) {
    const bool text = genre.startsWith("(") &&
                      read_genre_fields(TagLib::StringList(genre), false) ==
                          TagLib::StringList(genre);
    return text ? TagLib::String("(") + genre : genre;
}

/**
 * The frame at the start of \a data, the rest of an ID3v2.\a version tag,
 * without the flag that asks to discard it.
 */
inline TagLib::ByteVector without_discard_flag(const TagLib::ByteVector& data,
                                               unsigned int version) {
    if (version < 3 || data.size() < 10) return data;
    const char discard = version == 3 ? '\x80' : '\x40';
    if ((data[8] & discard) == 0) return data;
    // Alone: changing a ByteVector copies it, and the rest can be long. Its
    // size as TagLib reads it, which takes what follows to tell.
    const unsigned int size =
        TagLib::ID3v2::Frame::Header(data, version).frameSize();
    if (size > data.size() - 10) return data;
    const TagLib::ByteVector stated =
        version == 4 ? TagLib::ID3v2::SynchData::fromUInt(size)
                     : TagLib::ByteVector::fromUInt(size);
    return data.mid(0, 4) + stated + static_cast<char>(data[8] & ~discard) +
           data.mid(9, 1 + size);
}

/**
 * The most that the frames of one tag may inflate to: what TagLib allows each
 * of them (id3v2frame.cpp). A small file could take gigabytes otherwise.
 */
inline constexpr unsigned int kMaxInflated = 64U * 1024U * 1024U;

/**
 * The content of the frame in \a data that \a header describes, when it is
 * compressed or states its length in front; nothing when it is neither, when it
 * cannot be inflated within \a budget, and when the frame is grouped, which no
 * save writes. What a frame inflates to is taken off the budget. One that is
 * too large for it takes all: trying each of many would be as slow.
 */
inline std::optional<TagLib::ByteVector> unpacked_content(
    const TagLib::ByteVector& data, const TagLib::ID3v2::Frame::Header* header,
    unsigned int& budget) {
    constexpr unsigned int kLengthField = 4;
    const bool packed = header->compression() || header->dataLengthIndicator();
    if (!packed || header->groupingIdentity() || header->frameID().size() != 4 ||
        header->frameSize() < kLengthField) {
        return std::nullopt;
    }
    const TagLib::ByteVector content = data.mid(
        header->size() + kLengthField, header->frameSize() - kLengthField);
    if (!header->compression()) return content;
    if (budget == 0) return std::nullopt;
    const TagLib::ByteVector inflated = TagLib::zlib::decompress(content, budget);
    if (inflated.isEmpty()) return std::nullopt;
    const bool fits = inflated.size() < budget;
    budget = fits ? budget - inflated.size() : 0;
    return fits ? std::optional(inflated) : std::nullopt;
}

/**
 * Where the frames inside the CHAP or CTOC with these \a fields start: behind
 * the ID and its NUL and, in a CHAP, two times and two offsets, in a CTOC,
 * flags, the number of entries and their IDs.
 */
inline unsigned int embedded_start(const TagLib::ByteVector& fields,
                                   bool chapter) {
    const auto behind_id = [&](unsigned int at) {
        const int nul = fields.find('\0', at);
        return nul < 0 ? fields.size() : static_cast<unsigned int>(nul) + 1;
    };
    unsigned int at = behind_id(0);
    if (chapter) return at + 4 * 4;
    if (at + 2 > fields.size()) return fields.size();
    const auto entries =
        static_cast<unsigned char>(fields[static_cast<int>(at) + 1]);
    at += 2;
    for (unsigned int i = 0; i < entries && at < fields.size(); ++i) {
        at = behind_id(at);
    }
    return at;
}

/** Where in a file TagLib read a tag, and the size its own header states. */
struct Id3v2TagPlace {
    TagLib::offset_t location = 0;
    unsigned int size = 0;
};

class Id3v2FrameFactory final : public TagLib::ID3v2::FrameFactory {
public:
    /**
     * With the \a stream of the file it is made for, the factory also notes
     * where that file's tag is. TagLib knows, for every container, and does not
     * say; it parses a tag right after reading it, so the stream stands at its
     * end (id3v2tag.cpp, Tag::read).
     */
    explicit Id3v2FrameFactory(TagLib::IOStream* stream = nullptr)
        : stream_(stream) {}
    ~Id3v2FrameFactory() = default;

    TagLib::ID3v2::Frame* createFrame(
        const TagLib::ByteVector& data,
        const TagLib::ID3v2::Header* tagHeader) const override {
        note_place(tagHeader);
        return read_frame(data, tagHeader);
    }

    /** TagLib calls this after the last frame, and also when it read none. */
    void rebuildAggregateFrames(TagLib::ID3v2::Tag* tag) const override {
        note_place(tag->header());
        FrameFactory::rebuildAggregateFrames(tag);
        if (tag->header()->majorVersion() >= 4) return;
        // What the date took in is not written beside it. The rest stays.
        const auto& dates = tag->frameList("TDRC");
        const size_t length = dates.isEmpty() ? 0 : dates.front()->toString().size();
        for (auto* day : tag->frameList("TDAT")) {
            day->header()->setTagAlterPreservation(length >= 10);
        }
        for (auto* time : tag->frameList("TIME")) {
            time->header()->setTagAlterPreservation(length >= 16);
        }
    }

    /** Where \a tag was read, when it was the last one read from the stream. */
    std::optional<Id3v2TagPlace> place_of(const TagLib::ID3v2::Tag* tag) const {
        if (header_ == nullptr || tag->header() != header_) return std::nullopt;
        return place_;
    }

protected:
    /**
     * Whether to keep a frame of an older tag. TagLib deletes the ID3v2.3 frames that
     * ID3v2.4 does not define. They are kept as they are, unread (owner decision,
     * 2026-12-19); rebuildAggregateFrames() joins TDAT and TIME to TDRC. ID3v2.2 has
     * them under shorter names. One without a newer name refuses the save
     * (opaque_id3v2_frame).
     */
    bool updateFrame(TagLib::ID3v2::Frame::Header* header) const override {
        static constexpr const char* kNewer[][2] = {
            {"RVA", "RVAD"}, {"EQU", "EQUA"}, {"TSI", "TSIZ"},
            {"LNK", "LINK"}, {"TDA", "TDAT"}, {"TIM", "TIME"}};
        const bool known = FrameFactory::updateFrame(header);
        for (const auto& [older, newer] : kNewer) {
            if (header->version() == 2 && header->frameID() == older) {
                header->setFrameID(newer);
            }
        }
        return known || header->frameID().size() == 4;
    }

    TagLib::ID3v2::Frame* createFrame(
        const TagLib::ByteVector& data, TagLib::ID3v2::Frame::Header* header,
        const TagLib::ID3v2::Header* tagHeader) const override {
        const bool compressed = header->compression();
        const auto content = unpacked_content(data, header, budget_);
        if (!content) {
            return compressed ? create_opaque_frame(data, header, tagHeader)
                              : create_plain_frame(data, header, tagHeader);
        }
        // TagLib moves on by the size the frame had in the tag.
        const unsigned int size = header->frameSize();
        const unsigned int version = header->version();
        const TagLib::ByteVector plain =
            header->frameID() +
            (version == 4
                 ? TagLib::ID3v2::SynchData::fromUInt(content->size())
                 : TagLib::ByteVector::fromUInt(content->size())) +
            TagLib::ByteVector(2, '\0') + *content;
        header->setData(plain, version);
        TagLib::ID3v2::Frame* frame = create_plain_frame(plain, header, tagHeader);
        frame->header()->setFrameSize(size);
        return frame;
    }

private:
    /** As FrameFactory::createFrame, with the frame's own bytes only. */
    TagLib::ID3v2::Frame* read_frame(const TagLib::ByteVector& data,
                                     const TagLib::ID3v2::Header* tagHeader) const {
        TagLib::ByteVector bytes =
            without_discard_flag(data, tagHeader->majorVersion());
        auto [header, readable] = prepareFrameHeader(bytes, tagHeader);
        if (header == nullptr) return frame_without_content(bytes, tagHeader);
        bytes = bytes.mid(0, header->size() + header->frameSize());
        return readable ? createFrame(bytes, header, tagHeader)
                        : create_opaque_frame(bytes, header, tagHeader);
    }

    /**
     * TagLib makes no frame, and so reads none behind it, of one that states the
     * length of its content in fewer bytes than that takes. Such a frame is taken
     * for one of unknown content: the frames behind it are read, and a save keeps
     * its bytes or refuses to write it anew. Nothing for any other frame.
     */
    TagLib::ID3v2::Frame* frame_without_content(const TagLib::ByteVector& data,
                                                const TagLib::ID3v2::Header* tagHeader) const {
        constexpr unsigned int kLengthField = 4;
        const unsigned int version = tagHeader->majorVersion();
        if (version < 4 || data.size() < 10) return nullptr;
        auto header = std::make_unique<TagLib::ID3v2::Frame::Header>(data, version);
        const TagLib::ByteVector id = header->frameID();
        const bool named = std::all_of(id.begin(), id.end(), [](char c) {
            return (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
        });
        const unsigned int size = header->frameSize();
        if (!named || !header->dataLengthIndicator() || size >= kLengthField ||
            size > data.size() - header->size()) {
            return nullptr;
        }
        // The flag says that the content is not known, as for a chapter too deep.
        TagLib::ByteVector flagged = data.mid(0, header->size() + size);
        flagged[9] = static_cast<char>(flagged[9] | '\x08');
        header->setData(flagged, version);
        header->setFrameSize(size);
        return create_opaque_frame(flagged, header.release(), tagHeader);
    }

    /** Whether ID3v2.4 defines \a id, as far as TagLib's conversion knows. */
    bool is_current(const TagLib::ByteVector& id) const {
        TagLib::ID3v2::Frame::Header probe(id + TagLib::ByteVector(6, '\0'), 3U);
        return FrameFactory::updateFrame(&probe);
    }

    /**
     * A frame of unknown content, whatever its ID, with \a header's flags. It holds
     * all bytes behind its header: TagLib would inflate them, or take off a length
     * by the flags, and leave nothing to tell two such frames apart by.
     */
    TagLib::ID3v2::Frame* create_opaque_frame(
        const TagLib::ByteVector& data, TagLib::ID3v2::Frame::Header* header,
        const TagLib::ID3v2::Header* tagHeader) const {
        const TagLib::ByteVector id = header->frameID();
        const unsigned int version = header->version();
        const unsigned int size = header->frameSize();
        const bool dropped = header->tagAlterPreservation();
        const TagLib::ByteVector content = data.mid(header->size(), size);
        // TagLib has no class for this ID.
        const TagLib::ByteVector plain =
            TagLib::ByteVector("ZZZZ") +
            TagLib::ID3v2::SynchData::fromUInt(content.size()) +
            TagLib::ByteVector(2, '\0') + content;
        header->setData(plain, 4U);
        header->setFrameSize(content.size());
        TagLib::ID3v2::Frame* frame = FrameFactory::createFrame(
            plain, header, tagHeader);
        header->setData(data, version);
        header->setFrameID(id);
        header->setFrameSize(size);
        header->setTagAlterPreservation(dropped);
        return frame;
    }

    TagLib::ID3v2::Frame* create_plain_frame(
        const TagLib::ByteVector& data, TagLib::ID3v2::Frame::Header* header,
        const TagLib::ID3v2::Header* tagHeader) const {
        // TagLib reads a grouped frame's group byte as its content.
        if (!is_current(header->frameID()) || header->groupingIdentity()) {
            return create_opaque_frame(data, header, tagHeader);
        }
        const bool packed = header->compression() || header->dataLengthIndicator();
        if (!packed && (header->frameID() == "CHAP" || header->frameID() == "CTOC")) {
            return create_chapter_frame(data, header, tagHeader);
        }
        if (header->frameID() != "TCON") {
            return FrameFactory::createFrame(data, header, tagHeader);
        }
        // Parsed under another text frame's ID, TagLib leaves the fields raw.
        header->setFrameID("TIT1");
        TagLib::ID3v2::Frame* frame =
            FrameFactory::createFrame(data, header, tagHeader);
        header->setFrameID("TCON");
        if (auto* text =
                dynamic_cast<TagLib::ID3v2::TextIdentificationFrame*>(frame)) {
            text->setText(read_genre_fields(text->fieldList(),
                                            tagHeader->majorVersion() < 4));
        }
        return frame;
    }

    /** Read the frames in \a body, of an ID3v2.\a version tag, into \a holder. */
    template <typename Holder>
    void add_embedded_frames(Holder* holder, const TagLib::ByteVector& body,
                             unsigned int version) const {
        // The holder's unsynchronisation is undone, and covered these too.
        TagLib::ID3v2::Header plain;
        plain.setMajorVersion(version);
        // Adds the frame \a bytes start with, and says how long it was.
        const auto add = [&](const TagLib::ByteVector& bytes) -> unsigned int {
            auto* frame = read_frame(bytes, &plain);
            if (frame == nullptr) return 0;
            const unsigned int size =
                id3v2_layout::frame_header_size(version) + frame->size();
            if (frame->size() > 0) {
                holder->addEmbeddedFrame(frame);
            } else {
                delete frame;
            }
            return size;
        };
        id3v2_layout::TagBody whole;
        whole.frames = id3v2_layout::FrameArea(version, body);
        if (const auto settled = id3v2_layout::plain_form(whole)) {
            for (const auto& frame : settled->frames) add(frame);
            return;
        }
        for (unsigned int at = 0; at < body.size() && body[at] != 0;) {
            const unsigned int size = add(body.mid(at));
            if (size == 0) return;
            at += size;
        }
    }

    /**
     * The CHAP or CTOC in \a data: TagLib reads its own fields, and this factory
     * the frames inside. One too far inside others stays unread, and a save
     * refuses to write it.
     */
    TagLib::ID3v2::Frame* create_chapter_frame(
        const TagLib::ByteVector& data, TagLib::ID3v2::Frame::Header* header,
        const TagLib::ID3v2::Header* tagHeader) const {
        if (depth_ >= kMaxDepth) {
            // The flag says that the content is not known.
            TagLib::ByteVector flagged = data;
            const unsigned int size = header->frameSize();
            flagged[9] = header->version() == 4 ? '\x08' : '\x80';
            header->setData(flagged, header->version());
            header->setFrameSize(size);
            return create_opaque_frame(flagged, header, tagHeader);
        }
        const bool isChapter = header->frameID() == "CHAP";
        const TagLib::ByteVector fields =
            data.mid(header->size(), header->frameSize());
        const unsigned int start = embedded_start(fields, isChapter);
        const unsigned int version = tagHeader->majorVersion();
        // Not into the next frame, when this one is cut short.
        TagLib::ByteVector own =
            data.mid(0, header->size() + std::min(start, fields.size()));
        // TagLib wants 18 bytes, and an empty ID leaves 17. Too few of these
        // to be taken for a frame.
        if (start <= fields.size()) own.append(TagLib::ByteVector(3, '\0'));
        // TagLib reads as much as the header states, and moves on by it later.
        const unsigned int size = header->frameSize();
        header->setFrameSize(own.size() - header->size());
        TagLib::ID3v2::Frame* frame =
            FrameFactory::createFrame(own, header, tagHeader);
        frame->header()->setFrameSize(size);
        struct Deeper {
            unsigned int& depth;
            explicit Deeper(unsigned int& d) : depth(d) { ++depth; }
            ~Deeper() { --depth; }
        } const deeper(depth_);
        if (auto* chapter = dynamic_cast<TagLib::ID3v2::ChapterFrame*>(frame)) {
            add_embedded_frames(chapter, fields.mid(start), version);
        } else if (auto* contents =
                       dynamic_cast<TagLib::ID3v2::TableOfContentsFrame*>(frame)) {
            add_embedded_frames(contents, fields.mid(start), version);
        }
        return frame;
    }

    void note_place(const TagLib::ID3v2::Header* header) const {
        // Another tag. The limit on inflating is for the frames of one.
        if (header != header_) budget_ = kMaxInflated;
        header_ = header;
        if (stream_ == nullptr) return;
        place_.size = header->tagSize();
        place_.location =
            stream_->tell() - place_.size - TagLib::ID3v2::Header::size();
    }

    TagLib::IOStream* stream_;
    mutable const TagLib::ID3v2::Header* header_ = nullptr;
    mutable Id3v2TagPlace place_;
    /** How many chapters the frames being read are inside of. */
    static constexpr unsigned int kMaxDepth = 4;
    mutable unsigned int depth_ = 0;
    /** What the compressed frames of the tag being read may still inflate to. */
    mutable unsigned int budget_ = kMaxInflated;
};

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_FACTORY_H
