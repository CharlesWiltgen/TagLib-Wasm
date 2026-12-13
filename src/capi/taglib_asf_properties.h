#ifndef TAGLIB_ASF_PROPERTIES_H
#define TAGLIB_ASF_PROPERTIES_H

#include <algorithm>

#include <tfile.h>
#include <tpropertymap.h>
#include <tstringlist.h>
#include <asffile.h>
#include <asftag.h>
#include <asfattribute.h>

#include "taglib_write_delta.h"

namespace taglib_wasm {

/*!
 * Whether an attribute survives a PropertyMap round trip: only text does. A
 * binary (WM/Picture) or numeric (WM/SharedUserRating) attribute stringifies
 * to "", so the map neither surfaces it on read nor may remove or rewrite it
 * on write; its own channel (pictures, ratings) owns it.
 */
inline bool is_text_attribute(const TagLib::ASF::AttributeList& attrs)
{
    return !attrs.isEmpty() &&
           std::all_of(attrs.begin(), attrs.end(),
                       [](const TagLib::ASF::Attribute& a) {
                           return a.type() == TagLib::ASF::Attribute::UnicodeType;
                       });
}

/*!
 * Tag-based variant of merge_asf_unsupported_properties, for callers that
 * hold the ASF::Tag but not the File (the embind TagWrapper).
 */
inline void merge_asf_unsupported_properties_into(
    const TagLib::ASF::Tag* tag, TagLib::PropertyMap& props)
{
    if (!tag) return;
    const auto& attributes = tag->attributeListMap();
    auto appendUnicode = [&attributes](const TagLib::String& name,
                                       TagLib::StringList& values) {
        for (const auto& attr : attributes.value(name)) {
            if (attr.type() == TagLib::ASF::Attribute::UnicodeType)
                values.append(attr.toString());
        }
    };
    // Literal pair totals project INDIVIDUALLY (a non-Unicode same-name
    // attribute no longer rejects the list), canonical spelling first, case
    // variants next, aliases last; literal Unicode duplicates are retained
    // (§C row 5; review Important C).
    for (const char* canonicalText : {"TRACKTOTAL", "DISCTOTAL"}) {
        const TagLib::String canonical(canonicalText);
        const TagLib::String alias(canonicalText[0] == 'T'
                                       ? "TOTALTRACKS"
                                       : "TOTALDISCS");
        TagLib::StringList values;
        for (const auto& [name, attrs] : attributes) {
            (void)attrs;
            if (name == canonical) appendUnicode(name, values);
        }
        for (const auto& [name, attrs] : attributes) {
            (void)attrs;
            if (name != canonical && name.upper() == canonical)
                appendUnicode(name, values);
        }
        for (const auto& [name, attrs] : attributes) {
            (void)attrs;
            if (name.upper() == alias) appendUnicode(name, values);
        }
        if (!values.isEmpty()) props[canonical] = values;
    }
    for (const auto& name : props.unsupportedData()) {
        if (!tag->contains(name)) continue;
        // A raw attribute whose name collides with a canonical property key
        // (the fixture's raw "title" attribute vs the CDO TITLE) must not
        // override it on the JS surface, where both remap to the same field
        // (taglib-984r regression on minimal writes).
        if (props.contains(name.upper())) continue;
        const TagLib::String upper = name.upper();
        if (upper == "TRACKTOTAL" || upper == "DISCTOTAL" ||
            upper == "TOTALTRACKS" || upper == "TOTALDISCS")
            continue;
        // Project every Unicode attribute of the name, even when a qualified,
        // binary or otherwise non-Unicode same-name attribute is preserved.
        TagLib::StringList values;
        appendUnicode(name, values);
        if (!values.isEmpty()) props[name] = values;
    }
}

/*!
 * Report untranslated ASF attributes on read (taglib-984r).
 *
 * ASF::Tag::properties() emits translated attributes (WM/Genre -> GENRE,
 * ...) and puts everything else in the map's unsupportedData() — which never
 * crossed the wire, so a WMA carrying ReplayGain/ITUNESADVISORY/R128 read as
 * if those attributes did not exist. The ASF format itself has no constraint
 * on attribute names, so unsupported names are surfaced verbatim here, using
 * TagLib's own classification (no duplicated translation table).
 */
inline void merge_asf_unsupported_properties(
    TagLib::File* file, TagLib::PropertyMap& props)
{
    auto const* asf = dynamic_cast<TagLib::ASF::File*>(file);
    if (!asf) return;
    merge_asf_unsupported_properties_into(asf->tag(), props);
}

/*!
 * Apply untranslated property keys to an ASF file on write (taglib-984r).
 *
 * ASF::Tag::setProperties returns keys it cannot translate as ignoredProps
 * (asftag.cpp:394) — never written, so setProperty("replayGainTrackGain",
 * ...) on a WMA silently persisted nothing. TagLib's ignored return IS the
 * classification; write those keys directly through the tag's attribute API.
 *
 * The incoming map is the COMPLETE desired state, matching how the erase
 * loop treats translated keys (absent = remove, asftag.cpp:351-370): an
 * unknown attribute present in the file but absent-or-empty in the incoming
 * map is removed. This is what makes setProperties({ key: [] }) clear an
 * unknown attribute on WASI, whose decoder drops empty arrays before
 * setProperties ever sees them.
 *
 * Call AFTER file->setProperties(), on every backend's write path.
 */
inline void apply_asf_properties(
    TagLib::File* file,
    const TagLib::PropertyMap& incoming,
    const TagLib::PropertyMap& ignored)
{
    auto const* asf = dynamic_cast<TagLib::ASF::File*>(file);
    if (!asf) return;
    auto* tag = asf->tag();
    if (!tag) return;

    // Removals: unknown attributes in the file, absent or emptied in the
    // incoming map. (Translated keys are handled by TagLib's own erase loop.)
    TagLib::PropertyMap fileProps = file->properties();
        
    for (const auto& name : fileProps.unsupportedData()) {
        if (!tag->contains(name)) continue;
        if (!is_text_attribute(tag->attribute(name))) continue;
        if (const auto it = incoming.find(name);
            it != incoming.end() && !it->second.isEmpty())
            continue;
        
        tag->removeItem(name);
    }

    // Writes: ignored (untranslated) incoming keys become real attributes.
    for (const auto& [key, values] : ignored) {
        // The PropertyMap normalizes incoming names to upper case, so a
        // differently-cased original (Vorbis-case names written by other
        // tools) would survive next to the canonical rewrite as a stale
        // duplicate. Remove any case-variant first — contains() is
        // case-sensitive, so scan the attribute map (taglib-984r review).
        TagLib::StringList toRemove;
        for (const auto& [existing, attrs] : tag->attributeListMap()) {
            if (existing.upper() == key.upper() && existing != key &&
                is_text_attribute(attrs)) {
                toRemove.append(existing);
            }
        }
        for (const auto& name : toRemove) {
            tag->removeItem(name);
        }
        if (values.isEmpty()) {
            tag->removeItem(key);
            continue;
        }
        TagLib::ASF::AttributeList list;
        for (const auto& value : values) {
            list.append(TagLib::ASF::Attribute(value));
        }
        tag->setAttribute(key, list);
    }
}

/**
 * Remove every case variant of a physical ASF attribute name.
 *
 * ASF attribute names are matched case-insensitively by TagLib's translator but
 * stored case-sensitively, and taggers disagree on casing. TagLib's own
 * setProperties() erases case-insensitively; a targeted write must too, or a
 * differently-cased twin survives beside the canonical value.
 */
inline void remove_asf_attribute(TagLib::ASF::Tag& tag,
                                 const TagLib::String& name)
{
    TagLib::StringList toRemove;
    for(const auto& [existing, attributes] : tag.attributeListMap()) {
        (void)attributes;
        if(existing.upper() == name.upper())
            toRemove.append(existing);
    }
    for(const auto& existing : toRemove)
        tag.removeItem(existing);
}

/** Replace one physical attribute with \a values (empty removes it). */
inline void set_asf_attributes(TagLib::ASF::Tag& tag, const char* name,
                               const TagLib::StringList& values)
{
    remove_asf_attribute(tag, TagLib::String(name));
    for(const auto& value : values)
        tag.addAttribute(name, TagLib::ASF::Attribute(value));
}

/**
 * Targeted mutation of ONE basic field on an ASF tag (write-intent review #8).
 *
 * ASF::Tag::setProperties() is replace-style: it erases every translated
 * attribute absent from the incoming map and recreates the included ones,
 * dropping each attribute's language/stream ownership. The seven basic fields
 * are addressable individually instead — the title/artist/comment are the
 * tag's own scalar members and the other four are exact physical attribute
 * names (verified against pinned TagLib 2.3.2 asftag.cpp) — so mutating one
 * leaves every unrelated attribute and its qualifiers byte-identical.
 *
 * Returns false for any key this helper cannot own (the caller falls back to
 * the replace-style path only for nonbasic keys).
 */
inline bool apply_asf_basic_delta(TagLib::ASF::Tag& tag,
                                  const taglib_wasm::KeyDelta& delta)
{
    const TagLib::String key = delta.key.upper();
    const bool remove = delta.remove || delta.values.isEmpty();
    const TagLib::String value =
        remove ? TagLib::String() : delta.values.front();
    // The fixture class carries a raw attribute under the plain field name
    // (e.g. "title") BESIDE the content-description scalar. That attribute
    // projects to the same key and would survive an unrelated clear, so a
    // targeted mutation removes the field's raw spelling first.
    if(key == "TITLE") {
        remove_asf_attribute(tag, TagLib::String("title"));
        tag.setTitle(value);
        return true;
    }
    if(key == "ARTIST") {
        remove_asf_attribute(tag, TagLib::String("artist"));
        tag.setArtist(value);
        return true;
    }
    if(key == "COMMENT") {
        remove_asf_attribute(tag, TagLib::String("comment"));
        tag.setComment(value);
        return true;
    }
    const char* name = nullptr;
    if(key == "ALBUM") name = "WM/AlbumTitle";
    else if(key == "GENRE") name = "WM/Genre";
    else if(key == "DATE") name = "WM/Year";
    else if(key == "TRACKNUMBER") name = "WM/TrackNumber";
    if(!name)
        return false;
    if(remove)
        remove_asf_attribute(tag, TagLib::String(name));
    else
        set_asf_attributes(tag, name, delta.values);
    return true;
}

} // namespace taglib_wasm

#endif // TAGLIB_ASF_PROPERTIES_H
