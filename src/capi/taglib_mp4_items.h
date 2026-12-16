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
#include <cstring>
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

/** One exact-name MP4 item: the atom 4CC and its string form. */
struct MP4ItemValue {
    std::string name;
    std::string value;
};

/** The raw item-type string form used by both bindings. */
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
            // string form.
            return std::string();
    }
}

/**
 * The string form `getMP4Item()` reports, shared by both bindings: mapped
 * 4CC atoms render through TagLib's own itemToProperty; unmapped/freeform
 * atoms use the raw item-type switch.
 */
inline std::string mp4_item_string(const TagLib::MP4::ItemFactory* factory,
                                   const TagLib::String& atom,
                                   const TagLib::MP4::Item& item) {
    const TagLib::ByteVector rawName = atom.data(TagLib::String::Latin1);
    const bool freeform =
        rawName.size() >= 5 && std::memcmp(rawName.data(), "----:", 5) == 0;
    if (factory != nullptr && !freeform &&
        !factory->propertyKeyForName(rawName).isEmpty()) {
        // TagLib's itemToProperty formats UInt through String::number(int),
        // which truncates values above INT_MAX on wasm32; the raw UInt form
        // uses toUInt() directly with the full 32-bit width.
        if (item.type() == TagLib::MP4::Item::Type::UInt) {
            return mp4_item_value_string(item);
        }
        const auto parsed = factory->itemToProperty(rawName, item);
        return parsed.second.isEmpty() ? std::string()
                                       : parsed.second.front().to8Bit(true);
    }
    return mp4_item_value_string(item);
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
        // Every non-freeform item is listed, even one with no string form and
        // no property key (covers, pairs): the map's EXISTENCE is what the
        // read-side exact-atom checks need, and dropping those entries made a
        // present atom read as absent.
        items.emplace_back(name, mp4_item_string(factory, atom, item));
    }
    return items;
}

/** TagLib's item handler type for an atom. */
enum class MP4HandlerKind {
    Unknown,
    FreeForm,
    IntPair,
    IntPairNoTrailing,
    Bool,
    Int,
    TextOrInt,
    UInt,
    LongLong,
    Byte,
    Gnre,
    Covr,
    Stem,
    TextImplicit,
    Text,
};

/**
 * TagLib's item factory keys a handler by the atom's RAW bytes; the exact-atom
 * setter uses the same probe to build the item representation the atom
 * actually takes instead of guessing from the value's spelling.
 */
class MP4ItemTypeProbe : public TagLib::MP4::ItemFactory {
public:
    MP4HandlerKind handlerKind(const TagLib::String& name) const {
        using enum TagLib::MP4::ItemFactory::ItemHandlerType;
        switch (handlerTypeForName(name.data(TagLib::String::Latin1))) {
            case FreeForm:
                return MP4HandlerKind::FreeForm;
            case IntPair:
                return MP4HandlerKind::IntPair;
            case IntPairNoTrailing:
                return MP4HandlerKind::IntPairNoTrailing;
            case Bool:
                return MP4HandlerKind::Bool;
            case Int:
                return MP4HandlerKind::Int;
            case TextOrInt:
                return MP4HandlerKind::TextOrInt;
            case UInt:
                return MP4HandlerKind::UInt;
            case LongLong:
                return MP4HandlerKind::LongLong;
            case Byte:
                return MP4HandlerKind::Byte;
            case Gnre:
                return MP4HandlerKind::Gnre;
            case Covr:
                return MP4HandlerKind::Covr;
            case Stem:
                return MP4HandlerKind::Stem;
            case TextImplicit:
                return MP4HandlerKind::TextImplicit;
            case Text:
                return MP4HandlerKind::Text;
            case Unknown:
                break;
        }
        return MP4HandlerKind::Unknown;
    }

    /** CoverArt/Stem atoms hold structured items, never a string item. */
    bool isComplex(const TagLib::String& name) const {
        const MP4HandlerKind kind = handlerKind(name);
        return kind == MP4HandlerKind::Covr || kind == MP4HandlerKind::Stem;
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
 * \a text with a decimal fraction dropped ("120.5" -> "120"), so an integer
 * atom stores the whole part (ADR-010's accepted BPM normalization). Text that
 * is not a plain decimal is returned unchanged and fails the integer parse.
 */
inline std::string mp4_whole_part(const std::string& text) {
    const size_t dot = text.find('.');
    if (dot == std::string::npos || dot == 0 || dot + 1 == text.size()) {
        return text;
    }
    for (size_t i = dot + 1; i < text.size(); ++i) {
        if (text[i] < '0' || text[i] > '9') return text;
    }
    return text.substr(0, dot);
}

/**
 * A boolean atom's value: "true"/"false" by name, else a nonzero number.
 * DELETE when tests/capi_taglib_guards.test.cpp reports that TagLib's
 * itemFromProperty stores "true" as 1.
 */
inline bool mp4_bool_value(const std::string& text) {
    std::string lower;
    for (char c : text) {
        lower.push_back(c >= 'A' && c <= 'Z' ? static_cast<char>(c + 32) : c);
    }
    if (lower == "true" || lower == "yes") return true;
    if (lower == "false" || lower == "no") return false;
    return TagLib::String(text, TagLib::String::UTF8).toInt() != 0;
}

/**
 * Construct the native item for an exact-atom edit, validated against the
 * representation the atom's handler actually serializes:
 * - Int/Gnre render via static_cast<short> (ByteVector::fromShort), so only
 *   the signed-short range survives a save;
 * - UInt uses the full 32-bit unsigned range through the native UInt
 *   constructor (TagLib's property path parses through signed toInt);
 * - IntPair stores two signed shorts;
 * - LongLong and Byte use their native widths.
 */
inline bool make_exact_mp4_item(const std::string& text, MP4HandlerKind kind,
                                TagLib::MP4::Item& out) {
    constexpr auto shortMin = std::numeric_limits<short>::min();
    constexpr auto shortMax = std::numeric_limits<short>::max();
    constexpr auto uintMax = std::numeric_limits<unsigned int>::max();
    constexpr auto longLongMin = std::numeric_limits<long long>::min();
    constexpr auto longLongMax = std::numeric_limits<long long>::max();
    switch (kind) {
        case MP4HandlerKind::Byte: {
            unsigned long long value = 0;
            if (!parse_mp4_unsigned_decimal(text, 255, value)) return false;
            out = TagLib::MP4::Item(static_cast<unsigned char>(value));
            return true;
        }
        case MP4HandlerKind::Int:
        case MP4HandlerKind::Gnre: {
            long long value = 0;
            if (!parse_mp4_signed_decimal(mp4_whole_part(text), shortMin,
                                          shortMax, value))
                return false;
            out = TagLib::MP4::Item(static_cast<int>(value));
            return true;
        }
        case MP4HandlerKind::UInt: {
            unsigned long long value = 0;
            if (!parse_mp4_unsigned_decimal(
                    text, static_cast<unsigned long long>(uintMax), value))
                return false;
            out = TagLib::MP4::Item(static_cast<unsigned int>(value));
            return true;
        }
        case MP4HandlerKind::LongLong: {
            long long value = 0;
            if (!parse_mp4_signed_decimal(text, longLongMin, longLongMax,
                                          value))
                return false;
            out = TagLib::MP4::Item(static_cast<long long>(value));
            return true;
        }
        case MP4HandlerKind::IntPair:
        case MP4HandlerKind::IntPairNoTrailing: {
            const size_t slash = text.find('/');
            const std::string first =
                slash == std::string::npos ? text : text.substr(0, slash);
            const std::string second =
                slash == std::string::npos ? std::string()
                                           : text.substr(slash + 1);
            long long firstValue = 0;
            long long secondValue = 0;
            if (!parse_mp4_signed_decimal(first, shortMin, shortMax,
                                          firstValue))
                return false;
            if (!second.empty() &&
                !parse_mp4_signed_decimal(second, shortMin, shortMax,
                                          secondValue))
                return false;
            out = TagLib::MP4::Item(static_cast<int>(firstValue),
                                    static_cast<int>(secondValue));
            return true;
        }
        case MP4HandlerKind::Bool:
            // TagLib's itemFromProperty reads toInt() != 0, so "true" stored 0
            // and silently inverted the flag (taglib-6ubi.6).
            out = TagLib::MP4::Item(mp4_bool_value(text));
            return true;
        case MP4HandlerKind::TextOrInt:
        case MP4HandlerKind::TextImplicit:
        case MP4HandlerKind::Text:
        case MP4HandlerKind::Unknown: {
            TagLib::StringList values;
            values.append(TagLib::String(text, TagLib::String::UTF8));
            out = TagLib::MP4::Item(values);
            return true;
        }
        case MP4HandlerKind::FreeForm:
        case MP4HandlerKind::Covr:
        case MP4HandlerKind::Stem:
            return false;
    }
    return false;
}

/** One exact-name atom edit: the key, its AtomDataType, and its data values. */
struct MP4AtomEdit {
    std::string key;
    int type = static_cast<int>(TagLib::MP4::TypeUTF8);
    std::vector<TagLib::ByteVector> values;
};

enum class MP4EditAction {
    Remove,
    FreeForm,
    SetItem,
};

/** A validated exact-atom edit with its item constructed once. */
struct PreparedMP4AtomEdit {
    const MP4AtomEdit* edit = nullptr;
    MP4EditAction action = MP4EditAction::Remove;
    TagLib::MP4::Item item;
};

/**
 * Validate one atom edit and construct the native item to commit, without
 * mutating the tag (ADR-010 decision 4: a well-formed log is validated in full
 * before any edit replays).
 *
 * A removal is valid for every non-complex atom. A Covr/Stem atom is never
 * representable as a string item — not even its removal, which would destroy
 * the atom's structured payload — so it is rejected before the empty-values
 * branch. A mapped 4CC needs exactly one value; an unmapped 4CC needs a value
 * its handler can construct in its exact serialized width.
 */
inline bool prepare_mp4_atom_edit(const MP4AtomEdit& edit,
                                  PreparedMP4AtomEdit& out) {
    if (edit.key.empty()) return false;
    if (edit.key.find('\0') != std::string::npos) return false;
    if (edit.type < 0 || edit.type > 255) return false;
    for (const auto& value : edit.values) {
        if (value.size() > kMp4ItemValueLimit) return false;
    }
    out.edit = &edit;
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
        if (edit.key.find(':', sep + 1) != std::string::npos) return false;
        out.action = edit.values.empty() ? MP4EditAction::Remove
                                         : MP4EditAction::FreeForm;
        return true;
    }
    // The legacy numeric `gnre` atom folds into `©gen` on parse, so an exact
    // string-item write cannot round-trip: reject it at the same layer as the
    // other non-string atoms instead of creating a numeric item.
    if (edit.key == "gnre") return false;
    static const MP4ItemTypeProbe probe;
    if (probe.isComplex(atom)) return false;
    if (edit.values.empty()) {
        out.action = MP4EditAction::Remove;
        return true;
    }

    auto const* factory = TagLib::MP4::ItemFactory::instance();
    if (const TagLib::String property = factory->propertyKeyForName(
            atom.data(TagLib::String::Latin1));
        !property.isEmpty() && edit.values.size() != 1) {
        return false;
    }
    const TagLib::ByteVector& value = edit.values.front();
    const std::string text(value.data(), static_cast<size_t>(value.size()));
    if (!make_exact_mp4_item(text, probe.handlerKind(atom), out.item)) {
        return false;
    }
    out.action = MP4EditAction::SetItem;
    return true;
}

/** Apply one prepared edit; false only for an unexpected null tag. */
inline bool apply_prepared_mp4_atom_edit(
    TagLib::MP4::Tag* tag, const PreparedMP4AtomEdit& prepared) {
    if (tag == nullptr || prepared.edit == nullptr) return false;
    const MP4AtomEdit& edit = *prepared.edit;
    const TagLib::String atom(edit.key, TagLib::String::UTF8);
    switch (prepared.action) {
        case MP4EditAction::Remove:
            tag->removeItem(atom);
            return true;
        case MP4EditAction::FreeForm:
            tag->setItem(atom, make_mp4_freeform_item(edit.type, edit.values));
            return true;
        case MP4EditAction::SetItem:
            tag->setItem(atom, prepared.item);
            // The native byte is the MP4 advisory; Apple's text spelling of it
            // would read back as a second, stale advisory.
            if (edit.key == "rtng") {
                tag->removeItem(
                    TagLib::String("----:com.apple.iTunes:ITUNESADVISORY"));
            }
            return true;
    }
    return false;
}

/**
 * Apply one atom edit (ADR-010 decision 3), shared by both item setters and
 * the WASI replay.
 *
 * - no values removes exactly the named atom;
 * - a `----:` key builds one entry of the typed freeform list;
 * - a non-freeform 4CC builds the exact native item its handler serializes,
 *   with range validation against the persisted width.
 *
 * Returns false, leaving the tag untouched, for a Covr/Stem atom or an edit
 * whose values its handler cannot represent: a string API cannot express
 * those, and silently storing something else is the defect this primitive
 * prevents. No C++ throw crosses the boundary.
 */
inline bool apply_mp4_atom_edit(TagLib::MP4::Tag* tag,
                                const MP4AtomEdit& edit) {
    if (tag == nullptr) return false;
    PreparedMP4AtomEdit prepared;
    if (!prepare_mp4_atom_edit(edit, prepared)) return false;
    return apply_prepared_mp4_atom_edit(tag, prepared);
}

/** Replay a validated log atom by atom; false aborts the save before it writes. */
inline bool replay_mp4_atom_edits(
    TagLib::File* file, const std::vector<MP4AtomEdit>& edits) {
    if (edits.empty()) return true;
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return false;
    std::vector<PreparedMP4AtomEdit> prepared;
    prepared.reserve(edits.size());
    for (const auto& edit : edits) {
        PreparedMP4AtomEdit entry;
        if (!prepare_mp4_atom_edit(edit, entry)) return false;
        prepared.push_back(std::move(entry));
    }
    for (const auto& entry : prepared) {
        if (!apply_prepared_mp4_atom_edit(mp4->tag(), entry)) return false;
    }
    return true;
}

}  // namespace taglib_wasm
