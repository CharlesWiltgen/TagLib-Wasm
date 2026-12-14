/**
 * @fileoverview Track/disc pair ownership at the storage owner.
 *
 * ID3v2 TRCK/TPOS and MP4 trkn/disk store a number and its total in ONE field;
 * Xiph comments (FLAC, Ogg) and APEv2 store separate fields. A total-only
 * write (TRACKTOTAL/DISCTOTAL) must modify the owner that stores the pair
 * without synthesizing a TRACKNUMBER update for secondary tags (ID3v1), and
 * on a separate-field owner it must reconcile an existing slash-form number
 * ("3/12" -> "3/11") without folding the fields together.
 *
 * The helpers here run inside the property-delta application, where the
 * physical owner tag is available. Callers pass the caller's named fields
 * untouched through routing; no TS/Embind pre-fold rewrites the delta.
 */
#pragma once

#include <tfile.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>
#include <mpeg/id3v2/id3v2tag.h>
#include <mpeg/id3v2/frames/textidentificationframe.h>
#include <mp4file.h>
#include <mp4item.h>
#include <mp4tag.h>

#include <vector>

namespace taglib_wasm {

namespace intpair_detail {

struct PairKeys {
    const char* numberKey;
    const char* totalKey;
    const char* frameId;
    const char* atom;
};

inline constexpr PairKeys kTrackPair{
    "TRACKNUMBER", "TRACKTOTAL", "TRCK", "trkn"};
inline constexpr PairKeys kDiscPair{
    "DISCNUMBER", "DISCTOTAL", "TPOS", "disk"};

/** First non-empty value in \a values, or an empty string. */
inline TagLib::String first_non_empty(const TagLib::StringList& values) {
    for (const auto& value : values) {
        if (!value.isEmpty()) return value;
    }
    return TagLib::String();
}

/** The part of \a value before any "/", keeping the raw numerator. */
inline TagLib::String numerator_before_slash(const TagLib::String& value) {
    const int slash = value.find("/");
    return slash == -1 ? value : value.substr(0, slash);
}

/** The raw text of the owner's pair frame, or "0" when absent/empty. */
inline TagLib::String id3v2_pair_numerator(const TagLib::ID3v2::Tag* tag,
                                           const char* frameId) {
    if (tag == nullptr) return TagLib::String("0");
    const auto& frames = tag->frameList(frameId);
    if (frames.isEmpty() || frames.front() == nullptr)
        return TagLib::String("0");
    TagLib::String raw;
    if (auto const* text =
            dynamic_cast<const TagLib::ID3v2::TextIdentificationFrame*>(
                frames.front())) {
        const auto fields = text->fieldList();
        raw = fields.isEmpty() ? TagLib::String() : fields.front();
    } else {
        raw = frames.front()->toString();
    }
    raw = numerator_before_slash(raw);
    return raw.isEmpty() ? TagLib::String("0") : raw;
}

/** Drop standalone TXXX frames whose property key names \a totalKey. */
inline void remove_id3v2_total_frames(TagLib::ID3v2::Tag* tag,
                                      const char* totalKey) {
    const TagLib::String wanted(totalKey, TagLib::String::UTF8);
    std::vector<TagLib::ID3v2::Frame*> stale;
    for (auto* frame : tag->frameList("TXXX")) {
        auto* user = dynamic_cast<TagLib::ID3v2::UserTextIdentificationFrame*>(
            frame);
        if (user != nullptr &&
            TagLib::ID3v2::UserTextIdentificationFrame::txxxToKey(
                user->description()) == wanted) {
            stale.push_back(frame);
        }
    }
    for (auto* frame : stale) tag->removeFrame(frame);
}

}  // namespace intpair_detail

/**
 * Fold TRACKTOTAL/DISCTOTAL into an ID3v2 owner's TRCK/TPOS frame.
 *
 * A total-only write carries the owner's existing raw numerator (or 0), so
 * no TRACKNUMBER update is emitted for secondary owners. A pair supplied in
 * the same delta wins, and any standalone TXXX total frame is removed when the
 * total key is named (set, clear, or superseded).
 */
inline void fold_id3v2_pair_totals(TagLib::ID3v2::Tag* tag,
                                   TagLib::PropertyMap& delta) {
    using namespace intpair_detail;
    if (tag == nullptr) return;
    const PairKeys pairs[] = {kTrackPair, kDiscPair};
    for (const auto& pair : pairs) {
        auto totalIt = delta.find(pair.totalKey);
        if (totalIt == delta.end()) continue;
        const TagLib::String total = first_non_empty(totalIt->second);
        remove_id3v2_total_frames(tag, pair.totalKey);

        if (total.isEmpty()) {
            // A clear is a no-op on the pair itself; the standalone TXXX
            // spelling is gone and no new one is materialized.
            delta.erase(pair.totalKey);
            continue;
        }

        TagLib::String numerator;
        bool pairWins = false;
        if (auto numIt = delta.find(pair.numberKey);
            numIt != delta.end()) {
            const TagLib::String value = numIt->second.isEmpty()
                                             ? TagLib::String()
                                             : numIt->second.front();
            if (!value.isEmpty() && value.find("/") != -1) {
                pairWins = true;
            } else if (value.isEmpty()) {
                numerator = "0";
            } else {
                numerator = value;
            }
        } else {
            numerator = id3v2_pair_numerator(tag, pair.frameId);
        }
        if (!pairWins) {
            delta[pair.numberKey] =
                TagLib::StringList(numerator + "/" + total);
        }
        delta.erase(pair.totalKey);
    }
}

/**
 * Fold TRACKTOTAL/DISCTOTAL into an MP4 owner's trkn/disk item.
 *
 * The numerator is read from the live item map, never the flattened
 * PropertyMap: a freeform TRACKNUMBER twin must not stand in for an absent
 * trkn atom.
 */
inline void fold_mp4_pair_totals(TagLib::MP4::Tag* tag,
                                 TagLib::PropertyMap& props) {
    using namespace intpair_detail;
    if (tag == nullptr) return;
    const PairKeys pairs[] = {kTrackPair, kDiscPair};
    for (const auto& pair : pairs) {
        auto totalIt = props.find(pair.totalKey);
        if (totalIt == props.end() || totalIt->second.isEmpty()) continue;
        const TagLib::String total = first_non_empty(totalIt->second);
        if (total.isEmpty()) {
            props.erase(pair.totalKey);
            continue;
        }

        TagLib::String numerator;
        bool pairWins = false;
        if (auto numIt = props.find(pair.numberKey); numIt != props.end()) {
            const TagLib::String value = numIt->second.isEmpty()
                                             ? TagLib::String()
                                             : numIt->second.front();
            if (!value.isEmpty() && value.find("/") != -1) {
                pairWins = true;
            } else if (value.isEmpty()) {
                numerator = "0";
            } else {
                numerator = value;
            }
        } else {
            const TagLib::String atom(pair.atom, TagLib::String::Latin1);
            const auto& items = tag->itemMap();
            auto it = items.find(atom);
            int number = 0;
            if (it != items.end() &&
                it->second.type() == TagLib::MP4::Item::Type::IntPair) {
                number = it->second.toIntPair().first;
            }
            numerator = TagLib::String::number(number);
        }
        if (!pairWins) {
            props[pair.numberKey] =
                TagLib::StringList(numerator + "/" + total);
        }
        props.erase(pair.totalKey);
    }
}

/**
 * Reconcile an existing slash-form number with a total-only write on a
 * separate-field owner (Xiph comment). The fields stay separate: the write
 * still stores the total field, while the embedded denominator of the
 * slash-form number is updated to match.
 */
inline void reconcile_separate_pair_totals(
    const TagLib::PropertyMap& delta, TagLib::PropertyMap& merged) {
    using namespace intpair_detail;
    const PairKeys pairs[] = {kTrackPair, kDiscPair};
    for (const auto& pair : pairs) {
        auto totalIt = delta.find(pair.totalKey);
        if (totalIt == delta.end()) continue;
        const TagLib::String total = first_non_empty(totalIt->second);
        if (total.isEmpty()) continue;
        // A number supplied in the same delta is authoritative.
        if (delta.contains(pair.numberKey)) continue;
        auto numIt = merged.find(pair.numberKey);
        if (numIt == merged.end() || numIt->second.isEmpty()) continue;
        const TagLib::String number = numIt->second.front();
        const int slash = number.find("/");
        if (slash == -1) continue;
        numIt->second =
            TagLib::StringList(number.substr(0, slash) + "/" + total);
    }
}

}  // namespace taglib_wasm
