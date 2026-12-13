/**
 * @fileoverview UTF-8 text-frame encoding after a typed write.
 *
 * TagLib's typed setters (Tag::setTitle/setGenre/...) either update an
 * existing ID3v2 text frame in place — keeping the encoding it was parsed with
 * — or create one with the frame factory's default, Latin1. The PropertyMap
 * write path instead creates UTF-8 frames (id3v2framefactory.cpp
 * createFrameForProperty), so the encoding byte of a text frame depended on
 * which write route produced it: a fixture parsed with TCON encoding 0 stayed
 * 0 through a typed genre write, while the same write through the map path
 * rendered 3.
 *
 * The contract is UTF-8 for a text frame this library writes, whichever route
 * carried the value. Callers run this immediately after the typed setter;
 * frames the setter removed or never created are simply not found.
 *
 * Shared by the WASI live handle and the Emscripten tag wrapper so the two
 * backends cannot drift.
 */
#ifndef TAGLIB_ID3V2_ENCODING_H
#define TAGLIB_ID3V2_ENCODING_H

#include <id3v2tag.h>
#include <mpegfile.h>
#include <tfile.h>
#include <textidentificationframe.h>

namespace taglib_wasm {

/** Set UTF-8 text encoding on every ID3v2 text frame with `frameId`. */
inline void force_text_frame_utf8(TagLib::File* file, const char* frameId) {
    if (file == nullptr || frameId == nullptr) return;

    TagLib::ID3v2::Tag* tag = nullptr;
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file))
        tag = mpeg->ID3v2Tag(false);
    if (tag == nullptr) tag = dynamic_cast<TagLib::ID3v2::Tag*>(file->tag());
    if (tag == nullptr) return;

    for (TagLib::ID3v2::Frame* frame : tag->frameList(frameId)) {
        if (auto* text =
                dynamic_cast<TagLib::ID3v2::TextIdentificationFrame*>(frame))
            text->setTextEncoding(TagLib::String::UTF8);
    }
}

} // namespace taglib_wasm

#endif // TAGLIB_ID3V2_ENCODING_H
