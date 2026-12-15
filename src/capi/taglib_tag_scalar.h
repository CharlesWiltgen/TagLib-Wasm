/**
 * @fileoverview Deterministic scalar tag accessors shared by both bindings.
 *
 * TagLib's Ogg::XiphComment::comment() getter records which field it read
 * (DESCRIPTION or COMMENT) in native state, and its setComment() then writes
 * that remembered field. That makes a read change a later write — a partial
 * save's replay has no read in between, so the same edit sequence lands in
 * different fields. Read and write the Xiph comment through the field map with
 * the same selection rule instead, while preserving TagLib's native TagUnion
 * fallback (FLAC ID3v2/ID3v1) and native write propagation to every tag.
 */
#ifndef TAGLIB_TAG_SCALAR_H
#define TAGLIB_TAG_SCALAR_H

#include <flac/flacfile.h>
#include <mpeg/id3v1/id3v1tag.h>
#include <mpeg/id3v2/id3v2tag.h>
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

/** The Xiph comment fields, preferring DESCRIPTION then COMMENT, without side effects. */
inline TagLib::String read_xiph_comment_fields(
    const TagLib::Ogg::XiphComment* xiph) {
    const TagLib::StringList description =
        xiph->fieldListMap().value("DESCRIPTION");
    if (!description.isEmpty()) return description.toString(" / ");
    const TagLib::StringList comment = xiph->fieldListMap().value("COMMENT");
    if (!comment.isEmpty()) return comment.toString(" / ");
    return {};
}

/** Select DESCRIPTION when present, else COMMENT, then replace or remove it. */
inline void write_xiph_comment_fields(TagLib::Ogg::XiphComment* xiph,
                                      const TagLib::String& value) {
    const bool hasDescription =
        !xiph->fieldListMap().value("DESCRIPTION").isEmpty();
    xiph->addField(hasDescription ? "DESCRIPTION" : "COMMENT", value);
}

/**
 * Read a file's scalar comment: the Xiph fields without mutating the tag's
 * comment-field state, falling back to TagLib's native TagUnion order (FLAC
 * ID3v2, then ID3v1) when the Xiph comment carries no comment field.
 */
inline TagLib::String read_file_comment(TagLib::File* file) {
    if (file == nullptr) return {};
    if (const auto* xiph = xiph_comment_of(file)) {
        const TagLib::String fromXiph = read_xiph_comment_fields(xiph);
        if (!fromXiph.isEmpty()) return fromXiph;
    }
    TagLib::Tag* tag = file->tag();
    return tag != nullptr ? tag->comment() : TagLib::String();
}

/**
 * Write a file's scalar comment with a target chosen from the current Xiph
 * fields, independent of any earlier read: DESCRIPTION when present, else
 * COMMENT. FLAC's TagUnion propagates setComment() to every tag it carries, so
 * the ID3v2 and ID3v1 tags receive the value too (and an empty value clears
 * their comments as well).
 */
inline void write_file_comment(TagLib::File* file, const TagLib::String& value) {
    if (file == nullptr) return;
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        if (auto* xiph = flac->xiphComment(false)) {
            write_xiph_comment_fields(xiph, value);
        }
        if (auto* id3v2 = flac->ID3v2Tag()) id3v2->setComment(value);
        if (auto* id3v1 = flac->ID3v1Tag()) id3v1->setComment(value);
        return;
    }
    if (auto* xiph = dynamic_cast<TagLib::Ogg::XiphComment*>(file->tag())) {
        write_xiph_comment_fields(xiph, value);
        return;
    }
    TagLib::Tag* tag = file->tag();
    if (tag != nullptr) tag->setComment(value);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_TAG_SCALAR_H
