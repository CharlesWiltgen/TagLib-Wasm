#include "taglib_ratings.h"
#include "core/taglib_msgpack_safe.h"

#include <tfile.h>
#include <tstring.h>
#include <tstringlist.h>
#include <mpack/mpack.h>

#include <mpeg/mpegfile.h>
#include <mpeg/id3v2/id3v2tag.h>
#include <mpeg/id3v2/frames/popularimeterframe.h>
#include <flac/flacfile.h>
#include <ogg/xiphcomment.h>
#include <ogg/vorbis/vorbisfile.h>
#include <ogg/opus/opusfile.h>
#include <mp4/mp4file.h>
#include <mp4/mp4tag.h>
#include <mp4/mp4item.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <utility>

static constexpr uint32_t MAX_RATING_ENTRIES = 16;
static constexpr const char* MP4_RATING_KEY = "----:com.apple.iTunes:RATING";

struct RatingEntry {
    double rating = 0.0;  // 0.0-1.0 normalized
    std::string email;
    uint32_t counter = 0;
};

static double clamp_unit(double value) {
    if (value < 0.0) return 0.0;
    if (value > 1.0) return 1.0;
    return value;
}

/** Xiph and MP4 string ratings may be percentages (0-100). */
static double normalize_rating(double value) {
    if (value > 1.0) value /= 100.0;
    return clamp_unit(value);
}

/*! Normalize to 0..1; NaN and out-of-range values must not reach a cast. */
static double sanitize_rating(double rating) {
    if (std::isnan(rating)) return 0.0;
    return std::clamp(rating, 0.0, 1.0);
}

static int to_byte_rating(double rating) {
    return static_cast<int>(sanitize_rating(rating) * 255.0 + 0.5);
}

static void reset_entry(RatingEntry& entry, double rating) {
    entry.rating = rating;
    entry.email.clear();
    entry.counter = 0;
}

static uint32_t collect_mpeg_ratings(TagLib::MPEG::File* file,
                                     RatingEntry* entries,
                                     uint32_t max_entries)
{
    TagLib::ID3v2::Tag const* tag = file->ID3v2Tag();
    if (!tag) return 0;

    uint32_t count = 0;
    for (const auto& frame : tag->frameList("POPM")) {
        if (count >= max_entries) break;
        auto const* popm =
            dynamic_cast<TagLib::ID3v2::PopularimeterFrame*>(frame);
        if (!popm) continue;
        auto& entry = entries[count];
        entry.rating = popm->rating() / 255.0;
        entry.email = popm->email().to8Bit(true).substr(0, 255);
        entry.counter = popm->counter();
        count++;
    }
    return count;
}

static uint32_t collect_xiph_ratings(TagLib::Ogg::XiphComment const* xiph,
                                     RatingEntry* entries,
                                     uint32_t max_entries)
{
    if (!xiph || !xiph->contains("RATING")) return 0;

    uint32_t count = 0;
    const auto& values = xiph->fieldListMap()["RATING"];
    for (const auto& value : values) {
        if (count >= max_entries) break;
        std::string text = value.to8Bit(true);
        double rating = text.empty() ? 0.0 : std::strtod(text.c_str(), nullptr);
        reset_entry(entries[count], normalize_rating(rating));
        count++;
    }
    return count;
}

static uint32_t collect_mp4_ratings(const TagLib::MP4::File* file,
                                    RatingEntry* entries,
                                    uint32_t max_entries)
{
    if (max_entries == 0) return 0;
    TagLib::MP4::Tag const* tag = file->tag();
    if (!tag || !tag->contains(MP4_RATING_KEY)) return 0;

    TagLib::MP4::Item item = tag->item(MP4_RATING_KEY);
    if (!item.isValid()) return 0;

    double rating = 0.0;
    if (item.type() == TagLib::MP4::Item::Type::Int) {
        int value = item.toInt();
        rating = (value > 100) ? value / 255.0 : value / 100.0;
    } else if (item.type() == TagLib::MP4::Item::Type::StringList) {
        TagLib::StringList list = item.toStringList();
        if (!list.isEmpty()) {
            std::string text = list.front().to8Bit(true);
            rating = std::strtod(text.c_str(), nullptr);
            if (rating > 1.0) rating /= 100.0;
        }
    }
    reset_entry(entries[0], clamp_unit(rating));
    return 1;
}

static uint32_t collect_ratings(TagLib::File* file,
                                RatingEntry* entries, uint32_t max_entries)
{
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file)) {
        return collect_mpeg_ratings(mpeg, entries, max_entries);
    }
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        return collect_xiph_ratings(flac->xiphComment(), entries, max_entries);
    }
    if (auto const* vorbis = dynamic_cast<TagLib::Ogg::Vorbis::File*>(file)) {
        return collect_xiph_ratings(vorbis->tag(), entries, max_entries);
    }
    if (auto const* opus = dynamic_cast<TagLib::Ogg::Opus::File*>(file)) {
        return collect_xiph_ratings(opus->tag(), entries, max_entries);
    }
    if (auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        return collect_mp4_ratings(mp4, entries, max_entries);
    }
    return 0;
}

uint32_t count_ratings(TagLib::File* file) {
    std::array<RatingEntry, MAX_RATING_ENTRIES> entries{};
    return collect_ratings(file, entries.data(), MAX_RATING_ENTRIES);
}

void encode_ratings(mpack_writer_t* writer, TagLib::File* file) {
    std::array<RatingEntry, MAX_RATING_ENTRIES> entries{};
    uint32_t count = collect_ratings(file, entries.data(), MAX_RATING_ENTRIES);
    if (count == 0) return;

    mpack_write_cstr(writer, "ratings");
    mpack_start_array(writer, count);

    for (uint32_t i = 0; i < count; i++) {
        mpack_start_map(writer, 3);

        mpack_write_cstr(writer, "rating");
        mpack_write_double(writer, entries[i].rating);

        mpack_write_cstr(writer, "email");
        mpack_write_cstr(writer, entries[i].email.c_str());

        mpack_write_cstr(writer, "counter");
        mpack_write_uint(writer, entries[i].counter);

        mpack_finish_map(writer);
    }

    mpack_finish_array(writer);
}

static void apply_mpeg_ratings(TagLib::MPEG::File* file,
                               const RatingEntry* entries, uint32_t count)
{
    TagLib::ID3v2::Tag* tag = file->ID3v2Tag(true);
    tag->removeFrames("POPM");
    for (uint32_t i = 0; i < count; i++) {
        auto* popm = new TagLib::ID3v2::PopularimeterFrame();
        popm->setRating(to_byte_rating(entries[i].rating));
        if (!entries[i].email.empty() && entries[i].email[0] != '\0') {
            popm->setEmail(
                TagLib::String(entries[i].email.c_str(), TagLib::String::UTF8));
        }
        popm->setCounter(entries[i].counter);
        tag->addFrame(popm);
    }
}

static void apply_xiph_ratings(TagLib::Ogg::XiphComment* xiph,
                               const RatingEntry* entries, uint32_t count)
{
    xiph->removeFields("RATING");
    for (uint32_t i = 0; i < count; i++) {
        std::array<char, 32> buffer{};
        std::snprintf(buffer.data(), buffer.size(), "%.6g", entries[i].rating);
        xiph->addField("RATING",
            TagLib::String(buffer.data(), TagLib::String::UTF8), false);
    }
}

static void apply_mp4_ratings(const TagLib::MP4::File* file,
                              const RatingEntry* entries, uint32_t count)
{
    TagLib::MP4::Tag* tag = file->tag();
    if (!tag) return;
    tag->removeItem(MP4_RATING_KEY);
    // MP4 freeform atoms support only a single rating value.
    if (count == 0) return;

    std::array<char, 32> buffer{};
    std::snprintf(buffer.data(), buffer.size(), "%.6g", entries[0].rating);
    TagLib::StringList list;
    list.append(TagLib::String(buffer.data(), TagLib::String::UTF8));
    tag->setItem(MP4_RATING_KEY, TagLib::MP4::Item(list));
}

static void apply_ratings_to_file(TagLib::File* file,
                                  const RatingEntry* entries, uint32_t count)
{
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file)) {
        apply_mpeg_ratings(mpeg, entries, count);
        return;
    }

    TagLib::Ogg::XiphComment* xiph = nullptr;
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        xiph = flac->xiphComment(true);
    } else if (auto const* vorbis = dynamic_cast<TagLib::Ogg::Vorbis::File*>(file)) {
        xiph = vorbis->tag();
    } else if (auto const* opus = dynamic_cast<TagLib::Ogg::Opus::File*>(file)) {
        xiph = opus->tag();
    }
    if (xiph) {
        apply_xiph_ratings(xiph, entries, count);
        return;
    }

    if (auto const* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        apply_mp4_ratings(mp4, entries, count);
    }
}

enum class KeyRead { Ok, Malformed, ReaderError };
enum class EntryParse { Ok, Malformed, ReaderError };
enum class KeyOutcome { Continue, Stop, ParseFailed };

template <size_t N>
static KeyRead read_map_key(mpack_reader_t* reader,
                            std::array<char, N>& key)
{
    using enum KeyRead;
    uint32_t len = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return ReaderError;
    if (len >= N) return Malformed;

    mpack_read_bytes(reader, key.data(), len);
    mpack_done_str(reader);
    key[len] = '\0';
    return Ok;
}

static void parse_rating_value(mpack_reader_t* reader, RatingEntry& entry) {
    switch (mpack_tag_t tag = mpack_peek_tag(reader); tag.type) {
    case mpack_type_double:
        entry.rating = mpack_expect_double(reader);
        break;
    case mpack_type_float:
        entry.rating = static_cast<double>(mpack_expect_float(reader));
        break;
    // An integral normalized rating (0 or 1) arrives as a msgpack int, not a
    // raw 0-255 byte: the JS encoder emits integers for whole-number doubles.
    case mpack_type_uint:
        entry.rating = static_cast<double>(mpack_expect_u64(reader));
        break;
    case mpack_type_int:
        entry.rating = static_cast<double>(mpack_expect_i64(reader));
        break;
    default:
        taglib_wasm::discard_value(reader);
        break;
    }
    entry.rating = sanitize_rating(entry.rating);
}

static bool parse_email(mpack_reader_t* reader, RatingEntry& entry) {
    uint32_t len = mpack_expect_str(reader);
    if (mpack_reader_error(reader) != mpack_ok) return false;

    if (len < 256) {
        if (!taglib_wasm::msgpack_has_remaining(reader, len)) {
            taglib_wasm::msgpack_flag_malformed(reader);
            return false;
        }
        entry.email.resize(len);
        if (len > 0) mpack_read_bytes(reader, entry.email.data(), len);
    } else {
        mpack_skip_bytes(reader, len);
        entry.email.clear();
    }
    mpack_done_str(reader);
    return true;
}

static bool parse_rating_field(mpack_reader_t* reader, RatingEntry& entry,
                               const char* key)
{
    if (std::strcmp(key, "rating") == 0) {
        parse_rating_value(reader, entry);
        return true;
    }
    if (std::strcmp(key, "email") == 0) {
        return parse_email(reader, entry);
    }
    if (std::strcmp(key, "counter") == 0) {
        entry.counter = static_cast<uint32_t>(mpack_expect_u64(reader));
        return true;
    }
    taglib_wasm::discard_value(reader);
    return true;
}

static EntryParse parse_rating_entry(mpack_reader_t* reader,
                                     uint32_t fields,
                                     RatingEntry& entry)
{
    for (uint32_t i = 0; i < fields; i++) {
        std::array<char, 64> key{};
        KeyRead key_result = read_map_key(reader, key);
        if (key_result == KeyRead::Malformed) return EntryParse::Malformed;
        if (key_result == KeyRead::ReaderError) return EntryParse::ReaderError;
        if (!parse_rating_field(reader, entry, key.data())) {
            return EntryParse::ReaderError;
        }
    }

    mpack_done_map(reader);
    return EntryParse::Ok;
}

static EntryParse parse_ratings_array(mpack_reader_t* reader,
                                      RatingEntry* entries,
                                      uint32_t max_entries,
                                      uint32_t& parsed)
{
    uint32_t array_count = mpack_expect_array(reader);
    parsed = 0;

    for (uint32_t i = 0; i < array_count; i++) {
        uint32_t fields = mpack_expect_map(reader);
        if (mpack_reader_error(reader) != mpack_ok) {
            return EntryParse::ReaderError;
        }

        RatingEntry entry{};
        if (const EntryParse result = parse_rating_entry(reader, fields, entry);
            result != EntryParse::Ok) {
            // The old parser still applied fields read before a reader error;
            // keep the partial entry, but never append one that was not read.
            if (result == EntryParse::ReaderError && parsed < max_entries) {
                entries[parsed++] = std::move(entry);
            }
            return result;
        }
        if (parsed < max_entries) {
            entries[parsed++] = std::move(entry);
        }
    }

    mpack_done_array(reader);
    return EntryParse::Ok;
}

/** Handles the "ratings" value; Stop reports a reader error after applying. */
static KeyOutcome apply_ratings_key(TagLib::File* file, mpack_reader_t* reader,
                                    bool& found) {
    using enum KeyOutcome;
    found = true;
    if (mpack_peek_tag(reader).type != mpack_type_array) {
        taglib_wasm::discard_value(reader);
        return Continue;
    }

    std::array<RatingEntry, MAX_RATING_ENTRIES> entries{};
    uint32_t parsed = 0;
    const EntryParse result = parse_ratings_array(
        reader, entries.data(), MAX_RATING_ENTRIES, parsed);
    if (result == EntryParse::Malformed) return ParseFailed;

    // Match the old reader-error path: apply what parsed (including the partial
    // entry), then fail.
    apply_ratings_to_file(file, entries.data(), parsed);
    return result == EntryParse::ReaderError ? Stop : Continue;
}

tl_error_code apply_ratings_from_msgpack(
    TagLib::File* file, std::span<const uint8_t> data)
{
    using enum KeyRead;
    mpack_reader_t reader;
    mpack_reader_init_data(
        &reader, reinterpret_cast<const char*>(data.data()), data.size());

    uint32_t map_count = mpack_expect_map(&reader);
    if (mpack_reader_error(&reader) != mpack_ok) {
        mpack_reader_destroy(&reader);
        return TL_ERROR_PARSE_FAILED;
    }

    bool found = false;
    bool stop = false;
    for (uint32_t i = 0; i < map_count; i++) {
        std::array<char, 256> key{};
        const KeyRead key_result = read_map_key(&reader, key);
        if (key_result == Malformed) {
            mpack_reader_destroy(&reader);
            return TL_ERROR_PARSE_FAILED;
        }
        if (key_result == ReaderError) {
            stop = true;
        } else if (std::strcmp(key.data(), "ratings") != 0) {
            taglib_wasm::discard_value(&reader);
        } else {
            const KeyOutcome outcome = apply_ratings_key(file, &reader, found);
            if (outcome == KeyOutcome::ParseFailed) {
                mpack_reader_destroy(&reader);
                return TL_ERROR_PARSE_FAILED;
            }
            stop = outcome == KeyOutcome::Stop;
        }
        if (stop) break;
    }

    mpack_done_map(&reader);
    mpack_error_t error = mpack_reader_destroy(&reader);

    if (!found) return TL_SUCCESS;
    return (error == mpack_ok) ? TL_SUCCESS : TL_ERROR_PARSE_FAILED;
}
