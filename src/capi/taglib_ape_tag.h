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
 * TagLib-Wasm proves where the tag starts: items carry their own lengths, so
 * reading forward from the true start ends exactly at the footer. When the
 * claimed start fails that test, the true one is looked for, and accepted
 * only when it is the one position that passes (see find_start).
 *   - On open, a tag found that way gives TagLib's tag object its items.
 *   - On save, an unedited tag keeps its bytes. An edited one is rewritten
 *     item by item: an item whose key the edit did not change keeps its bytes.
 *   - An edited tag without a provable start refuses the save.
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
 * The size of the item at \a at, or 0 when none fits before \a end. \a strict
 * also asks for the spec's printable key and unused flag bits, which keeps
 * audio bytes from passing for an item during a search.
 */
inline unsigned int item_size(const ByteVector& data, unsigned int at,
                              unsigned int end, bool strict) {
    if (end < at || end - at < kItemHead + 2) return 0;
    const char* bytes = data.data();
    if (strict && (static_cast<unsigned char>(bytes[at + 4]) > 7 ||
                   bytes[at + 5] != 0 || bytes[at + 6] != 0 ||
                   bytes[at + 7] != 0)) {
        return 0;
    }
    const unsigned int keyStart = at + kItemHead;
    const unsigned int keyLimit = std::min(end, keyStart + kMaxKey + 1);
    unsigned int nul = keyStart;
    while (nul < keyLimit && bytes[nul] != 0) {
        const auto c = static_cast<unsigned char>(bytes[nul]);
        if (strict && (c < 0x20 || c > 0x7e)) return 0;
        ++nul;
    }
    if (nul == keyLimit || nul - keyStart < (strict ? 2U : 1U)) return 0;
    const unsigned int valueLength = u32_at(data, at);
    if (valueLength > end - nul - 1) return 0;
    return nul + 1 - at + valueLength;
}

/** The items filling \a body exactly, or nothing when they do not. */
inline std::optional<std::vector<ByteVector>> split_items(const ByteVector& body) {
    std::vector<ByteVector> items;
    unsigned int at = 0;
    while (at < body.size()) {
        const unsigned int size = item_size(body, at, body.size(), false);
        if (size == 0) return std::nullopt;
        items.push_back(body.mid(at, size));
        at += size;
    }
    return items;
}

/**
 * The one position in \a data from which items run exactly to its end and
 * which the tag itself vouches for: their number is the footer's \a itemCount,
 * or an APE header stating that number stands in front. Nothing when no
 * position passes, or more than one does.
 */
inline std::optional<unsigned int> find_start(const ByteVector& data,
                                              unsigned int itemCount) {
    const unsigned int end = data.size();
    // Items from a position to the end, for each position that reaches it.
    std::unordered_map<unsigned int, unsigned int> itemsFrom{{end, 0}};
    std::optional<unsigned int> found;
    for (unsigned int at = end; at-- > 0;) {
        const unsigned int size = item_size(data, at, end, true);
        if (size == 0) continue;
        const auto next = itemsFrom.find(at + size);
        if (next == itemsFrom.end()) continue;
        const unsigned int count = next->second + 1;
        itemsFrom.emplace(at, count);
        const bool headed = at >= kFooterSize &&
                            is_header_at(data, at - kFooterSize) &&
                            u32_at(data, at - kFooterSize + 16) == count;
        if (count != itemCount && !headed) continue;
        if (found) return std::nullopt;
        found = at;
    }
    return found;
}

/** The file's bytes in [\a from, \a to). */
inline ByteVector read_range(TagLib::File* file, offset_t from, offset_t to) {
    if (to <= from) return {};
    file->seek(from);
    return file->readBlock(static_cast<size_t>(to - from));
}

/** An APEv2 tag on disk, as its own bytes prove it. */
struct Region {
    /** The end of the footer; the position a new tag takes when there is none. */
    offset_t end = 0;
    /** The footer's position, or -1. */
    offset_t footer = -1;
    /** Where TagLib takes the tag to start; before the file for a huge claim. */
    offset_t claimed = 0;
    /** Where the tag starts, or -1 when its bytes do not prove it. */
    offset_t start = 0;
    /** The tag was found by search, so TagLib did not read these items. */
    bool searched = false;
    std::vector<ByteVector> items;
};

/** Locate the tag in front of \a end, where TagLib looks (Utils::findAPE). */
inline Region locate(TagLib::File* file, offset_t end) {
    Region region;
    region.end = region.claimed = region.start = end;
    const offset_t footerAt = end - kFooterSize;
    if (footerAt < 0) return region;
    const ByteVector raw = read_range(file, footerAt, end);
    if (!raw.startsWith(TagLib::APE::Tag::fileIdentifier())) return region;
    const TagLib::APE::Footer footer(raw);
    region.footer = footerAt;
    region.claimed = end - static_cast<offset_t>(footer.completeTagSize());
    region.start = -1;

    const auto accept = [&](offset_t bodyStart, std::vector<ByteVector> items) {
        const offset_t headerAt = bodyStart - kFooterSize;
        const bool headed =
            headerAt >= 0 && is_header_at(read_range(file, headerAt, bodyStart), 0);
        region.start = headed ? headerAt : bodyStart;
        region.items = std::move(items);
    };

    const offset_t claimedBody = end - static_cast<offset_t>(footer.tagSize());
    // An empty claim beside a count of items is looked into, then believed.
    const bool hollow = claimedBody == footerAt && footer.itemCount() != 0;
    if (claimedBody >= 0 && claimedBody <= footerAt && !hollow) {
        const ByteVector body = read_range(file, claimedBody, footerAt);
        if (auto items = split_items(body);
            items && body.size() == static_cast<unsigned int>(footerAt - claimedBody)) {
            accept(claimedBody, std::move(*items));
            return region;
        }
    }

    const offset_t from = std::max<offset_t>(0, footerAt - kSearchLimit);
    const ByteVector data = read_range(file, from, footerAt);
    if (data.size() != static_cast<unsigned int>(footerAt - from)) return region;
    if (const auto at = find_start(data, footer.itemCount())) {
        region.searched = true;
        accept(from + *at, split_items(data.mid(*at)).value_or(
                               std::vector<ByteVector>{}));
    } else if (hollow) {
        accept(footerAt, {});
    }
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
    if (!region.searched) {
        return TagLib::APE::Tag(file, region.footer).itemListMap();
    }
    TagLib::APE::Tag tag;
    set_items(&tag, region.items);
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

/** An item's key as its map spells it. */
inline String item_key(const ByteVector& raw) {
    const int nul = raw.find('\0', kItemHead);
    return String(raw.mid(kItemHead, nul - kItemHead), String::Latin1).upper();
}

/**
 * The tag an edit leaves: the items on disk in their order, each with its own
 * bytes unless the edit changed its key, then the new ones. Empty when no item
 * is left.
 */
inline ByteVector render_edited(const std::vector<ByteVector>& onDisk,
                                const ItemMap& parsed, const ItemMap& live) {
    ByteVector body;
    unsigned int count = 0;
    std::set<String> written;
    const auto append = [&](const ByteVector& item) {
        if (item.isEmpty()) return;
        body.append(item);
        ++count;
    };
    for (const ByteVector& raw : onDisk) {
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
    if (count == 0) return {};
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
    if (!region.searched) return;
    std::vector<String> keys;
    for (const auto& [key, _] : tag->itemListMap()) keys.push_back(key);
    for (const String& key : keys) tag->removeItem(key);
    set_items(tag, region.items);
}

/** What a save does to the APEv2 tag, decided before it. */
struct ApeTagPlan {
    bool applies = false;
    bool edited = false;
    /** The edit needs a rewrite, but the tag's start is not provable. */
    bool refused = false;
    /** The tag's size on disk. */
    TagLib::offset_t size = 0;
    /** Everything from here on is written back on APE, MPC and WavPack. */
    TagLib::offset_t cut = 0;
    /** The bytes from \a cut to the end of the tag after the save. */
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
    const bool proven = region.start >= 0;
    if (const TagLib::APE::Tag* tag = live_tag(file); tag != nullptr) {
        const ItemMap parsed = parsed_items(file, region);
        const ItemMap& live = tag->itemListMap();
        const auto changedIn = [&](const ItemMap& items) {
            return std::any_of(items.begin(), items.end(), [&](const auto& entry) {
                return !same_item(parsed, live, entry.first);
            });
        };
        plan.edited = changedIn(parsed) || changedIn(live);
        plan.refused = plan.edited && !proven;
        if (plan.refused) return plan;
        if (plan.edited) plan.tag = render_edited(region.items, parsed, live);
    }
    // TagLib writes from its claimed start, or, when that lies before the
    // file, adds a second tag at the end.
    const offset_t start = proven ? region.start : region.footer;
    plan.cut = region.claimed >= 0 ? std::min(start, region.claimed) : start;
    plan.size = region.end - start;
    plan.tail = plan.edited ? read_range(file, plan.cut, start) + plan.tag
                            : read_range(file, plan.cut, region.end);
    return plan;
}

/** Put the planned APEv2 tag in place of what TagLib's save left. */
inline void settle_ape_tag(TagLib::File* file, const ApeTagPlan& plan) {
    using namespace ape_tag_detail;
    if (!plan.applies) return;
    const offset_t end = ape_end(file);
    if (dynamic_cast<TagLib::MPEG::File*>(file) != nullptr) {
        // save_mpeg leaves the tag alone; only the bytes before it moved.
        if (!plan.edited) return;
        file->insert(plan.tag, end - plan.size, static_cast<size_t>(plan.size));
        return;
    }
    // These saves write nothing before the claimed start.
    file->insert(plan.tail, plan.cut, static_cast<size_t>(end - plan.cut));
}

}  // namespace taglib_wasm

#endif  // TAGLIB_APE_TAG_H
