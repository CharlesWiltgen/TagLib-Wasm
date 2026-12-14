/**
 * @fileoverview MP4 written-property application (taglib-6ubi.22).
 *
 * The save boundary ships a DELTA: only fields the caller explicitly wrote
 * reach this applier. TagLib's `MP4::Tag::setProperties()` is replace-style —
 * it erases every item whose property is absent from the incoming map — so it
 * cannot be used for a delta: an untouched atom would be rewritten or deleted.
 * This applies exactly the named fields (one item each) and leaves every other
 * atom on the file untouched. It also owns the freeform atom rules the write
 * implies: stale text spellings of a written field are removed (aliases,
 * case variants, cleared twins), typed atoms are preserved on a clear, and
 * mixed-case atom names are restored from captured names / caller-supplied
 * extra names. The live item map + TagLib's ItemFactory are the authority.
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

enum class MP4WriteKind { PropertyMap, TypedSetter, Comment };

inline MP4WriteKind mp4_write_kind_from_string(const std::string& kind) {
    if (kind == "typedSetter") return MP4WriteKind::TypedSetter;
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
 * Resolve the library's read-alias spellings to the canonical TagLib property
 * key. Only spellings the JS read/write layer resolves belong here; an unknown
 * atom keeps its own name and stays untouched.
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

/**
 * Apply ONLY the named property fields to an MP4 tag.
 *
 * - an empty value list removes the atom TagLib maps the property to;
 * - a non-empty list builds the item TagLib's own factory produces and stores
 *   it under that property's exact atom name (pairs, Bool/Int/Byte items and
 *   freeform StringLists all come from the factory, never from guessing);
 * - `TRACKTOTAL`/`DISCTOTAL` fold into the pair's single stored value first;
 * - `ITUNESADVISORY` writes the native `rtng` byte and is never a property;
 * - captured freeform atom names are restored after the writes so a mixed-case
 *   spelling (`Mood`, `iTunNORM`) survives TagLib's upper-casing. Only atoms a
 *   written field can have mangled are restored: an atom of an UNTOUCHED field
 *   is never renamed or merged, which is what keeps a plain save with both
 *   `Mood` and `MOOD` byte-faithful (taglib-6ubi.22).
 *
 * `extra_names` are atom names the caller is creating this save (the
 * `_mp4ItemNames` directive): a new atom's casing cannot be captured from the
 * file.
 */
/** The written freeform atoms whose mixed-case spelling must be restored. */
inline std::vector<std::pair<std::string, std::string>>
collect_written_freeform_renames(TagLib::File* file,
                                 const TagLib::PropertyMap& props) {
    auto const* factory = TagLib::MP4::ItemFactory::instance();
    std::vector<std::pair<std::string, std::string>> renames;
    for (const auto& captured : capture_mp4_freeform_names(file)) {
        const std::string roundtrip = mp4_propertymap_roundtrip_name(captured);
        const std::string bare = captured.substr(captured.rfind(':') + 1);
        std::string folded;
        for (const unsigned char ch : bare) {
            folded.push_back(std::isalnum(ch)
                                 ? static_cast<char>(std::toupper(ch))
                                 : '_');
        }
        for (const auto& [key, values] : props) {
            const auto [createdBytes, createdItem] =
                factory->itemFromProperty(key, values);
            (void)createdItem;
            const std::string created(createdBytes.data(),
                                      createdBytes.size());
            std::string keyFolded;
            for (const unsigned char ch : key.to8Bit(true)) {
                keyFolded.push_back(std::isalnum(ch)
                                        ? static_cast<char>(std::toupper(ch))
                                        : '_');
            }
            // Only an atom the write created in the freeform namespace may be
            // renamed back. A standard atom (trkn, ©nam) must never be renamed
            // onto a freeform twin: the property write's output is authoritative.
            if (created.starts_with("----:") &&
                (created == captured || created == roundtrip ||
                 folded == keyFolded)) {
                renames.emplace_back(captured, created);
                break;
            }
        }
    }
    return renames;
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

/** Apply exactly the named property atoms; no replace-style setProperties. */
inline void write_written_property_atoms(
    TagLib::MP4::Tag* tag, const TagLib::PropertyMap& effective,
    TagLib::MP4::ItemFactory const* factory) {
    for (const auto& [key, values] : effective) {
        const auto [name, item] = factory->itemFromProperty(key, values);
        if (name.isEmpty()) continue;
        const TagLib::String atom(name);
        if (values.isEmpty()) {
            // A property clear never removes a TYPED freeform atom: the
            // PropertyMap cannot represent it (taglib-6ubi.19), so only the
            // string/standard item the property maps to is cleared.
            const auto& items = tag->itemMap();
            const auto existing = items.find(atom);
            const bool isFreeform =
                atom.to8Bit(true).rfind("----:", 0) == 0;
            if (existing == items.end() || !isFreeform ||
                mp4_is_text_freeform_item(existing->second)) {
                tag->removeItem(name);
            }
            continue;
        }
        if (item.isValid()) tag->setItem(name, item);
    }
}

inline void apply_mp4_written_properties(
    TagLib::File* file, TagLib::PropertyMap props,
    const std::vector<std::string>& extra_names,
    MP4WriteKind kind = MP4WriteKind::PropertyMap) {
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return;
    auto* tag = mp4->tag();
    if (props.isEmpty() && extra_names.empty()) return;

    fold_mp4_pair_totals(tag, props);

    const auto renames = collect_written_freeform_renames(file, props);
    const TagLib::PropertyMap effective = normalize_advisory_write(file, props);
    auto const* factory = TagLib::MP4::ItemFactory::instance();
    // The advisory write owns the legacy freeform ITUNESADVISORY atom too: the
    // native rtng byte is the MP4 representation, so the freeform spelling is
    // dropped (any type, matching the property-surface advisory contract).
    if (props.contains("ITUNESADVISORY")) {
        tag->removeItem(TagLib::String(
            "----:com.apple.iTunes:ITUNESADVISORY", TagLib::String::UTF8));
    }
    clean_written_freeform_atoms(tag, props, factory, kind);
    write_written_property_atoms(tag, effective, factory);

    if (props.contains("GENRE")) {
        tag->removeItem(TagLib::String("gnre", TagLib::String::UTF8));
    }
    restore_mp4_freeform_names(file, renames);
    // Names the caller is creating have no pre-existing atom to move; the
    // legacy helper handles those and is a no-op on non-MP4 files.
    restore_mp4_freeform_names(file, extra_names);
}

}  // namespace taglib_wasm
