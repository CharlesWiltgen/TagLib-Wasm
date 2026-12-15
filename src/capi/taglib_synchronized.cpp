/**
 * Typed ID3v2 synchronized frames: SYLT (synchronized lyrics) and ETCO
 * (event timing codes).
 *
 * Neither frame is representable through TagLib's PropertyMap, so both ride
 * dedicated snapshot keys (taglib-qmec). The snapshot is pruned by the same
 * rules as chapters: MPEG/ID3v2 only, keys present only when frames are.
 */

#include "taglib_synchronized.h"
#include "core/taglib_msgpack_safe.h"

#include <tbytevector.h>
#include <tfile.h>
#include <tstring.h>
#include <mpack/mpack.h>

#include <mpeg/id3v2/frames/eventtimingcodesframe.h>
#include <mpeg/id3v2/frames/synchronizedlyricsframe.h>
#include <mpeg/id3v2/id3v2tag.h>
#include <mpeg/mpegfile.h>

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <memory>
#include <span>
#include <string>
#include <vector>

namespace {

using SyltFrame = TagLib::ID3v2::SynchronizedLyricsFrame;
using EtcoFrame = TagLib::ID3v2::EventTimingCodesFrame;

/** The ID3v2 tag, or nullptr when the file is not MPEG/ADTS or has none. */
TagLib::ID3v2::Tag* get_id3_tag(TagLib::File* file) {
    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    return mpeg ? mpeg->ID3v2Tag() : nullptr;
}

uint32_t count_sylt(const TagLib::ID3v2::Tag* tag) {
    uint32_t count = 0;
    for (const auto* frame : tag->frameList("SYLT"))
        if (dynamic_cast<const SyltFrame*>(frame)) count++;
    return count;
}

bool has_etco(const TagLib::ID3v2::Tag* tag) {
    return std::ranges::any_of(tag->frameList("ETCO"), [](const auto* frame) {
        return dynamic_cast<const EtcoFrame*>(frame) != nullptr;
    });
}

void write_string(mpack_writer_t* writer, const TagLib::String& value) {
    const std::string utf8 = value.to8Bit(true);
    mpack_write_str(writer, utf8.c_str(), static_cast<uint32_t>(utf8.size()));
}

void encode_sylt(mpack_writer_t* writer, const TagLib::ID3v2::Tag* tag) {
    const uint32_t valid = count_sylt(tag);
    if (valid == 0) return;

    mpack_write_cstr(writer, "synchronizedLyrics");
    mpack_start_array(writer, valid);
    for (const auto* frame : tag->frameList("SYLT")) {
        const auto* sylt = dynamic_cast<const SyltFrame*>(frame);
        if (!sylt) continue;

        const TagLib::String description = sylt->description();
        const TagLib::ByteVector language = sylt->language();
        const auto lines = sylt->synchedText();

        mpack_start_map(writer, description.isEmpty() ? 4 : 5);
        mpack_write_cstr(writer, "language");
        mpack_write_str(writer, language.data(),
                        static_cast<uint32_t>(language.size()));
        mpack_write_cstr(writer, "type");
        mpack_write_uint(writer, static_cast<uint32_t>(sylt->type()));
        mpack_write_cstr(writer, "timestampFormat");
        mpack_write_uint(writer, static_cast<uint32_t>(sylt->timestampFormat()));
        if (!description.isEmpty()) {
            mpack_write_cstr(writer, "description");
            write_string(writer, description);
        }
        mpack_write_cstr(writer, "lines");
        mpack_start_array(writer, static_cast<uint32_t>(lines.size()));
        for (const auto& line : lines) {
            mpack_start_map(writer, 2);
            mpack_write_cstr(writer, "timeMs");
            mpack_write_uint(writer, line.time);
            mpack_write_cstr(writer, "text");
            write_string(writer, line.text);
            mpack_finish_map(writer);
        }
        mpack_finish_array(writer);
        mpack_finish_map(writer);
    }
    mpack_finish_array(writer);
}

void encode_etco(mpack_writer_t* writer, const TagLib::ID3v2::Tag* tag) {
    for (const auto* frame : tag->frameList("ETCO")) {
        const auto* etco = dynamic_cast<const EtcoFrame*>(frame);
        if (!etco) continue;

        const auto events = etco->synchedEvents();
        mpack_write_cstr(writer, "eventTimingCodes");
        mpack_start_map(writer, 2);
        mpack_write_cstr(writer, "timestampFormat");
        mpack_write_uint(writer, static_cast<uint32_t>(etco->timestampFormat()));
        mpack_write_cstr(writer, "events");
        mpack_start_array(writer, static_cast<uint32_t>(events.size()));
        for (const auto& event : events) {
            mpack_start_map(writer, 2);
            mpack_write_cstr(writer, "timeMs");
            mpack_write_uint(writer, event.time);
            mpack_write_cstr(writer, "type");
            mpack_write_uint(writer, static_cast<uint32_t>(event.type));
            mpack_finish_map(writer);
        }
        mpack_finish_array(writer);
        mpack_finish_map(writer);
        return; // At most one ETCO frame per tag.
    }
}

struct SyltLine {
    unsigned int timeMs = 0;
    std::string text;
};

struct SyltEntry {
    std::string language;
    std::string description;
    unsigned int type = 0;
    unsigned int timestampFormat = 0;
    std::vector<SyltLine> lines;
};

struct EtcoEvent {
    unsigned int timeMs = 0;
    unsigned int type = 0;
};

struct EtcoEntry {
    unsigned int timestampFormat = 2;
    std::vector<EtcoEvent> events;
};

bool read_string(mpack_reader_t* reader, std::string& out) {
    const uint32_t length = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    if (!taglib_wasm::msgpack_has_remaining(reader, length)) {
        taglib_wasm::msgpack_flag_malformed(reader);
        return false;
    }
    out.resize(length);
    if (length > 0) mpack_read_bytes(reader, out.data(), length);
    mpack_done_str(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

template <std::size_t N>
bool read_key(mpack_reader_t* reader, std::array<char, N>& key) {
    const uint32_t length = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok || length >= key.size())
        return false;
    mpack_read_bytes(reader, key.data(), length);
    mpack_done_str(reader);
    key[length] = '\0';
    return mpack_reader_error(reader) == mpack_ok;
}

bool read_sylt_line(mpack_reader_t* reader, SyltLine& line) {
    const uint32_t fields = mpack_expect_map(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    for (uint32_t i = 0; i < fields; i++) {
        std::array<char, 64> key{};
        if (!read_key(reader, key)) return false;
        if (strcmp(key.data(), "timeMs") == 0)
            line.timeMs = static_cast<unsigned int>(mpack_expect_u64(reader));
        else if (strcmp(key.data(), "text") == 0) {
            if (!read_string(reader, line.text)) return false;
        } else {
            taglib_wasm::discard_value(reader);
        }
    }
    mpack_done_map(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

bool read_sylt_lines(mpack_reader_t* reader, std::vector<SyltLine>& lines) {
    const uint32_t count = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    for (uint32_t i = 0; i < count; i++) {
        SyltLine line;
        if (!read_sylt_line(reader, line)) return false;
        lines.push_back(std::move(line));
    }
    mpack_done_array(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

bool read_sylt_field(mpack_reader_t* reader, SyltEntry& entry,
                     const char* key) {
    if (strcmp(key, "language") == 0)
        return read_string(reader, entry.language);
    if (strcmp(key, "description") == 0)
        return read_string(reader, entry.description);
    if (strcmp(key, "type") == 0) {
        entry.type = static_cast<unsigned int>(mpack_expect_u64(reader));
        return true;
    }
    if (strcmp(key, "timestampFormat") == 0) {
        entry.timestampFormat =
            static_cast<unsigned int>(mpack_expect_u64(reader));
        return true;
    }
    if (strcmp(key, "lines") == 0) return read_sylt_lines(reader, entry.lines);
    taglib_wasm::discard_value(reader);
    return true;
}

bool read_sylt_entry(mpack_reader_t* reader, SyltEntry& entry) {
    const uint32_t fields = mpack_expect_map(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    for (uint32_t i = 0; i < fields; i++) {
        std::array<char, 64> key{};
        if (!read_key(reader, key)) return false;
        if (!read_sylt_field(reader, entry, key.data())) return false;
    }
    mpack_done_map(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

bool read_sylt_array(mpack_reader_t* reader, std::vector<SyltEntry>& entries) {
    const uint32_t count = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    for (uint32_t i = 0; i < count; i++) {
        SyltEntry entry;
        if (!read_sylt_entry(reader, entry)) return false;
        entries.push_back(std::move(entry));
    }
    mpack_done_array(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

bool read_etco_event(mpack_reader_t* reader, EtcoEvent& event) {
    const uint32_t fields = mpack_expect_map(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    for (uint32_t i = 0; i < fields; i++) {
        std::array<char, 64> key{};
        if (!read_key(reader, key)) return false;
        if (strcmp(key.data(), "timeMs") == 0)
            event.timeMs = static_cast<unsigned int>(mpack_expect_u64(reader));
        else if (strcmp(key.data(), "type") == 0)
            event.type = static_cast<unsigned int>(mpack_expect_u64(reader));
        else
            taglib_wasm::discard_value(reader);
    }
    mpack_done_map(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

bool read_etco_events(mpack_reader_t* reader, std::vector<EtcoEvent>& events) {
    const uint32_t count = mpack_expect_array(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    for (uint32_t i = 0; i < count; i++) {
        EtcoEvent event;
        if (!read_etco_event(reader, event)) return false;
        events.push_back(event);
    }
    mpack_done_array(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

bool read_etco_field(mpack_reader_t* reader, EtcoEntry& entry,
                     const char* key) {
    if (strcmp(key, "timestampFormat") == 0) {
        entry.timestampFormat =
            static_cast<unsigned int>(mpack_expect_u64(reader));
        return true;
    }
    if (strcmp(key, "events") == 0)
        return read_etco_events(reader, entry.events);
    taglib_wasm::discard_value(reader);
    return true;
}

bool read_etco_entry(mpack_reader_t* reader, EtcoEntry& entry) {
    const uint32_t fields = mpack_expect_map(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    for (uint32_t i = 0; i < fields; i++) {
        std::array<char, 64> key{};
        if (!read_key(reader, key)) return false;
        if (!read_etco_field(reader, entry, key.data())) return false;
    }
    mpack_done_map(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

SyltFrame::TimestampFormat sylt_format(unsigned int code) {
    return code == 1 ? SyltFrame::AbsoluteMpegFrames
                     : SyltFrame::AbsoluteMilliseconds;
}

SyltFrame::Type sylt_type(unsigned int code) {
    return code <= 8 ? static_cast<SyltFrame::Type>(code) : SyltFrame::Other;
}

EtcoFrame::TimestampFormat etco_format(unsigned int code) {
    return code == 1 ? EtcoFrame::AbsoluteMpegFrames
                     : EtcoFrame::AbsoluteMilliseconds;
}

/** addFrame takes ownership of the passed frame. */
void add_owned_frame(TagLib::ID3v2::Tag* tag,
                     std::unique_ptr<TagLib::ID3v2::Frame> frame) {
    tag->addFrame(frame.release());
}

void write_sylt(TagLib::ID3v2::Tag* tag,
                const std::vector<SyltEntry>& entries) {
    tag->removeFrames("SYLT");
    for (const auto& entry : entries) {
        auto frame = std::make_unique<SyltFrame>(TagLib::String::UTF8);
        frame->setLanguage(
            TagLib::ByteVector(entry.language.data(), entry.language.size()));
        frame->setTimestampFormat(sylt_format(entry.timestampFormat));
        frame->setType(sylt_type(entry.type));
        frame->setDescription(
            TagLib::String(entry.description, TagLib::String::UTF8));
        SyltFrame::SynchedTextList lines;
        for (const auto& line : entry.lines)
            lines.append(SyltFrame::SynchedText(
                line.timeMs, TagLib::String(line.text, TagLib::String::UTF8)));
        frame->setSynchedText(lines);
        add_owned_frame(tag, std::move(frame));
    }
}

void write_etco(TagLib::ID3v2::Tag* tag, const EtcoEntry& entry) {
    tag->removeFrames("ETCO");
    auto frame = std::make_unique<EtcoFrame>();
    frame->setTimestampFormat(etco_format(entry.timestampFormat));
    EtcoFrame::SynchedEventList events;
    for (const auto& event : entry.events)
        events.append(EtcoFrame::SynchedEvent(
            event.timeMs, static_cast<EtcoFrame::EventType>(event.type)));
    frame->setSynchedEvents(events);
    add_owned_frame(tag, std::move(frame));
}

bool read_synchronized_etco(mpack_reader_t* reader, bool& etco_found,
                            bool& etco_clear, EtcoEntry& etco) {
    const auto type = mpack_peek_tag(reader).type;
    if (type == mpack_type_nil) {
        taglib_wasm::discard_value(reader);
        etco_found = true;
        etco_clear = true;
        return true;
    }
    if (type == mpack_type_map) {
        etco_found = true;
        return read_etco_entry(reader, etco);
    }
    taglib_wasm::discard_value(reader);
    return true;
}

bool read_synchronized_key(mpack_reader_t* reader, const char* key,
                           bool& sylt_found, std::vector<SyltEntry>& sylt,
                           bool& etco_found, bool& etco_clear,
                           EtcoEntry& etco) {
    if (strcmp(key, "synchronizedLyrics") == 0) {
        if (mpack_peek_tag(reader).type != mpack_type_array) {
            taglib_wasm::discard_value(reader);
            return true;
        }
        sylt_found = true;
        return read_sylt_array(reader, sylt);
    }
    if (strcmp(key, "eventTimingCodes") == 0)
        return read_synchronized_etco(reader, etco_found, etco_clear, etco);
    taglib_wasm::discard_value(reader);
    return true;
}

bool parse_synchronized_map(mpack_reader_t* reader, bool& sylt_found,
                            std::vector<SyltEntry>& sylt, bool& etco_found,
                            bool& etco_clear, EtcoEntry& etco) {
    const uint32_t map_count = mpack_expect_map(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;
    for (uint32_t i = 0; i < map_count; i++) {
        // Outer keys are PropertyMap keys (e.g. "TXXX:<description>"), which
        // TagLib accepts up to 255 bytes. A smaller buffer would fail the whole
        // parse and silently drop the synchronized frames on save.
        std::array<char, 256> key{};
        if (!read_key(reader, key)) return false;
        if (!read_synchronized_key(reader, key.data(), sylt_found, sylt,
                                   etco_found, etco_clear, etco))
            return false;
    }
    mpack_done_map(reader);
    return mpack_reader_error(reader) == mpack_ok;
}

} // namespace

uint32_t count_synchronized_keys(TagLib::File* file) {
    const auto* tag = get_id3_tag(file);
    if (!tag) return 0;
    uint32_t count = 0;
    if (count_sylt(tag) > 0) count++;
    if (has_etco(tag)) count++;
    return count;
}

void encode_synchronized_keys(mpack_writer_t* writer, TagLib::File* file) {
    const auto* tag = get_id3_tag(file);
    if (!tag) return;
    encode_sylt(writer, tag);
    encode_etco(writer, tag);
}

tl_error_code apply_synchronized_from_msgpack(
    TagLib::File* file, std::span<const uint8_t> data,
    const taglib_wasm::Id3v2RawOwnership* rawOwnership)
{
    mpack_reader_t reader;
    mpack_reader_init_data(
        &reader, reinterpret_cast<const char*>(data.data()), data.size());
    bool sylt_found = false;
    bool etco_found = false;
    bool etco_clear = false;
    std::vector<SyltEntry> sylt;
    EtcoEntry etco;
    const bool parsed = parse_synchronized_map(&reader, sylt_found, sylt,
                                               etco_found, etco_clear, etco);
    if (const mpack_error_t error = mpack_reader_destroy(&reader);
        !parsed || error != mpack_ok)
        return TL_ERROR_PARSE_FAILED;
    if (!sylt_found && !etco_found) return TL_SUCCESS;

    auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file);
    if (!mpeg) return TL_SUCCESS; // Other formats: silently skip.

    TagLib::ID3v2::Tag* tag = mpeg->ID3v2Tag(true);
    if (sylt_found) {
        if (rawOwnership != nullptr && rawOwnership->owns("SYLT")) {
            rawOwnership->noteSuppressed();
        } else {
            write_sylt(tag, sylt);
            if (rawOwnership != nullptr) rawOwnership->noteApplied();
        }
    }
    if (etco_found) {
        if (rawOwnership != nullptr && rawOwnership->owns("ETCO")) {
            rawOwnership->noteSuppressed();
        } else {
            if (etco_clear) tag->removeFrames("ETCO");
            else write_etco(tag, etco);
            if (rawOwnership != nullptr) rawOwnership->noteApplied();
        }
    }
    return TL_SUCCESS;
}
