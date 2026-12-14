#ifndef TAGLIB_MP4_ATOMS_H
#define TAGLIB_MP4_ATOMS_H

#include <mp4file.h>
#include <mp4item.h>
#include <mp4tag.h>
#include <tpropertymap.h>
#include <tstringlist.h>

#include <string>
#include <utility>
#include <string_view>
#include <vector>

// MP4 freeform atom-name fidelity (taglib-bnhl).
//
// TagLib::PropertyMap uppercases EVERY key on insert and lookup
// (toolkit/tpropertymap.cpp), so a freeform atom read as
// "----:com.apple.iTunes:iTunNORM" arrives as the key "ITUNNORM". Writing back,
// ItemFactory::nameForPropertyKey rebuilds "----:com.apple.iTunes:" + key and
// emits the upper-cased twin, while MP4::Tag::setProperties leaves the original
// item in place (its erase pass is skipped whenever the incoming map still
// contains the key). Net effect: wrong casing on creation, and a duplicate atom
// on every save of a file that already had one.
//
// The fix does NOT enumerate known atoms. It preserves the name that already
// exists: snapshot the exact freeform names straight off the file before the
// PropertyMap write, then move each upper-cased twin back onto its original
// name afterwards. That works for every atom — including vendor atoms nobody
// has heard of — because the file itself is the source of truth.
//
// One case cannot be recovered this way and must be supplied by the caller: an
// atom being CREATED, where nothing on disk carries the spelling. The caller
// knows it (setMP4Item takes the full atom name; a typed property has its atom
// name in the PROPERTIES table), so it is passed in as an extra name.
//
// ORDERING IS LOAD-BEARING: capture BEFORE file->setProperties(), restore AFTER
// it, because setProperties both creates the twin and erases items whose keys
// are absent from the incoming map.

inline constexpr std::string_view MP4_FREEFORM_PREFIX = "----:com.apple.iTunes:";

/*!
 * Exact names of every com.apple.iTunes freeform atom currently on \a file.
 * Empty for non-MP4 files.
 */
inline std::vector<std::string> capture_mp4_freeform_names(TagLib::File* file)
{
    std::vector<std::string> names;
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return names;

    for (const auto& [name, item] : mp4->tag()->itemMap()) {
        std::string n = name.to8Bit(true);
        if (n.starts_with(MP4_FREEFORM_PREFIX)) {
            names.push_back(n);
        }
    }
    return names;
}

/*!
 * Freeform atoms whose mean is NOT com.apple.iTunes, keyed by their FULL
 * `----:mean:name` atom name, values rendered as strings. TagLib's PropertyMap
 * knows exactly one freeform namespace, so these atoms cannot ride it at all —
 * the WASI snapshot ships them out-of-band under their full names, which the
 * JS read path resolves before the PropertyMap key (taglib-5ibr). The string
 * coercion mirrors the Embind item reader: Int/Bool/Byte/StringList; any other
 * type is unrepresentable there too and is skipped.
 */
inline std::vector<std::pair<std::string, TagLib::StringList>>
collect_mp4_foreign_items(TagLib::File* file)
{
    std::vector<std::pair<std::string, TagLib::StringList>> items;
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return items;

    for (const auto& [name, item] : mp4->tag()->itemMap()) {
        std::string n = name.to8Bit(true);
        if (!n.starts_with("----:")) continue;
        if (n.starts_with(MP4_FREEFORM_PREFIX)) continue;
        TagLib::StringList values;
        using enum TagLib::MP4::Item::Type;
        switch (item.type()) {
            case StringList:
                values = item.toStringList();
                break;
            case Int:
                values.append(TagLib::String::number(item.toInt()));
                break;
            case Bool:
                values.append(TagLib::String(item.toBool() ? "true" : "false"));
                break;
            case Byte:
                values.append(TagLib::String::number(item.toByte()));
                break;
            default:
                continue;
        }
        if (!values.isEmpty()) {
            items.emplace_back(n, values);
        }
    }
    return items;
}

/*!
 * Fold an atom name to a separator- and case-insensitive form.
 *
 * Used only as a FALLBACK, because TagLib builds the twin from the PROPERTY KEY
 * it was handed and our keys do not always differ from the atom name by case
 * alone: "Acoustid Fingerprint" is keyed ACOUSTID_FINGERPRINT — space versus
 * underscore — so no re-casing of the original name produces that twin.
 */
inline std::string mp4_fold_atom_name(const std::string& name)
{
    std::string folded;
    folded.reserve(name.size());
    for (char c : name) {
        if (c == '_' || c == ' ') continue;
        folded.push_back((c >= 'a' && c <= 'z') ? static_cast<char>(c - 32) : c);
    }
    return folded;
}

/*! The same atom name with its bare NAME upper-cased: the twin TagLib produces
 *  whenever the property key differs from the atom name by case alone. */
inline std::string mp4_uppercased_twin(const std::string& name)
{
    if (!name.starts_with(MP4_FREEFORM_PREFIX)) return name;
    std::string twin = name;
    for (size_t i = MP4_FREEFORM_PREFIX.size(); i < twin.size(); i++) {
        if (twin[i] >= 'a' && twin[i] <= 'z') twin[i] -= 32;
    }
    return twin;
}

/*!
 * The atom TagLib rebuilds for a freeform name that went through the
 * PropertyMap: the bare NAME upper-cased, in TagLib's single hard-coded
 * freeform namespace. ItemFactory::nameForPropertyKey knows only
 * `----:com.apple.iTunes:`, so a `----:com.acme.tool:MyTag` comes back as
 * `----:com.apple.iTunes:MYTAG` — the mean is gone and cannot be recovered from
 * the item itself, only from the name the caller supplied (taglib-wkyi).
 */
inline std::string mp4_propertymap_roundtrip_name(const std::string& name)
{
    const size_t colon = name.rfind(':');
    if (!name.starts_with("----:") || colon == std::string::npos) {
        return name;
    }
    std::string rebuilt{MP4_FREEFORM_PREFIX};
    for (size_t i = colon + 1; i < name.size(); i++) {
        const char c = name[i];
        rebuilt.push_back((c >= 'a' && c <= 'z') ? static_cast<char>(c - 32) : c);
    }
    return rebuilt;
}

/*!
 * Delete exact MP4 freeform atom names supplied by the JS layer under the
 * reserved "_mp4ItemRemovals" key (taglib-65nm). The PropertyMap cannot
 * express foreign-mean atoms, so setProperties' erase pass can never delete
 * them — this is the write-time deletion channel. Call BEFORE the property
 * map write: the atoms are not in the incoming map either way, but removing
 * first keeps the save from ever seeing them.
 *
 * Exact-name matching is safe because the restore pass below re-bases each
 * atom to the caller's exact spelling on the seed write (taglib-wkyi), so the
 * recorded key is what is on disk.
 */
inline void apply_mp4_item_removals(TagLib::File* file,
                                    const std::vector<std::string>& removals)
{
    if (removals.empty()) return;
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return;
    for (const auto& name : removals) {
        // Both channels record exact atom names: `----:mean:name` freeforms
        // and raw 4CCs with no property mapping (taglib-5y0s).
        mp4->tag()->removeItem(TagLib::String(name, TagLib::String::UTF8));
    }
}

/*!
 * Move each mangled twin atom back onto its canonical name. Call AFTER
 * file->setProperties(). \a names should be the capture from before the write
 * plus any name the caller is creating.
 *
 * Deliberately conservative, because a fold match alone MERGES atoms that are
 * genuinely different. "My_Atom" and "MyAtom" both fold to MYATOM, and an
 * earlier version renamed whichever the item map yielded first, deleting one
 * atom and leaving the survivor holding the other's value — losing the value
 * that had just been written. So:
 *
 *   1. Prefer the EXACT upper-cased twin. That is deterministic and cannot be
 *      confused with a different atom, and it covers both creation
 *      (replaygain_track_gain <- REPLAYGAIN_TRACK_GAIN) and collapsing a
 *      duplicate pair an older release left behind (iTunNORM + ITUNNORM).
 *   2. Otherwise, only when the canonical name is ABSENT, accept a fold match —
 *      and only when there is exactly ONE candidate. Two candidates means the
 *      PropertyMap genuinely cannot tell the atoms apart, so guessing would
 *      destroy one; leave the mangled name in place instead. Wrong casing is
 *      recoverable, a deleted value is not.
 */
inline bool find_unique_freeform_match(const TagLib::MP4::Tag* tag,
                                        std::string_view folded,
                                        TagLib::String* source)
{
    int matches = 0;
    TagLib::String candidate;
    for (const auto& [itemName, item] : tag->itemMap()) {
        const std::string n = itemName.to8Bit(true);
        if (!n.starts_with(MP4_FREEFORM_PREFIX)) continue;
        if (mp4_fold_atom_name(n) != folded) continue;
        matches++;
        candidate = itemName;
    }
    if (matches != 1) return false;
    *source = candidate;
    return true;
}

/*!
 * Restore using the atom the property write actually created.
 *
 * The created name cannot always be re-derived from the target: TagLib builds
 * it from the PROPERTY KEY, and a freeform name's key may differ by more than
 * case ("Acoustid Id" -> ACOUSTID_ID). Passing the exact created atom avoids
 * guessing, and works even when the original mixed-case atom is still present
 * after a delta write.
 */
inline void restore_mp4_freeform_names(
    TagLib::File* file,
    const std::vector<std::pair<std::string, std::string>>& renames)
{
    if (renames.empty()) return;
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return;
    auto* tag = mp4->tag();

    for (const auto& [target, source] : renames) {
        if (!target.starts_with("----:") || source.empty() ||
            source == target) {
            continue;
        }
        const TagLib::String sourceName(source, TagLib::String::UTF8);
        if (!tag->itemMap().contains(sourceName)) continue;
        const TagLib::MP4::Item item = tag->itemMap()[sourceName];
        tag->removeItem(sourceName);
        tag->setItem(TagLib::String(target, TagLib::String::UTF8), item);
    }
}

inline void restore_mp4_freeform_names(TagLib::File* file,
                                       const std::vector<std::string>& names)
{
    if (names.empty()) return;
    auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file);
    if (!mp4 || !mp4->tag()) return;
    auto* tag = mp4->tag();

    for (const auto& name : names) {
        // Every freeform atom needs repair, not just Apple-namespaced ones: a
        // foreign mean is collapsed into Apple's namespace on the way through
        // the PropertyMap, so the caller's atom vanishes entirely (taglib-wkyi).
        if (!name.starts_with("----:")) continue;
        const TagLib::String target(name, TagLib::String::UTF8);

        TagLib::String source;
        bool found = false;

        // The round-trip form covers both cases: for an Apple-namespaced atom it
        // is the upper-cased twin, and for a foreign mean it is additionally
        // re-based into Apple's namespace.
        if (const TagLib::String exactTwin(mp4_propertymap_roundtrip_name(name),
                                           TagLib::String::UTF8);
            exactTwin != target && tag->itemMap().contains(exactTwin)) {
            source = exactTwin;
            found = true;
        } else if (!tag->itemMap().contains(target) &&
                   name.starts_with(MP4_FREEFORM_PREFIX)) {
            // Only when the target is genuinely missing, and only within
            // Apple's namespace: a foreign mean has exactly one candidate (the
            // round-trip form above), and matching it by folded name alone
            // could steal an unrelated atom.
            found = find_unique_freeform_match(
                tag, mp4_fold_atom_name(name), &source);
        }
        if (!found) continue;

        const TagLib::MP4::Item item = tag->itemMap()[source];
        tag->removeItem(source);
        tag->setItem(target, item);
    }
}

#endif  // TAGLIB_MP4_ATOMS_H
