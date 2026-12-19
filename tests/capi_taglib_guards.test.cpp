// Drift tests for the guards TagLib-Wasm keeps over TagLib behaviors that
// TagLib's API cannot answer. Each check asserts the TagLib behavior its guard
// exists for. A failure means TagLib changed: delete the named guard (and
// this check) rather than keep a copy of a fact TagLib now owns.
#include <asftag.h>
#include <id3v1tag.h>
#include <id3v2framefactory.h>
#include <id3v2tag.h>
#include <mp4item.h>
#include <mp4itemfactory.h>
#include <mp4tag.h>
#include <mpegfile.h>
#include <podcastframe.h>
#include <textidentificationframe.h>
#include <tbytevectorstream.h>
#include <tpropertymap.h>

#include <iostream>
#include <string>
#include <utility>
#include <vector>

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

using TagLib::ByteVector;

ByteVector id3v2(char version, char flags, const ByteVector& body) {
    return ByteVector("ID3") + version + '\0' + flags +
           ByteVector(2, '\0') + static_cast<char>(body.size() >> 7) +
           static_cast<char>(body.size() & 0x7f) + body;
}

/** An ID3v2.3 or 2.4 text frame holding \a size bytes, under 128. */
ByteVector text_frame(const char* id, unsigned int size, char status = 0) {
    return ByteVector(id) + ByteVector(3, '\0') + static_cast<char>(size) +
           status + ByteVector(2, '\0') + ByteVector(size - 1, 'a');
}

/** The sizes of the frames TagLib reads in \a tag, and whether it writes all. */
std::pair<std::vector<unsigned int>, bool> frames_read(const ByteVector& tag) {
    TagLib::ByteVectorStream stream(tag);
    TagLib::MPEG::File file(&stream, false);
    std::vector<unsigned int> sizes;
    bool written = true;
    for (const auto* frame : file.ID3v2Tag()->frameList()) {
        sizes.push_back(frame->size());
        written = written && !frame->header()->tagAlterPreservation();
    }
    return {sizes, written};
}

}  // namespace

int main() {
    {
        const auto [sizes, written] = frames_read(
            id3v2(4, 0, text_frame("TIT2", 2) + text_frame("TALB", 9, 0x40) +
                            ByteVector(20, '\0')));
        check(sizes.size() == 2 && !written,
              "drops a frame with the discard flag from a render",
              "without_discard_flag (src/capi/taglib_id3v2_factory.h)");
    }
    {
        // 300 bytes, 0x012C: 172 when taken for a syncsafe size.
        const ByteVector frame = ByteVector("TALB") + ByteVector(2, '\0') +
                                 '\x01' + '\x2c' + ByteVector(3, '\0') +
                                 ByteVector(299, 'a');
        const auto [sizes, written] =
            frames_read(id3v2(4, 0, text_frame("TIT2", 2) + frame));
        (void)written;
        check(sizes == std::vector<unsigned int>{2, 172},
              "cuts a last ID3v2.4 frame with a plain size",
              "the size check in taglib_reads_all "
              "(src/capi/taglib_id3v2_layout.h)");
    }
    {
        const ByteVector body = text_frame("TIT2", 2) + text_frame("TALB", 9);
        const auto [footer, w1] = frames_read(
            id3v2(4, 0x10, body) + ByteVector("3DI") + ByteVector(7, '\0'));
        const ByteVector v22 = ByteVector("TT2") + ByteVector(2, '\0') + '\x02' +
                               '\0' + 'a' + ByteVector("TAL") + ByteVector(2, '\0') +
                               '\x02' + '\0' + 'a';
        const auto [old, w2] = frames_read(id3v2(2, 0, v22));
        const ByteVector extended = ByteVector(3, '\0') + '\x06' +
                                    ByteVector(6, '\0') + body;
        const auto [skipped, w3] = frames_read(id3v2(3, 0x40, extended));
        (void)w1, (void)w2, (void)w3;
        const char* guard = "taglib_reads_all and read_whole_id3v2_tag "
                            "(src/capi/taglib_id3v2_layout.h, _file.h)";
        check(footer.size() == 1, "misses a short last frame before a footer",
              guard);
        check(old.size() == 1, "misses a short last ID3v2.2 frame", guard);
        check(skipped.empty(),
              "misses the frames behind an ID3v2.3 extended header", guard);
    }
    {
        const auto text = [](const char* id, const char* value) {
            auto* frame = new TagLib::ID3v2::TextIdentificationFrame(
                id, TagLib::String::Latin1);
            frame->setText(value);
            return frame;
        };
        TagLib::ID3v2::Tag tag;
        tag.addFrame(text("TRCK", "A1"));
        tag.addFrame(text("TDRC", "unknown"));
        tag.addFrame(text("TCON", "200"));
        check(tag.track() == 0 && tag.year() == 0 && tag.genre().isEmpty(),
              "reads a TRCK, TDRC or TCON that is no number or name as missing",
              "the hidden-value guards in src/capi/taglib_id3_duplicate.h");
        check(tag.properties()["GENRE"] == TagLib::StringList(TagLib::String()),
              "gives a genre number outside the list as an empty property",
              "the TCON half of narrowed_text (src/capi/taglib_property_read.h)");
    }
    {
        TagLib::ID3v2::Tag tag;
        tag.addFrame(new TagLib::ID3v2::PodcastFrame());
        check(tag.properties()["PODCAST"].isEmpty(),
              "gives a podcast flag without a value",
              "the PCST half of narrowed_text (src/capi/taglib_property_read.h)");
    }
    {
        TagLib::ID3v1::Tag tag;
        tag.setGenreNumber(250);
        check(!tag.properties().contains("GENRE"),
              "leaves an ID3v1 genre outside the list out of the property map",
              "the ID3v1 half of narrowed_text "
              "(src/capi/taglib_property_read.h)");
    }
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
              "flag_value (src/capi/taglib_property_spellings.h)");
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
