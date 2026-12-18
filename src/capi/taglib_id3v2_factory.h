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
 * PLAIN SIZES (taglib-mfmy.38). iTunes wrote ID3v2.3's plain sizes into
 * ID3v2.4 tags. TagLib recognizes one by the frame that follows, so in the
 * last frame, often the picture, it reads the size as syncsafe and cuts the
 * frame. frame_size() in taglib_id3v2_layout.h decides instead.
 */
#ifndef TAGLIB_ID3V2_FACTORY_H
#define TAGLIB_ID3V2_FACTORY_H

#include "taglib_id3v2_layout.h"

#include <id3v1genres.h>
#include <id3v2framefactory.h>
#include <id3v2tag.h>
#include <mpeg/id3v2/frames/textidentificationframe.h>
#include <tiostream.h>
#include <tstring.h>
#include <tstringlist.h>

#include <algorithm>
#include <optional>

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
 * without the discard flag and with the size it really has.
 */
inline TagLib::ByteVector settled_frame(const TagLib::ByteVector& data,
                                        unsigned int version) {
    if (version < 3 || data.size() < 10) return data;
    const char discard = version == 3 ? '\x80' : '\x40';
    const auto size = id3v2_layout::frame_size(data, 0, version);
    // Alone, so that TagLib cannot take its content for the next frame's ID.
    TagLib::ByteVector frame = size ? data.mid(0, *size) : data;
    if (size && version == 4) {
        const TagLib::ByteVector stated =
            TagLib::ID3v2::SynchData::fromUInt(*size - 10);
        if (data.mid(4, 4) != stated) {
            std::copy(stated.begin(), stated.end(), frame.begin() + 4);
        }
    }
    // Read through \a data: a ByteVector that is not const copies on access.
    if ((data[8] & discard) != 0) frame[8] &= static_cast<char>(~discard);
    return frame;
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
            settled_frame(data, tagHeader->majorVersion()), tagHeader);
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

private:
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
};

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_FACTORY_H
