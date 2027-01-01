/**
 * @fileoverview Shared native rating model and application.
 *
 * Both Wasm backends collect, sanitize and write ratings through these helpers:
 * the scales of taglib_rating_scales.h, and one collection model. TypeScript
 * checks what a caller passes in; how a rating is stored is decided here.
 */
#ifndef TAGLIB_RATING_CORE_H
#define TAGLIB_RATING_CORE_H

#include "taglib_id3v2_tags.h"
#include "taglib_rating_scales.h"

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
#include <cstdint>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace taglib_wasm {

/** One rating in the shared native model (read collection and write input). */
struct RatingEntry {
    double rating = 0.0;  // 0.0-1.0 normalized
    std::string email;
    uint32_t counter = 0;
};

inline void collect_id3v2_ratings(TagLib::File* file,
                                  std::vector<RatingEntry>& out) {
    for (const auto* frame : shown_id3v2_frames(file, "POPM")) {
        auto const* popm =
            dynamic_cast<const TagLib::ID3v2::PopularimeterFrame*>(frame);
        if (popm == nullptr) continue;
        RatingEntry entry;
        entry.rating = popm_rating(popm->rating());
        entry.email = popm->email().to8Bit(true);
        entry.counter = popm->counter();
        out.push_back(std::move(entry));
    }
}

inline void collect_xiph_ratings(const TagLib::Ogg::XiphComment* xiph,
                                 std::vector<RatingEntry>& out) {
    if (xiph == nullptr || !xiph->contains("RATING")) return;
    for (const auto& value : xiph->fieldListMap()["RATING"]) {
        const auto rating = text_rating(value.to8Bit(true));
        if (!rating) continue;
        RatingEntry entry;
        entry.rating = *rating;
        out.push_back(std::move(entry));
    }
}

/** The first atom that states a rating: one that states none hides no other. */
inline void collect_mp4_ratings(TagLib::MP4::File* file,
                                std::vector<RatingEntry>& out) {
    TagLib::MP4::Tag const* tag = file->tag();
    if (tag == nullptr) return;
    for (const char* atom : kMp4RatingAtoms) {
        const auto rating = mp4_atom_rating(tag, atom);
        if (!rating) continue;
        RatingEntry entry;
        entry.rating = *rating;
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
        popm->setRating(popm_byte(entry.rating));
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
    // otherwise an older one would survive setRatings([]).
    for (const char* atom : kMp4RatingAtoms) tag->removeItem(atom);
    // An MP4 file has one rating.
    if (entries.empty()) return;
    tag->setItem(kMp4RatingAtom, mp4_rating_item(entries[0].rating));
}

/** Whether apply_ratings_to_file() without entries finds one to remove. */
inline bool holds_ratings(TagLib::File* file) {
    const bool id3v2 = !shown_id3v2_frames(file, "POPM").empty();
    if (id3v2_is_own_tag(*file)) return id3v2;
    if (const auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        return mp4->tag() != nullptr &&
               std::any_of(std::begin(kMp4RatingAtoms), std::end(kMp4RatingAtoms),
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
