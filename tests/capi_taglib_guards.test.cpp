// Drift tests for the guards TagLib-Wasm keeps over TagLib behaviors that
// TagLib's API cannot answer. Each check asserts the TagLib behavior its guard
// exists for. A failure means TagLib changed: delete the named guard (and
// this check) rather than keep a copy of a fact TagLib now owns.
#include "taglib_id3_duplicate.h"

#include <asftag.h>
#include <commentsframe.h>
#include <fileref.h>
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

#include <fstream>
#include <iostream>
#include <iterator>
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

const TagLib::String kLong("a comment of thirty characters");

/** An ID3v1.0 block: no NUL before the last comment byte, so no track. */
ByteVector id3v1_block(const char* title, const char* year,
                       const TagLib::String& comment, char genre) {
    const auto field = [](const TagLib::String& text, unsigned int size) {
        ByteVector bytes = text.data(TagLib::String::Latin1);
        return bytes.resize(size);
    };
    return ByteVector("TAG") + field(title, 30) + field("", 60) +
           field(year, 4) + field(comment, 30) + genre;
}

/**
 * The last 128 bytes after TagLib's own save of \a audio + \a block; without a
 * save, a block that no check below takes for right.
 */
ByteVector saved_block(const ByteVector& audio, const ByteVector& block) {
    TagLib::ByteVectorStream stream(audio + block);
    TagLib::FileRef ref(&stream);
    if (ref.isNull() || !ref.file()->save()) return "TAG: not saved";
    const ByteVector& bytes = *stream.data();
    return bytes.mid(bytes.size() - 128);
}

ByteVector contents(const std::string& path) {
    std::ifstream in(path, std::ios::binary);
    const std::vector<char> bytes((std::istreambuf_iterator<char>(in)), {});
    return {bytes.data(), static_cast<unsigned int>(bytes.size())};
}

/** What TagLib's save does to an ID3v1 block, in each class that has one. */
void check_id3v1_saves(const std::string& data) {
    for (const char* name : {"xing.mp3", "mac-399.ape", "click.mpc", "click.wv",
                             "empty.tta", "silence-44-s.flac"}) {
        const ByteVector audio = contents(data + "/" + name);
        const auto is = [name](const char* what) {
            return std::string(what) + " (" + name + ")";
        };
        const ByteVector comment =
            saved_block(audio, id3v1_block("t", "2001", kLong, 12));
        check(comment.startsWith("TAG") &&
                  comment.mid(97, 30) ==
                      kLong.data(TagLib::String::Latin1).mid(0, 28) +
                          ByteVector(2, '\0'),
              is("cuts a 30-byte ID3v1.0 comment to 28 bytes").c_str(),
              "Id3v1Capture::comment30 (src/capi/taglib_id3v1_render.h)");
        const bool deleted =
            !saved_block(audio, id3v1_block("", "", "", static_cast<char>(250)))
                 .startsWith("TAG") &&
            !saved_block(audio, id3v1_block("", "\?\?\?\?", "",
                                            static_cast<char>(255)))
                 .startsWith("TAG");
        check(deleted,
              is("deletes an ID3v1 block with only a genre outside the list or "
                 "a year that is no number")
                  .c_str(),
              "the append in settle_id3v1 (src/capi/taglib_id3v1_render.h)");
    }
}

/** What TagLib's save does to FLAC blocks that it does not read. */
void check_flac_blocks(const std::string& data) {
    const auto block = [](char type, const ByteVector& body) {
        return ByteVector(1, type) + ByteVector(2, '\0') +
               static_cast<char>(body.size()) + body;
    };
    const auto comment = [&block](const char* vendor) {
        return block(4, ByteVector::fromUInt(4, false) + ByteVector(vendor) +
                            ByteVector(4, '\0'));
    };
    const ByteVector audio = contents(data + "/silence-44-s.flac");
    // "fLaC" and STREAMINFO.
    constexpr unsigned int kStart = 42;
    TagLib::ByteVectorStream stream(audio.mid(0, kStart) + comment("1st.") +
                                    comment("2nd.") + block(6, ByteVector(40, 'Z')) +
                                    block(2, "iXML3rd.") + block(2, "iXML4th.") +
                                    block(2, "bext5th.") + block(2, "bext6th.") +
                                    audio.mid(kStart));
    TagLib::FileRef ref(&stream);
    const bool saved = !ref.isNull() && ref.file()->save();
    const ByteVector& bytes = *stream.data();
    check(saved && bytes.find("1st.") > 0 && bytes.find("2nd.") < 0 &&
              bytes.find("ZZZZ") < 0,
          "drops a FLAC's second comment and a picture that it cannot read",
          "FlacFile::put_back (src/capi/taglib_flac_save.h)");
    check(saved && bytes.find("3rd.") > 0 && bytes.find("4th.") < 0 &&
              bytes.find("5th.") > 0 && bytes.find("6th.") < 0,
          "drops a FLAC's second iXML and second bext block",
          "FlacFile::put_back (src/capi/taglib_flac_save.h)");
}

/** The fields Tag::duplicate copies: one bit each in \a fields. */
void set_fields(TagLib::Tag* tag, unsigned int fields, const char* text,
                unsigned int number) {
    if (fields & 1) tag->setTitle(text);
    if (fields & 2) tag->setArtist(text);
    if (fields & 4) tag->setAlbum(text);
    if (fields & 8) tag->setComment(text);
    if (fields & 16) tag->setGenre(TagLib::ID3v1::genre(static_cast<int>(number)));
    if (fields & 32) tag->setYear(1990 + number);
    if (fields & 64) tag->setTrack(number);
}

/**
 * The ID3v1 tag a file with these ID3v2 and ID3v1 fields ends up with: from
 * TagLib's own copy between the tags, or from fill_id3v1().
 */
ByteVector filled(unsigned int v2Fields, unsigned int v1Fields, bool byTagLib) {
    TagLib::ByteVectorStream stream(ByteVector(200, '\x11'));
    TagLib::MPEG::File file(&stream, false);
    set_fields(file.ID3v2Tag(true), v2Fields, "from v2", 7);
    if (v1Fields != 0) set_fields(file.ID3v1Tag(true), v1Fields, "from v1", 3);
    using File = TagLib::MPEG::File;
    if (!byTagLib) taglib_wasm::fill_id3v1(&file, false);
    file.save(File::AllTags, File::StripOthers, TagLib::ID3v2::v4,
              byTagLib ? File::Duplicate : File::DoNotDuplicate);
    return file.ID3v1Tag(true)->render();
}

/**
 * fill_id3v1() has the fields of Tag::duplicate(), and its rule that only a
 * missing field is filled. Where no value is hidden, both write the same tag.
 */
void check_fill_id3v1() {
    unsigned int different = 0;
    for (unsigned int v2 = 0; v2 < 128; ++v2) {
        for (unsigned int v1 = 0; v1 < 128; ++v1) {
            if (filled(v2, v1, true) != filled(v2, v1, false)) ++different;
        }
    }
    if (different == 0) {
        std::cout << "PASS fill_id3v1() writes what TagLib's own copy writes\n";
        return;
    }
    std::cout << "FAIL fill_id3v1() differs from TagLib's own copy in "
              << different << " of 16384 cases: compare "
              << "src/capi/taglib_id3_duplicate.h with Tag::duplicate()\n";
    ++failures;
}

int run(const std::string& data) {
    check_id3v1_saves(data);
    check_flac_blocks(data);
    check_fill_id3v1();
    {
        TagLib::ByteVectorStream stream(ByteVector(200, '\x11'));
        TagLib::MPEG::File file(&stream, false);
        file.ID3v1Tag(true)->setGenreNumber(250);
        file.ID3v2Tag(true)->setGenre("Rock");
        file.save();
        check(file.ID3v1Tag()->genreNumber() == 17,
              "overwrites an ID3v1 genre outside the list on every MP3 save",
              "DoNotDuplicate in src/capi/taglib_live_save.h");
    }
    {
        TagLib::ID3v2::Tag tag;
        auto* frame = new TagLib::ID3v2::CommentsFrame();
        frame->setDescription("iTunNORM");
        frame->setText("0000");
        tag.addFrame(frame);
        check(tag.comment() == "0000",
              "gives a described comment as the comment",
              "id3v2_bare_comment (src/capi/taglib_id3_duplicate.h)");
    }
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
              "the ID3v1 rules in src/capi/taglib_id3_duplicate.h");
        check(tag.properties()["GENRE"] == TagLib::StringList(TagLib::String()),
              "gives a genre number outside the list as an empty property",
              "the TCON half of genre_text (src/capi/taglib_property_read.h)");
    }
    {
        TagLib::ID3v2::Tag tag;
        tag.addFrame(new TagLib::ID3v2::PodcastFrame());
        check(tag.properties()["PODCAST"].isEmpty(),
              "gives a podcast flag without a value",
              "tag_properties (src/capi/taglib_property_read.h)");
    }
    {
        TagLib::ID3v1::Tag tag;
        tag.setGenreNumber(250);
        check(!tag.properties().contains("GENRE"),
              "leaves an ID3v1 genre outside the list out of the property map",
              "the ID3v1 half of genre_text "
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
              "merge_mp4_reads and write_advisory "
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
        TagLib::PropertyMap edit;
        edit["ARTIST"] = TagLib::StringList("Ann").append("Bob");
        tag.setProperties(edit);
        check(tag.artist() == "Ann Bob" && tag.attributeListMap().isEmpty(),
              "joins several ASF artists into one text",
              "kContentFields in src/capi/taglib_asf_properties.h");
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

}  // namespace

int main(int argc, char** argv) {
    return run(argc > 1 ? argv[1] : "lib/taglib/tests/data");
}
