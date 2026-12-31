/**
 * @fileoverview A save of a Matroska file changes the fields that were edited, and nothing else.
 *
 * THE TAGLIB BEHAVIOR. Matroska::File::save() writes the chapters, the attachments and the tags
 * anew each time, from what it has read of them. It does not read a chapter or a tag inside
 * another (SORT_WITH in ARTIST), a tag without a value of its own (ORIGINAL), a language such as
 * de-CH, a chapter that is switched off, or a second track that a tag is for. So an edit of the
 * title deleted all of these.
 *
 * WHAT THIS DOES. Chapters are never edited here: they go back as they are. For the tags,
 * plan_matroska() takes the bytes of the file and replaces the fields that differ from what
 * TagLib reads of them. A new field is TagLib's own rendering. TagLib has to read the result as it
 * was asked for: where damage keeps it from that, its own rendering is used instead. As TagLib
 * lays out the file and its index by the size of what it renders, it saves a field of exactly the
 * size of the new tags in their place, and settle_matroska() then writes the tags over it.
 *
 * A changed value keeps what stands inside its field, except for the name to sort it by. A value
 * that moves takes that along. When all text is removed, so is a tag without a value of its own.
 *
 * Not kept: what an attachment has beside its name, type, description, data and UID, which are
 * only obsolete elements.
 *
 * DELETE this when tests/matroska-nested-parts.test.ts passes without it.
 */
#ifndef TAGLIB_MATROSKA_TAGS_H
#define TAGLIB_MATROSKA_TAGS_H

#include "taglib_ebml.h"
#include "taglib_id3v2_layout.h"
#include "taglib_matroska_fields.h"
#include "taglib_matroska_several.h"

#include <matroskaattachedfile.h>
#include <matroskaattachments.h>
#include <matroskachapters.h>
#include <matroskaelement.h>
#include <matroskafile.h>
#include <matroskasimpletag.h>
#include <matroskatag.h>
#include <tbytevectorstream.h>
#include <tpropertymap.h>

#include <algorithm>
#include <array>
#include <deque>
#include <iterator>
#include <map>
#include <optional>
#include <string>
#include <vector>

namespace taglib_wasm {

namespace matroska_detail {

/** A field that an edit leaves, and where in the file it goes. */
struct FieldAfter {
    const SimpleTag* field;
    FieldInFile* place = nullptr;
    ByteVector bytes;
};

/**
 * The bytes of \a fields, which are of one property, from those that it \a had: a value that
 * was there keeps its bytes, wherever it stands now, and a new one takes over its place.
 */
inline void find_bytes(std::vector<FieldAfter>& fields, const std::vector<FieldInFile*>& had) {
    const auto take = [](FieldAfter& to, FieldInFile& from) {
        to.bytes = from.before;
        from.isUsed = true;
    };
    for (FieldAfter& each : fields) {
        if (each.place && same_whole(*each.place->read, *each.field)) take(each, *each.place);
    }
    const auto value_of = [](const SimpleTag& field) {
        return field.type() == SimpleTag::StringType ? field.toString().data(TagLib::String::UTF8)
                                                     : field.toByteVector();
    };
    std::map<ByteVector, std::vector<FieldInFile*>> moved;
    for (FieldInFile* old : had) {
        if (!old->isUsed) moved[value_of(*old->read)].push_back(old);
    }
    for (FieldAfter& each : fields) {
        if (!each.bytes.isEmpty()) continue;
        const auto found = moved.find(value_of(*each.field));
        if (found == moved.end()) continue;
        auto& those = found->second;
        const auto from = std::find_if(those.begin(), those.end(), [&](const FieldInFile* old) {
            return !old->isUsed && same_whole(*old->read, *each.field);
        });
        if (from != those.end()) take(each, **from);
    }
    for (FieldAfter& each : fields) {
        if (!each.bytes.isEmpty()) continue;
        const bool isChanged =
            each.place && !each.place->isUsed && same_field(*each.place->read, *each.field);
        each.bytes = isChanged ? with_value(each.place->before, *each.field)
                               : rendered_field(*each.field);
    }
}

/**
 * Bring the fields of one property, which \a had these places in \a tags, to \a now. They
 * stay in the tags that are for the same, but in the order of \a now: once one has no place
 * behind the last, it and all others go to a later tag or a new one. A new one must leave the
 * places in \a tags where they are, as a deque does.
 */
inline void settle_property(std::deque<TagInFile>& tags, const std::vector<FieldInFile*>& had,
                            const std::vector<const SimpleTag*>& now) {
    std::vector<FieldAfter> fields;
    auto next = had.begin();
    for (const SimpleTag* field : now) {
        const auto place = std::find_if(next, had.end(), [&](const FieldInFile* each) {
            return same_targets(*each->read, *field);
        });
        fields.push_back({field, place != had.end() ? *place : nullptr, {}});
        next = place != had.end() ? std::next(place) : place;
    }
    find_bytes(fields, had);
    for (FieldInFile* each : had) each->after.clear();
    size_t last = 0;
    for (const FieldAfter& each : fields) {
        if (each.place) {
            each.place->after = each.bytes;
            last = each.place->tag;
            continue;
        }
        while (last < tags.size() && !tags[last].takes(*each.field)) ++last;
        if (last == tags.size()) {
            TagInFile tag;
            tag.like = *each.field;
            SimpleTagsList one;
            one.append(*each.field);
            const auto written = parts_of(parts_of(rendered(one)).front().body);
            tag.inside = {parts_of(written.front().body).front()};
            tags.push_back(tag);
        }
        tags[last].added.append(each.bytes);
    }
}

/** \a inside, the content of a Tags element, with the fields \a now; empty without any. */
inline ByteVector edited_tags(const std::vector<Part>& inside, std::deque<TagInFile>& tags,
                              const SimpleTagsList& now) {
    struct Property {
        std::vector<FieldInFile*> had;
        std::vector<const SimpleTag*> now;
    };
    std::map<TagLib::String, Property> properties;
    bool wasShown = false;
    bool isShown = false;
    for (size_t at = 0; at < tags.size(); ++at) {
        for (FieldInFile& field : tags[at].fields) {
            if (!field.read) continue;
            field.tag = at;
            properties[order_key(*field.read)].had.push_back(&field);
            wasShown = wasShown || is_shown(*field.read);
        }
    }
    for (const SimpleTag& field : now) {
        properties[order_key(field)].now.push_back(&field);
        isShown = isShown || is_shown(field);
    }
    const size_t inFile = tags.size();
    // With all that is shown, what TagLib cannot show of it goes too.
    if (wasShown && !isShown) {
        for (TagInFile& tag : tags) {
            if (!tag.isRead || !tag.is_for_all()) continue;
            for (FieldInFile& field : tag.fields) {
                if (!field.read) field.after.clear();
            }
        }
    }
    for (auto& [key, property] : properties) settle_property(tags, property.had, property.now);
    ByteVector body;
    bool holdsTag = false;
    auto tag = tags.begin();
    for (const Part& part : inside) {
        if (part.id == kChecksum) continue;
        const ByteVector bytes = part.id == kTag ? (tag++)->after() : part.whole;
        holdsTag = holdsTag || (part.id == kTag && !bytes.isEmpty());
        body.append(bytes);
    }
    for (size_t at = inFile; at < tags.size(); ++at) body.append(tags[at].after());
    return holdsTag || tags.size() > inFile ? body : ByteVector();
}

/**
 * \a before, the tags of a file and what fills up their place, with the fields \a now. Where
 * TagLib would not read these from the result, as damage can have it, they are TagLib's own
 * rendering.
 */
inline ByteVector tags_after(const ByteVector& before, const SimpleTagsList& now) {
    const std::vector<Part> outer = parts_of(before);
    if (outer.empty() || outer.front().id != kTags) return rendered(now);
    const std::vector<Part> inside = parts_of(outer.front().body);
    std::deque<TagInFile> tags;
    for (const Part& part : inside) {
        if (part.id == kTag) tags.push_back(tag_in_file(part));
    }
    SimpleTagsList were;
    for (const TagInFile& tag : tags) {
        for (const FieldInFile& field : tag.fields) {
            if (field.read) were.append(*field.read);
        }
    }
    const auto keep = [&] {
        ByteVector bytes;
        for (const Part& part : outer) bytes.append(part.whole);
        return bytes;
    };
    const ByteVector& source = outer.front().body;
    const SimpleTagsList all = read_tags(source);
    if (all.size() != were.size()) {
        // Neither read nor edited: these can still be of use to others.
        return all.isEmpty() && now.isEmpty() ? keep() : rendered(now);
    }
    const bool isEdited =
        !std::equal(were.begin(), were.end(), now.begin(), now.end(), same_whole);
    const ByteVector body = with_whole_end(isEdited ? edited_tags(inside, tags, now) : source);
    if (!isEdited && (body == source || now.isEmpty())) return keep();
    if (body.isEmpty()) return {};
    const SimpleTagsList read = read_tags(body);
    if (same_values(read, now)) return element_around(kTags, body);
    const ByteVector own = rendered(now);
    const bool isSame = !own.isEmpty() && same_values(read, read_tags(parts_of(own).front().body));
    return isSame ? element_around(kTags, body) : own;
}

/**
 * A field that TagLib renders to the size of \a tags. That size can be one that no field has,
 * where a size begins to take another byte: an empty element then fills up \a tags.
 */
inline SimpleTag stand_in(ByteVector& tags) {
    const auto field_of = [](unsigned int length) {
        return SimpleTag("X", ByteVector(length, '\0'), SimpleTag::TargetTypeValue::None, "und",
                         true);
    };
    SimpleTagsList one;
    one.append(field_of(0));
    // The sizes of the four elements around the value: it, its field, the tag, the tags.
    const ByteVector empty = rendered(one);
    const Part whole = parts_of(empty).front();
    const Part tag = parts_of(whole.body).front();
    const Part field = parts_of(tag.body).back();
    const std::array<unsigned int, 4> around = {0, field.body.size(), tag.body.size(),
                                                whole.body.size()};
    const auto size_of = [&](unsigned int length) {
        unsigned int more = length;
        for (const unsigned int size : around) more += size_width(size + more) - size_width(size);
        return empty.size() + more;
    };
    const auto fill = [&](unsigned int bytes) {
        constexpr unsigned int kLeast = 2;
        tags.append(element_around(kVoid, ByteVector(std::max(bytes, kLeast) - kLeast, '\0')));
    };
    if (tags.size() < empty.size()) fill(empty.size() - tags.size());
    for (;;) {
        unsigned int length = tags.size() - empty.size();
        while (length > 0 && size_of(length) > tags.size()) --length;
        if (size_of(length) == tags.size()) return field_of(length);
        fill(0);
    }
}

}  // namespace matroska_detail

/** The tags of a Matroska file as a save has to leave them. */
struct MatroskaPlan {
    TagLib::Matroska::File* file = nullptr;
    ebml_detail::MatroskaLayout layout;
    TagLib::ByteVector before;
    TagLib::ByteVector after;
    /** What TagLib has to read after the save. */
    TagLib::Matroska::SimpleTagsList fields;
    unsigned int attachments = 0;
    /** The fields that TagLib does not get to write, while a stand-in has their place. */
    std::optional<TagLib::Matroska::SimpleTagsList> held;
    /** Older parts for tags or attachments, which the save takes into the newest. */
    std::vector<ebml_detail::EbmlElement> older;
    /** Whether the attachments stay in the parts where they are. */
    bool keepsAttachments = false;
};

inline unsigned int count_attachments(const TagLib::Matroska::File& file) {
    const auto* attachments = file.attachments(false);
    return attachments != nullptr ? attachments->attachedFileList().size() : 0;
}

inline MatroskaPlan plan_matroska(TagLib::File* file) {
    using namespace matroska_detail;
    MatroskaPlan plan;
    plan.file = dynamic_cast<TagLib::Matroska::File*>(file);
    if (plan.file == nullptr) return plan;
    EbmlHeads heads(file);
    plan.layout = matroska_layout(file, heads);
    plan.attachments = count_attachments(*plan.file);
    auto* attachments = plan.file->attachments(false);
    if (const auto older = older_attachments(file, plan.layout, attachments); !older.empty()) {
        auto* element = as_element(attachments);
        // read_older_matroska_parts() took this back, so an edit has set it. What TagLib makes of
        // damage depends on the bytes behind it.
        plan.keepsAttachments = !element->needsRender() && is_stated(file, *element) &&
                                is_whole(body_of(file, *element));
        if (!plan.keepsAttachments) {
            element->setNeedsRender(true);
            plan.older = older;
        }
    }
    if (auto* tag = plan.file->tag(false)) {
        plan.fields = tag->simpleTagsList();
        const auto* element = as_element(tag);
        if (element->size() > 0) {
            plan.before =
                read_at(file, element->offset(), static_cast<unsigned int>(element->size()));
            const MergedTags merged = merged_tags(file, plan.layout, tag);
            const ByteVector whole =
                merged.older.empty() ? plan.before : element_around(kTags, merged.body);
            plan.after = tags_after(whole, tag->simpleTagsList());
            if (plan.after == whole && !merged.isRepaired) {
                plan.after = plan.before;
            } else {
                plan.older.insert(plan.older.end(), merged.older.begin(), merged.older.end());
            }
        } else if (!tag->isEmpty()) {
            plan.after = rendered(tag->simpleTagsList());
        }
    }
    return plan;
}

/** Before the save: keep TagLib from writing anew what it did not read whole. */
inline void hold_matroska(MatroskaPlan& plan) {
    using namespace matroska_detail;
    if (plan.file == nullptr) return;
    const auto keep = [](TagLib::Matroska::Element* element, const ByteVector& bytes) {
        element->setData(bytes);
        element->setNeedsRender(false);
    };
    if (auto* chapters = plan.file->chapters(false)) {
        auto* element = as_element(chapters);
        const ByteVector bytes =
            read_at(plan.file, element->offset(), static_cast<unsigned int>(element->size()));
        // One that states no size gets one from TagLib.
        const auto parts = parts_of(bytes);
        if (!parts.empty() && bytes.startsWith(parts.front().whole)) keep(element, bytes);
    }
    if (plan.keepsAttachments) {
        auto* element = as_element(plan.file->attachments(false));
        keep(element,
             read_at(plan.file, element->offset(), static_cast<unsigned int>(element->size())));
    }
    for (const EbmlElement& part : plan.older) clear_part(plan.file, part);
    if (plan.before.isEmpty()) return;
    auto* tag = plan.file->tag(false);
    if (plan.after == plan.before) {
        keep(as_element(tag), plan.before);
    } else if (!plan.after.isEmpty()) {
        plan.held = tag->simpleTagsList();
        const SimpleTag instead = stand_in(plan.after);
        tag->clearSimpleTags();
        tag->addSimpleTag(instead);
    }
}

/** After the save, which \a isSaved or failed: the tags, in the place that TagLib made. */
inline bool settle_matroska(MatroskaPlan& plan, bool isSaved) {
    using namespace matroska_detail;
    if (!plan.held) return isSaved;
    auto* tag = plan.file->tag(false);
    const auto* element = as_element(tag);
    const bool hasPlace =
        isSaved && element->data().size() == plan.after.size() &&
        read_at(plan.file, element->offset(), plan.after.size()) == element->data();
    if (hasPlace) {
        plan.file->seek(element->offset());
        plan.file->writeBlock(plan.after);
    }
    tag->clearSimpleTags();
    tag->addSimpleTags(*plan.held);
    return hasPlace;
}

/** Whether TagLib reads what \a plan is for from \a saved, the file after the save. */
inline bool holds_matroska(TagLib::File* saved, const MatroskaPlan& plan) {
    using namespace matroska_detail;
    const auto* file = dynamic_cast<TagLib::Matroska::File*>(saved);
    if (file == nullptr) return true;
    if (count_attachments(*file) < plan.attachments) return false;
    // TagLib can then come to others: those of one track, or in a file with an index.
    if (!plan.before.isEmpty() && plan.after.isEmpty()) return true;
    const auto* tag = file->tag(false);
    const SimpleTagsList read = tag != nullptr ? tag->simpleTagsList() : SimpleTagsList();
    if (same_values(read, plan.fields)) return true;
    // TagLib does not read every value as it was set: it ends a text at a zero.
    return !plan.after.isEmpty() &&
           same_values(read, read_tags(parts_of(plan.after).front().body));
}

/**
 * Whether the save of \a plan adds tags or attachments that no program would find: behind
 * damage, or a cluster that breaks off, without an index that leads there.
 */
inline bool hides_new_matroska_parts(const MatroskaPlan& plan) {
    using namespace matroska_detail;
    if (plan.file == nullptr) return false;
    auto* attachments = plan.file->attachments(false);
    const bool isNew =
        (plan.before.isEmpty() && !plan.after.isEmpty()) ||
        (plan.attachments > 0 && as_element(attachments)->size() == 0);
    const auto& clusters = plan.layout.clusters;
    const bool isReadable = plan.layout.isWhole &&
                            std::all_of(clusters.begin(), clusters.end(),
                                        [](const auto& each) { return each.end.has_value(); });
    return isNew && !isReadable &&
           std::none_of(plan.layout.parts.begin(), plan.layout.parts.end(),
                        [](const EbmlElement& part) { return part.id == kSeekHead; });
}

/**
 * Whether \a plan is for a file with more elements than TagLib reads, or would be by a save: one
 * for each 32 bytes, and at least 1,024 (ebmlmasterelement.cpp, read()). It takes a file with
 * more for one without tags, or does not open it.
 */
inline bool exceeds_matroska_limits(const MatroskaPlan& plan) {
    using namespace matroska_detail;
    if (plan.file == nullptr) return false;
    constexpr unsigned int kMaxInOne = 50000;
    const auto most_in = [](offset_t length) {
        return static_cast<unsigned long long>(std::clamp<offset_t>(length / 32, 1024, 1000000));
    };
    auto* tag = plan.file->tag(false);
    if (tag != nullptr && tag->simpleTagsList().size() >= kMaxInOne) return true;
    auto* attachments = plan.file->attachments(false);
    // What a save replaces.
    std::vector<const TagLib::Matroska::Element*> written;
    if (tag != nullptr) written.push_back(as_element(tag));
    if (attachments != nullptr) written.push_back(as_element(attachments));

    EbmlHeads heads(plan.file);
    unsigned long long now = 0;
    unsigned long long after = 0;
    for (const EbmlElement& part : plan.layout.parts) {
        const auto count = count_ebml(heads, part);
        now += count;
        const bool isReplaced =
            std::any_of(written.begin(), written.end(),
                        [&](const auto* each) {
                            return part.body > each->offset() &&
                                   part.body <= each->offset() + each->size();
                        }) ||
            std::any_of(plan.older.begin(), plan.older.end(),
                        [&](const EbmlElement& each) { return each.start == part.start; });
        if (!isReplaced) after += count;
    }
    if (now > most_in(plan.file->length())) return true;

    offset_t length = plan.file->length() + plan.after.size();
    for (const auto* each : written) length -= each->size();
    if (!plan.after.isEmpty()) {
        TagLib::ByteVectorStream stream(plan.after);
        id3v2_layout::BytesFile bytes(&stream);
        EbmlHeads inside(&bytes);
        if (const auto tags = ebml_element(inside, 0); tags && tags->end) {
            after += count_ebml(inside, *tags);
        }
    }
    // The places of new tags and attachments, which the file may not have stated.
    after += 6;
    if (attachments != nullptr) {
        after += 6ULL * attachments->attachedFileList().size();
        for (const auto& file : attachments->attachedFileList()) length += file.data().size();
    }
    return after > most_in(length);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_MATROSKA_TAGS_H
