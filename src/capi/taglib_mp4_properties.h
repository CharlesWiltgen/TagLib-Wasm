/**
 * @fileoverview MP4 written-property application (taglib-6ubi.22).
 *
 * The save boundary ships a DELTA: only fields the caller explicitly wrote
 * reach this applier. TagLib's `MP4::Tag::setProperties()` is replace-style —
 * it erases every item whose property is absent from the incoming map — so it
 * cannot be used for a delta: an untouched atom would be rewritten or deleted.
 * This applies exactly the named fields (one item each) and leaves every other
 * atom on the file untouched. Exact freeform deltas (case twins, alias
 * deletions, typed-atom replacements) ride the atom-edit log, which replays
 * after this call.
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
#include <vector>

#include "taglib_intpair.h"
#include "taglib_mp4_advisory.h"
#include "taglib_mp4_atoms.h"

namespace taglib_wasm {

/** The bare NAME of a `----:mean:name` atom, uppercased for comparison. */
inline std::string freeform_name_upper(const std::string& atom) {
    const size_t colon = atom.rfind(':');
    std::string name = colon == std::string::npos ? atom : atom.substr(colon + 1);
    for (char& ch : name) {
        ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
    }
    return name;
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
/** Carry a total-only write's missing numerator from the file's current pair. */
inline void carry_written_pair_numbers(TagLib::MP4::Tag* tag,
                                       TagLib::PropertyMap& props) {
    const TagLib::PropertyMap current = tag->properties();
    auto carryPair = [&](const char* numberKey, const char* totalKey) {
        if (!props.contains(totalKey) || props.contains(numberKey)) return;
        auto const it = current.find(numberKey);
        if (it == current.end() || it->second.isEmpty()) return;
        const TagLib::String stored = it->second.front();
        const TagLib::StringList total = props.value(totalKey);
        const bool clearing =
            total.isEmpty() || (total.size() == 1 && total.front().isEmpty());
        if (clearing) {
            // A total CLEAR does not fold: the pair's own stored value is the
            // authoritative number, denominator included (the exact-atom
            // contract keeps a raw trkn's denominator).
            props[numberKey] = TagLib::StringList(stored);
            return;
        }
        // A nonempty total carries the NUMERATOR only. Copying the stored
        // "n/old" pair would make merge_intpair_properties treat the caller's
        // own pair as authoritative and drop the new total, silently ignoring
        // the write.
        const int slash = stored.find("/");
        props[numberKey] = TagLib::StringList(
            slash == -1 ? stored : stored.substr(0, slash));
    };
    carryPair("TRACKNUMBER", "TRACKTOTAL");
    carryPair("DISCNUMBER", "DISCTOTAL");
}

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
            // string/standard item the property maps to is cleared. An
            // explicit atom edit (the log) remains the way to remove it.
            const auto& items = tag->itemMap();
            const auto existing = items.find(atom);
            if (const bool typedFreeform =
                    existing != items.end() &&
                    existing->second.type() !=
                        TagLib::MP4::Item::Type::StringList &&
                    atom.to8Bit(true).rfind("----:", 0) == 0;
                !typedFreeform) {
                tag->removeItem(name);
            }
            continue;
        }
        if (item.isValid()) tag->setItem(name, item);
    }
}

inline void apply_mp4_written_properties(
    TagLib::File* file, TagLib::PropertyMap props,
    const std::vector<std::string>& extra_names) {
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return;
    auto* tag = mp4->tag();
    if (props.isEmpty() && extra_names.empty()) return;

    carry_written_pair_numbers(tag, props);
    merge_intpair_properties(props);

    const auto renames = collect_written_freeform_renames(file, props);
    const TagLib::PropertyMap effective = normalize_advisory_write(file, props);
    auto const* factory = TagLib::MP4::ItemFactory::instance();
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
