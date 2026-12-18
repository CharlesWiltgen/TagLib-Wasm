/**
 * @fileoverview The frame factory every ID3v2 tag is parsed with
 * (taglib-mfmy.34).
 *
 * THE TAGLIB BEHAVIOR. FrameFactory reads any leading "(...)" in a TCON as an
 * ID3v1 genre number and drops it when it is none (id3v2framefactory.cpp
 * updateGenre): "(Live)" became no genre, "(Live) Rock" became " Rock", and so
 * did "((Live)", ID3v2.3's own escape for text that starts with "(". The
 * parsed frame no longer holds the text, so the next save deleted it.
 *
 * TagLib-Wasm reads a TCON through TagLib's own extension point, a
 * FrameFactory subclass: only what ID3v2.3 4.2.1 defines as a reference, a
 * number, "RX" or "CR", is one, and the rest is text. "((" is an escaped "("
 * in tags older than ID3v2.4, which dropped the syntax; there it is text too.
 * References read as TagLib reads them, except that "(255)" keeps its number
 * as a bare "255" does, where TagLib drops it.
 */
#ifndef TAGLIB_ID3V2_FACTORY_H
#define TAGLIB_ID3V2_FACTORY_H

#include <id3v1genres.h>
#include <id3v2framefactory.h>
#include <mpeg/id3v2/frames/textidentificationframe.h>
#include <tstring.h>
#include <tstringlist.h>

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

class Id3v2FrameFactory final : public TagLib::ID3v2::FrameFactory {
public:
    Id3v2FrameFactory() = default;
    ~Id3v2FrameFactory() = default;

    static Id3v2FrameFactory* instance() {
        static Id3v2FrameFactory factory;
        return &factory;
    }

    using TagLib::ID3v2::FrameFactory::createFrame;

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
};

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_FACTORY_H
