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

/**
 * Remove every case variant of a physical ASF attribute name.
 *
 * ASF attribute names are matched case-insensitively by TagLib's translator
 * but stored case-sensitively, and taggers disagree on casing. A targeted
 * write must remove every spelling or a differently-cased twin survives
 * beside the canonical value.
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

/** Whether a physical attribute name projects to the logical \a key. */
inline bool asf_name_projects_to(const TagLib::ASF::Tag& tag,
                                 const TagLib::String& name,
                                 const TagLib::String& key)
{
    TagLib::ASF::Tag scratch;
    scratch.setAttribute(name, tag.attribute(name));
    return scratch.properties().contains(key);
}

/**
 * Targeted mutation of ONE logical key on an ASF tag.
 *
 * This is the physical owner preparing its own mutation: only the attributes
 * that represent \a key are rewritten. Translation is TagLib's own
 * setProperties() run on a scratch tag, so the pinned translation table is
 * never duplicated and an untranslated key keeps the taglib-984r direct
 * attribute contract. Every unrelated attribute — including a pair-owned
 * record, a qualified sibling and a binary twin — stays exactly as it was;
 * there is no property-map rebuild and no capture/restore.
 *
 * \a writes receives the physical attribute names and how many trailing
 * values the caller supplied, for the multi-value render-order compensation.
 * Returns false for a key this owner cannot address (an empty key).
 */
inline bool apply_asf_delta(TagLib::ASF::Tag& tag,
                            const taglib_wasm::KeyDelta& delta,
                            std::vector<taglib_wasm::AsfAttributeWrite>& writes)
{
    const TagLib::String key = delta.key.upper();
    if(key.isEmpty())
        return false;
    const bool remove = delta.remove || delta.values.isEmpty();

    // The content-description scalars. A raw attribute under the plain field
    // name (the fixture shape) projects to the same key and would survive an
    // unrelated write, so the targeted mutation removes it first.
    if(key == "TITLE" || key == "ARTIST" || key == "COMMENT" ||
       key == "COPYRIGHT") {
        const char* raw = key == "TITLE"     ? "title"
                          : key == "ARTIST"  ? "artist"
                          : key == "COMMENT" ? "comment"
                                             : "copyright";
        remove_asf_attribute(tag, TagLib::String(raw));
        const TagLib::String value =
            remove ? TagLib::String() : delta.values.toString();
        if(key == "TITLE")
            tag.setTitle(value);
        else if(key == "ARTIST")
            tag.setArtist(value);
        else if(key == "COMMENT")
            tag.setComment(value);
        else
            tag.setCopyright(value);
        return true;
    }

    TagLib::ASF::Tag created;
    TagLib::PropertyMap props;
    props[key] = remove ? TagLib::StringList() : delta.values;
    const TagLib::PropertyMap ignored = created.setProperties(props);
    if(ignored.contains(key)) {
        // Untranslated key: write the attribute directly (taglib-984r). A
        // differently-cased original would survive next to the canonical
        // rewrite as a stale duplicate.
        TagLib::StringList toRemove;
        for(const auto& [existing, attrs] : tag.attributeListMap()) {
            if(existing.upper() == key.upper() && existing != key &&
               is_text_attribute(attrs))
                toRemove.append(existing);
        }
        for(const auto& name : toRemove)
            tag.removeItem(name);
        if(remove) {
            if(is_text_attribute(tag.attribute(key)))
                tag.removeItem(key);
            return true;
        }
        TagLib::ASF::AttributeList list;
        for(const auto& value : delta.values)
            list.append(TagLib::ASF::Attribute(value));
        tag.setAttribute(key, list);
        writes.push_back({key.to8Bit(true), delta.values.size()});
        return true;
    }

    // Translated key: remove every physical name that projects to it, then
    // install the attributes TagLib's own translator builds for the values.
    TagLib::StringList toRemove;
    for(const auto& [name, attrs] : tag.attributeListMap()) {
        (void)attrs;
        if(asf_name_projects_to(tag, name, key))
            toRemove.append(name);
    }
    for(const auto& name : toRemove)
        tag.removeItem(name);
    if(remove)
        return true;
    for(const auto& [name, attrs] : created.attributeListMap()) {
        tag.setAttribute(name, attrs);
        writes.push_back({name.to8Bit(true), delta.values.size()});
    }
    return true;
}

} // namespace taglib_wasm

#endif // TAGLIB_ASF_PROPERTIES_H
