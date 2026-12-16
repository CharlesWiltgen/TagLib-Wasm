/**
 * @fileoverview Track and disc number/total pairs, reconciled tag by tag.
 *
 * A pair has two spellings. ID3v2 (TRCK/TPOS) and MP4 (trkn/disk) store the
 * total inside the number field ("3/12"): the combined form. Xiph comments,
 * APEv2, Matroska and ASF can store TRACKTOTAL/DISCTOTAL as fields of their
 * own, and a number field may still carry a slash total. TagLib passes each
 * key through as named, so on its own a TRACKTOTAL write to an MP3 becomes a
 * TXXX:TRACKTOTAL that players ignore, and a bare TRACKNUMBER write over
 * "3/12" drops the 12.
 *
 * TagLib-Wasm rewrites the pair keys of an edit for each tag before that tag
 * takes it, so every representation of the pair agrees:
 *   - A bare number keeps the tag's current total; "n/t" states both.
 *   - A total replaces the denominator of every slash-form number the tag
 *     holds; an empty total removes it.
 *   - Combined-form tags fold the total into the number (a total with no
 *     number is "0/<total>") and lose any separate total spelling.
 *   - Separate-form tags store the total as its own key; a pair written as
 *     "n/t" carries its own total, so a separate one is removed, unless the
 *     same edit states a different total.
 *   - In a combined-form tag, a stated "n/t" wins over a total in the same
 *     edit.
 * ID3v1 has no total, and takes the number edit as given.
 */
#pragma once

#include <id3v1tag.h>
#include <id3v2tag.h>
#include <mp4item.h>
#include <mp4tag.h>
#include <tag.h>
#include <tpropertymap.h>
#include <tstring.h>
#include <tstringlist.h>

namespace taglib_wasm {

namespace pair_totals_detail {

struct PairKeys {
    const char* numberKey;
    const char* totalKey;
    const char* mp4Atom;
};

inline constexpr PairKeys kPairs[] = {
    {"TRACKNUMBER", "TRACKTOTAL", "trkn"},
    {"DISCNUMBER", "DISCTOTAL", "disk"},
};

inline TagLib::String first_non_empty(const TagLib::StringList& values) {
    for (const auto& value : values) {
        if (!value.isEmpty()) return value;
    }
    return {};
}

inline bool has_slash(const TagLib::String& value) {
    return value.find("/") != -1;
}

inline TagLib::String numerator_of(const TagLib::String& value) {
    const int slash = value.find("/");
    return slash == -1 ? value : value.substr(0, slash);
}

inline TagLib::String denominator_of(const TagLib::String& value) {
    const int slash = value.find("/");
    return slash == -1 ? TagLib::String() : value.substr(slash + 1);
}

/** \a value's number with \a total as its denominator; "" total drops it. */
inline TagLib::String with_total(const TagLib::String& value,
                                 const TagLib::String& total) {
    TagLib::String number = numerator_of(value);
    if (total.isEmpty()) return number;
    if (number.isEmpty()) number = "0";
    return number + "/" + total;
}

inline TagLib::StringList map_with_total(const TagLib::StringList& values,
                                         const TagLib::String& total,
                                         bool slashOnly) {
    TagLib::StringList out;
    for (const auto& value : values) {
        out.append(slashOnly && !has_slash(value) ? value
                                                  : with_total(value, total));
    }
    return out;
}

/** The denominator of the tag's first slash-form number, or "". */
inline TagLib::String stated_total(const TagLib::StringList& numbers) {
    for (const auto& value : numbers) {
        if (has_slash(value)) return denominator_of(value);
    }
    return {};
}

/**
 * The number values the tag holds. MP4 reads the live int-pair atom, never a
 * freeform TRACKNUMBER twin, since the atom is what a combined write replaces.
 */
inline TagLib::StringList current_numbers(TagLib::Tag* tag,
                                          const TagLib::PropertyMap& held,
                                          const PairKeys& pair) {
    if (auto* mp4 = dynamic_cast<TagLib::MP4::Tag*>(tag)) {
        const auto& items = mp4->itemMap();
        const auto it = items.find(pair.mp4Atom);
        if (it == items.end() ||
            it->second.type() != TagLib::MP4::Item::Type::IntPair) {
            return {};
        }
        const auto [number, total] = it->second.toIntPair();
        TagLib::String value = TagLib::String::number(number);
        if (total > 0) value += "/" + TagLib::String::number(total);
        return TagLib::StringList(value);
    }
    return held.value(pair.numberKey);
}

inline bool is_combined(TagLib::Tag* tag) {
    return dynamic_cast<TagLib::ID3v2::Tag*>(tag) != nullptr ||
           dynamic_cast<TagLib::MP4::Tag*>(tag) != nullptr;
}

/** Rewrite one pair of \a delta for \a tag; see the file comment. */
inline void reconcile_pair(TagLib::Tag* tag, const TagLib::PropertyMap& held,
                           const TagLib::PropertyMap& projected,
                           const PairKeys& pair, TagLib::PropertyMap& delta) {
    const TagLib::String numberKey(pair.numberKey);
    const TagLib::String totalKey(pair.totalKey);
    const bool hasNumber = delta.contains(numberKey);
    const bool hasTotal = delta.contains(totalKey);
    if (!hasNumber && !hasTotal) return;
    const bool combined = is_combined(tag);
    const TagLib::StringList current = current_numbers(tag, held, pair);
    const TagLib::String total =
        hasTotal ? first_non_empty(delta[totalKey]) : TagLib::String();
    if (hasTotal && total.isEmpty()) delta[totalKey] = TagLib::StringList();

    if (hasNumber) {
        const TagLib::StringList numbers = delta[numberKey];
        const TagLib::String first = first_non_empty(numbers);
        if (first.isEmpty()) {
            // A removed number takes a combined total with it, unless the
            // same edit states one.
            if (combined) {
                if (!total.isEmpty()) delta[numberKey] = TagLib::StringList("0/" + total);
                delta[totalKey] = TagLib::StringList();
            }
            return;
        }
        bool statesPair = false;
        for (const auto& value : numbers) statesPair = statesPair || has_slash(value);
        if (statesPair) {
            // A separate total stated in the same edit is the caller's, and
            // stays unless the pair already says it.
            const bool keepTotal = !combined && !total.isEmpty() &&
                                   total != stated_total(numbers);
            if (!keepTotal) delta[totalKey] = TagLib::StringList();
            return;
        }
        if (combined) {
            TagLib::String kept = hasTotal ? total : stated_total(current);
            if (!hasTotal && kept.isEmpty()) kept = first_non_empty(held.value(totalKey));
            delta[numberKey] = map_with_total(numbers, kept, false);
            delta[totalKey] = TagLib::StringList();
        } else if (!hasTotal) {
            delta[numberKey] = map_with_total(numbers, stated_total(current), false);
        }
        return;
    }

    if (combined) {
        delta[totalKey] = TagLib::StringList();
        if (!current.isEmpty()) {
            delta[numberKey] = map_with_total(current, total, false);
        } else if (!total.isEmpty()) {
            const TagLib::String fallback =
                numerator_of(first_non_empty(projected.value(numberKey)));
            delta[numberKey] = TagLib::StringList(with_total(fallback, total));
        }
        return;
    }
    const TagLib::StringList rewritten = map_with_total(current, total, true);
    if (rewritten != current) delta[numberKey] = rewritten;
}

}  // namespace pair_totals_detail

/**
 * \a delta with its track and disc pair keys rewritten for \a tag;
 * \a projected is the file's read projection, whose number a combined total
 * pairs with when the tag holds none (an ID3v1-only track).
 */
inline TagLib::PropertyMap reconcile_pair_totals(
    TagLib::Tag* tag, const TagLib::PropertyMap& delta,
    const TagLib::PropertyMap& projected) {
    using namespace pair_totals_detail;
    if (dynamic_cast<TagLib::ID3v1::Tag*>(tag) != nullptr) return delta;
    TagLib::PropertyMap out = delta;
    const TagLib::PropertyMap held = tag->properties();
    for (const auto& pair : kPairs) reconcile_pair(tag, held, projected, pair, out);
    return out;
}

}  // namespace taglib_wasm
