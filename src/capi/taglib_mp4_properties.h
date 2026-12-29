/**
 * @fileoverview A property edit applied to an MP4 tag, atom by atom.
 *
 * THE TAGLIB BEHAVIOR. MP4::Tag::setProperties() is replace-style: it removes
 * every item whose property the map does not name, and recreates the rest
 * through ItemFactory (mp4tag.cpp). A read-modify-write of one field therefore
 * rewrote or deleted atoms TagLib's map cannot represent: a binary or typed
 * freeform atom (an integer BARCODE), a mixed-case spelling (Apple's
 * iTunNORM came back as an ITUNNORM twin), and the native rtng advisory byte,
 * which the map never reports.
 *
 * TagLib-Wasm applies each named key alone, with the atom TagLib's own
 * ItemFactory builds for it (itemFromProperty), and leaves every other atom
 * as it is:
 *   - the destination keeps an existing text atom's spelling (one match in
 *     the same mean, name compared without case), else the spelling the
 *     caller's edit names (PropertyEdit::mp4Atom), else the factory's;
 *   - every other text copy of the field goes, on a set as on a clear: the
 *     other case spellings of the atom (Mood beside MOOD) and the text atoms
 *     TagLib reads as the same field (a freeform TITLE beside ©nam). When a
 *     property is updated, every representation of it is (owner decision,
 *     2026-12-16, amending ADR-010's field-level typed setters). A typed or
 *     binary freeform atom is never removed by a property write or clear: the
 *     exact atom APIs edit those;
 *   - TRACKTOTAL/DISCTOTAL arrive already folded into the trkn/disk pair
 *     (taglib_pair_totals.h);
 *   - ITUNESADVISORY is the native rtng byte, and drops Apple's text
 *     ITUNESADVISORY atom (a foreign-mean one is another field);
 *   - a flag (cpil, pcst) written as "true" is yes, which the factory stores as 0;
 *   - a number is stored by the rules of the exact-atom API (make_exact_mp4_item).
 *     The factory reads it with String::toInt() and the atom cuts it to its width:
 *     a BPM of 70000 became 4464, "abc" and track "A1" became 0. An atom that
 *     cannot hold the new number stays as it is, and the edit is reported;
 *   - RATING is shown from 0 to 1, and stored in `rate` (taglib_rating_scales.h).
 *
 * A save drops a numeric gnre atom when the genre was edited (taglib_mp4_ilst.h).
 *
 * DELETE the rtng guard when tests/capi_taglib_guards.test.cpp reports that
 * TagLib's property map carries rtng.
 */
#pragma once

#include "taglib_mp4_freeform.h"
#include "taglib_mp4_items.h"
#include "taglib_rating_scales.h"

#include <mp4item.h>
#include <mp4itemfactory.h>
#include <mp4tag.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <map>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace taglib_wasm {

/** Per-key MP4 atom spellings a property edit names (PropertyEdit::mp4Atom). */
using Mp4AtomNames = std::map<TagLib::String, std::string>;

namespace mp4_properties_detail {

inline std::string ascii_upper(std::string value) {
    for (char& ch : value) {
        if (ch >= 'a' && ch <= 'z') ch = static_cast<char>(ch - 32);
    }
    return value;
}

/** A text freeform item, as the read snapshot classifies it. */
inline bool is_text_item(const TagLib::MP4::Item& item) {
    if (item.type() != TagLib::MP4::Item::Type::StringList) return false;
    const auto type = item.atomDataType();
    return type == TagLib::MP4::TypeUTF8 || type == TagLib::MP4::TypeUndefined;
}

/** The property key TagLib's factory reads \a atom as, upper-cased. */
inline std::string atom_field(const TagLib::MP4::ItemFactory* factory,
                              const TagLib::String& atom) {
    const TagLib::String key =
        factory->propertyKeyForName(atom.data(TagLib::String::Latin1));
    return ascii_upper(key.to8Bit(true));
}

/** \a atom split into its mean and upper-cased name; false if not freeform. */
inline bool split_upper(const std::string& atom, std::string& mean,
                        std::string& upperName) {
    std::string name;
    if (!split_mp4_freeform_atom(atom, mean, name)) return false;
    upperName = ascii_upper(name);
    return true;
}

/**
 * The spellings one set's destination may take: the factory's \a base, and
 * the spelling the caller's key table binds to this key (\a named, which the
 * factory may not know: "Acoustid Fingerprint" for ACOUSTID_FINGERPRINT). An
 * atom matches either when it is in the same mean and its name differs only
 * by case.
 */
struct Spellings {
    std::string mean;
    std::vector<std::string> upperNames;

    bool matches(const std::string& atom) const {
        std::string atomMean;
        std::string upperName;
        if (!split_upper(atom, atomMean, upperName) || atomMean != mean) {
            return false;
        }
        for (const auto& candidate : upperNames) {
            if (candidate == upperName) return true;
        }
        return false;
    }
};

inline bool spellings_of(const TagLib::String& base, const std::string& named,
                         Spellings& out) {
    std::string upperName;
    if (!split_upper(base.to8Bit(true), out.mean, upperName)) return false;
    out.upperNames = {upperName};
    std::string namedMean;
    std::string namedUpper;
    if (!named.empty() && split_upper(named, namedMean, namedUpper) &&
        namedMean == out.mean) {
        out.upperNames.push_back(namedUpper);
    }
    return true;
}

/** Whether \a atom's freeform name has no lower-case letter. */
inline bool name_is_all_caps(const std::string& atom) {
    std::string mean;
    std::string name;
    if (!split_mp4_freeform_atom(atom, mean, name)) return false;
    return name == ascii_upper(name);
}

/**
 * The exact atom a set writes. The preferred spelling is the caller's named
 * one, else \a base. A unique existing text atom in one of the spellings
 * keeps its own, unless it is an all-caps form of a mixed-case preferred
 * spelling: that is TagLib's upper-cased property key leaking into the atom
 * (REPLAYGAIN_TRACK_GAIN for replaygain_track_gain), not a deliberate one
 * (Mood, Picard's "Acoustid Fingerprint").
 */
inline TagLib::String destination_atom(const TagLib::MP4::Tag* tag,
                                       const TagLib::String& base,
                                       const std::string& named) {
    Spellings spellings;
    if (!spellings_of(base, named, spellings)) return base;
    const TagLib::String preferred = spellings.upperNames.size() > 1
                                         ? TagLib::String(named, TagLib::String::UTF8)
                                         : base;
    int matches = 0;
    TagLib::String existing;
    for (const auto& [atomKey, item] : tag->itemMap()) {
        if (is_text_item(item) && spellings.matches(atomKey.to8Bit(true))) {
            ++matches;
            existing = atomKey;
        }
    }
    if (matches != 1) return preferred;
    if (name_is_all_caps(existing.to8Bit(true)) &&
        !name_is_all_caps(preferred.to8Bit(true))) {
        return preferred;
    }
    return existing;
}

/** Remove the text atoms in any of the set's spellings except \a keep. */
inline void remove_case_variants(TagLib::MP4::Tag* tag, const TagLib::String& base,
                                 const std::string& named,
                                 const TagLib::String& keep) {
    Spellings spellings;
    if (!spellings_of(base, named, spellings)) return;
    std::vector<TagLib::String> doomed;
    for (const auto& [atomKey, item] : tag->itemMap()) {
        if (atomKey != keep && is_text_item(item) &&
            spellings.matches(atomKey.to8Bit(true))) {
            doomed.push_back(atomKey);
        }
    }
    for (const auto& atom : doomed) tag->removeItem(atom);
}

/**
 * Remove the text freeform atoms in Apple's mean that TagLib reads as \a field, also
 * those with a colon in their name.
 */
inline void remove_text_spellings(TagLib::MP4::Tag* tag,
                                  const TagLib::MP4::ItemFactory* factory,
                                  const std::string& field) {
    std::vector<TagLib::String> doomed;
    for (const auto& [atomKey, item] : tag->itemMap()) {
        if (is_text_item(item) && atomKey.startsWith("----:com.apple.iTunes:") &&
            atom_field(factory, atomKey) == field) {
            doomed.push_back(atomKey);
        }
    }
    for (const auto& atom : doomed) tag->removeItem(atom);
}

/** The first non-empty value, or "". */
inline TagLib::String first_value(const TagLib::StringList& values) {
    for (const auto& value : values) {
        if (!value.isEmpty()) return value;
    }
    return {};
}

/** \a text without the white space around a number or around a pair's slash. */
inline std::string number_text(const TagLib::String& text) {
    const int slash = text.find("/");
    if (slash < 0) return text.stripWhiteSpace().to8Bit(true);
    return (text.substr(0, slash).stripWhiteSpace() + "/" +
            text.substr(slash + 1).stripWhiteSpace()).to8Bit(true);
}

inline constexpr const char* kAdvisory = "ITUNESADVISORY";

/** The atom and item that take \a values for \a key; no item where none can. */
struct PropertyItem {
    TagLib::String atom;
    std::optional<TagLib::MP4::Item> item;
    /** Whether the item is a text list, which holds every value. */
    bool isText = false;
};

/**
 * Whether TagLib writes \a atom for \a key, and reads it again: in the name of a freeform
 * atom, it garbles other letters than those of ASCII.
 */
inline bool is_writable_name(const TagLib::String& key, const TagLib::String& atom) {
    return !atom.startsWith("----:") || key.isAscii();
}

inline PropertyItem property_item(const TagLib::String& key,
                                  const TagLib::StringList& values) {
    static const MP4ItemTypeProbe probe;
    PropertyItem out;
    if (key == "RATING") {
        out.atom = kMp4RatingAtom;
        if (const auto rating = property_rating(values)) {
            out.item = mp4_rating_item(*rating);
        }
        return out;
    }
    if (key == kAdvisory) {
        out.atom = "rtng";
    } else {
        const auto [atom, item] =
            TagLib::MP4::ItemFactory::instance()->itemFromProperty(key, values);
        out.atom = TagLib::String(atom);
        if (out.atom.startsWith("----:") || item.type() ==
                                                TagLib::MP4::Item::Type::StringList) {
            out.isText = true;
            if (!atom.isEmpty() && is_writable_name(key, out.atom)) out.item = item;
            return out;
        }
    }
    if (out.atom.isEmpty()) return out;
    TagLib::MP4::Item item;
    if (make_exact_mp4_item(number_text(first_value(values)),
                            key == kAdvisory ? MP4HandlerKind::Byte
                                             : probe.handlerKind(out.atom),
                            item)) {
        out.item = item;
    }
    return out;
}

/** Write or clear the native rtng advisory byte. */
inline void write_advisory(TagLib::MP4::Tag* tag,
                           const TagLib::StringList& values) {
    const bool removes = first_value(values).isEmpty();
    const PropertyItem byte = property_item(kAdvisory, values);
    if (!removes && !byte.item) return;
    tag->removeItem(TagLib::String("----:com.apple.iTunes:ITUNESADVISORY"));
    if (removes) tag->removeItem(byte.atom);
    else tag->setItem(byte.atom, *byte.item);
}

}  // namespace mp4_properties_detail

/** Apply \a delta (an empty list removes) to \a tag; see the file comment. */
inline void apply_mp4_delta(TagLib::MP4::Tag* tag,
                            const TagLib::PropertyMap& delta,
                            const Mp4AtomNames& named) {
    using namespace mp4_properties_detail;
    const auto* factory = TagLib::MP4::ItemFactory::instance();
    TagLib::PropertyMap props = delta;
    if (const auto it = props.find(kAdvisory); it != props.end()) {
        write_advisory(tag, it->second);
        props.erase(kAdvisory);
    }
    for (const auto& [key, values] : props) {
        const PropertyItem made = property_item(
            key, values.isEmpty() ? TagLib::StringList("0") : values);
        const TagLib::String& base = made.atom;
        const std::string field = ascii_upper(key.to8Bit(true));
        if (values.isEmpty()) {
            // Also under a name that TagLib does not write (is_writable_name).
            remove_text_spellings(tag, factory, field);
            if (!base.startsWith("----:")) tag->removeItem(base);
            continue;
        }
        if (!made.item) continue;
        const auto namedIt = named.find(key);
        const std::string spelling =
            namedIt == named.end() ? std::string() : namedIt->second;
        const TagLib::String destination = destination_atom(tag, base, spelling);
        remove_text_spellings(tag, factory, field);
        remove_case_variants(tag, base, spelling, destination);
        tag->setItem(destination, *made.item);
    }
}

/**
 * Add what TagLib's MP4 properties() leaves out, the native rtng advisory byte, and
 * correct what it misreads: it takes an unsigned number above INT_MAX for a negative
 * one (mp4_item_string), and a rating in its own scale for one from 0 to 1.
 */
inline void merge_mp4_reads(const TagLib::MP4::Tag* tag, TagLib::PropertyMap& props) {
    if (tag == nullptr) return;
    const auto* factory = TagLib::MP4::ItemFactory::instance();
    for (const auto& [atom, item] : tag->itemMap()) {
        if (item.type() != TagLib::MP4::Item::Type::UInt) continue;
        const TagLib::String key =
            factory->propertyKeyForName(atom.data(TagLib::String::Latin1));
        if (props.contains(key)) {
            props[key] = TagLib::StringList(TagLib::String(mp4_item_value_string(item)));
        }
    }
    for (const char* atom : kMp4RatingAtoms) {
        const auto rating = mp4_atom_rating(tag, atom);
        if (!rating) continue;
        props["RATING"] = TagLib::StringList(TagLib::String(format_rating(*rating)));
        break;
    }
    if (tag->contains("rtng")) {
        props[mp4_properties_detail::kAdvisory] = TagLib::StringList(
            TagLib::String::number(tag->item("rtng").toByte()));
    }
}

}  // namespace taglib_wasm
