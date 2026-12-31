/**
 * @fileoverview The stream TagLib reads a file through, whatever holds its bytes.
 *
 * THE TAGLIB BEHAVIOR. An ID3v2 header can flag a footer: 10 bytes behind the tag
 * that the tag's size does not count. TagLib counts them wherever a header flags
 * them (id3v2header.cpp, completeTagSize) and does not look whether they are there.
 * Where they are not, it takes the first 10 bytes of audio for a part of the tag, or
 * the header of the next one: a save deletes them, a FLAC file's marker is not found,
 * and the length of the audio is read from the wrong place (taglib-mfmy.90).
 *
 * TagLib, and TagLib-Wasm, read the header of a tag as a block of its own. Such a
 * read gives the header without the flag where the footer is not there, so all that
 * is worked out from it is right. The bytes of the file stay as they are, and every
 * other read gives them as they are.
 *
 * What else a file states wrongly is found by its format, which can have TagLib read other
 * bytes in their place while it opens the file (Rereading; taglib_riff_sizes.h,
 * taglib_flac_save.h, taglib_ogg_streams.h, taglib_matroska_sizes.h).
 *
 * DELETE this class when tests/id3v2-several-tags.test.ts ("whatever stands for the
 * flagged footer") passes without it.
 */
#pragma once

#include <tbytevector.h>
#include <tiostream.h>

#include "../taglib_id3v2_layout.h"

#include <algorithm>
#include <utility>
#include <vector>

namespace taglib_wasm {

class LiveStream : public TagLib::IOStream {
public:
    /**
     * Bytes that are read at \a at instead of those of the file; if \a isBlock, only by a
     * read of just them.
     */
    struct Reading {
        TagLib::offset_t at;
        TagLib::ByteVector bytes;
        bool isBlock = false;
    };

    /** Has \a stream read as \a readings say for as long as this lives. */
    class Rereading {
    public:
        Rereading(LiveStream& stream, std::vector<Reading> readings) : stream_(stream) {
            std::stable_sort(readings.begin(), readings.end(),
                             [](const Reading& a, const Reading& b) { return a.at < b.at; });
            for (const Reading& each : readings) {
                stream_.longest_ = std::max<TagLib::offset_t>(stream_.longest_, each.bytes.size());
            }
            stream_.readings_ = std::move(readings);
        }
        ~Rereading() {
            stream_.readings_.clear();
            stream_.longest_ = 0;
        }
        Rereading(const Rereading&) = delete;
        Rereading& operator=(const Rereading&) = delete;

    private:
        LiveStream& stream_;
    };

    TagLib::ByteVector readBlock(size_t length) final {
        using namespace id3v2_layout;
        const TagLib::offset_t at = tell();
        TagLib::ByteVector data = read(length);
        auto reading = std::lower_bound(
            readings_.begin(), readings_.end(), at - longest_,
            [](const Reading& each, TagLib::offset_t from) { return each.at < from; });
        for (; reading != readings_.end() && reading->at < tell(); ++reading) {
            const bool isIt = at == reading->at && length == reading->bytes.size();
            if (isIt || !reading->isBlock) put(*reading, at, data);
        }
        if (length != TagLib::ID3v2::Header::size() || !flags_footer(data)) return data;
        const TagLib::offset_t next = tell();
        seek(at + length + TagLib::ID3v2::Header(data).tagSize());
        if (!footer_follows(data, read(kBehindFrames))) {
            data[5] = static_cast<char>(data[5] & ~kFooter);
        }
        seek(next);
        return data;
    }

protected:
    /** The next \a length bytes, as they are. */
    virtual TagLib::ByteVector read(size_t length) = 0;

private:
    /** Put the part of \a reading into \a data, read at \a at, that lies in it. */
    static void put(const Reading& reading, TagLib::offset_t at, TagLib::ByteVector& data) {
        const TagLib::offset_t from = std::max(at, reading.at);
        const TagLib::offset_t to =
            std::min<TagLib::offset_t>(at + data.size(), reading.at + reading.bytes.size());
        for (TagLib::offset_t i = from; i < to; i++) {
            data[static_cast<int>(i - at)] = reading.bytes[static_cast<int>(i - reading.at)];
        }
    }

    /** In the order of their positions. */
    std::vector<Reading> readings_;
    TagLib::offset_t longest_ = 0;
};

}  // namespace taglib_wasm
