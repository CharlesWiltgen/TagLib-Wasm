/**
 * @fileoverview The APEv2 tag at the end of MPEG, APE, MPC and WavPack files:
 * where it really is, and how a save writes it (taglib-mfmy.32).
 *
 * THE TAGLIB BEHAVIOR. TagLib finds the footer at the end of the file (before
 * an ID3v1 block) and takes the tag to be the bytes its size field claims,
 * plus 32 when its flags claim a header. A save replaces that region with the
 * items TagLib could read:
 *   - a claim that is too large covers audio, which the save deletes. Such a
 *     tag usually reads as empty, so even an unedited save strips it;
 *   - an item TagLib cannot represent is dropped: a value that is not UTF-8,
 *     all but the last item of one key, a key outside TagLib's rules.
 * APE, MPC and WavPack write the tag on every save; MPEG when the save mask
 * says so, which save_mpeg never does.
 *
 * TagLib-Wasm checks where the tag starts. The claimed start is believed when a
 * matching header stands in front of it, when the stated number of items runs
 * from it to the footer, or when an item stands there and none ends right in
 * front of it: the tag may then start earlier. Otherwise the start is looked
 * for: items carry their own lengths, so reading forward from the true one ends
 * exactly at the footer (see locate). Size and number wrong in a way that agrees
 * cannot be told from right.
 *   - Every item up to the footer is kept, whatever number is stated.
 *   - On open, a tag TagLib read otherwise gives its tag object the right items.
 *   - On save, an unedited tag keeps its bytes. An edited one is rewritten
 *     item by item: an item whose key the edit did not change keeps its bytes,
 *     and so does anything but zero padding after the items.
 *   - An edited tag whose start is not established refuses the save.
 */
#ifndef TAGLIB_APE_TAG_H
#define TAGLIB_APE_TAG_H

#include "taglib_id3v1_render.h"

#include <apefile.h>
#include <apefooter.h>
#include <apeitem.h>
#include <apetag.h>
#include <mpcfile.h>
#include <mpegfile.h>
#include <tbytevector.h>
#include <tfile.h>
#include <tstring.h>
#include <wavpackfile.h>

#include <algorithm>
#include <cstdint>
#include <optional>
#include <set>
#include <unordered_map>
#include <vector>

namespace taglib_wasm {

namespace ape_tag_detail {

using TagLib::ByteVector;
using TagLib::offset_t;
using TagLib::String;
using ItemMap = TagLib::APE::ItemListMap;

inline constexpr unsigned int kFooterSize = 32;
/** Length and flags words before an item's key. */
inline constexpr unsigned int kItemHead = 8;
inline constexpr unsigned int kMaxKey = 255;
/** The most items APE::Tag::parse reads (MAX_APE_ITEM_COUNT). */
inline constexpr unsigned int kMaxItems = 50000;
/** Bit 29 of a header's or footer's flags: this block is the header. */
inline constexpr unsigned int kIsHeaderFlag = 0x20000000;
/**
 * How far before the footer a wrong size is looked into. Only a file whose
 * footer is wrong pays for the search.
 */
inline constexpr offset_t kSearchLimit = offset_t{16} * 1024 * 1024;

inline unsigned int u32_at(const ByteVector& data, unsigned int at) {
    return data.toUInt(at, false);
}

/** Whether a 32-byte APE tag header starts at \a at in \a data. */
inline bool is_header_at(const ByteVector& data, unsigned int at) {
    return at + kFooterSize <= data.size() &&
           data.containsAt(TagLib::APE::Tag::fileIdentifier(), at) &&
           (u32_at(data, at + 20) & kIsHeaderFlag) != 0;
}

/**
 * The size of the item at \a at by its stated lengths, or 0 when it does not
 * fit before \a end. Its key may be one TagLib skips (empty, too long).
 */
inline unsigned int item_size(const ByteVector& data, unsigned int at,
                              unsigned int end) {
    if (end < at || end - at <= kItemHead) return 0;
    const char* bytes = data.data();
    const char* last = std::find(bytes + at + kItemHead, bytes + end, '\0');
    if (last == bytes + end) return 0;
    const auto valueStart = static_cast<unsigned int>(last - bytes) + 1;
    const unsigned int valueLength = u32_at(data, at);
    if (valueLength > end - valueStart) return 0;
    return valueStart - at + valueLength;
}

/** Whether the flags of an item at \a at have no unused bit set. */
inline bool has_item_flags(const ByteVector& data, unsigned int at) {
    const char* bytes = data.data();
    return static_cast<unsigned char>(bytes[at + 4]) <= 7 && bytes[at + 5] == 0 &&
           bytes[at + 6] == 0 && bytes[at + 7] == 0;
}

/** Whether a key the specification allows, 2 to 255 printable characters, follows. */
inline bool has_item_key(const ByteVector& data, unsigned int at,
                         unsigned int end) {
    constexpr unsigned int kMinKey = 2;
    if (end < at || end - at < kItemHead + kMinKey + 1) return false;
    const char* bytes = data.data();
    const unsigned int keyStart = at + kItemHead;
    const unsigned int limit = std::min(end, keyStart + kMaxKey + 1);
    unsigned int nul = keyStart;
    for (; nul < limit && bytes[nul] != 0; ++nul) {
        const auto c = static_cast<unsigned char>(bytes[nul]);
        if (c < 0x20 || c > 0x7e) return false;
    }
    return nul < limit && nul - keyStart >= kMinKey;
}

/**
 * Whether the specification's item head (no unused flag bits, an allowed key)
 * stands at \a at. Audio passes for one by chance about once in a billion
 * positions.
 */
inline bool is_item_head(const ByteVector& data, unsigned int at,
                         unsigned int end) {
    // The flags first: a search asks this of every byte, and a key is long.
    return end >= at && end - at > kItemHead && has_item_flags(data, at) &&
           has_item_key(data, at, end);
}

/** Whether \a bytes are all zero (or none). */
inline bool is_padding(const ByteVector& bytes) {
    return std::all_of(bytes.begin(), bytes.end(),
                       [](char byte) { return byte == 0; });
}

/** A tag's body: its items, and the bytes after them. */
struct Body {
    std::vector<ByteVector> items;
    /** Items past the stated number whose key is among those before it. */
    std::vector<ByteVector> stale;
    ByteVector rest;

    /** Whether the items fill the body, but for padding. */
    bool filled() const { return is_padding(rest); }
};

/** An item's key as its map spells it. */
inline String item_key(const ByteVector& raw) {
    const int nul = raw.find('\0', kItemHead);
    return String(raw.mid(kItemHead, nul - kItemHead), String::Latin1).upper();
}

/** Split \a body into its items and the rest. Padding is no item. */
inline Body split_body(const ByteVector& body) {
    unsigned int padding = body.size();
    while (padding > 0 && body[static_cast<int>(padding) - 1] == 0) --padding;
    Body split;
    unsigned int at = 0;
    while (at < padding && split.items.size() < kMaxItems) {
        const unsigned int size = item_size(body, at, body.size());
        if (size == 0 || is_padding(body.mid(at, size))) break;
        split.items.push_back(body.mid(at, size));
        at += size;
    }
    split.rest = body.mid(at);
    return split;
}

/**
 * \a split with the footer's number of items, \a stated, applied. Where the
 * items run to the footer, those past the number count too, but none replaces
 * one before it: a writer that lowered the number left it behind. Where they
 * do not, the bytes past the number are not known to be items.
 */
inline Body counted(Body split, unsigned int stated) {
    if (split.items.size() <= stated) return split;
    Body out;
    out.rest = split.rest;
    std::set<String> keys;
    for (size_t i = 0; i < split.items.size(); ++i) {
        const ByteVector& item = split.items[i];
        if (i < stated) {
            keys.insert(item_key(item));
            out.items.push_back(item);
        } else if (keys.contains(item_key(item))) {
            out.stale.push_back(item);
        } else {
            out.items.push_back(item);
        }
    }
    if (split.filled()) return out;
    out.items.assign(split.items.begin(), split.items.begin() + stated);
    out.stale.clear();
    out.rest.clear();
    for (size_t i = stated; i < split.items.size(); ++i) {
        out.rest.append(split.items[i]);
    }
    out.rest.append(split.rest);
    return out;
}

/** What a search for the tag's start found. */
struct Search {
    /** The start, when one position alone passes. */
    std::optional<unsigned int> start;
    /** The number of items from there. */
    unsigned int count = 0;
};

/**
 * Look for the position in \a data from which items run exactly to its end and
 * which the tag itself vouches for: their number is the footer's
 * \a itemCount, or an APE header stating that number stands in front. No start
 * is reported when more than one position passes.
 */
inline Search find_start(const ByteVector& data, unsigned int itemCount) {
    const unsigned int end = data.size();
    // Items from a position to the end, for each position that reaches it.
    std::unordered_map<unsigned int, unsigned int> itemsFrom{{end, 0}};
    Search search;
    bool several = false;
    for (unsigned int at = end; at-- > 0;) {
        if (!is_item_head(data, at, end)) continue;
        const unsigned int size = item_size(data, at, end);
        if (size == 0) continue;
        const auto next = itemsFrom.find(at + size);
        if (next == itemsFrom.end()) continue;
        const unsigned int count = next->second + 1;
        itemsFrom.emplace(at, count);
        const bool headed = at >= kFooterSize &&
                            is_header_at(data, at - kFooterSize) &&
                            u32_at(data, at - kFooterSize + 16) == count;
        if (count != itemCount && !headed) continue;
        several = several || search.start.has_value();
        search.start = at;
        search.count = count;
    }
    if (several) search.start.reset();
    return search;
}

/** The file's bytes in [\a from, \a to). */
inline ByteVector read_range(TagLib::File* file, offset_t from, offset_t to) {
    if (to <= from) return {};
    file->seek(from);
    return file->readBlock(static_cast<size_t>(to - from));
}

/**
 * Whether an item, its key or its flags outside the rules or not, ends exactly at
 * \a end in \a file: a tag said to start there may start earlier. An APE header
 * or footer there rules that out. Zeros do not count, though they read as items
 * without a key or a value.
 */
inline bool item_ends_at(TagLib::File* file, offset_t end) {
    const ByteVector data =
        read_range(file, std::max<offset_t>(0, end - kSearchLimit), end);
    const unsigned int size = data.size();
    if (size >= kFooterSize &&
        data.containsAt(TagLib::APE::Tag::fileIdentifier(), size - kFooterSize)) {
        return false;
    }
    for (unsigned int at = size; at-- > 0;) {
        if (size - at <= kItemHead || u32_at(data, at) > size - at) continue;
        if (!has_item_flags(data, at) && !has_item_key(data, at, size)) continue;
        const bool zeros =
            u32_at(data, at) == 0 && data.data()[at + kItemHead] == 0;
        if (!zeros && item_size(data, at, size) == size - at) return true;
    }
    return false;
}

/** An APEv2 tag on disk, as its own bytes establish it. */
struct Region {
    /** The end of the footer; the position a new tag takes when there is none. */
    offset_t end = 0;
    /** The footer's position, or -1. */
    offset_t footer = -1;
    /** Where TagLib takes the tag to start; before the file for a huge claim. */
    offset_t claimed = 0;
    /** Where the tag starts, or -1 when its bytes do not establish it. */
    offset_t start = 0;
    /** TagLib read other items: from elsewhere, or only the stated number. */
    bool misread = false;
    Body body;
};

/**
 * Locate the tag in front of \a end, where TagLib looks (Utils::findAPE).
 * The claimed start is established when
 *   - an APE header stating the footer's size stands in front of it, or
 *   - an item head stands there, and the stated number of items runs from
 *     there exactly to the footer, or
 *   - an item head stands there, and no item ends there, and either more items
 *     than stated run to the footer, or as many as stated are followed by other
 *     data without another tag's marker (the claim may reach into an older tag
 *     in front).
 * Otherwise the start found by search is, if a header stands in front of it or
 * no item ends there. Failing that, the claimed one still is if an item head
 * stands there, no item ends there, and items run to the footer, fewer than
 * stated: TagLib itself overstates the number when it writes an empty item.
 * Audio that ends in zeros reads as items with odd keys, so a start at anything
 * but an item head could pull audio into the tag.
 */
inline Region locate(TagLib::File* file, offset_t end) {
    Region region;
    region.end = region.claimed = region.start = end;
    const offset_t footerAt = end - kFooterSize;
    if (footerAt < 0) return region;
    const ByteVector raw = read_range(file, footerAt, end);
    if (!raw.startsWith(TagLib::APE::Tag::fileIdentifier())) return region;
    const TagLib::APE::Footer footer(raw);
    const unsigned int stated = footer.itemCount();
    region.footer = footerAt;
    region.claimed = end - static_cast<offset_t>(footer.completeTagSize());
    region.start = -1;

    const auto header_before = [&](offset_t bodyStart) {
        const offset_t at = bodyStart - kFooterSize;
        const ByteVector block =
            at < 0 ? ByteVector() : read_range(file, at, bodyStart);
        return is_header_at(block, 0) ? block : ByteVector();
    };
    const auto accept = [&](offset_t bodyStart, Body split, unsigned int number) {
        region.start = header_before(bodyStart).isEmpty()
                           ? bodyStart
                           : bodyStart - kFooterSize;
        region.misread = bodyStart != end - static_cast<offset_t>(footer.tagSize()) ||
                         (split.filled() && split.items.size() > stated);
        region.body = counted(std::move(split), number);
        return region;
    };

    const offset_t claimedBody = end - static_cast<offset_t>(footer.tagSize());
    std::optional<Body> overstated;
    if (claimedBody >= 0 && claimedBody <= footerAt) {
        const ByteVector body = read_range(file, claimedBody, footerAt);
        if (body.size() != static_cast<unsigned int>(footerAt - claimedBody)) {
            return region;
        }
        Body split = split_body(body);
        const size_t number = split.items.size();
        const bool filled = split.filled();
        const ByteVector header = header_before(claimedBody);
        const bool sealed =
            !header.isEmpty() && u32_at(header, 12) == footer.tagSize();
        const bool begins = is_item_head(body, 0, body.size());
        // Audio can read as an item with an odd key that takes in the tag's
        // first one, so that the number is right and the size is not; and
        // nothing but zeros can be audio.
        const bool agreed = filled && number == std::min(stated, kMaxItems) &&
                            (begins || body.isEmpty());
        if (sealed || agreed) {
            return accept(claimedBody, std::move(split), stated);
        }
        const bool marked = counted(split, stated).rest.find(
                                TagLib::APE::Tag::fileIdentifier()) >= 0;
        if (begins && !item_ends_at(file, claimedBody)) {
            if (number >= stated && !marked) {
                return accept(claimedBody, std::move(split), stated);
            }
            if (filled) overstated = std::move(split);
        }
    }

    const offset_t from = std::max<offset_t>(0, footerAt - kSearchLimit);
    const ByteVector data = read_range(file, from, footerAt);
    if (data.size() != static_cast<unsigned int>(footerAt - from)) return region;
    if (const Search search = find_start(data, stated); search.start) {
        const offset_t found = from + *search.start;
        if (header_before(found).isEmpty() && item_ends_at(file, found)) return region;
        return accept(found, split_body(data.mid(*search.start)), search.count);
    }
    if (overstated) return accept(claimedBody, std::move(*overstated), stated);
    return region;
}

/** The live APEv2 tag of \a file, or nullptr for a class without one. */
inline TagLib::APE::Tag* live_tag(TagLib::File* file) {
    if (auto* f = dynamic_cast<TagLib::MPEG::File*>(file)) return f->APETag();
    if (auto* f = dynamic_cast<TagLib::APE::File*>(file)) return f->APETag();
    if (auto* f = dynamic_cast<TagLib::MPC::File*>(file)) return f->APETag();
    if (auto* f = dynamic_cast<TagLib::WavPack::File*>(file)) return f->APETag();
    return nullptr;
}

inline bool carries_ape(const TagLib::File* file) {
    return dynamic_cast<const TagLib::MPEG::File*>(file) != nullptr ||
           dynamic_cast<const TagLib::APE::File*>(file) != nullptr ||
           dynamic_cast<const TagLib::MPC::File*>(file) != nullptr ||
           dynamic_cast<const TagLib::WavPack::File*>(file) != nullptr;
}

/** Where the file's tail tags end: before an ID3v1 block, else at the end. */
inline offset_t ape_end(TagLib::File* file) {
    return file->length() -
           (id3v1_presence(file).onDisk ? kId3v1BlockSize : offset_t{0});
}

/** Give \a tag \a items, as TagLib's own parse does (APE::Tag::parse). */
inline void set_items(TagLib::APE::Tag* tag, const std::vector<ByteVector>& items) {
    for (const ByteVector& raw : items) {
        TagLib::APE::Item parsed;
        parsed.parse(raw);
        tag->setItem(parsed.key(), parsed);
    }
}

/** The items the live tag held when it was parsed from \a region. */
inline ItemMap parsed_items(TagLib::File* file, const Region& region) {
    if (region.footer < 0) return {};
    if (!region.misread) {
        return TagLib::APE::Tag(file, region.footer).itemListMap();
    }
    TagLib::APE::Tag tag;
    set_items(&tag, region.body.items);
    return tag.itemListMap();
}

/** Whether \a key holds the same item in both maps, or is in neither. */
inline bool same_item(const ItemMap& a, const ItemMap& b, const String& key) {
    const auto left = a.find(key);
    const auto right = b.find(key);
    if (left == a.end() || right == b.end()) {
        return left == a.end() && right == b.end();
    }
    const TagLib::APE::Item& x = left->second;
    const TagLib::APE::Item& y = right->second;
    if (x.key() != y.key() || x.type() != y.type() ||
        x.isReadOnly() != y.isReadOnly()) {
        return false;
    }
    return x.type() == TagLib::APE::Item::Text ? x.values() == y.values()
                                               : x.binaryData() == y.binaryData();
}

/**
 * The tag an edit leaves: the items on disk in their order, each with its own
 * bytes unless the edit changed its key, then the new ones, then the bytes
 * after the items unless they are only padding. Empty when nothing is left.
 */
inline ByteVector render_edited(const Body& onDisk,
                                const ItemMap& parsed, const ItemMap& live) {
    ByteVector body;
    unsigned int count = 0;
    std::set<String> written;
    const auto append = [&](const ByteVector& item) {
        if (item.isEmpty()) return;
        body.append(item);
        ++count;
    };
    for (const ByteVector& raw : onDisk.items) {
        const String key = item_key(raw);
        if (same_item(parsed, live, key)) {
            append(raw);
            written.insert(key);
        } else if (written.insert(key).second && live.contains(key)) {
            append(live[key].render());
        }
    }
    for (const auto& [key, item] : live) {
        if (written.insert(key).second) append(item.render());
    }
    // Behind the counted items, unless the edit changed or removed their key.
    for (const ByteVector& raw : onDisk.stale) {
        if (same_item(parsed, live, item_key(raw))) body.append(raw);
    }
    const bool padding = is_padding(onDisk.rest);
    if (count == 0 && padding) return {};
    if (!padding) body.append(onDisk.rest);
    TagLib::APE::Footer footer;
    footer.setItemCount(count);
    footer.setTagSize(body.size() + kFooterSize);
    footer.setHeaderPresent(true);
    return footer.renderHeader() + body + footer.renderFooter();
}

}  // namespace ape_tag_detail

/**
 * Give a freshly parsed \a file the items of an APEv2 tag whose footer is
 * wrong but whose start its bytes prove. TagLib read such a tag from the wrong
 * position: usually as empty.
 */
inline void recover_ape_items(TagLib::File* file) {
    using namespace ape_tag_detail;
    TagLib::APE::Tag* tag = live_tag(file);
    if (tag == nullptr) return;
    const Region region = locate(file, ape_end(file));
    if (!region.misread) return;
    std::vector<String> keys;
    for (const auto& [key, _] : tag->itemListMap()) keys.push_back(key);
    for (const String& key : keys) tag->removeItem(key);
    set_items(tag, region.body.items);
}

/** What a save does to the APEv2 tag, decided before it. */
struct ApeTagPlan {
    bool applies = false;
    bool edited = false;
    /** The edit needs a rewrite, but the tag's start is not established. */
    bool refused = false;
    /** The tag's size on disk. */
    TagLib::offset_t size = 0;
    /** Everything from here on is written back on APE, MPC and WavPack. */
    TagLib::offset_t cut = 0;
    /** The bytes from \a cut to the end of the file after the save. */
    TagLib::ByteVector tail;
    /** The tag alone after the save. */
    TagLib::ByteVector tag;
};

/** Plan the APEv2 side of a save of \a file; see the file comment. */
inline ApeTagPlan plan_ape_tag(TagLib::File* file) {
    using namespace ape_tag_detail;
    ApeTagPlan plan;
    if (!carries_ape(file)) return plan;
    plan.applies = true;
    const Region region = locate(file, ape_end(file));
    const bool established = region.start >= 0;
    if (const TagLib::APE::Tag* tag = live_tag(file); tag != nullptr) {
        const ItemMap parsed = parsed_items(file, region);
        const ItemMap& live = tag->itemListMap();
        const auto changedIn = [&](const ItemMap& items) {
            return std::any_of(items.begin(), items.end(), [&](const auto& entry) {
                return !same_item(parsed, live, entry.first);
            });
        };
        plan.edited = changedIn(parsed) || changedIn(live);
        plan.refused = plan.edited && !established;
        if (plan.refused) return plan;
        if (plan.edited) plan.tag = render_edited(region.body, parsed, live);
    }
    // TagLib writes from its claimed start, or, when that lies before the
    // file, adds a second tag at the end.
    const offset_t start = established ? region.start : region.footer;
    plan.cut = region.claimed >= 0 ? std::min(start, region.claimed) : start;
    plan.size = region.end - start;
    plan.tail = plan.edited ? read_range(file, plan.cut, start) + plan.tag
                            : read_range(file, plan.cut, region.end);
    const TagLib::ID3v1::Tag* v1 = id3v1_presence(file).tag;
    if (v1 != nullptr && !v1->isEmpty()) plan.tail.append(v1->render());
    return plan;
}

/** Put the planned APEv2 tag in place of what TagLib's save left. */
inline void settle_ape_tag(TagLib::File* file, const ApeTagPlan& plan) {
    using namespace ape_tag_detail;
    if (!plan.applies) return;
    if (dynamic_cast<TagLib::MPEG::File*>(file) != nullptr) {
        // save_mpeg leaves the tag alone; only the bytes before it moved.
        if (!plan.edited) return;
        file->insert(plan.tag, ape_end(file) - plan.size, static_cast<size_t>(plan.size));
        return;
    }
    // These saves write nothing before the claimed start, but where they left
    // the rest is not to be trusted: TagLib holds the claim in a 32-bit long,
    // so one over 2 GiB puts the new tag after the ID3v1 block. Everything
    // from the cut on is written again, the ID3v1 block as TagLib renders it.
    file->insert(plan.tail, plan.cut,
                 static_cast<size_t>(file->length() - plan.cut));
}

}  // namespace taglib_wasm

#endif  // TAGLIB_APE_TAG_H
