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

#include "taglib_read_fallbacks.h"

namespace taglib_wasm {

namespace intpair_detail {

struct PairKeys {
    const char* numberKey;
    const char* totalKey;
    const char* frameId;
    const char* atom;
    const char* apeKey;
};

inline constexpr PairKeys kTrackPair{
    "TRACKNUMBER", "TRACKTOTAL", "TRCK", "trkn", "TRACK"};
inline constexpr PairKeys kDiscPair{
    "DISCNUMBER", "DISCTOTAL", "TPOS", "disk", "DISC"};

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

/**
 * A standalone TXXX alternate of the pair number (TXXX:TRACKNUMBER /
 * TXXX:DISCNUMBER), or false when no value-bearing frame exists. TagLib's
 * PropertyMap projects the first value after the description; presence with
 * "0" is an explicit zero, not absence.
 */
inline bool id3v2_txxx_pair_numerator(const TagLib::ID3v2::Tag* tag,
                                      const char* numberKey,
                                      TagLib::String* numerator) {
    if (tag == nullptr) return false;
    const TagLib::String wanted(numberKey, TagLib::String::UTF8);
    for (auto* frame : tag->frameList("TXXX")) {
        auto const* user =
            dynamic_cast<const TagLib::ID3v2::UserTextIdentificationFrame*>(
                frame);
        if (user == nullptr) continue;
        if (TagLib::ID3v2::UserTextIdentificationFrame::txxxToKey(
                user->description()) != wanted) {
            continue;
        }
        const auto fields = user->fieldList();
        if (fields.size() < 2) continue;
        TagLib::String raw = numerator_before_slash(fields[1]);
        *numerator = raw.isEmpty() ? TagLib::String("0") : raw;
        return true;
    }
    return false;
}

/**
 * The raw text of the owner's pair frame (TRCK or TPOS) or its TXXX
 * alternate, or false when the pair is absent. A present representation with
 * an explicit zero returns true with "0" — absence and explicit zero are
 * different states.
 */
inline bool id3v2_pair_numerator(const TagLib::ID3v2::Tag* tag,
                                 const char* frameId,
                                 const char* numberKey,
                                 TagLib::String* numerator) {
    if (tag == nullptr) return false;
    const auto& frames = tag->frameList(frameId);
    if (!frames.isEmpty() && frames.front() != nullptr) {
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
        *numerator = raw.isEmpty() ? TagLib::String("0") : raw;
        return true;
    }
    return id3v2_txxx_pair_numerator(tag, numberKey, numerator);
}

/**
 * The existing track/disc number from the format's ordered physical fallback
 * after the ID3v2 owner. The caller's delta still reaches only the primary
 * ID3v2 owner, so this value is used as the pair numerator without
 * broadcasting a synthesized number edit to secondary tags.
 */
inline bool id3v2_secondary_pair_numerator(TagLib::File* file,
                                           const char* numberKey,
                                           TagLib::String* numerator) {
    if (file == nullptr) return false;
    std::vector<const TagLib::Tag*> sources;
    collect_union_tag_sources(file, sources);
    for (const auto* source : sources) {
        if (dynamic_cast<const TagLib::ID3v2::Tag*>(source) != nullptr)
            continue;
        const TagLib::PropertyMap props = source->properties();
        auto it = props.find(numberKey);
        if (it == props.end()) continue;
        const TagLib::String value =
            numerator_before_slash(first_non_empty(it->second));
        if (value.isEmpty()) continue;
        *numerator = value;
        return true;
    }
    return false;
}

}  // namespace intpair_detail

/** Drop standalone TXXX frames whose property key names \a key. */
inline void remove_id3v2_txxx_key_frames(TagLib::ID3v2::Tag* tag,
                                         const char* key) {
    if (tag == nullptr) return;
    const TagLib::String wanted(key, TagLib::String::UTF8);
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

/**
 * Fold TRACKTOTAL/DISCTOTAL into an ID3v2 owner's TRCK/TPOS frame.
 *
 * A total-only write carries the owner's existing raw numerator (or 0), so
 * no TRACKNUMBER update is emitted for secondary owners. A pair supplied in
 * the same delta wins, and any standalone TXXX total frame is removed when the
 * total key is named (set, clear, or superseded).
 */
inline void fold_id3v2_pair_totals(TagLib::ID3v2::Tag* tag,
                                   TagLib::File* file,
                                   TagLib::PropertyMap& delta) {
    using namespace intpair_detail;
    if (tag == nullptr) return;
    const PairKeys pairs[] = {kTrackPair, kDiscPair};
    for (const auto& pair : pairs) {
        auto totalIt = delta.find(pair.totalKey);
        if (totalIt == delta.end()) continue;
        const TagLib::String total = first_non_empty(totalIt->second);
        remove_id3v2_txxx_key_frames(tag, pair.totalKey);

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
        } else if (!id3v2_pair_numerator(tag, pair.frameId, pair.numberKey,
                                         &numerator) &&
                   !id3v2_secondary_pair_numerator(
                       file, pair.numberKey, &numerator)) {
            numerator = "0";
        } else if (numerator.isEmpty()) {
            numerator = "0";
        }
        if (!pairWins) {
            delta[pair.numberKey] =
                TagLib::StringList(numerator + "/" + total);
        }
        delta.erase(pair.totalKey);
    }
}

/**
 * Preserve the live trkn/disk denominator for a number-only write at the
 * native owner: typed setters and single-property writes keep the stated
 * total, while a raw property-map replacement (setProperties) drops it.
 */
inline void preserve_mp4_pair_denominators(TagLib::MP4::Tag* tag,
                                           TagLib::PropertyMap& props) {
    using namespace intpair_detail;
    if (tag == nullptr) return;
    const PairKeys pairs[] = {kTrackPair, kDiscPair};
    for (const auto& pair : pairs) {
        auto numIt = props.find(pair.numberKey);
        if (numIt == props.end() || numIt->second.isEmpty()) continue;
        const TagLib::String value = numIt->second.front();
        if (value.isEmpty() || value.find("/") != -1) continue;
        if (props.contains(pair.totalKey)) continue;
        const TagLib::String atom(pair.atom, TagLib::String::Latin1);
        int total = 0;
        const auto& items = tag->itemMap();
        auto it = items.find(atom);
        if (it != items.end() &&
            it->second.type() == TagLib::MP4::Item::Type::IntPair) {
            total = it->second.toIntPair().second;
        }
        props[pair.numberKey] = TagLib::StringList(
            value + "/" + TagLib::String::number(total));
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
        TagLib::StringList next;
        bool changed = false;
        for (const auto& number : numIt->second) {
            const int slash = number.find("/");
            if (slash == -1) {
                next.append(number);
                continue;
            }
            next.append(number.substr(0, slash) + "/" + total);
            changed = true;
        }
        if (changed) numIt->second = next;
    }
}

/**
 * Reconcile an APEv2 owner's physical slash-form number record(s) in place.
 * The APE pair field is physical `TRACK`/`DISC` (plus a legacy alias item);
 * update every slash-bearing value while preserving multiplicity, other items
 * and item flags.
 */
inline void reconcile_ape_pair_totals(TagLib::APE::Tag* tag,
                                      const TagLib::PropertyMap& delta) {
    using namespace intpair_detail;
    if (tag == nullptr) return;
    const PairKeys pairs[] = {kTrackPair, kDiscPair};
    for (const auto& pair : pairs) {
        auto totalIt = delta.find(pair.totalKey);
        if (totalIt == delta.end()) continue;
        const TagLib::String total = first_non_empty(totalIt->second);
        if (total.isEmpty()) continue;
        if (delta.contains(pair.numberKey)) continue;
        const char* keys[] = {pair.apeKey, pair.numberKey};
        for (const char* rawKey : keys) {
            const TagLib::String key(rawKey, TagLib::String::UTF8);
            const auto& items = tag->itemListMap();
            auto it = items.find(key.upper());
            if (it == items.end()) continue;
            if (it->second.type() != TagLib::APE::Item::Text) continue;
            TagLib::StringList next;
            bool changed = false;
            for (const auto& value : it->second.values()) {
                const int slash = value.find("/");
                if (slash == -1) {
                    next.append(value);
                    continue;
                }
                next.append(value.substr(0, slash) + "/" + total);
                changed = true;
            }
            if (!changed) continue;
            TagLib::APE::Item updated = it->second;
            updated.setValues(next);
            tag->setItem(it->first, updated);
        }
    }
}

}  // namespace taglib_wasm
