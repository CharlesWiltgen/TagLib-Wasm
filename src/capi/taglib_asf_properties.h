#ifndef TAGLIB_ASF_PROPERTIES_H
#define TAGLIB_ASF_PROPERTIES_H

#include <algorithm>

#include <tfile.h>
#include <tpropertymap.h>
#include <asffile.h>
#include <asftag.h>
#include <asfattribute.h>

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
    for (const auto& name : props.unsupportedData()) {
        if (!tag->contains(name)) continue;
        // A raw attribute whose name collides with a canonical property key
        // (the fixture's raw "title" attribute vs the CDO TITLE) must not
        // override it on the JS surface, where both remap to the same field
        // (taglib-984r regression on minimal writes).
        if (props.contains(name.upper())) continue;
        const auto attrs = tag->attribute(name);
        if (!is_text_attribute(attrs)) continue;
        TagLib::StringList values;
        for (const auto& attr : attrs) values.append(attr.toString());
        props[name] = values;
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

} // namespace taglib_wasm

#endif // TAGLIB_ASF_PROPERTIES_H
