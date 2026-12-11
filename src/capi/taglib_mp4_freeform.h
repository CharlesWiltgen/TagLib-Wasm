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

/** A captured item for preserving freeforms across a PropertyMap write. */
struct MP4FreeformSnapshot {
    TagLib::String atom;
    TagLib::MP4::Item item;
};

inline bool is_mp4_freeform_atom(std::string_view atom) {
    return atom.starts_with("----:");
}

/** Split `----:mean:name`; false when the name is malformed. */
inline bool split_mp4_freeform_atom(const std::string& atom,
                                    std::string& mean,
                                    std::string& name) {
    if (!is_mp4_freeform_atom(atom)) return false;
    const size_t sep = atom.find(':', 5);
    if (sep == std::string::npos) return false;
    mean = atom.substr(5, sep - 5);
    name = atom.substr(sep + 1);
    return !mean.empty() && !name.empty();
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

/** Replace every freeform item with \a entries (empty clears them). */
inline void apply_mp4_freeform_entries(
    TagLib::File* file, const std::vector<MP4FreeformEntry>& entries) {
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return;
    auto* tag = mp4->tag();

    std::vector<TagLib::String> existing;
    for (const auto& [atom, item] : tag->itemMap()) {
        if (is_mp4_freeform_atom(atom.to8Bit(true))) existing.push_back(atom);
    }
    for (const auto& atom : existing) tag->removeItem(atom);

    struct Group {
        std::string mean;
        std::string name;
        int type;
        std::vector<std::string> values;
    };
    std::vector<Group> groups;
    for (const auto& entry : entries) {
        auto it = std::ranges::find_if(groups, [&](const Group& group) {
            return group.mean == entry.mean && group.name == entry.name &&
                   group.type == entry.type;
        });
        if (it == groups.end()) {
            groups.emplace_back(entry.mean, entry.name, entry.type,
                                std::vector<std::string>{entry.value});
        } else {
            it->values.emplace_back(entry.value);
        }
    }

    for (const auto& group : groups) {
        std::vector<TagLib::ByteVector> values;
        values.reserve(group.values.size());
        for (const auto& value : group.values) {
            values.emplace_back(value.data(),
                                static_cast<unsigned int>(value.size()));
        }
        tag->setItem(
            TagLib::String(make_mp4_freeform_atom(group.mean, group.name),
                           TagLib::String::UTF8),
            make_mp4_freeform_item(group.type, values));
    }
}

/** Snapshot every freeform item so a PropertyMap write cannot drop it. */
inline std::vector<MP4FreeformSnapshot> capture_mp4_freeform_items(
    TagLib::File* file) {
    std::vector<MP4FreeformSnapshot> items;
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return items;
    for (const auto& [atom, item] : mp4->tag()->itemMap()) {
        if (is_mp4_freeform_atom(atom.to8Bit(true))) {
            items.emplace_back(atom, item);
        }
    }
    return items;
}

/** PropertyMap key TagLib derives from a freeform atom's bare name. */
inline TagLib::String mp4_freeform_property_key(const TagLib::String& atom) {
    const std::string name = atom.to8Bit(true);
    const size_t sep = name.rfind(':');
    std::string bare =
        (sep == std::string::npos) ? name : name.substr(sep + 1);
    for (char& ch : bare) {
        ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
    }
    return TagLib::String(bare, TagLib::String::UTF8);
}

/**
 * Whether the caller's map mentions a freeform atom's property, and whether it
 * supplied a non-empty value. The map key is either the bare atom name
 * uppercased (TagLib-Wasm's raw key for iTunNORM/vendor names) or TagLib's
 * mapped property key (MUSICBRAINZ_TRACKID, MOOD, ...).
 */
inline bool freeform_property_written(
    const TagLib::PropertyMap& incoming,
    const TagLib::String& atom,
    bool& wrote_non_empty) {
    wrote_non_empty = false;
    auto consider = [&](const TagLib::String& key) {
        if (key.isEmpty() || !incoming.contains(key)) return;
        if (!incoming[key].isEmpty()) wrote_non_empty = true;
    };
    consider(mp4_freeform_property_key(atom));
    consider(TagLib::MP4::ItemFactory::instance()->propertyKeyForName(
        atom.data(TagLib::String::UTF8)));
    return incoming.contains(mp4_freeform_property_key(atom)) ||
           incoming.contains(TagLib::MP4::ItemFactory::instance()
                                 ->propertyKeyForName(
                                     atom.data(TagLib::String::UTF8)));
}

/**
 * Reconcile freeform items after a PropertyMap write.
 *
 * A StringList atom is property-backed: the caller's map can represent it, so
 * a missing atom (clear or replace-style write) and any existing same-type
 * item are authoritative. A binary/typed atom cannot ride the PropertyMap:
 * restore it when the write erased it or replaced it with a lossy StringList
 * twin, unless the caller wrote a non-empty value for its property — then the
 * explicit write is authoritative and the restored twin must not clobber it.
 */
inline void restore_mp4_freeform_items(
    TagLib::File* file,
    const std::vector<MP4FreeformSnapshot>& items,
    const TagLib::PropertyMap& incoming) {
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return;
    auto* tag = mp4->tag();
    for (const auto& snapshot : items) {
        const std::string atom_name = snapshot.atom.to8Bit(true);
        const bool apple_freeform =
            atom_name.rfind("----:com.apple.iTunes:", 0) == 0;
        const bool property_backed =
            apple_freeform &&
            snapshot.item.type() == TagLib::MP4::Item::Type::StringList;
        bool caller_wrote = false;
        freeform_property_written(incoming, snapshot.atom, caller_wrote);

        if (property_backed) {
            // The PropertyMap is authoritative for Apple StringList atoms.
            // TagLib's own erase pass misses atoms whose property key differs
            // from the atom name (iTunNORM, unknown vendor names), so remove
            // explicitly when the caller cleared or dropped the key.
            if (!caller_wrote) {
                tag->removeItem(snapshot.atom);
            }
            continue;
        }

        // A binary/typed atom cannot ride the PropertyMap, and a foreign-mean
        // text atom is outside TagLib's one known namespace: preserve either
        // when the write erased it or replaced it with a lossy StringList twin,
        // unless the caller explicitly wrote a value for its bare-name
        // property. That explicit write is authoritative.
        if (!tag->itemMap().contains(snapshot.atom)) {
            if (!caller_wrote) {
                tag->setItem(snapshot.atom, snapshot.item);
            }
            continue;
        }
        const auto current = tag->item(snapshot.atom);
        if (current.type() != snapshot.item.type() && !caller_wrote) {
            tag->setItem(snapshot.atom, snapshot.item);
        }
    }
}

} // namespace taglib_wasm
