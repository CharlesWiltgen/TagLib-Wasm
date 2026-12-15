#ifndef TAGLIB_MP4_ATOMS_H
#define TAGLIB_MP4_ATOMS_H

#include <mp4file.h>
#include <mp4item.h>
#include <mp4tag.h>
#include <tstring.h>
#include <tstringlist.h>

#include <string>
#include <string_view>
#include <utility>
#include <vector>

inline constexpr std::string_view MP4_FREEFORM_PREFIX = "----:com.apple.iTunes:";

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

#endif  // TAGLIB_MP4_ATOMS_H
