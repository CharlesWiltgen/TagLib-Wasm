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
 *   - A bare number keeps the tag's current total; "n/t" states both, as one
 *     value: with either half new, every holder of a number takes both. A tag
 *     that states a total on its own and another in its number has the one
 *     of its own, as a read shows it (own_total).
 *   - A tag states a new total once: in its total field if it has one, and
 *     its number then loses the denominator, else in the number. An empty or
 *     "0" total removes both, and a "0/t" losing its total is removed, since
 *     it states no number.
 *   - Combined-form tags fold the total into the number (a total with no
 *     number is "0/<total>") and lose any separate total spelling.
 *   - Separate-form tags store the total as its own key; a pair written as
 *     "n/t" carries its own total, so a different separate one is removed. A
 *     tag that has that total already keeps its form.
 *   - A RIFF INFO tag has no field for a total, so one that holds "n/t" takes
 *     the total in the number.
 *   - A tag outside TagLib's fan-out keeps the form it has: one that holds a
 *     separate total and no number takes the new total there, and one that
 *     holds "n/t" (an APEv2 "7/12") takes it in the number.
 *   - A pair and a different total in one edit: the one that differs from
 *     the file's read wins, the total when both do; decided once per edit
 *     (resolve_pair_conflicts), so every tag agrees.
 * ID3v1 has no total, and takes the number edit as given.
 */
#pragma once

#include "taglib_property_spellings.h"

#include <id3v1tag.h>
#include <id3v2tag.h>
#include <infotag.h>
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

inline bool is_zero(const TagLib::String& text) {
    const TagLib::String value = text.stripWhiteSpace();
    if (value.isEmpty()) return false;
    for (const auto c : value) {
        if (c != L'0') return false;
    }
    return true;
}

/** What the leading whole number of a total's text is, if it has one. */
enum class TotalNumber { None, Zero, NonZero };

/**
 * \a text's leading whole number, as the typed read takes it (parseLeadingInt,
 * src/utils/mirror-fields.ts): "+0", "0.0" and "0abc" are 0, "abc" none.
 */
inline TotalNumber total_number(const TagLib::String& text) {
    auto c = text.begin();
    while (c != text.end() && is_white_space(*c)) ++c;
    if (c != text.end() && (*c == L'+' || *c == L'-')) ++c;
    if (c == text.end() || *c < L'0' || *c > L'9') return TotalNumber::None;
    for (; c != text.end() && *c >= L'0' && *c <= L'9'; ++c) {
        if (*c != L'0') return TotalNumber::NonZero;
    }
    return TotalNumber::Zero;
}

/** The digits of \a text's leading whole number without zeros in front, or "". */
inline TagLib::String total_digits(const TagLib::String& text) {
    TagLib::String digits;
    for (const auto c : text.stripWhiteSpace()) {
        if (c == L'+' && digits.isEmpty()) continue;
        if (c == L'-' && digits.isEmpty()) return text;
        if (c < L'0' || c > L'9') break;
        if (c != L'0' || !digits.isEmpty()) digits += c;
    }
    return digits;
}

/** Whether two totals are the same to a reader, which is given numbers: "09" and "9" are. */
inline bool same_total(const TagLib::String& a, const TagLib::String& b) {
    return a == b || (total_number(a) == TotalNumber::NonZero &&
                      total_number(b) == TotalNumber::NonZero &&
                      total_digits(a) == total_digits(b));
}

/**
 * A stated total. A total of 0 is not set, as TagLib's own track() and year()
 * read 0 (tag.h), so another tag's total can show (TagUnion's numberUnion), and
 * a write of 0 removes the total, as setTrack(n, 0) does.
 */
inline TagLib::String stated(const TagLib::String& total) {
    return total_number(total) == TotalNumber::Zero ? TagLib::String() : total;
}

/**
 * \a value's number with \a total as its denominator; "" total drops it.
 * Returns "" when nothing is left: a "0/12" losing its total states no number.
 */
inline TagLib::String with_total(const TagLib::String& value,
                                 const TagLib::String& total) {
    TagLib::String number = numerator_of(value);
    if (total.isEmpty()) {
        return has_slash(value) && is_zero(number) ? TagLib::String() : number;
    }
    if (number.isEmpty()) number = "0";
    return number + "/" + total;
}

/** \a values with \a total applied. An empty entry is not a number and stays empty. */
inline TagLib::StringList map_with_total(const TagLib::StringList& values,
                                         const TagLib::String& total) {
    TagLib::StringList out;
    for (const auto& value : values) {
        if (value.isEmpty()) {
            out.append(value);
        } else if (const TagLib::String next = with_total(value, total);
                   !next.isEmpty()) {
            out.append(next);
        }
    }
    return out;
}

/** \a values without their denominators. */
inline TagLib::StringList without_totals(const TagLib::StringList& values) {
    return map_with_total(values, TagLib::String());
}

/** The denominator of the tag's first slash-form number, or "". */
inline TagLib::String stated_total(const TagLib::StringList& numbers) {
    for (const auto& value : numbers) {
        if (has_slash(value)) return denominator_of(value);
    }
    return {};
}

/**
 * Whether \a separate, a tag's total field, is the total a read shows: text
 * that starts with a whole number, as the typed read takes it (parseLeadingInt,
 * src/utils/mirror-fields.ts), and not 0 (stated). Else the read shows the
 * total in the number.
 */
inline bool shows_total(const TagLib::StringList& separate) {
    return total_number(first_non_empty(separate)) == TotalNumber::NonZero;
}

/**
 * The total a tag with \a numbers and \a separate (its total field) states:
 * the one a read shows (shows_total), else the one in its number, else the
 * separate text that is no number ("abc", kept as stored); "" for none.
 */
inline TagLib::String own_total(const TagLib::StringList& numbers,
                                const TagLib::StringList& separate) {
    const TagLib::String text = stated(first_non_empty(separate));
    if (shows_total(separate)) return text;
    const TagLib::String inNumber = stated(stated_total(numbers));
    return inNumber.isEmpty() ? text : inNumber;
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

/** Whether \a tag can hold a total as a field of its own. */
inline bool has_total_field(TagLib::Tag* tag) {
    return !is_combined(tag) && dynamic_cast<TagLib::RIFF::Info::Tag*>(tag) == nullptr;
}

/**
 * Rewrite one pair of \a delta for \a tag; see the file comment. \a fanOut
 * says the tag takes every key of the edit; any other tag takes only what it
 * holds, so one holding a separate total but no number keeps that spelling.
 */
inline void reconcile_pair(TagLib::Tag* tag, const TagLib::PropertyMap& held,
                           const TagLib::PropertyMap& projected,
                           const PairKeys& pair, bool fanOut,
                           TagLib::PropertyMap& delta) {
    const TagLib::String numberKey(pair.numberKey);
    const TagLib::String totalKey(pair.totalKey);
    const bool hasNumber = delta.contains(numberKey);
    const bool hasTotal = delta.contains(totalKey);
    if (!hasNumber && !hasTotal) return;
    const TagLib::StringList current = current_numbers(tag, held, pair);
    // A holder with no number to fold into stores the total as its own key.
    const TagLib::String currentTotal = stated(stated_total(current));
    const TagLib::String ownTotal = own_total(current, held.value(totalKey));
    const bool combined =
        is_combined(tag)
            ? fanOut || !current.isEmpty()
            : !(fanOut && has_total_field(tag)) && !currentTotal.isEmpty() &&
                  first_non_empty(held.value(totalKey)).isEmpty();
    const TagLib::String total =
        hasTotal ? stated(first_non_empty(delta[totalKey])) : TagLib::String();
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
        const TagLib::String carried = stated(stated_total(numbers));
        // With the total a tag has on its own, a pair is a new number to that tag.
        const bool sameTotal = !combined && numbers.size() == 1 && !carried.isEmpty() &&
                               same_total(carried, first_non_empty(held.value(totalKey)));
        if (statesPair && !sameTotal) {
            // resolve_pair_conflicts made any total in the edit agree with
            // the pair, which now carries it. A holder that keeps a separate
            // total because it has no number to fold into takes the pair's.
            const bool keepsSeparate = !fanOut && current.isEmpty();
            delta[totalKey] = keepsSeparate && !carried.isEmpty()
                                  ? TagLib::StringList(carried)
                                  : TagLib::StringList();
            return;
        }
        if (combined) {
            delta[numberKey] = map_with_total(numbers, hasTotal ? total : ownTotal);
            delta[totalKey] = TagLib::StringList();
        } else if (sameTotal || !hasTotal) {
            // A number that carried a total carries the tag's own.
            delta[numberKey] = map_with_total(
                numbers, currentTotal.isEmpty() ? TagLib::String() : ownTotal);
        }
        return;
    }

    if (combined) {
        delta[totalKey] = TagLib::StringList();
        if (!current.isEmpty()) {
            const TagLib::StringList rewritten = map_with_total(current, total);
            if (rewritten != current) delta[numberKey] = rewritten;
        } else if (!total.isEmpty()) {
            const TagLib::String fallback =
                numerator_of(first_non_empty(projected.value(numberKey)));
            delta[numberKey] = TagLib::StringList(with_total(fallback, total));
        }
        return;
    }
    const TagLib::StringList rewritten = without_totals(current);
    if (rewritten != current) delta[numberKey] = rewritten;
}

/**
 * Whether \a total ("" for none) is one the file states, in the pair or on
 * its own. "" is the file's when the file states no total anywhere, or when
 * either representation states none explicitly: a separate "0", or a pair
 * written "3/0" or "3/".
 */
inline bool file_states(const TagLib::PropertyMap& projected, const PairKeys& pair,
                        const PropertySpellings& spellings,
                        const TagLib::String& total) {
    const TagLib::StringList numbers = projected.value(pair.numberKey);
    bool pairHasSlash = false;
    for (const auto& value : numbers) pairHasSlash = pairHasSlash || has_slash(value);
    const TagLib::String inPair = stated(stated_total(numbers));
    const TagLib::String rawSeparate =
        first_non_empty(held_field(projected, pair.totalKey, spellings));
    const TagLib::String separate = stated(rawSeparate);
    if (total.isEmpty()) {
        const bool pairStatesNone = pairHasSlash && inPair.isEmpty();
        const bool separateStatesNone = !rawSeparate.isEmpty() && separate.isEmpty();
        return pairStatesNone || separateStatesNone ||
               (inPair.isEmpty() && separate.isEmpty());
    }
    return same_total(total, inPair) || same_total(total, separate);
}

/**
 * One edit stating a pair "n/t" and a different separate total, as
 * readTags() -> applyTags() does when one of them changed. The one that
 * differs from the file's read wins, the total when both do (owner,
 * 2026-12-16), and the edit is rewritten to state it once. A changed number
 * is a changed pair. When neither differs, the edit echoes a file that
 * already disagrees with itself and changes neither. Decided once, so every
 * tag takes the same answer. Returns whether the pair is new and its total lost.
 */
inline bool resolve_pair_conflict(const TagLib::PropertyMap& projected,
                                  const PairKeys& pair,
                                  const PropertySpellings& spellings,
                                  TagLib::PropertyMap& delta) {
    const TagLib::String numberKey(pair.numberKey);
    const TagLib::String totalKey(pair.totalKey);
    if (!delta.contains(numberKey) || !delta.contains(totalKey)) return false;
    const TagLib::StringList numbers = delta[numberKey];
    bool statesPair = false;
    for (const auto& value : numbers) statesPair = statesPair || has_slash(value);
    if (!statesPair) return false;
    const TagLib::String total = stated(first_non_empty(delta[totalKey]));
    const TagLib::String pairTotal = stated(stated_total(numbers));
    if (same_total(total, pairTotal)) return false;
    const bool pairChanged = numbers != projected.value(numberKey) ||
                             !file_states(projected, pair, spellings, pairTotal);
    if (!file_states(projected, pair, spellings, total)) {
        delta[numberKey] = without_totals(numbers);
        delta[totalKey] = total.isEmpty() ? TagLib::StringList()
                                          : TagLib::StringList(total);
        return pairChanged;
    }
    if (pairChanged) {
        delta[totalKey] = pairTotal.isEmpty() ? TagLib::StringList()
                                              : TagLib::StringList(pairTotal);
    } else {
        delta.erase(numberKey);
        delta.erase(totalKey);
    }
    return false;
}

}  // namespace pair_totals_detail

/**
 * Whether \a values, stored under \a key, are a total of 0, which is not set
 * (stated): a read shows no value for it, and it hides no other.
 */
inline bool is_zero_total(const TagLib::String& key, const TagLib::StringList& values) {
    using namespace pair_totals_detail;
    const TagLib::String field = canonical_spelling(key);
    bool total = false;
    for (const auto& pair : kPairs) total = total || field == pair.totalKey;
    bool zero = total && has_text_value(values);
    for (const auto& value : values) {
        zero = zero && total_number(value) == TotalNumber::Zero;
    }
    return zero;
}

/**
 * \a props with every total of 0 (is_zero_total) as a field without a value:
 * a read keeps its key, so clearTags() names it, and leaves out its value.
 */
inline TagLib::PropertyMap without_zero_totals(TagLib::PropertyMap props) {
    for (auto& [key, values] : props) {
        if (is_zero_total(key, values)) values = TagLib::StringList();
    }
    return props;
}

/**
 * Resolve every pair conflict of \a delta against the file's read (\a projected); see
 * resolve_pair_conflict. Run once per edit, before each tag reconciles its own copy
 * (reconcile_pair_totals). Returns the numbers whose own total lost.
 */
inline TagLib::StringList resolve_pair_conflicts(TagLib::PropertyMap& delta,
                                                 const TagLib::PropertyMap& projected,
                                                 const PropertySpellings& spellings) {
    using namespace pair_totals_detail;
    TagLib::StringList lost;
    for (const auto& pair : kPairs) {
        if (resolve_pair_conflict(projected, pair, spellings, delta)) {
            lost.append(pair.numberKey);
        }
    }
    return lost;
}

/**
 * \a delta with its track and disc pair keys rewritten for \a tag, which
 * holds \a read (text_properties, taglib_property_read.h); \a projected is
 * the file's read projection, whose number a combined total
 * pairs with when the tag holds none (an ID3v1-only track). \a fanOut is
 * whether the tag is in TagLib's own setProperties() fan-out. A total the tag
 * stores under another spelling (TOTALTRACKS) counts as its total; the
 * caller removes that spelling with the rest (with_spellings_removed).
 */
inline TagLib::PropertyMap reconcile_pair_totals(
    TagLib::Tag* tag, const TagLib::PropertyMap& read,
    const TagLib::PropertyMap& delta, const TagLib::PropertyMap& projected,
    bool fanOut) {
    using namespace pair_totals_detail;
    if (dynamic_cast<TagLib::ID3v1::Tag*>(tag) != nullptr) return delta;
    TagLib::PropertyMap out = delta;
    // The tag's total under the spelling a read takes it from (by_field): a
    // total of 0 or an empty one is not set, so another spelling's counts.
    TagLib::PropertyMap held = without_zero_totals(read);
    const TagLib::PropertyMap fields = by_field(held);
    for (const auto& pair : kPairs) {
        if (const TagLib::StringList total = fields.value(pair.totalKey);
            has_text_value(total)) {
            held[pair.totalKey] = total;
        }
    }
    for (const auto& pair : kPairs) {
        reconcile_pair(tag, held, projected, pair, fanOut, out);
    }
    return out;
}

/**
 * \a props by field, with a total that stands in the number ("9/14") as the
 * field it is: one tag can store it there and another on its own. Beside a
 * total of its own, the tag states that one (own_total). A total of 0 has no
 * value (stated): "3/0" states track 3 and no total.
 */
inline TagLib::PropertyMap stated_fields(const TagLib::PropertyMap& props) {
    using namespace pair_totals_detail;
    TagLib::PropertyMap fields = by_field(without_zero_totals(props));
    for (const auto& pair : kPairs) {
        const TagLib::StringList numbers = fields.value(pair.numberKey);
        bool slashed = false;
        for (const auto& value : numbers) slashed = slashed || has_slash(value);
        if (!slashed) continue;
        const TagLib::String total = stated(stated_total(numbers));
        TagLib::StringList bare;
        for (const auto& number : numbers) {
            const TagLib::String own = numerator_of(number);
            if (!own.isEmpty() && !is_zero(own)) bare.append(own);
        }
        fields.erase(pair.numberKey);
        if (!bare.isEmpty()) fields[pair.numberKey] = bare;
        if (!total.isEmpty() && !shows_total(fields.value(pair.totalKey))) {
            fields[pair.totalKey] = TagLib::StringList(total);
        }
    }
    return fields;
}

}  // namespace taglib_wasm
