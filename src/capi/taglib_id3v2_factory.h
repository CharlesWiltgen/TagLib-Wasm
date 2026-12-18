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
 * only states its content's size.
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
 * The content of the frame in \a data that \a header describes, when it is
 * compressed or states its length in front; nothing when it is neither, when it
 * cannot be inflated, and when the frame is grouped, which no save writes.
 */
inline std::optional<TagLib::ByteVector> unpacked_content(
    const TagLib::ByteVector& data, const TagLib::ID3v2::Frame::Header* header) {
    constexpr unsigned int kLengthField = 4;
    // TagLib's own limit (id3v2frame.cpp).
    constexpr unsigned int kMaxContent = 64U * 1024U * 1024U;
    const bool packed = header->compression() || header->dataLengthIndicator();
    if (!packed || header->groupingIdentity() || header->frameID().size() != 4 ||
        header->frameSize() < kLengthField) {
        return std::nullopt;
    }
    const TagLib::ByteVector content = data.mid(
        header->size() + kLengthField, header->frameSize() - kLengthField);
    if (!header->compression()) return content;
    const TagLib::ByteVector inflated =
        TagLib::zlib::decompress(content, kMaxContent);
    if (inflated.isEmpty() || inflated.size() >= kMaxContent) return std::nullopt;
    return inflated;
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

    static Id3v2FrameFactory* instance() {
        static Id3v2FrameFactory factory;
        return &factory;
    }

    TagLib::ID3v2::Frame* createFrame(
        const TagLib::ByteVector& data,
        const TagLib::ID3v2::Header* tagHeader) const override {
        note_place(tagHeader);
        return FrameFactory::createFrame(
            without_discard_flag(data, tagHeader->majorVersion()), tagHeader);
    }

    /** TagLib calls this after the last frame, and also when it read none. */
    void rebuildAggregateFrames(TagLib::ID3v2::Tag* tag) const override {
        note_place(tag->header());
        FrameFactory::rebuildAggregateFrames(tag);
    }

    /** Where \a tag was read, when it was the last one read from the stream. */
    std::optional<Id3v2TagPlace> place_of(const TagLib::ID3v2::Tag* tag) const {
        if (header_ == nullptr || tag->header() != header_) return std::nullopt;
        return place_;
    }

protected:
    TagLib::ID3v2::Frame* createFrame(
        const TagLib::ByteVector& data, TagLib::ID3v2::Frame::Header* header,
        const TagLib::ID3v2::Header* tagHeader) const override {
        const auto content = unpacked_content(data, header);
        if (!content) return create_plain_frame(data, header, tagHeader);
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
    TagLib::ID3v2::Frame* create_plain_frame(
        const TagLib::ByteVector& data, TagLib::ID3v2::Frame::Header* header,
        const TagLib::ID3v2::Header* tagHeader) const {
        if (header->frameID() != "TCON") {
            TagLib::ID3v2::Frame* frame =
                FrameFactory::createFrame(data, header, tagHeader);
            read_embedded_frames(frame, data, tagHeader->majorVersion());
            return frame;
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

    /** The bytes of \a frame's embedded frames; \a fields are all of its own. */
    static TagLib::ByteVector embedded_bytes(
        const TagLib::ID3v2::ChapterFrame* frame,
        const TagLib::ByteVector& fields) {
        // The ID and its NUL, two times and two offsets.
        return fields.mid(frame->elementID().size() + 1 + 4 * 4);
    }
    static TagLib::ByteVector embedded_bytes(
        const TagLib::ID3v2::TableOfContentsFrame* frame,
        const TagLib::ByteVector& fields) {
        // The ID and its NUL, flags and entry count, the child IDs.
        unsigned int at = frame->elementID().size() + 1 + 2;
        for (const auto& child : frame->childElements()) at += child.size() + 1;
        return fields.mid(at);
    }

    template <typename Holder>
    void replace_embedded_frames(Holder* holder, const TagLib::ByteVector& fields,
                                 unsigned int version) const {
        const TagLib::ByteVector body = embedded_bytes(holder, fields);
        // Not a FrameList: a copy of this one would delete the frames too.
        const std::vector<TagLib::ID3v2::Frame*> old(
            holder->embeddedFrameList().begin(), holder->embeddedFrameList().end());
        for (auto* frame : old) holder->removeEmbeddedFrame(frame);
        // The holder's unsynchronisation is undone, and covered these too.
        TagLib::ID3v2::Header plain;
        plain.setMajorVersion(version);
        // Adds the frame \a bytes start with, and says how long it was.
        const auto add = [&](const TagLib::ByteVector& bytes) -> unsigned int {
            auto* frame = FrameFactory::createFrame(bytes, &plain);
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
     * Read the frames inside \a frame, a CHAP or CTOC made from \a data, with
     * this factory. Chapters inside chapters stay TagLib's, which limits their
     * depth; so do those in a frame that stays packed.
     */
    void read_embedded_frames(TagLib::ID3v2::Frame* frame,
                              const TagLib::ByteVector& data,
                              unsigned int version) const {
        auto* chapter = dynamic_cast<TagLib::ID3v2::ChapterFrame*>(frame);
        auto* contents = dynamic_cast<TagLib::ID3v2::TableOfContentsFrame*>(frame);
        const auto* header = frame->header();
        if ((chapter == nullptr && contents == nullptr) || embedded_ ||
            header->compression() || header->dataLengthIndicator() ||
            header->groupingIdentity()) {
            return;
        }
        const TagLib::ByteVector fields =
            data.mid(header->size(), header->frameSize());
        struct Embedded {
            bool& flag;
            explicit Embedded(bool& f) : flag(f) { flag = true; }
            ~Embedded() { flag = false; }
        } const embedded(embedded_);
        if (chapter != nullptr) {
            replace_embedded_frames(chapter, fields, version);
        } else {
            replace_embedded_frames(contents, fields, version);
        }
    }

    void note_place(const TagLib::ID3v2::Header* header) const {
        if (stream_ == nullptr) return;
        header_ = header;
        place_.size = header->tagSize();
        place_.location =
            stream_->tell() - place_.size - TagLib::ID3v2::Header::size();
    }

    TagLib::IOStream* stream_;
    mutable const TagLib::ID3v2::Header* header_ = nullptr;
    mutable Id3v2TagPlace place_;
    /** Whether the frames being read are those inside a chapter. */
    mutable bool embedded_ = false;
};

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_FACTORY_H
