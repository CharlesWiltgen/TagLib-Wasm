/**
 * @fileoverview Deterministic scalar tag accessors shared by both bindings.
 *
 * TagLib's Ogg::XiphComment::comment() getter records which field it read
 * (DESCRIPTION or COMMENT) in native state, and its setComment() then writes
 * that remembered field. That makes a read change a later write — a partial
 * save's replay has no read in between, so the same edit sequence lands in
 * different fields. Read and write the comment through the field map with the
 * same selection rule instead.
 */
#ifndef TAGLIB_TAG_SCALAR_H
#define TAGLIB_TAG_SCALAR_H

#include <flac/flacfile.h>
#include <ogg/xiphcomment.h>
#include <tag.h>
#include <tfile.h>
#include <tstring.h>
#include <tstringlist.h>

namespace taglib_wasm {

/**
 * The concrete Xiph comment backing a file. FLAC wraps its tags in a
 * TagUnion, so file->tag() alone is not the XiphComment there.
 */
inline TagLib::Ogg::XiphComment* xiph_comment_of(TagLib::File* file) {
    if (file == nullptr) return nullptr;
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        return flac->xiphComment(false);
    }
    return dynamic_cast<TagLib::Ogg::XiphComment*>(file->tag());
}

/** Read a file's scalar comment without mutating the tag's comment-field state. */
inline TagLib::String read_file_comment(TagLib::File* file) {
    if (file == nullptr) return {};
    if (const auto* xiph = xiph_comment_of(file)) {
        const TagLib::StringList description =
            xiph->fieldListMap().value("DESCRIPTION");
        if (!description.isEmpty()) return description.toString(" / ");
        const TagLib::StringList comment =
            xiph->fieldListMap().value("COMMENT");
        if (!comment.isEmpty()) return comment.toString(" / ");
        return {};
    }
    TagLib::Tag* tag = file->tag();
    return tag != nullptr ? tag->comment() : TagLib::String();
}

/**
 * Write a file's scalar comment with a target chosen from the current fields,
 * independent of any earlier read: DESCRIPTION when present, else COMMENT.
 */
inline void write_file_comment(TagLib::File* file, const TagLib::String& value) {
    if (file == nullptr) return;
    if (auto* xiph = xiph_comment_of(file)) {
        const bool hasDescription =
            !xiph->fieldListMap().value("DESCRIPTION").isEmpty();
        xiph->addField(hasDescription ? "DESCRIPTION" : "COMMENT", value);
        return;
    }
    TagLib::Tag* tag = file->tag();
    if (tag != nullptr) tag->setComment(value);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_TAG_SCALAR_H
