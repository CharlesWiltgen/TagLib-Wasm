/**
 * @fileoverview A rating from 0 to 1, as TagLib-Wasm shows it, and the scale that each
 * format stores it in. The property RATING and the rating methods both convert here.
 *
 * TagLib passes a stored number through as it is. In MP4's `rate` 80 is four stars, and
 * in ASF's WM/SharedUserRating 75 is, so RATING would mean something else in each
 * format. A Vorbis comment states no scale: its text is shown as it stands.
 */
#pragma once

#include <mp4item.h>
#include <mp4tag.h>
#include <tstring.h>
#include <tstringlist.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <optional>
#include <string>

namespace taglib_wasm {

/** The atom a rating is written to: a whole number from 0 to 100, as text. */
inline constexpr const char* kMp4RatingAtom = "rate";

/**
 * Every MP4 atom a rating is read from, the one that counts first. TagLib-Wasm up to 3.0.3
 * wrote the freeform ones, from 0 to 1. They are removed where a rating is changed now, so
 * one that stands beside `rate` is the newer.
 */
inline constexpr const char* kMp4RatingAtoms[] = {
    "----:com.apple.iTunes:RATING",
    "----:com.apple.iTunes:rating",
    kMp4RatingAtom,
};

/** Normalize to 0..1; NaN and out-of-range values must not reach a cast. */
inline double sanitize_rating(double rating) {
    if (std::isnan(rating)) return 0.0;
    return std::clamp(rating, 0.0, 1.0);
}

inline std::string format_rating(double rating) {
    std::array<char, 32> buffer{};
    std::snprintf(buffer.data(), buffer.size(), "%.6g",
                  sanitize_rating(rating));
    return std::string(buffer.data());
}

/** The finite number that the whole of \a text states. */
inline std::optional<double> finite_number(const std::string& text) {
    char* end = nullptr;
    const double value = std::strtod(text.c_str(), &end);
    if (end == text.c_str() || *end != '\0' || !std::isfinite(value)) return {};
    return value;
}

/** The rating that a text without a scale states: from 0 to 1, or a percentage. */
inline std::optional<double> text_rating(const std::string& text) {
    const auto value = finite_number(text);
    if (!value) return {};
    return sanitize_rating(*value > 1.0 ? *value / 100.0 : *value);
}

/** The rating that \a values, written to RATING, state; none if it is no such number. */
inline std::optional<double> property_rating(const TagLib::StringList& values) {
    for (const auto& value : values) {
        if (value.isEmpty()) continue;
        const std::string text = value.to8Bit(true);
        const auto number = finite_number(text);
        if (!number || *number < 0.0 || *number > 100.0) return {};
        return text_rating(text);
    }
    return {};
}

/** \a number as it is stored for \a rating: 0 states none, so that a low one is 1. */
inline long at_least_one(double rating, long number) {
    return sanitize_rating(rating) > 0.0 ? std::max(number, 1L) : number;
}

/** A whole number in an MP4 atom: a percentage, or, above 100, a byte. */
inline double mp4_number_rating(int value) {
    return sanitize_rating(value > 100 ? value / 255.0 : value / 100.0);
}

inline TagLib::MP4::Item mp4_rating_item(double rating) {
    const long percent = at_least_one(rating, std::lround(sanitize_rating(rating) * 100.0));
    return {TagLib::StringList(TagLib::String(std::to_string(percent)))};
}

/** The rating in \a atom of \a tag; none if it is absent, or states none. */
inline std::optional<double> mp4_atom_rating(const TagLib::MP4::Tag* tag,
                                             const TagLib::String& atom) {
    if (!tag->contains(atom)) return {};
    const TagLib::MP4::Item item = tag->item(atom);
    if (item.type() == TagLib::MP4::Item::Type::Int) {
        return mp4_number_rating(item.toInt());
    }
    if (item.type() != TagLib::MP4::Item::Type::StringList) return {};
    const TagLib::StringList list = item.toStringList();
    if (list.isEmpty()) return {};
    bool isWhole = false;
    const int number = list.front().toInt(&isWhole);
    if (atom == kMp4RatingAtom && isWhole) return mp4_number_rating(number);
    return text_rating(list.front().to8Bit(true));
}

/** What Windows stores in WM/SharedUserRating for 0 to 5 stars (propkey.h). */
inline constexpr std::array<int, 6> kWindowsStars = {0, 1, 25, 50, 75, 99};

/** Between two stars both scales run evenly, so that every stored number comes back. */
inline unsigned int windows_number(double rating) {
    const double stars = sanitize_rating(rating) * 5.0;
    const auto full = std::min(static_cast<size_t>(stars), kWindowsStars.size() - 2);
    const int from = kWindowsStars[full];
    const int step = kWindowsStars[full + 1] - from;
    return static_cast<unsigned int>(at_least_one(
        rating, std::lround(from + (stars - static_cast<double>(full)) * step)));
}

inline double windows_rating(unsigned long long number) {
    for (size_t star = 1; star < kWindowsStars.size(); ++star) {
        const auto to = static_cast<unsigned long long>(kWindowsStars[star]);
        if (number > to) continue;
        const int step = kWindowsStars[star] - kWindowsStars[star - 1];
        const auto below = static_cast<double>(to - number) / step;
        return (static_cast<double>(star) - below) / 5.0;
    }
    return 1.0;
}

/** The byte of an ID3v2 POPM frame, and of ASF's POPULARIMETER. */
inline int popm_byte(double rating) {
    return static_cast<int>(
        at_least_one(rating, std::lround(sanitize_rating(rating) * 255.0)));
}

inline double popm_rating(int byte) { return sanitize_rating(byte / 255.0); }

}  // namespace taglib_wasm
