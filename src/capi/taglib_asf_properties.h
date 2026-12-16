/**
 * @fileoverview A property edit applied to an ASF (WMA) tag, attribute by
 * attribute, and the ASF part of the read projection.
 *
 * THE TAGLIB BEHAVIOR. ASF::Tag::setProperties() is replace-style: it erases
 * every translated attribute the map does not name and re-adds the rest
 * (asftag.cpp:409-505). A read-modify-write of one field therefore dropped
 * the stream and language selectors of every other attribute (a WM/Composer
 * per language, a localized WM/Genre) and their multiplicity. A key outside
 * its translation table is returned as ignored and never written, so a custom
 * attribute ("X-CUSTOM-TAG") could not be stored, and properties() reports
 * such attributes only by name in unsupportedData(). Its BoolType write is
 * inverted: "TRUE" is stored as false (asftag.cpp:456-458).
 *
 * TagLib-Wasm applies each named key alone. A scratch ASF::Tag asked with
 * setProperties({key: values}) says how TagLib represents the key (which
 * attribute names and types, or one of the four content-description fields),
 * and only those attributes change on the live tag; other attributes keep
 * their selectors. A key TagLib ignores is written as a text attribute under
 * its own name. Every edit also replaces the field's other copies: an
 * attribute named after the property ("Title" beside the content title), and
 * for TRACKNUMBER the legacy WM/Track. Reads add the text attributes TagLib
 * lists only in unsupportedData(), and TRACKNUMBER from TagLib's own track()
 * when only WM/Track holds it.
 *
 * DELETE the WM/Track handling or bool_value when
 * tests/capi_taglib_guards.test.cpp reports that TagLib maps WM/Track into its
 * property map or stores "TRUE" as true.
 */
#pragma once

#include <asfattribute.h>
#include <asftag.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <vector>

namespace taglib_wasm {

namespace asf_properties_detail {

/** Remove every attribute named \a name, ignoring case, as TagLib does. */
inline void erase_attribute(TagLib::ASF::Tag* tag, const TagLib::String& name) {
    const TagLib::String upper = name.upper();
    TagLib::StringList doomed;
    for (const auto& [key, _] : tag->attributeListMap()) {
        if (key.upper() == upper) doomed.append(key);
    }
    for (const auto& key : doomed) tag->removeItem(key);
}

/** A BoolType value read the way its text says ("1", "true"). */
inline bool bool_value(const TagLib::String& text) {
    const TagLib::String upper = text.upper();
    if (upper == "TRUE" || upper == "YES") return true;
    if (upper == "FALSE" || upper == "NO" || upper.isEmpty()) return false;
    return text.toInt() != 0;
}

/** Set one of the four content-description fields \a key names. */
inline bool set_content_field(TagLib::ASF::Tag* tag, const TagLib::String& key,
                              const TagLib::String& value) {
    if (key == "TITLE") tag->setTitle(value);
    else if (key == "ARTIST") tag->setArtist(value);
    else if (key == "COMMENT") tag->setComment(value);
    else if (key == "COPYRIGHT") tag->setCopyright(value);
    else return false;
    return true;
}

/** Apply one key's edit; see the file comment. */
inline void apply_key(TagLib::ASF::Tag* tag, const TagLib::String& key,
                      const TagLib::StringList& values) {
    TagLib::StringList probe = values;
    if (probe.isEmpty()) probe.append(TagLib::String("1"));
    TagLib::ASF::Tag scratch;
    TagLib::PropertyMap one;
    one[key] = probe;
    const TagLib::PropertyMap ignored = scratch.setProperties(one);
    // An attribute named after the property ("Title", "GENRE") is another
    // copy of the field, as is the legacy WM/Track of TRACKNUMBER.
    erase_attribute(tag, key);
    if (key == "TRACKNUMBER") erase_attribute(tag, "WM/Track");
    if (set_content_field(tag, key, values.toString())) return;
    if (!ignored.isEmpty()) {
        for (const auto& value : values) {
            tag->addAttribute(key, TagLib::ASF::Attribute(value));
        }
        return;
    }
    for (const auto& [name, attributes] : scratch.attributeListMap()) {
        erase_attribute(tag, name);
        if (values.isEmpty()) continue;
        for (unsigned int i = 0; i < attributes.size(); ++i) {
            const auto& attribute = attributes[i];
            if (attribute.type() == TagLib::ASF::Attribute::BoolType &&
                i < values.size()) {
                tag->addAttribute(name, TagLib::ASF::Attribute(bool_value(values[i])));
            } else {
                tag->addAttribute(name, attribute);
            }
        }
    }
}

}  // namespace asf_properties_detail

/** Apply \a delta (an empty list removes) to \a tag; see the file comment. */
inline void apply_asf_delta(TagLib::ASF::Tag* tag,
                            const TagLib::PropertyMap& delta) {
    for (const auto& [key, values] : delta) {
        asf_properties_detail::apply_key(tag, key, values);
    }
}

/** Add what TagLib's ASF properties() leaves out; see the file comment. */
inline void merge_asf_reads(const TagLib::ASF::Tag* tag,
                            TagLib::PropertyMap& props) {
    if (tag == nullptr) return;
    const auto& attributes = tag->attributeListMap();
    for (const auto& name : props.unsupportedData()) {
        const auto it = attributes.find(name);
        if (it == attributes.end() || props.contains(name)) continue;
        TagLib::StringList values;
        for (const auto& attribute : it->second) {
            if (attribute.type() == TagLib::ASF::Attribute::UnicodeType) {
                values.append(attribute.toString());
            }
        }
        if (!values.isEmpty()) props[name] = values;
    }
    if (!props.contains("TRACKNUMBER") && attributes.contains("WM/Track")) {
        props["TRACKNUMBER"] =
            TagLib::StringList(TagLib::String::number(tag->track()));
    }
}

}  // namespace taglib_wasm
