// Drift tests for the guards TagLib-Wasm keeps over TagLib behaviors that
// TagLib's API cannot answer. Each check asserts the TagLib behavior its guard
// exists for. A failure means TagLib changed: delete the named guard (and
// this check) rather than keep a copy of a fact TagLib now owns.
#include <asftag.h>
#include <mp4item.h>
#include <mp4itemfactory.h>
#include <mp4tag.h>
#include <tpropertymap.h>

#include <iostream>
#include <string>

namespace {

int failures = 0;

void check(bool stillTrue, const char* behavior, const char* guard) {
    if (stillTrue) {
        std::cout << "PASS TagLib still " << behavior << "\n";
        return;
    }
    std::cout << "FAIL TagLib no longer " << behavior << ": delete " << guard
              << "\n";
    ++failures;
}

}  // namespace

int main() {
    const auto* factory = TagLib::MP4::ItemFactory::instance();

    {
        TagLib::MP4::Tag tag;
        tag.setItem("rtng", TagLib::MP4::Item(static_cast<unsigned char>(1)));
        const auto [name, item] = factory->itemFromProperty(
            "ITUNESADVISORY", TagLib::StringList("1"));
        (void)item;
        check(!tag.properties().contains("ITUNESADVISORY") &&
                  TagLib::String(name).startsWith("----:"),
              "leaves the MP4 rtng advisory out of the property map",
              "merge_mp4_advisory and write_advisory "
              "(src/capi/taglib_mp4_properties.h)");
    }
    {
        TagLib::MP4::Tag tag;
        tag.setItem("gnre", TagLib::MP4::Item(17));
        const auto [name, item] =
            factory->itemFromProperty("GENRE", TagLib::StringList("Rock"));
        tag.setItem(name, item);
        check(tag.contains("gnre"),
              "keeps a gnre item beside a GENRE write",
              "the gnre removal in apply_mp4_delta "
              "(src/capi/taglib_mp4_properties.h)");
    }
    {
        const auto [name, item] =
            factory->itemFromProperty("COMPILATION", TagLib::StringList("true"));
        (void)name;
        check(!item.toBool(), "stores an MP4 boolean written as \"true\" as 0",
              "mp4_bool_value (src/capi/taglib_mp4_items.h)");
    }
    {
        TagLib::ASF::Tag tag;
        tag.setAttribute("WM/Track", TagLib::ASF::Attribute(3U));
        check(!tag.properties().contains("TRACKNUMBER") && tag.track() == 3,
              "reads ASF WM/Track in track() but not in the property map",
              "the WM/Track handling in src/capi/taglib_asf_properties.h");
    }
    {
        TagLib::ASF::Tag tag;
        TagLib::PropertyMap map;
        map["ISVBR"] = TagLib::StringList("TRUE");
        tag.setProperties(map);
        const auto& attributes = tag.attributeListMap();
        const auto it = attributes.find("IsVBR");
        check(it != attributes.end() && !it->second.isEmpty() &&
                  it->second.front().toBool() == 0,
              "stores an ASF boolean written as \"TRUE\" as false",
              "bool_value in src/capi/taglib_asf_properties.h");
    }
    return failures == 0 ? 0 : 1;
}
