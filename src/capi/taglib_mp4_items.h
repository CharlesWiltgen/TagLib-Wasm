/**
 * @fileoverview Exact-name MP4 item read/write helpers (taglib-5y0s).
 *
 * The PropertyMap can only express atoms TagLib maps to a property key; any
 * other 4CC is filed as an Apple freeform twin (`----:com.apple.iTunes:NAME`,
 * uppercased) instead of the atom the caller named. The WASI snapshot carries
 * a lower-case-keyed directive (`_mp4ItemValues`) for those raw writes, and a
 * read map (`_mp4Items`) so `getMP4Item()` can return them after a reopen.
 * Emscripten's live item API handles the same names directly.
 */
#pragma once

#include <mp4atom.h>
#include <mp4file.h>
#include <mp4item.h>
#include <mp4itemfactory.h>
#include <mp4tag.h>
#include <tbytevectorlist.h>
#include <tstringlist.h>

#include <algorithm>
#include <cstdlib>
#include <string>
#include <utility>
#include <vector>

#include "taglib_mp4_freeform.h"

namespace taglib_wasm {

/** One exact-name MP4 item: the atom 4CC, its string form, and the PropertyMap
 * key TagLib maps the atom to (empty when there is none). */
struct MP4ItemValue {
    std::string name;
    std::string value;
    std::string property;
};

/** The string form `getMP4Item()` reports, mirroring the Embind getter. */
inline std::string mp4_item_value_string(const TagLib::MP4::Item& item) {
    using enum TagLib::MP4::Item::Type;
    switch (item.type()) {
        case Int:
            return std::to_string(item.toInt());
        case StringList:
            return item.toStringList().isEmpty()
                       ? std::string()
                       : item.toStringList().front().to8Bit(true);
        case Bool:
            return item.toBool() ? "true" : "false";
        case Byte:
            return std::to_string(item.toByte());
        case IntPair: {
            // The exact pair atom renders "n/t" (a zero total renders bare),
            // the same form the item factory's property projection and the
            // Embind getter use. Carrying it here lets the read side answer
            // `getMP4Item("trkn"|"disk")` without a property projection
            // (plan §B1/B2, review Important A1/B1).
            const auto pair = item.toIntPair();
            return pair.second
                       ? std::to_string(pair.first) + "/" +
                             std::to_string(pair.second)
                       : std::to_string(pair.first);
        }
        default:
            // Freeform atoms use the typed channel; covers, Stem and UInt
            // have no string form (the Embind getter returns "" for them).
            return std::string();
    }
}

/** Raw (non-freeform) items for the read snapshot, keyed by exact atom name. */
inline std::vector<MP4ItemValue> collect_mp4_item_values(TagLib::File* file) {
    std::vector<MP4ItemValue> items;
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return items;

    auto const* factory = TagLib::MP4::ItemFactory::instance();
    for (const auto& [atom, item] : mp4->tag()->itemMap()) {
        const std::string name = atom.to8Bit(true);
        if (name.compare(0, 5, "----:") == 0) continue;  // typed channel owns these
        std::string value = mp4_item_value_string(item);
        const TagLib::String property =
            factory ? factory->propertyKeyForName(
                          atom.data(TagLib::String::Latin1))
                    : TagLib::String();
        const std::string propertyKey = property.to8Bit(true);
        // Every non-freeform item is listed, even one with no string form and
        // no property key (UInt/LongLong `sfID`/`plID`/`cnID`, covers): the
        // map's EXISTENCE is what the read-side exact-atom checks need, and
        // dropping those entries made a present atom read as absent.
        items.emplace_back(name, std::move(value), propertyKey);
    }
    return items;
}

/**
 * TagLib's item factory keys a handler by the atom's RAW bytes; the Embind
 * setter uses the same probe to decide Int vs text. A raw item write must
 * choose the representation the atom actually takes, not guess from the value.
 */
class MP4ItemTypeProbe : public TagLib::MP4::ItemFactory {
public:
    bool storedAsInt(const TagLib::String& name) const {
        using enum TagLib::MP4::ItemFactory::ItemHandlerType;
        switch (handlerTypeForName(name.data(TagLib::String::Latin1))) {
            case Bool:
            case Int:
            case UInt:
            case LongLong:
            case Byte:
            case Gnre:
                return true;
            default:
                return false;
        }
    }

    /** CoverArt/Stem atoms hold structured items, never a string item. */
    bool isComplex(const TagLib::String& name) const {
        using enum TagLib::MP4::ItemFactory::ItemHandlerType;
        switch (handlerTypeForName(name.data(TagLib::String::Latin1))) {
            case Covr:
            case Stem:
                return true;
            default:
                return false;
        }
    }
};

/** One exact-name atom edit: the key, its AtomDataType, and its data values. */
struct MP4AtomEdit {
    std::string key;
    int type = static_cast<int>(TagLib::MP4::TypeUTF8);
    std::vector<TagLib::ByteVector> values;
};

/**
 * Whether one atom edit can be applied, without mutating the tag (ADR-010
 * decision 4: a well-formed log is validated in full before any edit replays).
 *
 * A removal is valid for every non-complex atom. A Covr/Stem atom is never
 * representable as a string item — not even its removal, which would destroy
 * the atom's structured payload — so it is rejected before the empty-values
 * branch. A mapped 4CC needs exactly one value its factory can turn into a
 * valid item; an unmapped 4CC needs a non-empty value.
 */
inline bool validate_mp4_atom_edit(const MP4AtomEdit& edit) {
    if (edit.key.empty()) return false;
    if (edit.type < 0 || edit.type > 255) return false;
    const TagLib::String atom(edit.key, TagLib::String::UTF8);
    if (static const MP4ItemTypeProbe probe; probe.isComplex(atom)) {
        return false;
    }
    if (edit.values.empty()) return true;
    if (is_mp4_freeform_atom(edit.key)) return true;

    auto const* factory = TagLib::MP4::ItemFactory::instance();
    if (const TagLib::String property = factory->propertyKeyForName(
            atom.data(TagLib::String::Latin1));
        !property.isEmpty()) {
        if (edit.values.size() != 1) return false;
        const TagLib::ByteVector& value = edit.values.front();
        TagLib::StringList values;
        values.append(TagLib::String(
            std::string(value.data(), value.size()), TagLib::String::UTF8));
        return factory->itemFromProperty(property, values).second.isValid();
    }
    return !edit.values.front().isEmpty();
}

/**
 * Apply one atom edit (ADR-010 decision 3), shared by both item setters and
 * the WASI replay.
 *
 * - no values removes exactly the named atom;
 * - a `----:` key builds one entry of the typed freeform list;
 * - a 4CC TagLib maps to a property builds the item TagLib's own factory
 *   produces for that property and stores it under the caller's exact key, so
 *   a standard atom never edits its whole field;
 * - an unmapped 4CC keeps the int-probe rule the item API has always used.
 *
 * Returns false, leaving the tag untouched, for a Covr/Stem atom or a mapped
 * 4CC whose edit carries more than one value: a string API cannot represent
 * those, and silently storing something else is the defect this primitive
 * prevents. No C++ throw crosses the boundary.
 */
inline bool apply_mp4_atom_edit(TagLib::MP4::Tag* tag,
                                const MP4AtomEdit& edit) {
    if (tag == nullptr) return false;
    if (!validate_mp4_atom_edit(edit)) return false;
    const TagLib::String atom(edit.key, TagLib::String::UTF8);
    if (edit.values.empty()) {
        tag->removeItem(atom);
        return true;
    }
    if (is_mp4_freeform_atom(edit.key)) {
        tag->setItem(atom, make_mp4_freeform_item(edit.type, edit.values));
        return true;
    }

    auto const* factory = TagLib::MP4::ItemFactory::instance();
    if (const TagLib::String property = factory->propertyKeyForName(
            atom.data(TagLib::String::Latin1));
        !property.isEmpty()) {
        const TagLib::ByteVector& value = edit.values.front();
        TagLib::StringList values;
        values.append(TagLib::String(
            std::string(value.data(), value.size()), TagLib::String::UTF8));
        tag->setItem(atom, factory->itemFromProperty(property, values).second);
        return true;
    }

    // An unmapped 4CC: the atom name decides Int vs text, never the value's
    // spelling (taglib-uj2b). Complex atoms and empty values were rejected by
    // the validation pass.
    static const MP4ItemTypeProbe probe;
    const std::string text(edit.values.front().data(),
                           static_cast<size_t>(edit.values.front().size()));
    char* end = nullptr;
    const long number = std::strtol(text.c_str(), &end, 10);
    if (end != nullptr && *end == '\0' && probe.storedAsInt(atom)) {
        tag->setItem(atom, TagLib::MP4::Item(static_cast<int>(number)));
    } else {
        tag->setItem(
            atom, TagLib::MP4::Item(TagLib::String(text, TagLib::String::UTF8)));
    }
    return true;
}

/** Replay a validated log atom by atom; false aborts the save before it writes. */
inline bool replay_mp4_atom_edits(
    TagLib::File* file, const std::vector<MP4AtomEdit>& edits) {
    if (edits.empty()) return true;
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return false;
    if (!std::ranges::all_of(edits, validate_mp4_atom_edit)) return false;
    if (!std::ranges::all_of(edits, [&](const auto& edit) {
            return apply_mp4_atom_edit(mp4->tag(), edit);
        })) {
        return false;
    }
    return true;
}

/** Apply exact-name raw item writes (and empty-value removals) at save.
 *
 * \a propMap is the PropertyMap the save is about to apply: TagLib's
 * setProperties() ERASES every mapped item whose property is absent, so an atom
 * written here that TagLib maps (©lyr -> LYRICS) must also be seeded into the
 * map. Only absent keys are added — an existing property value is the caller's
 * later (or earlier) property write and must keep its precedence.
 */
inline void apply_mp4_item_values(
    TagLib::File* file, const std::vector<MP4ItemValue>& values,
    TagLib::PropertyMap* propMap) {
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return;

    auto const* factory = TagLib::MP4::ItemFactory::instance();
    static const MP4ItemTypeProbe probe;
    for (const auto& entry : values) {
        TagLib::String atom(entry.name, TagLib::String::UTF8);
        if (entry.value.empty()) {
            mp4->tag()->removeItem(atom);
            continue;
        }
        char* end = nullptr;
        const long number = std::strtol(entry.value.c_str(), &end, 10);
        if (end != nullptr && *end == '\0' && probe.storedAsInt(atom)) {
            mp4->tag()->setItem(
                atom, TagLib::MP4::Item(static_cast<int>(number)));
        } else {
            mp4->tag()->setItem(
                atom, TagLib::MP4::Item(
                          TagLib::String(entry.value, TagLib::String::UTF8)));
        }

        const TagLib::String property =
            factory ? factory->propertyKeyForName(
                          atom.data(TagLib::String::Latin1))
                    : TagLib::String();
        if (!property.isEmpty() && propMap != nullptr &&
            !propMap->contains(property)) {
            (*propMap)[property] = TagLib::StringList(
                TagLib::String(entry.value, TagLib::String::UTF8));
        }
    }
}

}  // namespace taglib_wasm
