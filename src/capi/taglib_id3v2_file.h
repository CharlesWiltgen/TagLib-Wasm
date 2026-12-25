/**
 * @fileoverview Files whose ID3v2 tag is read whole (taglib-mfmy.38).
 *
 * THE TAGLIB BEHAVIOR. ID3v2::Tag::parse() never gets to some frames, and cuts
 * others short: a short last one, all behind an ID3v2.3 extended header, a last
 * one with a plain size (taglib_reads_all in taglib_id3v2_layout.h). What it
 * did not read is not shown, and a save that changes nothing deletes it.
 *
 * Every file class that can hold ID3v2 is made as an Id3v2File, whose frame
 * factory notes where the tag is. Such a tag is then read a second time, in a
 * form TagLib reads to the end, and its frames replace the first reading's.
 */
#ifndef TAGLIB_ID3V2_FILE_H
#define TAGLIB_ID3V2_FILE_H

#include "taglib_id3v2_factory.h"
#include "taglib_id3v2_frames.h"
#include "taglib_id3v2_layout.h"
#include "taglib_id3v23_text.h"

#include <id3v2header.h>
#include <id3v2tag.h>
#include <mpegfile.h>
#include <tbytevectorstream.h>
#include <tfile.h>

#include <optional>
#include <vector>

namespace taglib_wasm {

/** The frame factory of one file. A base class: the file's reads need it. */
class OwnsFrameFactory {
public:
    explicit OwnsFrameFactory(TagLib::IOStream* stream) : frameFactory(stream) {}
    virtual ~OwnsFrameFactory() = default;

    Id3v2FrameFactory frameFactory;
};

template <typename Format>
class Id3v2File : public OwnsFrameFactory, public Format {
public:
    explicit Id3v2File(TagLib::IOStream* stream)
        : OwnsFrameFactory(stream),
          Format(stream, true, TagLib::AudioProperties::Average, &frameFactory) {}
};

/** The frames of \a tag, as a list that does not own them. */
inline std::vector<TagLib::ID3v2::Frame*> frames_of(const TagLib::ID3v2::Tag* tag) {
    const auto& list = tag->frameList();
    return {list.begin(), list.end()};
}

inline TagLib::ByteVector read_at(TagLib::File* file, TagLib::offset_t at,
                                  unsigned int size) {
    file->seek(at);
    return file->readBlock(size);
}

/**
 * Where the ID3v2 tags (at most 16) at the start of a file end. \a read gives the
 * bytes at a position.
 */
template <typename Read>
TagLib::offset_t end_of_id3v2_tags(const Read& read) {
    constexpr int kMaxTags = 16;
    TagLib::offset_t at = 0;
    for (int tag = 0; tag < kMaxTags; ++tag) {
        const TagLib::ByteVector head = read(at, TagLib::ID3v2::Header::size());
        if (head.size() < TagLib::ID3v2::Header::size() ||
            !head.startsWith(TagLib::ID3v2::Header::fileIdentifier())) {
            break;
        }
        at += TagLib::ID3v2::Header(head).completeTagSize();
    }
    return at;
}

/** A parse of one tag's bytes, on a file of its own. */
struct ParsedId3v2Tag {
    Id3v2FrameFactory factory;
    TagLib::ByteVectorStream stream;
    TagLib::MPEG::File file;

    /** \a limit is what the frames may inflate to. */
    explicit ParsedId3v2Tag(const TagLib::ByteVector& raw,
                            unsigned int limit = kMaxInflated)
        : factory(nullptr, limit), stream(id3v2_layout::readable_form(raw)),
          file(&stream, false, TagLib::AudioProperties::Average,
               &factory) {
        restore_id3v23_text(&file);
    }
    TagLib::ID3v2::Tag* tag() { return file.ID3v2Tag(); }
};

/** Where \a file's ID3v2 tag \a tag is; nothing when it was not read there. */
inline std::optional<Id3v2TagPlace> id3v2_tag_place(
    TagLib::File* file, const TagLib::ID3v2::Tag* tag) {
    using TagLib::ID3v2::Header;
    const auto* owner = dynamic_cast<const OwnsFrameFactory*>(file);
    if (owner == nullptr || tag == nullptr) return std::nullopt;
    const auto place = owner->frameFactory.place_of(tag);
    if (!place || place->location < 0) return std::nullopt;
    // A tag cut off by the end of the file is not where its size says.
    const TagLib::ByteVector head = read_at(file, place->location, Header::size());
    if (!id3v2_layout::is_tag_header(head) ||
        Header(head).tagSize() != place->size) {
        return std::nullopt;
    }
    return place;
}

/** Give \a file's ID3v2 tag the frames TagLib passed over or cut. */
inline void read_whole_id3v2_tag(TagLib::File* file) {
    TagLib::ID3v2::Tag* tag = file_id3v2_tag(*file, false);
    const auto place = id3v2_tag_place(file, tag);
    if (!place) return;
    const TagLib::ByteVector raw =
        read_at(file, place->location,
                TagLib::ID3v2::Header::size() + place->size);
    if (id3v2_layout::taglib_reads_all(raw)) return;
    ParsedId3v2Tag parsed(raw);
    // The file has a place for its tag, so it has a factory.
    dynamic_cast<OwnsFrameFactory&>(*file).frameFactory.take_budget(parsed.factory);
    for (auto* frame : frames_of(tag)) tag->removeFrame(frame);
    for (auto* frame : frames_of(parsed.tag())) {
        parsed.tag()->removeFrame(frame, false);
        tag->addFrame(frame);
    }
}

}  // namespace taglib_wasm

#endif  // TAGLIB_ID3V2_FILE_H
