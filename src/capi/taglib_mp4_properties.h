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
 *   - TRACKTOTAL/DISCTOTAL fold into the trkn/disk pair;
 *   - ITUNESADVISORY is the native rtng byte, and drops Apple's text
 *     ITUNESADVISORY atom (a foreign-mean one is another field);
 *   - a GENRE write also removes the numeric gnre atom.
 *
 * DELETE the rtng and gnre guards when tests/capi_taglib_guards.test.cpp
 * reports that TagLib's property map carries rtng, or that TagLib drops gnre
 * beside a GENRE write itself.
 */
#pragma once

#include "taglib_mp4_freeform.h"

#include <mp4item.h>
#include <mp4itemfactory.h>
#include <mp4tag.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <map>
#include <string>
#include <vector>

namespace taglib_wasm {

/** Per-key MP4 atom spellings a property edit names (PropertyEdit::mp4Atom). */
using Mp4AtomNames = std::map<TagLib::String, std::string>;

namespace mp4_properties_detail {

inline constexpr const char* kAppleMean = "com.apple.iTunes";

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

/** Remove the text freeform atoms in Apple's mean that TagLib reads as \a field. */
inline void remove_text_spellings(TagLib::MP4::Tag* tag,
                                  const TagLib::MP4::ItemFactory* factory,
                                  const std::string& field) {
    std::vector<TagLib::String> doomed;
    for (const auto& [atomKey, item] : tag->itemMap()) {
        std::string mean;
        std::string name;
        if (!is_text_item(item) ||
            !split_mp4_freeform_atom(atomKey.to8Bit(true), mean, name) ||
            mean != kAppleMean) {
            continue;
        }
        if (atom_field(factory, atomKey) == field) doomed.push_back(atomKey);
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

/**
 * Fold a TRACKTOTAL/DISCTOTAL write into its number key, so it reaches the
 * trkn/disk pair: the number comes from the same edit, else the live pair
 * (never a freeform twin), else 0. An empty total leaves the number alone.
 */
inline void fold_pair_total(const TagLib::MP4::Tag* tag,
                            TagLib::PropertyMap& props, const char* numberKey,
                            const char* totalKey, const char* atom) {
    const auto totalIt = props.find(totalKey);
    if (totalIt == props.end()) return;
    const TagLib::String total = first_value(totalIt->second);
    props.erase(totalKey);
    if (total.isEmpty()) return;
    TagLib::String number;
    if (const auto numIt = props.find(numberKey); numIt != props.end()) {
        const TagLib::String value = first_value(numIt->second);
        if (value.find("/") != -1) return;
        number = value.isEmpty() ? TagLib::String("0") : value;
    } else {
        const auto& items = tag->itemMap();
        const auto it = items.find(atom);
        const int current =
            it != items.end() && it->second.type() == TagLib::MP4::Item::Type::IntPair
                ? it->second.toIntPair().first
                : 0;
        number = TagLib::String::number(current);
    }
    props[numberKey] = TagLib::StringList(number + "/" + total);
}

/** Write or clear the native rtng advisory byte. */
inline void write_advisory(TagLib::MP4::Tag* tag,
                           const TagLib::StringList& values) {
    tag->removeItem(TagLib::String("----:com.apple.iTunes:ITUNESADVISORY"));
    const TagLib::String value = first_value(values);
    if (value.isEmpty()) {
        tag->removeItem("rtng");
        return;
    }
    bool ok = false;
    const int byte = value.toInt(&ok);
    if (ok && byte >= 0 && byte <= 255) {
        tag->setItem("rtng", TagLib::MP4::Item(static_cast<unsigned char>(byte)));
    }
}

}  // namespace mp4_properties_detail

/** Apply \a delta (an empty list removes) to \a tag; see the file comment. */
inline void apply_mp4_delta(TagLib::MP4::Tag* tag,
                            const TagLib::PropertyMap& delta,
                            const Mp4AtomNames& named) {
    using namespace mp4_properties_detail;
    const auto* factory = TagLib::MP4::ItemFactory::instance();
    TagLib::PropertyMap props = delta;
    // A total's own field still loses its stale text spellings.
    std::vector<std::string> foldedTotals;
    for (const char* total : {"TRACKTOTAL", "DISCTOTAL"}) {
        if (props.contains(total)) foldedTotals.emplace_back(total);
    }
    fold_pair_total(tag, props, "TRACKNUMBER", "TRACKTOTAL", "trkn");
    fold_pair_total(tag, props, "DISCNUMBER", "DISCTOTAL", "disk");
    for (const auto& field : foldedTotals) remove_text_spellings(tag, factory, field);
    if (const auto it = props.find("ITUNESADVISORY"); it != props.end()) {
        write_advisory(tag, it->second);
        props.erase("ITUNESADVISORY");
    }
    for (const auto& [key, values] : props) {
        TagLib::StringList probe = values;
        if (probe.isEmpty()) probe.append(TagLib::String("x"));
        const auto [baseBytes, item] = factory->itemFromProperty(key, probe);
        if (baseBytes.isEmpty()) continue;
        const TagLib::String base(baseBytes);
        const std::string field = ascii_upper(key.to8Bit(true));
        if (values.isEmpty()) {
            remove_text_spellings(tag, factory, field);
            if (!base.to8Bit(true).starts_with("----:")) tag->removeItem(base);
            continue;
        }
        const auto namedIt = named.find(key);
        const std::string spelling =
            namedIt == named.end() ? std::string() : namedIt->second;
        const TagLib::String destination = destination_atom(tag, base, spelling);
        if (!item.isValid()) continue;
        remove_text_spellings(tag, factory, field);
        remove_case_variants(tag, base, spelling, destination);
        tag->setItem(destination, item);
    }
    if (delta.contains("GENRE")) tag->removeItem("gnre");
}

/** The native rtng advisory byte, reported under ITUNESADVISORY on read. */
inline void merge_mp4_advisory(const TagLib::MP4::Tag* tag,
                               TagLib::PropertyMap& props) {
    if (tag == nullptr || !tag->contains("rtng")) return;
    props["ITUNESADVISORY"] = TagLib::StringList(
        TagLib::String::number(tag->item("rtng").toByte()));
}

}  // namespace taglib_wasm
