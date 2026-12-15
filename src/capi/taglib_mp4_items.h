/**
 * @fileoverview Exact-name MP4 item read/write helpers (taglib-5y0s).
 *
 * The PropertyMap can only express atoms TagLib maps to a property key; any
 * other 4CC is filed as an Apple freeform twin (`----:com.apple.iTunes:NAME`,
 * uppercased) instead of the atom the caller named. The WASI snapshot carries
 * a read map (`_mp4Items`) so `getMP4Item()` can return them after a reopen.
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
#include <limits>
#include <string>
#include <utility>
#include <vector>

#include "taglib_mp4_freeform.h"

namespace taglib_wasm {

/**
 * Explicit per-value size limit for MP4 item writes, shared by both backends
 * and by the native atom validator so a rejected edit is identical everywhere
 * and leaves every atom unchanged.
 */
inline constexpr unsigned int kMp4ItemValueLimit = 1024 * 1024;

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
        case UInt:
            return std::to_string(item.toUInt());
        case LongLong:
            return std::to_string(item.toLongLong());
        default:
            // Freeform atoms use the typed channel; pairs and covers have no
            // string form (the Embind getter returns "" for them).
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
        // Mapped atoms use TagLib's property form (e.g. trkn -> "3/12"),
        // matching the Embind getter.
        if (factory != nullptr && !propertyKey.empty()) {
            const auto parsed = factory->itemToProperty(
                atom.data(TagLib::String::Latin1), item);
            if (!parsed.second.isEmpty()) {
                value = parsed.second.front().to8Bit(true);
            }
        }
        // Every non-freeform item is listed, even one with no string form and
        // no property key (covers, pairs): the map's EXISTENCE is what the
        // read-side exact-atom checks need, and dropping those entries made a
        // present atom read as absent.
        items.emplace_back(name, std::move(value), propertyKey);
    }
    return items;
}

/**
 * TagLib's item factory keys a handler by the atom's RAW bytes; the exact-atom
 * setter uses the same probe to build the item representation the atom
 * actually takes instead of guessing from the value's spelling.
 */
enum class MP4NumericKind {
    None,
    Bool,
    Int,
    UInt,
    LongLong,
    Byte,
    Gnre,
};

class MP4ItemTypeProbe : public TagLib::MP4::ItemFactory {
public:
    MP4NumericKind numericKind(const TagLib::String& name) const {
        using enum TagLib::MP4::ItemFactory::ItemHandlerType;
        switch (handlerTypeForName(name.data(TagLib::String::Latin1))) {
            case Bool:
                return MP4NumericKind::Bool;
            case Int:
                return MP4NumericKind::Int;
            case UInt:
                return MP4NumericKind::UInt;
            case LongLong:
                return MP4NumericKind::LongLong;
            case Byte:
                return MP4NumericKind::Byte;
            case Gnre:
                return MP4NumericKind::Gnre;
            default:
                return MP4NumericKind::None;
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

/** Strict unsigned decimal parse, bounded by \a max. */
inline bool parse_mp4_unsigned_decimal(const std::string& text,
                                       unsigned long long max,
                                       unsigned long long& out) {
    if (text.empty()) return false;
    unsigned long long value = 0;
    for (char c : text) {
        if (c < '0' || c > '9') return false;
        const unsigned digit = static_cast<unsigned>(c - '0');
        if (digit > max || value > (max - digit) / 10) return false;
        value = value * 10 + digit;
    }
    out = value;
    return true;
}

/** Strict signed decimal parse, bounded by [min, max]. */
inline bool parse_mp4_signed_decimal(const std::string& text, long long min,
                                     long long max, long long& out) {
    if (text.empty()) return false;
    const bool negative = text[0] == '-';
    size_t index = (negative || text[0] == '+') ? 1 : 0;
    if (index == text.size()) return false;
    const unsigned long long limit =
        negative
            ? static_cast<unsigned long long>(-(min + 1)) + 1ULL
            : static_cast<unsigned long long>(max);
    unsigned long long magnitude = 0;
    for (; index < text.size(); index++) {
        const char c = text[index];
        if (c < '0' || c > '9') return false;
        const unsigned digit = static_cast<unsigned>(c - '0');
        if (digit > limit || magnitude > (limit - digit) / 10) return false;
        magnitude = magnitude * 10 + digit;
    }
    if (negative) {
        out = magnitude == 0
                  ? 0
                  : -static_cast<long long>(magnitude - 1) - 1;
    } else {
        out = static_cast<long long>(magnitude);
    }
    return true;
}

/**
 * Construct the native item TagLib's handler expects for an unmapped 4CC,
 * rejecting non-integer or out-of-range input for numeric handlers instead of
 * casting through int (the old path broke UInt sfID and LongLong plID/cnID).
 */
inline bool make_unmapped_mp4_item(const TagLib::String& atom,
                                   const TagLib::ByteVector& raw,
                                   TagLib::MP4::Item& out) {
    if (raw.isEmpty()) return false;
    const std::string text(raw.data(), static_cast<size_t>(raw.size()));
    static const MP4ItemTypeProbe probe;
    constexpr auto intMin = std::numeric_limits<int>::min();
    constexpr auto intMax = std::numeric_limits<int>::max();
    constexpr auto uintMax = std::numeric_limits<unsigned int>::max();
    constexpr auto longLongMin = std::numeric_limits<long long>::min();
    constexpr auto longLongMax = std::numeric_limits<long long>::max();
    switch (probe.numericKind(atom)) {
        case MP4NumericKind::Byte: {
            unsigned long long value = 0;
            if (!parse_mp4_unsigned_decimal(text, 255, value)) return false;
            out = TagLib::MP4::Item(static_cast<unsigned char>(value));
            return true;
        }
        case MP4NumericKind::Int: {
            long long value = 0;
            if (!parse_mp4_signed_decimal(text, intMin, intMax, value))
                return false;
            out = TagLib::MP4::Item(static_cast<int>(value));
            return true;
        }
        case MP4NumericKind::UInt: {
            unsigned long long value = 0;
            if (!parse_mp4_unsigned_decimal(
                    text, static_cast<unsigned long long>(uintMax), value))
                return false;
            out = TagLib::MP4::Item(static_cast<unsigned int>(value));
            return true;
        }
        case MP4NumericKind::LongLong: {
            long long value = 0;
            if (!parse_mp4_signed_decimal(text, longLongMin, longLongMax,
                                          value))
                return false;
            out = TagLib::MP4::Item(static_cast<long long>(value));
            return true;
        }
        case MP4NumericKind::Bool: {
            long long value = 0;
            if (!parse_mp4_signed_decimal(text, intMin, intMax, value))
                return false;
            out = TagLib::MP4::Item(value != 0);
            return true;
        }
        case MP4NumericKind::Gnre: {
            long long value = 0;
            if (!parse_mp4_signed_decimal(text, intMin, intMax, value))
                return false;
            out = TagLib::MP4::Item(static_cast<int>(value));
            return true;
        }
        case MP4NumericKind::None:
            out = TagLib::MP4::Item(
                TagLib::String(text, TagLib::String::UTF8));
            return true;
    }
    return false;
}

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
 * valid item; an unmapped 4CC needs a value its handler can construct.
 */
inline bool validate_mp4_atom_edit(const MP4AtomEdit& edit) {
    if (edit.key.empty()) return false;
    if (edit.type < 0 || edit.type > 255) return false;
    for (const auto& value : edit.values) {
        if (value.size() > kMp4ItemValueLimit) return false;
    }
    const TagLib::String atom(edit.key, TagLib::String::UTF8);
    if (edit.key.size() >= 4 && edit.key.compare(0, 4, "----") == 0) {
        // TagLib routes every name starting with "----" to renderFreeForm,
        // which splits on ':' and requires exactly three segments. Reserve the
        // bare "----" marker (and any non-freeform "----x" name): it vanishes
        // at render. A "----:mean:name" key keeps the historical empty-part
        // tolerance for atoms already present in real files.
        if (!is_mp4_freeform_atom(edit.key)) return false;
        const size_t sep = edit.key.find(':', 5);
        if (sep == std::string::npos) return false;
        return edit.key.find(':', sep + 1) == std::string::npos;
    }
    if (static const MP4ItemTypeProbe probe; probe.isComplex(atom)) {
        return false;
    }
    if (edit.values.empty()) return true;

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
    TagLib::MP4::Item item;
    return make_unmapped_mp4_item(atom, edit.values.front(), item);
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
 * - an unmapped 4CC builds the native item TagLib's handler names (UInt,
 *   LongLong, Byte, Bool, Int, or text) with range validation.
 *
 * Returns false, leaving the tag untouched, for a Covr/Stem atom or an edit
 * whose values its handler cannot represent: a string API cannot express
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

    // An unmapped 4CC: the handler decides the native item type with strict
    // range validation; others are text items.
    TagLib::MP4::Item item;
    if (!make_unmapped_mp4_item(atom, edit.values.front(), item)) return false;
    tag->setItem(atom, item);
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

}  // namespace taglib_wasm
