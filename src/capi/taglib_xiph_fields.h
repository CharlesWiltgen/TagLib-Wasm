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
 * TagLib-Wasm goes through the stored comment once more when a file is opened, and adds
 * what TagLib left out to the live object, whose render() writes every field it has.
 * TagLib offers no way to add one, since addField() checks the name, so the field map is
 * changed in place.
 *   - A name or a value that is not UTF-8 is read as Latin-1.
 *   - A NUL separates values, as in ID3v2.
 *   - Text without "=" is a field without a name, "=text". No read shows it.
 *   - A picture that cannot be decoded stays as it is. No read shows it.
 */
#pragma once

#include <flacfile.h>
#include <flacpicture.h>
#include <oggflacfile.h>
#include <opusfile.h>
#include <speexfile.h>
#include <tbytevectorlist.h>
#include <vorbisfile.h>
#include <xiphcomment.h>

#include <algorithm>
#include <set>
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

    [[nodiscard]] bool has_nul() const { return value.find('\0') >= 0; }

    /** Whether TagLib reads this as it is. */
    [[nodiscard]] bool is_read() const {
        if (!TagLib::Ogg::XiphComment::checkKey(key)) return false;
        if (!is_xiph_picture_key(key)) {
            return !has_nul() &&
                   (value.isEmpty() || !String(value, String::UTF8).isEmpty());
        }
        const ByteVector data = ByteVector::fromBase64(value);
        return !data.isEmpty() && (key == "COVERART" || TagLib::FLAC::Picture().parse(data));
    }

    void append_to(StringList& values) const {
        if (is_xiph_picture_key(key) || !has_nul()) {
            values.append(text_of(value));
            return;
        }
        for (const auto& part : TagLib::ByteVectorList::split(value, ByteVector(1, '\0'))) {
            if (!part.isEmpty()) values.append(text_of(part));
        }
    }
};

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
        const ByteVector name = entry.mid(0, std::max(separator, 0));
        // A name with a NUL is no name.
        if (separator < 0 || name.find('\0') >= 0) entries.push_back({String(), entry});
        else entries.push_back({text_of(name).upper(), entry.mid(separator + 1)});
    }
    return entries;
}

}  // namespace xiph_fields_detail

/**
 * Whether a Vorbis comment holds \a values under \a key, in upper case, so that TagLib
 * reads them again. A picture given as text has to be one that can be decoded.
 */
inline bool xiph_holds(const TagLib::String& key, const TagLib::StringList& values) {
    return std::all_of(values.begin(), values.end(), [&](const auto& value) {
        return xiph_fields_detail::StoredField{key, value.data(TagLib::String::UTF8)}
            .is_read();
    });
}

/**
 * Give a freshly opened \a file the fields that TagLib did not read. \a tagsEnd is where
 * the ID3v2 tags in front of the audio end.
 */
inline void keep_unread_xiph_fields(TagLib::File* file, TagLib::offset_t tagsEnd) {
    using namespace xiph_fields_detail;
    const auto [read, data] = stored_comment(file, tagsEnd);
    if (read == nullptr) return;
    const std::vector<StoredField> entries = stored_fields(data);
    const bool nothingRead = read->fieldCount() == 0;
    // Only a picture that TagLib left out is worth the time to decode one again.
    const auto pictures = std::count_if(entries.begin(), entries.end(), [](const auto& entry) {
        return is_xiph_picture_key(entry.key);
    });
    const bool allPicturesRead = static_cast<size_t>(pictures) == read->pictureList().size();
    std::set<TagLib::String> cleared;
    auto& fields = const_cast<TagLib::Ogg::FieldListMap&>(read->fieldListMap());
    const auto keep = [&](const StoredField& entry) {
        if (!is_xiph_picture_key(entry.key) && cleared.insert(entry.key).second) {
            fields[entry.key].clear();
        }
        entry.append_to(fields[entry.key]);
    };
    std::set<TagLib::String> misread;
    for (const auto& entry : entries) {
        if (is_xiph_picture_key(entry.key)) {
            if (nothingRead || (!allPicturesRead && !entry.is_read())) keep(entry);
        } else if (nothingRead || !entry.is_read()) {
            misread.insert(entry.key);
        }
    }
    // All values of such a field, so that they keep their order.
    for (const auto& entry : entries) {
        if (misread.contains(entry.key)) keep(entry);
    }
}

}  // namespace taglib_wasm
