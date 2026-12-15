/**
 * @fileoverview MP4 written-property application (taglib-6ubi.22).
 *
 * The save boundary ships a DELTA: only fields the caller explicitly wrote
 * reach this applier. TagLib's `MP4::Tag::setProperties()` is replace-style —
 * it erases every item whose property is absent from the incoming map — so it
 * cannot be used for a delta: an untouched atom would be rewritten or deleted.
 * This applies exactly the named fields and leaves every other atom on the file
 * untouched. It also owns the freeform atom rules the write implies: stale text
 * spellings of a written field are removed (aliases, case variants, cleared
 * twins), typed atoms are preserved on a clear, and a mixed-case text freeform
 * keeps its spelling by resolving the exact destination BEFORE the write.
 *
 * The live item map + TagLib's ItemFactory are the authority. There is no
 * post-write rename pass: existing typed or unrelated atoms are never candidates
 * for spelling repair.
 */
#pragma once

#include <mp4file.h>
#include <mp4item.h>
#include <mp4itemfactory.h>
#include <mp4tag.h>
#include <tfile.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>

#include <cctype>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "taglib_intpair.h"
#include "taglib_mp4_advisory.h"
#include "taglib_mp4_atoms.h"
#include "taglib_mp4_freeform.h"

namespace taglib_wasm {

enum class MP4WriteKind {
    PropertyMap,
    TypedSetter,
    SingleProperty,
    Comment,
};

inline MP4WriteKind mp4_write_kind_from_string(const std::string& kind) {
    if (kind == "typedSetter") return MP4WriteKind::TypedSetter;
    if (kind == "singleProperty") return MP4WriteKind::SingleProperty;
    if (kind == "comment") return MP4WriteKind::Comment;
    return MP4WriteKind::PropertyMap;
}

inline std::string mp4_ascii_upper(std::string value) {
    for (char& ch : value) {
        if (ch >= 'a' && ch <= 'z') ch = static_cast<char>(ch - 32);
    }
    return value;
}

/**
 * Resolve legacy MP4 freeform atom spellings and public property aliases to
 * the canonical TagLib property key. An unknown atom keeps its own name and
 * stays untouched.
 */
inline std::string canonical_mp4_property_key(const std::string& key) {
    const std::string upper = mp4_ascii_upper(key);
    static constexpr const char* kAliases[][2] = {
        {"ALBUM ARTIST", "ALBUMARTIST"},
        {"ALBUM_ARTIST", "ALBUMARTIST"},
        {"ORGANIZATION", "LABEL"},
        {"UPC", "BARCODE"},
        {"EAN", "BARCODE"},
        {"GTIN", "BARCODE"},
        {"TOTALTRACKS", "TRACKTOTAL"},
        {"TOTALDISCS", "DISCTOTAL"},
        {"MUSICBRAINZ_ALBUMTYPE", "RELEASETYPE"},
        {"MUSICBRAINZ ALBUM TYPE", "RELEASETYPE"},
        {"MUSICBRAINZ_ALBUMSTATUS", "RELEASESTATUS"},
        {"MUSICBRAINZ ALBUM STATUS", "RELEASESTATUS"},
        {"CONTENTADVISORY", "ITUNESADVISORY"},
        {"EXPLICIT", "ITUNESADVISORY"},
        {"MUSICBRAINZ TRACK ID", "MUSICBRAINZ_TRACKID"},
        {"MUSICBRAINZ ARTIST ID", "MUSICBRAINZ_ARTISTID"},
        {"MUSICBRAINZ ALBUM ID", "MUSICBRAINZ_ALBUMID"},
        {"MUSICBRAINZ ALBUM ARTIST ID", "MUSICBRAINZ_ALBUMARTISTID"},
        {"MUSICBRAINZ RELEASE GROUP ID", "MUSICBRAINZ_RELEASEGROUPID"},
        {"MUSICBRAINZ RELEASE TRACK ID", "MUSICBRAINZ_RELEASETRACKID"},
        {"MUSICBRAINZ WORK ID", "MUSICBRAINZ_WORKID"},
        {"MUSICBRAINZ ALBUM RELEASE COUNTRY", "RELEASECOUNTRY"},
        {"ACOUSTID FINGERPRINT", "ACOUSTID_FINGERPRINT"},
        {"ACOUSTID ID", "ACOUSTID_ID"},
    };
    for (const auto& [alias, canonical] : kAliases) {
        if (upper == alias) return canonical;
    }
    return upper;
}

inline bool is_mp4_alias_spelling(const std::string& key) {
    return canonical_mp4_property_key(key) != mp4_ascii_upper(key);
}

/** Effective text-ness matches the read snapshot's freeform type inference. */
inline bool mp4_is_text_freeform_item(const TagLib::MP4::Item& item) {
    if (item.type() != TagLib::MP4::Item::Type::StringList) return false;
    const auto type = item.atomDataType();
    return type == TagLib::MP4::TypeUTF8 ||
           type == TagLib::MP4::TypeUndefined;
}

/** The canonical property field a freeform atom name belongs to. */
inline std::string mp4_freeform_atom_field(
    const TagLib::MP4::ItemFactory* factory, const std::string& atom) {
    if (!atom.starts_with("----:")) return {};
    const TagLib::String atomName(atom, TagLib::String::UTF8);
    const TagLib::String property = factory->propertyKeyForName(
        atomName.data(TagLib::String::Latin1));
    if (!property.isEmpty()) {
        return canonical_mp4_property_key(property.to8Bit(true));
    }
    std::string mean;
    std::string name;
    if (!split_mp4_freeform_atom(atom, mean, name)) return {};
    return canonical_mp4_property_key(name);
}

/**
 * Resolve the exact physical atom a property write targets, before writing.
 *
 * - A standard TITLE/TRACKNUMBER/... destination is the factory atom.
 * - A caller-supplied exact freeform name (the `_mp4ItemNames` directive)
 *   wins when it names this field.
 * - Otherwise an EXISTING TEXT freeform atom whose spelling differs only by
 *   case from the factory name keeps its casing. Typed/binary atoms and
 *   punctuation variants are never destination candidates.
 */
inline TagLib::String mp4_resolve_destination_atom(
    const TagLib::MP4::Tag* tag, const TagLib::MP4::ItemFactory* factory,
    const std::string& field, const TagLib::String& base,
    const std::vector<std::string>& extra_names) {
    const std::string baseText = base.to8Bit(true);
    if (!baseText.starts_with("----:")) return base;
    std::string baseMean;
    std::string baseName;
    if (!split_mp4_freeform_atom(baseText, baseMean, baseName)) return base;

    for (const auto& extra : extra_names) {
        if (!extra.starts_with("----:")) continue;
        std::string extraMean;
        std::string extraName;
        if (!split_mp4_freeform_atom(extra, extraMean, extraName)) continue;
        // The namespace is case-sensitive: an atom in a foreign mean is
        // never a destination for this field, whatever its name casing.
        if (extraMean != baseMean) continue;
        if (mp4_freeform_atom_field(factory, extra) == field) {
            return TagLib::String(extra, TagLib::String::UTF8);
        }
    }

    const std::string baseUpperName = mp4_ascii_upper(baseName);
    int matches = 0;
    TagLib::String candidate;
    for (const auto& [atomKey, item] : tag->itemMap()) {
        if (!mp4_is_text_freeform_item(item)) continue;
        const std::string atom = atomKey.to8Bit(true);
        if (!atom.starts_with("----:")) continue;
        std::string mean;
        std::string name;
        if (!split_mp4_freeform_atom(atom, mean, name)) continue;
        if (mean != baseMean) continue;
        // Only the freeform NAME folds case; the namespace must match exactly.
        if (mp4_ascii_upper(name) != baseUpperName) continue;
        matches++;
        candidate = atomKey;
    }
    if (matches == 1 && candidate.to8Bit(true) != baseText) return candidate;
    return base;
}

/** One existing Apple text freeform atom and the property field it belongs to. */
struct MP4TextFreeformAtom {
    TagLib::String key;
    std::string field;
    bool owned;
};

/**
 * Remove stale TEXT freeform atoms a property write supersedes:
 * - a written field removes every owned spelling (alias/case variants);
 * - a cleared field also removes derived twins on property-map/comment clears
 *   (typed setters are field-level and leave a twin alone);
 * - typed atoms are never touched here.
 */
inline void clean_written_freeform_atoms(
    TagLib::MP4::Tag* tag, const TagLib::PropertyMap& effective,
    TagLib::MP4::ItemFactory const* factory, MP4WriteKind kind) {
    std::vector<MP4TextFreeformAtom> atoms;
    for (const auto& [atomKey, item] : tag->itemMap()) {
        const std::string atom = atomKey.to8Bit(true);
        if (!atom.starts_with(MP4_FREEFORM_PREFIX)) continue;
        std::string mean;
        std::string name;
        if (!split_mp4_freeform_atom(atom, mean, name)) continue;
        if (!mp4_is_text_freeform_item(item)) continue;
        const TagLib::ByteVector atomBytes =
            TagLib::String(atom, TagLib::String::UTF8)
                .data(TagLib::String::Latin1);
        const TagLib::String property = factory->propertyKeyForName(atomBytes);
        const std::string propertyText = property.to8Bit(true);
        if (propertyText.empty()) continue;
        const std::string upper = mp4_ascii_upper(propertyText);
        const TagLib::ByteVector rebuiltBytes = factory->nameForPropertyKey(
            TagLib::String(upper, TagLib::String::UTF8));
        const std::string rebuilt(rebuiltBytes.data(), rebuiltBytes.size());
        const std::size_t prefixSize =
            std::string_view(MP4_FREEFORM_PREFIX).size();
        const std::string upperTwin =
            std::string(MP4_FREEFORM_PREFIX) +
            mp4_ascii_upper(atom.substr(prefixSize));
        const bool owned =
            atom == rebuilt || rebuilt == upperTwin ||
            is_mp4_alias_spelling(propertyText) ||
            is_mp4_alias_spelling(upper);
        atoms.push_back(
            {atomKey, canonical_mp4_property_key(upper), owned});
    }

    struct WrittenField {
        std::string field;
        bool cleared;
    };
    std::vector<WrittenField> written;
    for (const auto& [key, values] : effective) {
        bool cleared = values.isEmpty();
        if (kind == MP4WriteKind::TypedSetter && !cleared) {
            cleared = true;
            for (const auto& value : values) {
                if (!value.isEmpty()) {
                    cleared = false;
                    break;
                }
            }
        }
        written.push_back(
            {canonical_mp4_property_key(key.to8Bit(true)), cleared});
    }

    for (const auto& atom : atoms) {
        const WrittenField* writtenField = nullptr;
        for (const auto& candidate : written) {
            if (candidate.field == atom.field) {
                writtenField = &candidate;
                break;
            }
        }
        if (writtenField == nullptr) continue;
        const bool remove =
            writtenField->cleared
                ? (atom.owned || kind != MP4WriteKind::TypedSetter)
                : atom.owned;
        if (remove) tag->removeItem(atom.key);
    }
}

/** One resolved property write: exact destination + item (or clear). */
struct MP4ResolvedAtomWrite {
    TagLib::String destination;
    TagLib::MP4::Item item;
    bool clear = false;
    bool valid = false;
};

/**
 * Resolve every named field's exact destination atom BEFORE any cleanup runs:
 * cleanup removes the stale text spelling that supplied a mixed-case name, so
 * the destination has to be chosen from the live item map first.
 */
inline std::vector<MP4ResolvedAtomWrite> resolve_mp4_property_writes(
    const TagLib::MP4::Tag* tag, const TagLib::PropertyMap& effective,
    TagLib::MP4::ItemFactory const* factory,
    const std::vector<std::string>& extra_names) {
    std::vector<MP4ResolvedAtomWrite> resolved;
    for (const auto& [key, values] : effective) {
        const std::string field =
            canonical_mp4_property_key(key.to8Bit(true));
        const TagLib::String canonicalKey(field, TagLib::String::UTF8);
        const auto [baseBytes, item] =
            factory->itemFromProperty(canonicalKey, values);
        if (baseBytes.isEmpty()) continue;
        const TagLib::String base(baseBytes);
        if (values.isEmpty()) {
            resolved.push_back({base, TagLib::MP4::Item(), true, true});
            continue;
        }
        const TagLib::String destination = mp4_resolve_destination_atom(
            tag, factory, field, base, extra_names);
        resolved.push_back(
            {destination, item, false, item.isValid()});
    }
    return resolved;
}

/** Apply the pre-resolved property atoms; no replace-style setProperties. */
inline void write_written_property_atoms(
    TagLib::MP4::Tag* tag,
    const std::vector<MP4ResolvedAtomWrite>& resolved) {
    for (const auto& write : resolved) {
        if (!write.valid) continue;
        if (write.clear) {
            // A property clear never removes a TYPED freeform atom: the
            // PropertyMap cannot represent it (taglib-6ubi.19), so only the
            // string/standard item the property maps to is cleared.
            const std::string baseText = write.destination.to8Bit(true);
            if (!baseText.starts_with("----:")) {
                tag->removeItem(write.destination);
                continue;
            }
            const auto& items = tag->itemMap();
            const auto existing = items.find(write.destination);
            if (existing == items.end() ||
                mp4_is_text_freeform_item(existing->second)) {
                tag->removeItem(write.destination);
            }
            continue;
        }
        tag->setItem(write.destination, write.item);
    }
}

inline void apply_mp4_written_properties(
    TagLib::File* file, TagLib::PropertyMap props,
    const std::vector<std::string>& extra_names,
    MP4WriteKind kind = MP4WriteKind::PropertyMap, bool typedDate = false) {
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return;
    auto* tag = mp4->tag();
    if (props.isEmpty() && extra_names.empty()) return;

    // A typed date edit supersedes a legacy YEAR freeform twin; a raw DATE
    // delta leaves the omitted YEAR key untouched.
    if (typedDate && props.contains("DATE") && !props.contains("YEAR")) {
        props["YEAR"] = TagLib::StringList();
    }

    const TagLib::PropertyMap original = props;
    if (kind == MP4WriteKind::TypedSetter ||
        kind == MP4WriteKind::SingleProperty) {
        preserve_mp4_pair_denominators(tag, props);
    }
    fold_mp4_pair_totals(tag, props);

    const TagLib::PropertyMap effective = normalize_advisory_write(file, props);
    auto const* factory = TagLib::MP4::ItemFactory::instance();
    // The advisory write owns the legacy freeform ITUNESADVISORY atom too: the
    // native rtng byte is the MP4 representation, so the freeform spelling is
    // dropped (any type, matching the property-surface advisory contract).
    if (props.contains("ITUNESADVISORY")) {
        tag->removeItem(TagLib::String(
            "----:com.apple.iTunes:ITUNESADVISORY", TagLib::String::UTF8));
    }
    // The folded write map no longer names a total that became part of a pair;
    // keep the caller's original fields for physical cleanup so a stale text
    // TRACKTOTAL/DISCTOTAL atom is still removed.
    const auto resolved =
        resolve_mp4_property_writes(tag, effective, factory, extra_names);
    TagLib::PropertyMap cleanup = props;
    for (const auto& [key, values] : original) {
        if (!cleanup.contains(key)) cleanup[key] = values;
    }
    clean_written_freeform_atoms(tag, cleanup, factory, kind);
    write_written_property_atoms(tag, resolved);

    if (props.contains("GENRE")) {
        tag->removeItem(TagLib::String("gnre", TagLib::String::UTF8));
    }
}

}  // namespace taglib_wasm
