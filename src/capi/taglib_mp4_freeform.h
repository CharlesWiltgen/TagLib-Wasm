/**
 * @fileoverview Typed MP4 freeform (`----:mean:name`) read/write helpers.
 *
 * TagLib's PropertyMap flattens freeform items to strings and drops their
 * AtomDataType, so binary atoms (e.g. Acoustid fingerprints) are corrupted or
 * lost. These helpers keep one entry per data value with its raw bytes and
 * AtomDataType code, shared by both backends (taglib-gja).
 */
#pragma once

#include <mp4atom.h>
#include <mp4file.h>
#include <mp4item.h>
#include <mp4itemfactory.h>
#include <mp4tag.h>
#include <tbytevectorlist.h>
#include <tpropertymap.h>
#include <tstringlist.h>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace taglib_wasm {

/** One freeform data value: raw bytes + its AtomDataType code. */
struct MP4FreeformEntry {
    std::string mean;
    std::string name;
    int type = static_cast<int>(TagLib::MP4::TypeUndefined);
    std::string value; // raw bytes; UTF-8 bytes for TypeUTF8
};

inline bool is_mp4_freeform_atom(std::string_view atom) {
    return atom.starts_with("----:");
}

/** Split `----:mean:name`; false when either part is empty or contains ':'. */
inline bool split_mp4_freeform_atom(const std::string& atom,
                                    std::string& mean,
                                    std::string& name) {
    if (!is_mp4_freeform_atom(atom)) return false;
    const size_t sep = atom.find(':', 5);
    if (sep == std::string::npos) return false;
    mean = atom.substr(5, sep - 5);
    name = atom.substr(sep + 1);
    return !mean.empty() && !name.empty() &&
           name.find(':') == std::string::npos;
}

inline std::string make_mp4_freeform_atom(const std::string& mean,
                                          const std::string& name) {
    return "----:" + mean + ":" + name;
}

/**
 * All freeform values on \a file, one entry per data value. UTF-8 items are
 * emitted as their UTF-8 bytes; every other type as raw bytes. Mixed-type
 * values within one atom are a TagLib limitation; its first type is used.
 */
inline std::vector<MP4FreeformEntry> collect_mp4_freeform_entries(
    TagLib::File* file) {
    std::vector<MP4FreeformEntry> entries;
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return entries;

    for (const auto& [atom, item] : mp4->tag()->itemMap()) {
        const std::string atom_name = atom.to8Bit(true);
        std::string mean;
        std::string name;
        if (!split_mp4_freeform_atom(atom_name, mean, name)) continue;

        auto type = static_cast<int>(item.atomDataType());
        if (type == static_cast<int>(TagLib::MP4::TypeUndefined) &&
            item.type() == TagLib::MP4::Item::Type::StringList) {
            // renderFreeForm() infers UTF-8 for an untyped StringList.
            type = static_cast<int>(TagLib::MP4::TypeUTF8);
        } else if (type == static_cast<int>(TagLib::MP4::TypeUndefined) &&
                   item.type() == TagLib::MP4::Item::Type::ByteVectorList) {
            // renderFreeForm() re-types an untyped binary item as Implicit, so
            // report what a save actually persists rather than a type the
            // setter would then round-trip to a different value.
            type = static_cast<int>(TagLib::MP4::TypeImplicit);
        }

        if (item.type() == TagLib::MP4::Item::Type::StringList) {
            for (const auto& value : item.toStringList()) {
                entries.emplace_back(mean, name, type, value.to8Bit(true));
            }
        } else if (item.type() == TagLib::MP4::Item::Type::ByteVectorList) {
            for (const auto& value : item.toByteVectorList()) {
                entries.emplace_back(
                    mean, name, type,
                    std::string(value.data(),
                                static_cast<size_t>(value.size())));
            }
        }
    }
    return entries;
}

/**
 * Build one freeform item from raw data values: type 1 (UTF-8) as a
 * StringList, every other type as a ByteVectorList carrying its AtomDataType.
 * Shared by the list writer and the single-atom edit, so both produce the same
 * item shape for the same atom.
 */
inline TagLib::MP4::Item make_mp4_freeform_item(
    int type, const std::vector<TagLib::ByteVector>& values) {
    TagLib::MP4::Item item;
    if (type == static_cast<int>(TagLib::MP4::TypeUTF8)) {
        TagLib::StringList list;
        for (const auto& value : values) {
            list.append(TagLib::String(
                std::string(value.data(), value.size()),
                TagLib::String::UTF8));
        }
        item = TagLib::MP4::Item(list);
    } else {
        TagLib::ByteVectorList list;
        for (const auto& value : values) list.append(value);
        item = TagLib::MP4::Item(list);
    }
    item.setAtomDataType(static_cast<TagLib::MP4::AtomDataType>(type));
    return item;
}

} // namespace taglib_wasm
