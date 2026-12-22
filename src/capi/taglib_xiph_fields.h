/**
 * @fileoverview Vorbis comment fields that TagLib does not read stay in the file, shared
 * by both backends (taglib-mfmy.57).
 *
 * THE TAGLIB BEHAVIOR. XiphComment::parse() discards a field without "=", one whose name
 * is not 0x20 to 0x7D, and a picture it cannot decode; reads a value that is not UTF-8 as
 * ""; ends a value at a NUL; and reads nothing when the number of fields is too high for
 * the data (xiphcomment.cpp:369-460). A save writes the parsed fields, so an edit of the
 * title deletes the rest. A name with "~" is valid in a FLAC (RFC 9639, section 8.6); the
 * others are not, but files hold them.
 *
 * TagLib-Wasm reads the text fields from the stored comment when a file is opened, and
 * puts them into the live object, whose render() writes every field it has. TagLib offers
 * no way to add some of them, since addField() checks the name, so the field map is
 * changed in place. Pictures stay TagLib's to read.
 *   - A name or a value that is not UTF-8 is read as Latin-1.
 *   - A NUL ends a name, as in TagLib, and separates values, as in ID3v2.
 *   - Text without "=" is a field without a name, "=text". No read shows it.
 *   - A picture that cannot be decoded is kept as text. No read shows it, and it goes
 *     when pictures are removed or replaced.
 */
#pragma once

#include <flacfile.h>
#include <flacpicture.h>
#include <oggflacfile.h>
#include <opusfile.h>
#include <speexfile.h>
#include <vorbisfile.h>
#include <xiphcomment.h>

#include <algorithm>
#include <string>
#include <vector>

namespace taglib_wasm {

/** Whether a Vorbis comment holds \a key as a picture. */
inline bool is_xiph_picture_key(const TagLib::String& key) {
    return key == "METADATA_BLOCK_PICTURE" || key == "COVERART";
}

namespace xiph_fields_detail {

using TagLib::ByteVector;
using TagLib::String;
using TagLib::StringList;

inline constexpr int kCommentBlock = 4;
/** The most fields, blocks or packets looked at, as in TagLib. */
inline constexpr unsigned int kMaxEntries = 50000;

/** The first comment block of a FLAC \a file whose stream starts behind \a tagsEnd. */
inline ByteVector flac_comment(TagLib::File* file, TagLib::offset_t tagsEnd) {
    TagLib::offset_t at = file->find("fLaC", tagsEnd);
    if (at < 0) return {};
    at += 4;
    for (unsigned int block = 0; block < kMaxEntries; ++block) {
        file->seek(at);
        const ByteVector header = file->readBlock(4);
        if (header.size() < 4) return {};
        const unsigned int length = header.toUInt(1U, 3U);
        if ((header[0] & 0x7f) == kCommentBlock) return file->readBlock(length);
        if ((header[0] & 0x80) != 0) return {};
        at += 4 + length;
    }
    return {};
}

/** The last comment packet of a FLAC stream in Ogg, the one that TagLib reads. */
inline ByteVector ogg_flac_comment(TagLib::Ogg::FLAC::File* file) {
    ByteVector comment;
    for (unsigned int i = 1; i < kMaxEntries; ++i) {
        const ByteVector packet = file->packet(i);
        if (packet.size() < 4) break;
        if ((packet[0] & 0x7f) == kCommentBlock) comment = packet.mid(4);
        if ((packet[0] & 0x80) != 0) break;
    }
    return comment;
}

/** What TagLib read of a comment, and the comment as it is stored. */
struct StoredComment {
    TagLib::Ogg::XiphComment* read = nullptr;
    ByteVector data;
};

inline StoredComment stored_comment(TagLib::File* file, TagLib::offset_t tagsEnd) {
    using namespace TagLib;
    if (auto* f = dynamic_cast<FLAC::File*>(file)) {
        if (!f->hasXiphComment()) return {};
        return {f->xiphComment(), flac_comment(f, tagsEnd)};
    }
    if (auto* f = dynamic_cast<Ogg::FLAC::File*>(file)) {
        return {f->tag(), ogg_flac_comment(f)};
    }
    // "\x03vorbis" and "OpusTags" stand before the comment.
    if (auto* f = dynamic_cast<Ogg::Vorbis::File*>(file)) {
        return {f->tag(), f->packet(1).mid(7)};
    }
    if (auto* f = dynamic_cast<Ogg::Opus::File*>(file)) {
        return {f->tag(), f->packet(1).mid(8)};
    }
    if (auto* f = dynamic_cast<Ogg::Speex::File*>(file)) {
        return {f->tag(), f->packet(1)};
    }
    return {};
}

/** \a bytes as text: UTF-8, else Latin-1. A NUL stays in it. */
inline String text_of(const ByteVector& bytes) {
    const std::string raw(bytes.data(), bytes.size());
    const String text(raw, String::UTF8);
    return text.isEmpty() ? String(raw, String::Latin1) : text;
}

/** One "NAME=value" entry as it is stored; without a name when it has no "=". */
struct StoredField {
    String key;
    ByteVector value;
};

/** Whether TagLib reads \a value as a picture under \a key. */
inline bool is_picture(const String& key, const ByteVector& value) {
    const ByteVector data = ByteVector::fromBase64(value);
    return !data.isEmpty() && (key == "COVERART" || TagLib::FLAC::Picture().parse(data));
}

/** Add to \a fields the values of a text \a entry, between NULs; an empty one is none. */
inline void add_text(TagLib::Ogg::FieldListMap& fields, const StoredField& entry) {
    const ByteVector& value = entry.value;
    unsigned int at = 0;
    for (unsigned int count = 1; at < value.size(); ++count) {
        const int nul = count < kMaxEntries ? value.find('\0', at) : -1;
        const unsigned int end = nul < 0 ? value.size() : static_cast<unsigned int>(nul);
        if (end > at) fields[entry.key].append(text_of(value.mid(at, end - at)));
        else --count;
        at = end + 1;
    }
}

/** The entries of a comment's \a data, as far as they are whole. */
inline std::vector<StoredField> stored_fields(const ByteVector& data) {
    std::vector<StoredField> entries;
    if (data.size() < 8) return entries;
    unsigned int at = data.toUInt(0U, false);
    if (at > data.size() - 8) return entries;
    at += 4;
    const unsigned int count = std::min(data.toUInt(at, false), kMaxEntries);
    at += 4;
    while (entries.size() < count && data.size() - at >= 4) {
        const unsigned int length = data.toUInt(at, false);
        at += 4;
        if (length > data.size() - at) break;
        const ByteVector entry = data.mid(at, length);
        at += length;
        const int separator = entry.find('=');
        ByteVector name = entry.mid(0, std::max(separator, 0));
        if (const int nul = name.find('\0'); nul >= 0) name = name.mid(0, nul);
        // "=text" is how text without a name was written before.
        const bool isNamed = !name.isEmpty() || separator == 0;
        if (isNamed) entries.push_back({text_of(name).upper(), entry.mid(separator + 1)});
        else entries.push_back({String(), entry});
    }
    return entries;
}

}  // namespace xiph_fields_detail

/** The Vorbis comment of \a file, if it has one. */
inline TagLib::Ogg::XiphComment* xiph_of(TagLib::File* file) {
    auto* flac = dynamic_cast<TagLib::FLAC::File*>(file);
    return flac != nullptr ? flac->xiphComment(false)
                           : dynamic_cast<TagLib::Ogg::XiphComment*>(file->tag());
}

/**
 * Whether a Vorbis comment holds \a values under \a key, in upper case, so that TagLib
 * reads them again. A picture given as text has to be one that can be decoded.
 */
inline bool xiph_holds(const TagLib::String& key, const TagLib::StringList& values) {
    if (!TagLib::Ogg::XiphComment::checkKey(key)) return false;
    return !is_xiph_picture_key(key) ||
           std::all_of(values.begin(), values.end(), [&](const auto& value) {
               return xiph_fields_detail::is_picture(key,
                                                     value.data(TagLib::String::UTF8));
           });
}

/** Whether \a file has pictures as text, which could not be decoded. */
inline bool holds_unread_pictures(TagLib::File* file) {
    const auto* xiph = xiph_of(file);
    return xiph != nullptr && (xiph->contains("METADATA_BLOCK_PICTURE") ||
                               xiph->contains("COVERART"));
}

inline void remove_unread_pictures(TagLib::File* file) {
    auto* xiph = xiph_of(file);
    if (xiph == nullptr) return;
    xiph->removeFields("METADATA_BLOCK_PICTURE");
    xiph->removeFields("COVERART");
}

/**
 * Give a freshly opened \a file the fields that TagLib did not read. \a tagsEnd is where
 * the ID3v2 tags in front of the audio end.
 */
inline void keep_unread_xiph_fields(TagLib::File* file, TagLib::offset_t tagsEnd) {
    using namespace xiph_fields_detail;
    auto [read, data] = stored_comment(file, tagsEnd);
    if (read == nullptr) return;
    const std::vector<StoredField> entries = stored_fields(data);
    if (entries.empty()) return;
    if (read->fieldCount() == 0) {
        // TagLib may have refused the count: with the right one it reads the pictures.
        const unsigned int at = 4 + data.toUInt(0U, false);
        const auto count = static_cast<unsigned int>(entries.size());
        const ByteVector whole =
            data.mid(0, at) + ByteVector::fromUInt(count, false) + data.mid(at + 4);
        read->setComplexProperties(
            "PICTURE", TagLib::Ogg::XiphComment(whole).complexProperties("PICTURE"));
    }
    // Only a picture that TagLib left out is worth the time to decode one again.
    const auto pictures = std::count_if(entries.begin(), entries.end(), [](const auto& entry) {
        return is_xiph_picture_key(entry.key);
    });
    const bool allRead = static_cast<size_t>(pictures) == read->pictureList().size();
    TagLib::Ogg::FieldListMap fields;
    for (const auto& entry : entries) {
        if (!is_xiph_picture_key(entry.key)) {
            add_text(fields, entry);
        } else if (!allRead && !is_picture(entry.key, entry.value)) {
            fields[entry.key].append(text_of(entry.value));
        }
    }
    const_cast<TagLib::Ogg::FieldListMap&>(read->fieldListMap()) = fields;
}

}  // namespace taglib_wasm
