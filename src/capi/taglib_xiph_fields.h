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
 *   - Of more than kMaxEntries fields, or values in one, the rest is not read. A file that
 *     has more, or would have by a save, is not saved (exceeds_xiph_limits).
 *
 * An Opus comment can have other data behind its fields. An editor should keep it when the
 * first of its bits is 1; else it is padding (RFC 7845, section 5.2). TagLib drops it.
 */
#pragma once

#include "taglib_flac_save.h"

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

/** The first comment block of a FLAC \a file. */
inline ByteVector flac_comment(TagLib::File* file) {
    for (const auto& [type, at, length] : flac_blocks(file)) {
        if (type == kCommentBlock) return read_at(file, at, length);
    }
    return {};
}

/** The last comment packet of a FLAC stream in Ogg, the one that TagLib reads. */
inline ByteVector ogg_flac_comment(TagLib::Ogg::FLAC::File* file) {
    ByteVector comment;
    each_ogg_flac_block(file, [&comment](unsigned int, const ByteVector& packet) {
        if ((packet[0] & 0x7f) == kCommentBlock) comment = packet.mid(4);
    });
    return comment;
}

/** What TagLib read of a comment, and the comment as it is stored. */
struct StoredComment {
    TagLib::Ogg::XiphComment* read = nullptr;
    ByteVector data;
};

inline StoredComment stored_comment(TagLib::File* file) {
    using namespace TagLib;
    if (auto* f = dynamic_cast<FLAC::File*>(file)) {
        if (!f->hasXiphComment()) return {};
        return {f->xiphComment(), flac_comment(f)};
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

/**
 * Add to \a fields the values of a text \a entry, between NULs; an empty one is none.
 * False when there are more than are read.
 */
inline bool add_text(TagLib::Ogg::FieldListMap& fields, const StoredField& entry) {
    const ByteVector& value = entry.value;
    unsigned int at = 0;
    for (unsigned int count = 1; at < value.size(); ++count) {
        const unsigned int begin = at;
        const int nul = count < kMaxEntries ? value.find('\0', at) : -1;
        const unsigned int end = nul < 0 ? value.size() : static_cast<unsigned int>(nul);
        if (end > at) fields[entry.key].append(text_of(value.mid(at, end - at)));
        else --count;
        at = end + 1;
        if (count == kMaxEntries) return value.find('\0', begin) < 0;
    }
    return true;
}

/** What a comment holds. */
struct StoredFields {
    std::vector<StoredField> entries;
    /** Whether there are more than were read. */
    bool more = false;
    /** What stands behind the last entry, where all that are stated are there. */
    ByteVector rest;
};

/** The entries of a comment's \a data, as far as they are whole. */
inline StoredFields stored_fields(const ByteVector& data) {
    StoredFields stored;
    auto& entries = stored.entries;
    if (data.size() < 8) return stored;
    unsigned int at = data.toUInt(0U, false);
    if (at > data.size() - 8) return stored;
    at += 4;
    const unsigned int stated = data.toUInt(at, false);
    const unsigned int count = std::min(stated, kMaxEntries);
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
    if (entries.size() == stated) stored.rest = data.mid(at);
    // One that is cut off is not read without a limit either.
    stored.more = entries.size() == kMaxEntries && stated > kMaxEntries &&
                  data.size() - at >= 4 && data.toUInt(at, false) <= data.size() - at - 4;
    return stored;
}

}  // namespace xiph_fields_detail

/** An Opus file whose save keeps the data behind the fields of its comment. */
class OpusFile : public TagLib::Ogg::Opus::File {
public:
    explicit OpusFile(TagLib::IOStream* stream) : TagLib::Ogg::Opus::File(stream) {}

    bool save() override {
        const TagLib::ByteVector marker("OpusTags", 8);
        TagLib::ByteVector rest =
            xiph_fields_detail::stored_fields(packet(1).mid(marker.size())).rest;
        if (!rest.isEmpty() && (rest[0] & 1) == 0) rest.clear();
        setPacket(1, marker + tag()->render(false) + rest);
        return TagLib::Ogg::File::save();
    }
};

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

/** Whether \a file has pictures that could not be read, as text or as FLAC blocks. */
inline bool holds_unread_pictures(TagLib::File* file) {
    const auto* flac = dynamic_cast<const FlacFile*>(file);
    if (flac != nullptr && flac->holds_unread_pictures()) return true;
    const auto* ogg = dynamic_cast<const OggFlacFile*>(file);
    if (ogg != nullptr && ogg->holds_unread_pictures()) return true;
    const auto* xiph = xiph_of(file);
    return xiph != nullptr && (xiph->contains("METADATA_BLOCK_PICTURE") ||
                               xiph->contains("COVERART"));
}

inline void remove_unread_pictures(TagLib::File* file) {
    if (auto* flac = dynamic_cast<FlacFile*>(file)) flac->remove_unread_pictures();
    if (auto* ogg = dynamic_cast<OggFlacFile*>(file)) ogg->remove_unread_pictures();
    auto* xiph = xiph_of(file);
    if (xiph == nullptr) return;
    xiph->removeFields("METADATA_BLOCK_PICTURE");
    xiph->removeFields("COVERART");
}

/**
 * Whether the Vorbis comment of \a file, as it is stored or as a save would write it, has
 * more fields or values than are read.
 */
inline bool exceeds_xiph_limits(TagLib::File* file) {
    using namespace xiph_fields_detail;
    const auto* live = xiph_of(file);
    if (live != nullptr && live->fieldCount() > kMaxEntries) return true;
    const StoredFields stored = stored_fields(stored_comment(file).data);
    if (stored.more) return true;
    return std::any_of(stored.entries.begin(), stored.entries.end(), [](const auto& entry) {
        TagLib::Ogg::FieldListMap values;
        return !is_xiph_picture_key(entry.key) && !add_text(values, entry);
    });
}

/**
 * Whether \a file is a Speex whose comment, its second packet, cannot be found, as behind
 * bytes between two pages. TagLib opens it, unlike other Ogg files, and save() then writes
 * nothing and returns true. A packet that is there but empty has audio behind it.
 */
inline bool hides_speex_comment(TagLib::File* file) {
    auto* speex = dynamic_cast<TagLib::Ogg::Speex::File*>(file);
    return speex != nullptr && speex->packet(1).isEmpty() && speex->packet(2).isEmpty();
}

/** Give a freshly opened \a file the fields that TagLib did not read. */
inline void keep_unread_xiph_fields(TagLib::File* file) {
    using namespace xiph_fields_detail;
    auto [read, data] = stored_comment(file);
    if (read == nullptr) return;
    const std::vector<StoredField> entries = stored_fields(data).entries;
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
