/**
 * @fileoverview Shared native rating model and application.
 *
 * Both Wasm backends collect, sanitize and write ratings through these helpers:
 * one normalization (NaN/out-of-range), one POPM rounding, one Xiph/MP4 number
 * format, one Xiph/MP4 text parse, and one collection model. Bindings only
 * transport the entries.
 */
#ifndef TAGLIB_RATING_CORE_H
#define TAGLIB_RATING_CORE_H

#include "taglib_id3v2_tags.h"

#include <flacfile.h>
#include <id3v2tag.h>
#include <mp4file.h>
#include <mp4item.h>
#include <mp4tag.h>
#include <mpeg/id3v2/frames/popularimeterframe.h>
#include <mpegfile.h>
#include <ogg/opus/opusfile.h>
#include <ogg/vorbis/vorbisfile.h>
#include <ogg/xiphcomment.h>
#include <tfile.h>
#include <tstring.h>
#include <tstringlist.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace taglib_wasm {

inline constexpr const char* kMp4RatingKey = "----:com.apple.iTunes:RATING";

/** Every MP4 atom spelling a rating can be stored in, in read priority. */
inline constexpr const char* kMp4RatingKeys[] = {
    kMp4RatingKey,
    "----:com.apple.iTunes:rating",
    "rate",
};

/** One rating in the shared native model (read collection and write input). */
struct RatingEntry {
    double rating = 0.0;  // 0.0-1.0 normalized
    std::string email;
    uint32_t counter = 0;
};

/** Normalize to 0..1; NaN and out-of-range values must not reach a cast. */
inline double sanitize_rating(double rating) {
    if (std::isnan(rating)) return 0.0;
    return std::clamp(rating, 0.0, 1.0);
}

inline int rating_popm_byte(double rating) {
    return static_cast<int>(sanitize_rating(rating) * 255.0 + 0.5);
}

inline std::string format_rating(double rating) {
    std::array<char, 32> buffer{};
    std::snprintf(buffer.data(), buffer.size(), "%.6g",
                  sanitize_rating(rating));
    return std::string(buffer.data());
}

/**
 * Parse one Xiph/MP4 rating text ("0.0-1.0" or a 0-100 percentage). The whole
 * string must be a finite number; invalid text is rejected so both backends
 * skip it identically.
 */
inline bool parse_rating_text(const std::string& text, double* rating) {
    if (text.empty()) return false;
    char* end = nullptr;
    const double value = std::strtod(text.c_str(), &end);
    if (end == text.c_str() || end == nullptr || *end != '\0') return false;
    if (!std::isfinite(value)) return false;
    *rating = sanitize_rating(value > 1.0 ? value / 100.0 : value);
    return true;
}

inline double mp4_int_rating(int value) {
    return value > 100 ? value / 255.0 : value / 100.0;
}

inline void collect_id3v2_ratings(TagLib::File* file,
                                  std::vector<RatingEntry>& out) {
    for (const auto* frame : shown_id3v2_frames(file, "POPM")) {
        auto const* popm =
            dynamic_cast<const TagLib::ID3v2::PopularimeterFrame*>(frame);
        if (popm == nullptr) continue;
        RatingEntry entry;
        entry.rating = popm->rating() / 255.0;
        entry.email = popm->email().to8Bit(true);
        entry.counter = popm->counter();
        out.push_back(std::move(entry));
    }
}

inline void collect_xiph_ratings(const TagLib::Ogg::XiphComment* xiph,
                                 std::vector<RatingEntry>& out) {
    if (xiph == nullptr || !xiph->contains("RATING")) return;
    for (const auto& value : xiph->fieldListMap()["RATING"]) {
        double rating = 0.0;
        if (!parse_rating_text(value.to8Bit(true), &rating)) continue;
        RatingEntry entry;
        entry.rating = rating;
        out.push_back(std::move(entry));
    }
}

/**
 * Parse one MP4 rating atom. Returns false when the atom is absent or its
 * representation is unparseable; an invalid text atom is skipped so it can
 * neither fabricate a zero rating nor hide a valid lower-priority atom.
 */
inline bool read_mp4_rating_atom(const TagLib::MP4::Tag* tag,
                                 const char* atom, double* out) {
    if (!tag->contains(atom)) return false;
    const TagLib::MP4::Item item = tag->item(atom);
    if (!item.isValid()) return false;
    if (item.type() == TagLib::MP4::Item::Type::Int) {
        *out = mp4_int_rating(item.toInt());
        return true;
    }
    if (item.type() != TagLib::MP4::Item::Type::StringList) return false;
    const TagLib::StringList list = item.toStringList();
    if (list.isEmpty()) return false;
    double parsed = 0.0;
    if (!parse_rating_text(list.front().to8Bit(true), &parsed)) return false;
    *out = parsed;
    return true;
}

inline void collect_mp4_ratings(TagLib::MP4::File* file,
                                std::vector<RatingEntry>& out) {
    TagLib::MP4::Tag const* tag = file->tag();
    if (tag == nullptr) return;
    for (const char* atom : kMp4RatingKeys) {
        double rating = 0.0;
        if (!read_mp4_rating_atom(tag, atom, &rating)) continue;
        RatingEntry entry;
        entry.rating = sanitize_rating(rating);
        out.push_back(std::move(entry));
        return;
    }
}

/** The Vorbis comment that holds \a file's own ratings, or nullptr. */
inline TagLib::Ogg::XiphComment* ratings_comment(TagLib::File* file, bool create) {
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        return flac->xiphComment(create);
    }
    if (auto* vorbis = dynamic_cast<TagLib::Ogg::Vorbis::File*>(file)) {
        return vorbis->tag();
    }
    auto* opus = dynamic_cast<TagLib::Ogg::Opus::File*>(file);
    return opus != nullptr ? opus->tag() : nullptr;
}

/**
 * Whether \a file's ID3v2 tags hold copies of its ratings, beside its own (a
 * FLAC's, taglib-mfmy.49.1). A copy is shown where the file's own holds none.
 */
inline bool id3v2_copies_ratings(TagLib::File* file) {
    return file_carries_id3v2(*file) && !id3v2_is_own_tag(*file);
}

/**
 * The ratings \a file shows. They are one field: the file's own, or, where it
 * holds none, a copy's. In every format whose own tag is ID3v2 they are its POPM
 * frames (taglib-mfmy.77).
 */
inline void collect_ratings(TagLib::File* file,
                            std::vector<RatingEntry>& out) {
    if (file == nullptr) return;
    if (id3v2_is_own_tag(*file)) {
        collect_id3v2_ratings(file, out);
        return;
    }
    if (auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        collect_mp4_ratings(mp4, out);
        return;
    }
    collect_xiph_ratings(ratings_comment(file, false), out);
    if (out.empty() && id3v2_copies_ratings(file)) collect_id3v2_ratings(file, out);
}

inline OwnedId3v2Frames popm_frames(const std::vector<RatingEntry>& entries) {
    OwnedId3v2Frames frames;
    for (const auto& entry : entries) {
        auto popm = std::make_unique<TagLib::ID3v2::PopularimeterFrame>();
        popm->setRating(rating_popm_byte(entry.rating));
        if (!entry.email.empty() && entry.email[0] != '\0') {
            popm->setEmail(TagLib::String(entry.email, TagLib::String::UTF8));
        }
        popm->setCounter(entry.counter);
        frames.push_back(std::move(popm));
    }
    return frames;
}

/**
 * Make \a entries the ratings that \a file's ID3v2 tags hold as a copy, where they
 * hold one, as an MP3's are written. Where they hold none, none is added.
 */
inline void apply_copied_id3v2_ratings(TagLib::File* file,
                                       const std::vector<RatingEntry>& entries) {
    if (shown_id3v2_frames(file, "POPM").empty()) return;
    set_id3v2_frames(file, "POPM", popm_frames(entries));
}

inline void apply_xiph_ratings(TagLib::Ogg::XiphComment* xiph,
                               const std::vector<RatingEntry>& entries) {
    xiph->removeFields("RATING");
    for (const auto& entry : entries) {
        xiph->addField(
            "RATING",
            TagLib::String(format_rating(entry.rating), TagLib::String::UTF8),
            false);
    }
}

inline void apply_mp4_ratings(TagLib::MP4::File* file,
                              const std::vector<RatingEntry>& entries) {
    TagLib::MP4::Tag* tag = file->tag();
    if (tag == nullptr) return;
    // Replace every readable representation, not only the canonical one;
    // otherwise a rate/rating atom would survive setRatings([]).
    for (const char* atom : kMp4RatingKeys) tag->removeItem(atom);
    // MP4 freeform atoms support only a single rating value.
    if (entries.empty()) return;
    TagLib::StringList list;
    list.append(TagLib::String(format_rating(entries[0].rating),
                               TagLib::String::UTF8));
    tag->setItem(kMp4RatingKey, TagLib::MP4::Item(list));
}

/** Whether apply_ratings_to_file() without entries finds one to remove. */
inline bool holds_ratings(TagLib::File* file) {
    const bool id3v2 = !shown_id3v2_frames(file, "POPM").empty();
    if (id3v2_is_own_tag(*file)) return id3v2;
    if (const auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        return mp4->tag() != nullptr &&
               std::any_of(std::begin(kMp4RatingKeys), std::end(kMp4RatingKeys),
                           [&](const char* atom) { return mp4->tag()->contains(atom); });
    }
    const auto* xiph = ratings_comment(file, false);
    return (xiph != nullptr && xiph->contains("RATING")) ||
           (id3v2 && id3v2_copies_ratings(file));
}

/** Make \a entries \a file's ratings: its own, and each copy's (collect_ratings()). */
inline void apply_ratings_to_file(TagLib::File* file,
                                  const std::vector<RatingEntry>& entries) {
    if (id3v2_is_own_tag(*file)) {
        set_id3v2_frames(file, "POPM", popm_frames(entries));
        return;
    }
    if (auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        apply_mp4_ratings(mp4, entries);
        return;
    }
    if (id3v2_copies_ratings(file)) apply_copied_id3v2_ratings(file, entries);
    if (auto* xiph = ratings_comment(file, true)) apply_xiph_ratings(xiph, entries);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_RATING_CORE_H
