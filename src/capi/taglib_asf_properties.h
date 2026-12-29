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
 * such attributes only by name in unsupportedData(). It stores a flag written as "no"
 * as true, and a rating of "0.8" as 0.
 *
 * TagLib-Wasm applies each named key alone. A scratch ASF::Tag asked with
 * setProperties({key: values}) says how TagLib represents the key (which
 * attribute names and types, or one of the four content-description fields),
 * and only those attributes change on the live tag; other attributes keep
 * their selectors. A key TagLib ignores is written as a text attribute under
 * its own name.
 *
 * Title, artist, copyright and comment stand in the Content Description Object, which
 * has one place for each and states its length in 16 bits. TagLib stores the first value
 * of a list alone, and a longer text makes the file unreadable. Here the first value
 * stands there, and what it cannot hold in the attributes Title, Author, Copyright and
 * Description, as mutagen writes and exiftool reads them.
 *
 * Every edit also replaces the field's other copies: an
 * attribute named after the property ("Title" beside the content title), and
 * for TRACKNUMBER the legacy WM/Track. Reads add the text attributes TagLib
 * lists only in unsupportedData(), and TRACKNUMBER from TagLib's own track()
 * when only WM/Track holds it.
 *
 * RATING is shown from 0 to 1 (taglib_rating_scales.h). It stands in
 * WM/SharedUserRating, else in POPULARIMETER ("email|rating|counter"), whose text is
 * also shown as it is: TagLib shows neither its email nor its counter.
 *
 * DELETE the WM/Track handling or bool_value when
 * tests/capi_taglib_guards.test.cpp reports that TagLib maps WM/Track into its
 * property map or stores "no" as false.
 */
#pragma once

#include "taglib_rating_scales.h"

#include <asfattribute.h>
#include <asftag.h>
#include <tpropertymap.h>
#include <tstring.h>

#include <charconv>
#include <iterator>
#include <optional>
#include <string>
#include <system_error>
#include <vector>

namespace taglib_wasm {

namespace asf_properties_detail {

/** One of the four texts of the Content Description Object; see the file comment. */
struct ContentField {
    const char* property;
    /** The attribute that holds what the object cannot, spelled exactly so. */
    const char* attribute;
    TagLib::String (TagLib::ASF::Tag::*get)() const;
    void (TagLib::ASF::Tag::*set)(const TagLib::String&);
};

inline constexpr ContentField kContentFields[] = {
    {"TITLE", "Title", &TagLib::ASF::Tag::title, &TagLib::ASF::Tag::setTitle},
    {"ARTIST", "Author", &TagLib::ASF::Tag::artist, &TagLib::ASF::Tag::setArtist},
    {"COPYRIGHT", "Copyright", &TagLib::ASF::Tag::copyright,
     &TagLib::ASF::Tag::setCopyright},
    {"COMMENT", "Description", &TagLib::ASF::Tag::comment,
     &TagLib::ASF::Tag::setComment},
};

/** Whether the attribute \a name holds further values of a content field. */
inline bool is_content_attribute(const TagLib::String& name) {
    for (const auto& field : kContentFields) {
        if (name == field.attribute) return true;
    }
    return false;
}

/**
 * Remove every attribute named \a name, ignoring case, as TagLib does, but none that
 * belongs to a content field: "Author" holds artists, not a property AUTHOR.
 */
inline void erase_attribute(TagLib::ASF::Tag* tag, const TagLib::String& name) {
    const TagLib::String upper = name.upper();
    TagLib::StringList doomed;
    for (const auto& [key, _] : tag->attributeListMap()) {
        if (key.upper() == upper && !is_content_attribute(key)) doomed.append(key);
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

/** Whether the 16-bit length of a content field can state \a text, its NUL included. */
inline bool fits_content_field(const TagLib::String& text) {
    return text.data(TagLib::String::UTF16LE).size() + 2 <= 0xFFFF;
}

/** Give \a field these \a values: the first in its own place, the others behind it. */
inline void set_content_field(TagLib::ASF::Tag* tag, const ContentField& field,
                              const TagLib::StringList& values) {
    tag->removeItem(field.attribute);
    const bool own = !values.isEmpty() && fits_content_field(values.front());
    (tag->*field.set)(own ? values.front() : TagLib::String());
    for (auto it = own ? std::next(values.begin()) : values.begin();
         it != values.end(); ++it) {
        tag->addAttribute(field.attribute, TagLib::ASF::Attribute(*it));
    }
}

/** The values of \a field, each once, as TagLib reads every other attribute. */
inline TagLib::StringList content_values(const TagLib::ASF::Tag* tag,
                                         const ContentField& field) {
    TagLib::StringList values;
    const TagLib::String own = (tag->*field.get)();
    if (!own.isEmpty()) values.append(own);
    const auto it = tag->attributeListMap().find(field.attribute);
    if (it == tag->attributeListMap().end()) return values;
    for (const auto& attribute : it->second) {
        if (attribute.type() != TagLib::ASF::Attribute::UnicodeType) continue;
        const TagLib::String value = attribute.toString();
        if (!value.isEmpty() && !values.contains(value)) values.append(value);
    }
    return values;
}

/** Every attribute named \a name, ignoring case. */
inline TagLib::ASF::AttributeList attributes_named(const TagLib::ASF::Tag* tag,
                                                   const TagLib::String& name) {
    TagLib::ASF::AttributeList found;
    const TagLib::String upper = name.upper();
    for (const auto& [key, attributes] : tag->attributeListMap()) {
        if (key.upper() == upper) found.append(attributes);
    }
    return found;
}

inline constexpr const char* kSharedUserRating = "WM/SharedUserRating";
inline constexpr const char* kPopularimeter = "POPULARIMETER";

/** The parts of a POPULARIMETER, email, rating and counter, or none. */
inline TagLib::StringList popularimeter_parts(const TagLib::ASF::Attribute& attribute) {
    const auto parts = attribute.toString().split("|");
    bool isNumber = false;
    if (parts.size() == 3) parts[1].toInt(&isNumber);
    return isNumber ? parts : TagLib::StringList();
}

/**
 * TagLib-Wasm up to 3.0.3 wrote a rating, from 0 to 1, to this attribute. It goes where a
 * rating is changed now, so one that stands beside another is the newer.
 */
inline constexpr const char* kOldRating = "RATING";

/** The ratings \a tag shows, each once: of the three attributes, the first that has any. */
inline TagLib::StringList shown_ratings(const TagLib::ASF::Tag* tag) {
    using TagLib::ASF::Attribute;
    TagLib::StringList shown;
    const auto show = [&shown](double rating) {
        const TagLib::String text(format_rating(rating));
        if (!shown.contains(text)) shown.append(text);
    };
    for (const auto& attribute : attributes_named(tag, kOldRating)) {
        if (const auto rating = text_rating(attribute.toString().to8Bit(true))) show(*rating);
    }
    if (!shown.isEmpty()) return shown;
    for (const auto& attribute : attributes_named(tag, kSharedUserRating)) {
        if (attribute.type() != Attribute::UnicodeType) {
            show(windows_rating(attribute.toULongLong()));
            continue;
        }
        bool isNumber = false;
        const int number = attribute.toString().toInt(&isNumber);
        if (isNumber && number >= 0) show(windows_rating(number));
    }
    if (!shown.isEmpty()) return shown;
    for (const auto& attribute : attributes_named(tag, kPopularimeter)) {
        const auto parts = popularimeter_parts(attribute);
        if (!parts.isEmpty()) show(popm_rating(parts[1].toInt()));
    }
    return shown;
}

/**
 * Write \a rating wherever \a tag has one, or none to remove it. The one that it shows
 * already changes nothing. A POPULARIMETER keeps its email and its counter, and one that
 * states no rating stays.
 */
inline void set_rating(TagLib::ASF::Tag* tag, std::optional<double> rating) {
    if (rating && shown_ratings(tag) == TagLib::StringList(TagLib::String(format_rating(*rating)))) {
        return;
    }
    const bool isShared = !attributes_named(tag, kSharedUserRating).isEmpty();
    const auto popularimeters = attributes_named(tag, kPopularimeter);
    for (const char* name : {kOldRating, kSharedUserRating, kPopularimeter}) {
        erase_attribute(tag, name);
    }
    bool isWritten = false;
    for (const auto& attribute : popularimeters) {
        const auto parts = popularimeter_parts(attribute);
        if (parts.isEmpty()) {
            tag->addAttribute(kPopularimeter, attribute);
            continue;
        }
        if (!rating) continue;
        TagLib::ASF::Attribute changed(
            parts[0] + "|" + TagLib::String::number(popm_byte(*rating)) + "|" + parts[2]);
        changed.setLanguage(attribute.language());
        changed.setStream(attribute.stream());
        tag->addAttribute(kPopularimeter, changed);
        isWritten = true;
    }
    if (rating && (isShared || !isWritten)) {
        tag->addAttribute(kSharedUserRating,
                          TagLib::ASF::Attribute(windows_number(*rating)));
    }
}

/** The attributes that TagLib makes of \a values for \a key, in an empty tag. */
inline TagLib::ASF::AttributeListMap made_attributes(const TagLib::String& key,
                                                     const TagLib::StringList& values) {
    TagLib::ASF::Tag scratch;
    TagLib::PropertyMap one;
    one[key] = values;
    scratch.setProperties(one);
    return scratch.attributeListMap();
}

/** Whether \a text is the whole number \a stored. */
inline bool states_number(const TagLib::String& text, unsigned long long stored) {
    const std::string digits = text.stripWhiteSpace().to8Bit(true);
    unsigned long long number = 0;
    const char* end = digits.data() + digits.size();
    const auto [stop, error] = std::from_chars(digits.data(), end, number);
    return error == std::errc() && stop == end && number == stored;
}

/** Whether \a attribute, made of \a value, holds it: some are a number or a GUID. */
inline bool holds_value(const TagLib::ASF::Attribute& attribute,
                        const TagLib::String& value) {
    using TagLib::ASF::Attribute;
    switch (attribute.type()) {
        case Attribute::WordType: return states_number(value, attribute.toUShort());
        case Attribute::DWordType: return states_number(value, attribute.toUInt());
        case Attribute::QWordType: return states_number(value, attribute.toULongLong());
        // TagLib makes an empty one of text that is no GUID.
        case Attribute::GuidType: return !attribute.toByteVector().isEmpty();
        default: return true;
    }
}

/** Whether the attributes of \a key can hold \a values. */
inline bool holds_values(const TagLib::String& key, const TagLib::StringList& values) {
    if (key == "RATING") return property_rating(values).has_value();
    for (const auto& [name, attributes] : made_attributes(key, values)) {
        for (unsigned int i = 0; i < attributes.size() && i < values.size(); ++i) {
            if (!holds_value(attributes[i], values[i])) return false;
        }
    }
    return true;
}

/** Apply one key's edit; see the file comment. */
inline void apply_key(TagLib::ASF::Tag* tag, const TagLib::String& key,
                      const TagLib::StringList& values) {
    if (key == "RATING") {
        const auto rating = property_rating(values);
        if (rating || values.isEmpty()) set_rating(tag, rating);
        return;
    }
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
    for (const auto& field : kContentFields) {
        if (key == field.property) return set_content_field(tag, field, values);
    }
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
    for (const auto& field : asf_properties_detail::kContentFields) {
        const auto values = asf_properties_detail::content_values(tag, field);
        if (!values.isEmpty()) props[field.property] = values;
    }
    const auto ratings = asf_properties_detail::shown_ratings(tag);
    if (ratings.isEmpty()) props.erase("RATING");
    else props["RATING"] = ratings;
    TagLib::StringList unread = props.unsupportedData();
    // TagLib takes a POPULARIMETER for a rating alone, and does not name it here.
    for (const auto& [name, _] : attributes) {
        if (name.upper() == asf_properties_detail::kPopularimeter) unread.append(name);
    }
    for (const auto& name : unread) {
        if (asf_properties_detail::is_content_attribute(name)) continue;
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
