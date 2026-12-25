/**
 * @fileoverview An Ogg file with several streams, such as the sound of a video.
 *
 * TagLib writes a packet over everything from its first page to its last, the pages of
 * other streams between them included. Where that changes the number of pages, it
 * renumbers the pages behind them, of whatever stream, up to the first that ends one. So
 * a save is refused where it would write over another stream, and the numbers are put
 * right behind it (taglib_live_save.h).
 */
#pragma once

#include "taglib_flac_save.h"

#include <oggfile.h>
#include <tbytevector.h>
#include <tfile.h>
#include <vorbisfile.h>

#include <algorithm>
#include <array>
#include <cstdint>
#include <set>
#include <vector>

namespace taglib_wasm {

namespace ogg_streams_detail {

struct Page {
    TagLib::offset_t offset = 0;
    TagLib::offset_t headSize = 0;
    TagLib::offset_t size = 0;
    unsigned int stream = 0;
    unsigned int number = 0;
    bool isFirst = false;
    /** Which of the files it belongs to, where several are joined to one. */
    unsigned int part = 0;
    /** The packets that end on it. */
    unsigned int ended = 0;
    /** Whether its last packet goes on in the next page of the stream. */
    bool isOpen = false;
};

/**
 * Call \a visit with each page of \a file, from the first that TagLib finds up to other
 * bytes, while it returns true.
 */
template <typename Visit>
void each_page(TagLib::File* file, Visit&& visit) {
    constexpr unsigned int kHeadSize = 27;
    unsigned int part = 0;
    bool wasFirst = true;
    for (TagLib::offset_t offset = file->find("OggS"); offset >= 0;) {
        file->seek(offset);
        const TagLib::ByteVector head = file->readBlock(kHeadSize);
        if (head.size() < kHeadSize || !head.startsWith("OggS")) return;
        const auto count = static_cast<unsigned char>(head[26]);
        const TagLib::ByteVector sizes = file->readBlock(count);
        if (sizes.size() < count) return;
        Page page;
        page.offset = offset;
        page.headSize = kHeadSize + count;
        page.size = page.headSize;
        page.stream = head.toUInt(14U, false);
        page.number = head.toUInt(18U, false);
        page.isFirst = (head[5] & 2) != 0;
        if (page.isFirst && !wasFirst) ++part;
        wasFirst = page.isFirst;
        page.part = part;
        for (const char size : sizes) {
            const auto bytes = static_cast<unsigned char>(size);
            page.size += bytes;
            page.isOpen = bytes == 255;
            if (!page.isOpen) ++page.ended;
        }
        if (!visit(page)) return;
        offset += page.size;
    }
}

inline std::uint32_t checksum(const TagLib::ByteVector& bytes) {
    static const auto table = [] {
        std::array<std::uint32_t, 256> entries{};
        for (std::uint32_t i = 0; i < entries.size(); ++i) {
            std::uint32_t entry = i << 24;
            for (int bit = 0; bit < 8; ++bit) {
                entry = (entry << 1) ^ ((entry & 0x80000000U) != 0 ? 0x04c11db7U : 0U);
            }
            entries[i] = entry;
        }
        return entries;
    }();
    std::uint32_t sum = 0;
    for (const char byte : bytes) {
        sum = (sum << 8) ^ table[(sum >> 24) ^ static_cast<unsigned char>(byte)];
    }
    return sum;
}

inline void renumber(TagLib::File* file, const Page& page, unsigned int number) {
    file->seek(page.offset);
    TagLib::ByteVector bytes = file->readBlock(static_cast<size_t>(page.size));
    const auto put = [&bytes](unsigned int at, std::uint32_t value) {
        const auto data = TagLib::ByteVector::fromUInt(value, false);
        std::copy(data.begin(), data.end(), bytes.begin() + at);
    };
    put(18, number);
    put(22, 0);
    put(22, checksum(bytes));
    file->seek(page.offset + 18);
    file->writeBlock(bytes.mid(18, 8));
}

}  // namespace ogg_streams_detail

/** What a save has to know of an Ogg file with several streams; empty for any other. */
struct OggStreams {
    unsigned int edited = 0;
    /** Joined files can use one number for a stream of each. */
    [[nodiscard]] bool is_edited(const ogg_streams_detail::Page& page) const {
        return page.stream == edited && page.part == 0;
    }
    /** Whether a page of another stream stands inside a packet that a save writes. */
    bool isInterleaved = false;
    /** The number of each page, in the order of the file. */
    std::vector<unsigned int> editedNumbers;
    std::vector<unsigned int> otherNumbers;
};

/** To be called before a save of \a file. */
inline OggStreams ogg_streams(TagLib::File* file) {
    using namespace ogg_streams_detail;
    OggStreams streams;
    if (dynamic_cast<TagLib::Ogg::File*>(file) == nullptr) return streams;
    // All streams begin before any goes on.
    std::vector<Page> begun;
    each_page(file, [&](const Page& page) {
        if (page.isFirst) begun.push_back(page);
        return page.isFirst;
    });
    if (begun.size() < 2) return streams;
    // TagLib edits the first stream, or in a Vorbis file the first one of Vorbis.
    auto edited = begun.begin();
    if (dynamic_cast<TagLib::Vorbis::File*>(file) != nullptr) {
        edited = std::find_if(begun.begin(), begun.end(), [file](const Page& page) {
            file->seek(page.offset + page.headSize);
            return file->readBlock(7) == "\x01vorbis";
        });
        if (edited == begun.end()) edited = begun.begin();
    }
    streams.edited = edited->stream;
    auto* flac = dynamic_cast<OggFlacFile*>(file);
    const std::set<unsigned int> written =
        flac != nullptr ? flac->written_packets() : std::set<unsigned int>{1};
    unsigned int packet = 0;
    bool isOpen = false;
    bool otherInside = false;
    each_page(file, [&](const Page& page) {
        if (!streams.is_edited(page)) {
            streams.otherNumbers.push_back(page.number);
            otherInside = isOpen;
            return true;
        }
        streams.editedNumbers.push_back(page.number);
        if (otherInside && written.contains(packet)) streams.isInterleaved = true;
        otherInside = false;
        packet += page.ended;
        isOpen = page.isOpen;
        return true;
    });
    return streams;
}

/** After the save: give each page of \a file its number. */
inline void settle_ogg_streams(TagLib::File* file, const OggStreams& streams) {
    using namespace ogg_streams_detail;
    if (streams.otherNumbers.empty()) return;
    std::vector<Page> edited;
    std::vector<Page> others;
    each_page(file, [&](const Page& page) {
        (streams.is_edited(page) ? edited : others).push_back(page);
        return true;
    });
    for (size_t i = 0; i < others.size() && i < streams.otherNumbers.size(); ++i) {
        const unsigned int number = streams.otherNumbers[i];
        if (others[i].number != number) renumber(file, others[i], number);
    }
    // The pages behind the written ones are the same, counted from the end.
    const auto more = static_cast<unsigned int>(edited.size() - streams.editedNumbers.size());
    for (size_t i = 0; i < edited.size() && i < streams.editedNumbers.size(); ++i) {
        const Page& page = edited[edited.size() - 1 - i];
        const unsigned int number =
            streams.editedNumbers[streams.editedNumbers.size() - 1 - i] + more;
        if (page.number != number) renumber(file, page, number);
    }
}

}  // namespace taglib_wasm
