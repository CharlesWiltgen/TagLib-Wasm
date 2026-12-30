/**
 * @fileoverview The order of an ASF (WMA) attribute's values, kept through a save.
 *
 * THE TAGLIB BEHAVIOR. ASF::Tag holds the values of an attribute in order, but
 * ASF::File::save() deals them out to three objects of the header: the first value
 * that is plain (no language, no stream, no GUID, at most 65535 bytes) to the
 * Extended Content Description, the first of the others with a stream to the Metadata
 * object, and the rest to the Metadata Library. A read lists them in that order of the
 * objects, as mutagen does. A plain value behind one of another kind, such as a small
 * cover behind one over 65535 bytes, therefore moves to the front.
 *
 * Here the values of such an attribute get a language no value has: TagLib then writes all
 * to the Metadata Library, in order, and the language is set back to none after the save.
 *
 * DELETE this file when tests/asf-physical-records.test.ts passes without it.
 */
#pragma once

#include <asfattribute.h>
#include <asffile.h>
#include <asftag.h>
#include <tbytevector.h>
#include <tfile.h>

#include <algorithm>
#include <vector>

namespace taglib_wasm {

namespace asf_value_order_detail {

using TagLib::ByteVector;
using TagLib::offset_t;
using TagLib::ASF::Attribute;
using TagLib::ASF::AttributeList;

inline const ByteVector kHeaderExtension(
    "\xB5\x03\xBF\x5F\x2E\xA9\xCF\x11\x8E\xE3\x00\xC0\x0C\x20\x53\x65", 16);
inline const ByteVector kMetadataLibrary(
    "\x94\x1C\x23\x44\x98\x94\xD1\x49\xA1\x41\x1D\x13\x4E\x45\x70\x54", 16);

/** Where TagLib writes a value, in the order it reads them. */
enum class Home { ExtendedContent, Metadata, Library };

/** Call \a found with the GUID, start and end of each object from \a at to \a end. */
template <typename Found>
inline void each_object(TagLib::File* file, offset_t at, offset_t end,
                        Found&& found) {
    constexpr offset_t kHead = 24;
    while (end - at >= kHead) {
        file->seek(at);
        const ByteVector head = file->readBlock(kHead);
        if (head.size() != kHead) return;
        const offset_t size = head.toLongLong(16U, false);
        if (size < kHead || size > end - at) return;
        found(head.mid(0, 16), at, at + size);
        at += size;
    }
}

/** Where the Metadata Library of \a file starts, the last of several, as in TagLib; or 0. */
inline offset_t library_start(TagLib::File* file) {
    offset_t library = 0;
    file->seek(16);
    const offset_t header = file->readBlock(8).toLongLong(0U, false);
    each_object(file, 30, std::min(header, file->length()),
                [&](const ByteVector& guid, offset_t at, offset_t end) {
        if (guid != kHeaderExtension) return;
        file->seek(at + 42);
        const offset_t size = file->readBlock(4).toUInt(0U, false);
        each_object(file, at + 46, std::min(at + 46 + size, end),
                    [&](const ByteVector& child, offset_t start, offset_t) {
            if (child == kMetadataLibrary) library = start;
        });
    });
    return library;
}

/** Where a value goes that is the first of its attribute to qualify (File::save). */
inline Home home_of(const Attribute& value) {
    if (value.type() == Attribute::GuidType || value.dataSize() > 65535 ||
        value.language() != 0) {
        return Home::Library;
    }
    return value.stream() == 0 ? Home::ExtendedContent : Home::Metadata;
}

/** Whether \a values, by where each can go, are read in their order after a save. */
inline bool keeps_order(const std::vector<Home>& values) {
    auto next = values.begin();
    for (const Home home : {Home::ExtendedContent, Home::Metadata}) {
        const auto first = std::find(values.begin(), values.end(), home);
        if (first == values.end()) continue;
        if (first != next) return false;
        ++next;
    }
    return true;
}

/** A language that no value of \a tag has. The specification ends at 127. */
inline int unused_language(const TagLib::ASF::Tag* tag) {
    int language = 0x7FFF;
    const auto used = [&] {
        for (const auto& [_, values] : tag->attributeListMap()) {
            for (const auto& value : values) {
                if (value.language() == language) return true;
            }
        }
        return false;
    };
    while (used()) --language;
    return language;
}

}  // namespace asf_value_order_detail

/**
 * Prepare the values in \a file's tag for a save that keeps their order; see the
 * file comment. \returns what settle_asf_values takes after it: the language given
 * to values without one, or 0.
 */
inline int arrange_asf_values(TagLib::ASF::File* file) {
    using namespace asf_value_order_detail;
    TagLib::ASF::Tag* tag = file->tag();
    if (tag == nullptr) return 0;
    int standIn = 0;
    for (auto& [_, values] : tag->attributeListMap()) {
        std::vector<Home> homes;
        for (const auto& value : values) homes.push_back(home_of(value));
        if (keeps_order(homes)) continue;
        if (standIn == 0) standIn = unused_language(tag);
        for (auto& value : values) {
            if (home_of(value) != Home::Library) value.setLanguage(standIn);
        }
    }
    return standIn;
}

/** Set the language \a standIn of values in \a file, which was saved, back to none. */
inline void settle_asf_values(TagLib::File* file, int standIn) {
    using namespace asf_value_order_detail;
    if (standIn == 0) return;
    const offset_t library = library_start(file);
    if (library == 0) return;
    file->seek(library + 24);
    unsigned int count = file->readBlock(2).toUShort(false);
    for (offset_t at = library + 26; count > 0; --count) {
        file->seek(at);
        const ByteVector head = file->readBlock(12);
        if (head.size() != 12) return;
        if (head.toUShort(0U, false) == standIn) {
            file->seek(at);
            file->writeBlock(ByteVector(2, '\0'));
        }
        at += 12 + head.toUShort(4U, false) + static_cast<offset_t>(head.toUInt(8U, false));
    }
}

}  // namespace taglib_wasm
