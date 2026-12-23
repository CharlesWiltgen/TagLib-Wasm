/**
 * @fileoverview A FLAC save without two losses of FLAC::File::save().
 *
 * THE TAGLIB BEHAVIOR. In a file without a Vorbis comment, save() fills the new one from
 * the other tags with Tag::duplicate (flacfile.cpp:245), as short text and plain
 * numbers: it copies an ID3v1 title of 30 characters, turns "3/12" into 3, and removes a
 * track of "A1" that an edit has just written, which it reads as missing. And a metadata
 * block states its size in 24 bits: save() leaves out one that is larger
 * (flacfile.cpp:331), so that a long text takes every other field with it.
 *
 * A FLAC in Ogg keeps its pictures in the comment, and save() leaves out all of them when
 * the comment is larger (oggflacfile.cpp:130).
 *
 * TagLib-Wasm writes the comment as the edits left it, and refuses the save of a block
 * that does not fit.
 */
#pragma once

#include <flacfile.h>
#include <flacpicture.h>
#include <oggflacfile.h>
#include <tstring.h>
#include <xiphcomment.h>

#include <string>

namespace taglib_wasm {

/** What of \a saved a FLAC metadata block cannot hold, in words, or "". */
inline std::string oversized_flac_block(TagLib::File* saved) {
    constexpr unsigned int kMaxBlock = 0xFFFFFF;
    if (const auto* ogg = dynamic_cast<TagLib::Ogg::FLAC::File*>(saved)) {
        return ogg->tag()->render(false).size() > kMaxBlock ? "text fields and pictures"
                                                            : "";
    }
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(saved);
    if (flac == nullptr) return "";
    TagLib::FLAC::File& file = *flac;
    if (const auto* comment = file.xiphComment(false);
        comment != nullptr && comment->render(false).size() > kMaxBlock) {
        return "text fields";
    }
    for (const auto* picture : file.pictureList()) {
        if (picture->render().size() > kMaxBlock) return "picture";
    }
    // "riff", the name of the chunk and its size stand before the data.
    constexpr unsigned int kMaxChunk = kMaxBlock - 12;
    if (file.BEXTData().size() > kMaxChunk) return "bext chunk";
    if (file.iXMLData().data(TagLib::String::UTF8).size() > kMaxChunk) {
        return "iXML chunk";
    }
    return "";
}

/** Save \a file; its Vorbis comment holds what it held before, and nothing else. */
inline bool save_flac(TagLib::FLAC::File& file) {
    if (file.hasXiphComment()) return file.save();
    // From the first save on the file has a comment, which the second one keeps.
    TagLib::Ogg::XiphComment* comment = file.xiphComment(true);
    const TagLib::Ogg::FieldListMap fields = comment->fieldListMap();
    if (!file.save()) return false;
    comment->removeAllFields();
    for (const auto& [name, values] : fields) {
        for (const auto& value : values) comment->addField(name, value, false);
    }
    return file.save();
}

}  // namespace taglib_wasm
