/**
 * @fileoverview The order of an ASF (WMA) attribute's values, kept through a save.
 *
 * THE TAGLIB BEHAVIOR. ASF::Tag holds the values of an attribute in order, but
 * ASF::File::save() deals them out to three objects of the header: the first value
 * that is plain (no language, no stream, no GUID, at most 65535 bytes) to the
 * Extended Content Description, the first of the others with a stream to the Metadata
 * object, and the rest to the Metadata Library. A read lists them in the order those
 * objects stand in the file. Where the Header Extension, which holds the last two,
 * comes first, [A, B, C] reads back as [B, C, A], and moves on with every save.
 *
 * Which value goes first to an object is all that TagLib lets us choose, so the
 * values are arranged before the save such that a read gives them in their own order.
 * Where no arrangement does (a cover over 65535 bytes behind a small one), the plain
 * values get a language no value has: TagLib then writes all to the Metadata Library,
 * in order, and the language is set back to none after the save.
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
#include <array>
#include <limits>
#include <vector>

namespace taglib_wasm {

namespace asf_value_order_detail {

using TagLib::ByteVector;
using TagLib::offset_t;
using TagLib::ASF::Attribute;
using TagLib::ASF::AttributeList;

inline const ByteVector kExtendedContent(
    "\x40\xA4\xD0\xD2\x07\xE3\xD2\x11\x97\xF0\x00\xA0\xC9\x5E\xA8\x50", 16);
inline const ByteVector kHeaderExtension(
    "\xB5\x03\xBF\x5F\x2E\xA9\xCF\x11\x8E\xE3\x00\xC0\x0C\x20\x53\x65", 16);
inline const ByteVector kMetadata(
    "\xEA\xCB\xF8\xC5\xAF\x5B\x77\x48\x84\x67\xAA\x8C\x44\xFA\x4C\xCA", 16);
inline const ByteVector kMetadataLibrary(
    "\x94\x1C\x23\x44\x98\x94\xD1\x49\xA1\x41\x1D\x13\x4E\x45\x70\x54", 16);

/** Where TagLib writes a value. */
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

/** Where each object starts, by Home. */
using Starts = std::array<offset_t, 3>;

/**
 * Where a save of \a file leaves the objects that hold values, as far as their order
 * goes. Of two alike, TagLib uses the last; the missing ones it adds in the order of
 * Home, behind all others or, those of the Header Extension, at its end.
 */
inline Starts starts_of(TagLib::File* file) {
    constexpr offset_t kMissing = std::numeric_limits<offset_t>::max();
    Starts starts{kMissing, kMissing, kMissing};
    auto& [extendedContent, metadata, library] = starts;
    offset_t extensionEnd = kMissing;
    file->seek(16);
    const offset_t header = file->readBlock(8).toLongLong(0U, false);
    each_object(file, 30, std::min(header, file->length()),
                [&](const ByteVector& guid, offset_t at, offset_t end) {
        if (guid == kExtendedContent) extendedContent = at;
        if (guid != kHeaderExtension) return;
        // An object behind it starts at its end.
        extensionEnd = end - 1;
        file->seek(at + 42);
        const offset_t size = file->readBlock(4).toUInt(0U, false);
        each_object(file, at + 46, std::min(at + 46 + size, end),
                    [&](const ByteVector& child, offset_t start, offset_t) {
            if (child == kMetadata) metadata = start;
            if (child == kMetadataLibrary) library = start;
        });
    });
    if (metadata == kMissing) metadata = extensionEnd;
    if (library == kMissing) library = extensionEnd;
    return starts;
}

/** The objects in the order a read of \a file comes to them once it is saved. */
inline std::array<Home, 3> read_order(TagLib::File* file) {
    const Starts starts = starts_of(file);
    std::array<Home, 3> order{Home::ExtendedContent, Home::Metadata, Home::Library};
    std::stable_sort(order.begin(), order.end(), [&](Home one, Home other) {
        return starts[static_cast<size_t>(one)] < starts[static_cast<size_t>(other)];
    });
    return order;
}

/** Where a value goes that is the first of its attribute to qualify (File::save). */
inline Home home_of(const Attribute& value) {
    if (value.type() == Attribute::GuidType || value.dataSize() > 65535 ||
        value.language() != 0) {
        return Home::Library;
    }
    return value.stream() == 0 ? Home::ExtendedContent : Home::Metadata;
}

/**
 * The order to give \a values to TagLib in for a read in \a order to list them as
 * they are, as positions in \a values, or nothing when there is none.
 */
inline std::vector<size_t> arranged(const std::vector<Home>& values,
                                    const std::array<Home, 3>& order) {
    constexpr size_t kNone = static_cast<size_t>(-1);
    const auto place = [&](Home home) {
        return std::find(order.begin(), order.end(), home) - order.begin();
    };
    // An object before the library can only hold the first values, and one behind
    // it the last.
    const auto chosen = [&](Home home) {
        size_t found = kNone;
        for (size_t i = 0; i < values.size(); ++i) {
            if (values[i] != home) continue;
            if (found == kNone || place(home) > place(Home::Library)) found = i;
        }
        return found;
    };
    const size_t content = chosen(Home::ExtendedContent);
    const size_t metadata = chosen(Home::Metadata);
    std::vector<size_t> rest;
    for (size_t i = 0; i < values.size(); ++i) {
        if (i != content && i != metadata) rest.push_back(i);
    }
    std::vector<size_t> read;
    for (const Home home : order) {
        if (home == Home::Library) {
            read.insert(read.end(), rest.begin(), rest.end());
        } else if (const size_t one = home == Home::Metadata ? metadata : content;
                   one != kNone) {
            read.push_back(one);
        }
    }
    if (!std::is_sorted(read.begin(), read.end())) return {};
    std::vector<size_t> given;
    if (content != kNone) given.push_back(content);
    if (metadata != kNone) given.push_back(metadata);
    given.insert(given.end(), rest.begin(), rest.end());
    return given;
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
 * Arrange the values in \a file's tag for a save that keeps their order; see the
 * file comment. \returns what settle_asf_values takes after it: the language given
 * to values without one, or 0.
 */
inline int arrange_asf_values(TagLib::ASF::File* file) {
    using namespace asf_value_order_detail;
    TagLib::ASF::Tag* tag = file->tag();
    if (tag == nullptr) return 0;
    int standIn = 0;
    const std::array<Home, 3> order = read_order(file);
    for (auto& [_, values] : tag->attributeListMap()) {
        if (values.size() < 2) continue;
        std::vector<Attribute> all(values.begin(), values.end());
        std::vector<Home> homes;
        for (const auto& value : all) homes.push_back(home_of(value));
        AttributeList next;
        const std::vector<size_t> given = arranged(homes, order);
        for (const size_t i : given) next.append(all[i]);
        if (given.empty()) {
            if (standIn == 0) standIn = unused_language(tag);
            for (size_t i = 0; i < all.size(); ++i) {
                if (homes[i] != Home::Library) all[i].setLanguage(standIn);
                next.append(all[i]);
            }
        }
        values = next;
    }
    return standIn;
}

/** Set the language \a standIn of values in \a file, which was saved, back to none. */
inline void settle_asf_values(TagLib::File* file, int standIn) {
    using namespace asf_value_order_detail;
    if (standIn == 0) return;
    const offset_t library = starts_of(file)[static_cast<size_t>(Home::Library)];
    file->seek(library);
    if (file->readBlock(16) != kMetadataLibrary) return;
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
