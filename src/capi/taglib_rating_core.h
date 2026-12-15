/**
 * @fileoverview Shared native rating conversion and application.
 *
 * Both Wasm backends write ratings through these helpers: one sanitization
 * (NaN/out-of-range), one POPM rounding, one Xiph/MP4 number format, and one
 * Xiph multiplicity rule (replace=false preserves every rating entry).
 */
#ifndef TAGLIB_RATING_CORE_H
#define TAGLIB_RATING_CORE_H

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
#include <string>

#include "taglib_id3v2_raw_ownership.h"

namespace taglib_wasm {

inline constexpr const char* kMp4RatingKey = "----:com.apple.iTunes:RATING";

struct RatingWriteEntry {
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

inline void apply_mpeg_ratings(TagLib::MPEG::File* file,
                               const RatingWriteEntry* entries, uint32_t count,
                               const Id3v2RawOwnership* rawOwnership) {
    if (rawOwnership != nullptr && rawOwnership->owns("POPM")) return;
    TagLib::ID3v2::Tag* tag = file->ID3v2Tag(true);
    tag->removeFrames("POPM");
    for (uint32_t i = 0; i < count; i++) {
        auto* popm = new TagLib::ID3v2::PopularimeterFrame();
        popm->setRating(rating_popm_byte(entries[i].rating));
        if (!entries[i].email.empty() && entries[i].email[0] != '\0') {
            popm->setEmail(
                TagLib::String(entries[i].email.c_str(), TagLib::String::UTF8));
        }
        popm->setCounter(entries[i].counter);
        tag->addFrame(popm);
    }
}

inline void apply_xiph_ratings(TagLib::Ogg::XiphComment* xiph,
                               const RatingWriteEntry* entries, uint32_t count) {
    xiph->removeFields("RATING");
    for (uint32_t i = 0; i < count; i++) {
        xiph->addField(
            "RATING",
            TagLib::String(format_rating(entries[i].rating),
                           TagLib::String::UTF8),
            false);
    }
}

inline void apply_mp4_ratings(TagLib::MP4::File* file,
                              const RatingWriteEntry* entries, uint32_t count) {
    TagLib::MP4::Tag* tag = file->tag();
    if (!tag) return;
    tag->removeItem(kMp4RatingKey);
    // MP4 freeform atoms support only a single rating value.
    if (count == 0) return;
    TagLib::StringList list;
    list.append(TagLib::String(format_rating(entries[0].rating),
                               TagLib::String::UTF8));
    tag->setItem(kMp4RatingKey, TagLib::MP4::Item(list));
}

inline void apply_ratings_to_file(TagLib::File* file,
                                  const RatingWriteEntry* entries,
                                  uint32_t count,
                                  const Id3v2RawOwnership* rawOwnership = nullptr) {
    if (auto* mpeg = dynamic_cast<TagLib::MPEG::File*>(file)) {
        apply_mpeg_ratings(mpeg, entries, count, rawOwnership);
        return;
    }
    TagLib::Ogg::XiphComment* xiph = nullptr;
    if (auto* flac = dynamic_cast<TagLib::FLAC::File*>(file)) {
        xiph = flac->xiphComment(true);
    } else if (auto* vorbis =
                   dynamic_cast<TagLib::Ogg::Vorbis::File*>(file)) {
        xiph = vorbis->tag();
    } else if (auto* opus = dynamic_cast<TagLib::Ogg::Opus::File*>(file)) {
        xiph = opus->tag();
    }
    if (xiph) {
        apply_xiph_ratings(xiph, entries, count);
        return;
    }
    if (auto* mp4 = dynamic_cast<TagLib::MP4::File*>(file)) {
        apply_mp4_ratings(mp4, entries, count);
    }
}

}  // namespace taglib_wasm

#endif  // TAGLIB_RATING_CORE_H
