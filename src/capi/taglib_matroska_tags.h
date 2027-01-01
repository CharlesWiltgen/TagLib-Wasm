/**
 * @fileoverview A save of a Matroska file changes the fields that were edited, and nothing else.
 *
 * THE TAGLIB BEHAVIOR. Matroska::File::save() writes the chapters, the attachments and the tags
 * anew each time, from what it has read of them. It does not read a chapter or a tag inside
 * another (SORT_WITH in ARTIST), a tag without a value of its own (ORIGINAL), a language such as
 * de-CH, a chapter that is switched off, or a second track that a tag is for. So an edit of the
 * title deleted all of these. For the attachments see taglib_matroska_attached.h.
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
 * DELETE this when tests/matroska-nested-parts.test.ts passes without it.
 */
#ifndef TAGLIB_MATROSKA_TAGS_H
#define TAGLIB_MATROSKA_TAGS_H

#include "taglib_ebml.h"
#include "taglib_id3v2_layout.h"
#include "taglib_matroska_attached.h"
#include "taglib_matroska_fields.h"
#include "taglib_matroska_levels.h"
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
    // TagLib takes a tag with the name of its level alone for one without a level.
    const auto can_join = [&](size_t at, const SimpleTag& field) {
        return tags[at].takes(field) &&
               (!tags[at].has_name_alone() ||
                std::any_of(had.begin(), had.end(),
                            [at](const FieldInFile* each) { return each->tag == at; }));
    };
    size_t last = 0;
    for (const FieldAfter& each : fields) {
        if (each.place) {
            each.place->after = each.bytes;
            last = each.place->tag;
            continue;
        }
        while (last < tags.size() && !can_join(last, *each.field)) ++last;
        if (last == tags.size()) {
            TagInFile tag;
            tag.like = *each.field;
            SimpleTagsList one;
            one.append(*each.field);
            const auto written = parts_of(parts_of(new_tags(one)).front().body);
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

/** \a bytes, one or more elements, each of which states its size. */
inline ByteVector with_sizes(const ByteVector& bytes) {
    ByteVector stated;
    for (const Part& part : parts_of(bytes)) stated.append(part.whole);
    return stated;
}

/**
 * \a before, the tags of a file and what fills up their place, with the fields \a now. Where
 * TagLib would not read these from the result, as damage can have it, they are TagLib's own
 * rendering.
 */
inline ByteVector tags_after(const ByteVector& before, const SimpleTagsList& now,
                             bool hasVideo) {
    const std::vector<Part> outer = parts_of(before);
    if (outer.empty() || outer.front().id != kTags) return new_tags(now);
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
    const ByteVector& source = outer.front().body;
    const SimpleTagsList all = read_tags(source);
    if (all.size() != were.size()) {
        // Neither read nor edited: these can still be of use to others.
        return all.isEmpty() && now.isEmpty() ? with_sizes(before) : new_tags(now);
    }
    const bool isEdited =
        !std::equal(were.begin(), were.end(), now.begin(), now.end(), same_whole);
    const ByteVector body = with_whole_end(isEdited ? edited_tags(inside, tags, now) : source);
    if (!isEdited && (body == source || now.isEmpty())) return with_sizes(before);
    if (body.isEmpty()) return {};
    const SimpleTagsList read = read_tags(body);
    // Level 50 is no movie to one who edits the album or its artist.
    const auto is_edited = [&](const char* key) {
        return shown_values(were, key) != shown_values(now, key);
    };
    const bool canBeMovie = hasVideo && !is_edited("ALBUM") && !is_edited("ALBUMARTIST");
    const ByteVector after =
        element_around(kTags, isEdited ? settled_levels(body, canBeMovie) : body);
    if (same_values(read, now)) return after;
    const ByteVector own = new_tags(now);
    const bool isSame = !own.isEmpty() && same_values(read, read_tags(parts_of(own).front().body));
    return isSame ? after : own;
}

/** A field that TagLib renders, with the tag and the tags around it, to the size of \a tags. */
inline SimpleTag stand_in(ByteVector& tags) {
    const auto field_of = [](unsigned int length) {
        return SimpleTag("X", ByteVector(length, '\0'), SimpleTag::TargetTypeValue::None, "und",
                         true);
    };
    SimpleTagsList one;
    one.append(field_of(0));
    const ByteVector empty = rendered(one);
    const Part whole = parts_of(empty).front();
    const Part tag = parts_of(whole.body).front();
    const Part field = parts_of(tag.body).back();
    return field_of(length_within(
        tags, empty.size(), {0, field.body.size(), tag.body.size(), whole.body.size()}));
}

}  // namespace matroska_detail

/** The tags of a Matroska file as a save has to leave them. */
struct MatroskaPlan {
    TagLib::Matroska::File* file = nullptr;
    ebml_detail::MatroskaLayout layout;
    TagLib::ByteVector before;
    TagLib::ByteVector after;
    /** What TagLib has to read of the tags after the save. */
    TagLib::Matroska::SimpleTagsList fields;
    /** What the header has to have for its title after the save, where an edit changed it. */
    std::optional<TagLib::String> headerTitle;
    /** The fields that TagLib does not get to write, while a stand-in has their place. */
    std::optional<TagLib::Matroska::SimpleTagsList> held;
    /** Older parts for tags, which the save takes into the newest. */
    std::vector<ebml_detail::EbmlElement> older;
    /** How many attached files TagLib has to read after the save. */
    unsigned int attachedFiles = 0;
    matroska_detail::AttachmentsPlan attachments;
};

inline unsigned int count_attachments(const TagLib::Matroska::File& file) {
    const auto* attachments = file.attachments(false);
    return attachments != nullptr ? attachments->attachedFileList().size() : 0;
}

namespace matroska_detail {

/**
 * Tell apart what an edit of \a plan.file leaves for its tags, which had the fields \a were, and
 * for its header. A title that only the header has does not go to the tags.
 */
inline void divide_title(MatroskaPlan& plan, const SimpleTagsList& were) {
    const TagLib::String header = header_title(*plan.file);
    if (header.isEmpty()) return;
    const TagLib::StringList titles = titles_of(plan.fields);
    if (titles != titles_of(with_header_title(were, header))) {
        plan.headerTitle = titles.isEmpty() ? TagLib::String() : titles.front();
    } else if (titles_of(were).isEmpty()) {
        const SimpleTagsList now = plan.fields;
        plan.fields.clear();
        for (const SimpleTag& field : now) {
            if (shown_key(field) != "TITLE" || field.toString() != header) {
                plan.fields.append(field);
            }
        }
    }
}

}  // namespace matroska_detail

inline MatroskaPlan plan_matroska(TagLib::File* file) {
    using namespace matroska_detail;
    MatroskaPlan plan;
    plan.file = dynamic_cast<TagLib::Matroska::File*>(file);
    if (plan.file == nullptr) return plan;
    EbmlHeads heads(file);
    plan.layout = matroska_layout(file, heads);
    plan.attachments = plan_attachments(file, plan.layout, plan.file->attachments(false));
    plan.attachedFiles = count_attachments(*plan.file);
    if (auto* tag = plan.file->tag(false)) {
        plan.fields = tag->simpleTagsList();
        const auto* element = as_element(tag);
        if (element->size() > 0) {
            plan.before =
                read_at(file, element->offset(), static_cast<unsigned int>(element->size()));
            const MergedTags merged = merged_tags(file, plan.layout, tag);
            const ByteVector whole =
                merged.older.empty() ? plan.before : element_around(kTags, merged.body);
            const ByteVector body = parts_of(whole).front().body;
            const ByteVector leveled = with_levels(body, header_title(*plan.file));
            const bool isLeveled = leveled != body;
            const ByteVector start = isLeveled ? element_around(kTags, leveled) : whole;
            divide_title(plan, read_tags(leveled));
            plan.after = tags_after(start, plan.fields, has_video(file, plan.layout));
            if (plan.headerTitle && !plan.after.isEmpty()) {
                const ByteVector now = parts_of(plan.after).front().body;
                const ByteVector kept = with_names_kept(now);
                if (kept != now) plan.after = element_around(kTags, kept);
            }
            // Only an edit states the levels in the file.
            if (isLeveled && plan.after == start) plan.after = with_sizes(whole);
            if (plan.after == whole && !merged.isRepaired) {
                plan.after = plan.before;
            } else {
                plan.older.insert(plan.older.end(), merged.older.begin(), merged.older.end());
            }
        } else {
            divide_title(plan, {});
            if (!plan.fields.isEmpty()) plan.after = new_tags(plan.fields);
        }
    }
    return plan;
}

namespace matroska_detail {

/** \a element, which TagLib would write anew, keeps its \a bytes. */
inline void keep_bytes(TagLib::Matroska::Element* element, const ByteVector& bytes) {
    element->setData(bytes);
    element->setNeedsRender(false);
}

/** Before a save with \a plan: hold_matroska() for the chapters and the attachments. */
inline void hold_other_parts(MatroskaPlan& plan) {
    if (auto* chapters = plan.file->chapters(false)) {
        auto* element = as_element(chapters);
        const ByteVector bytes =
            read_at(plan.file, element->offset(), static_cast<unsigned int>(element->size()));
        // One that states no size gets one from TagLib.
        const auto parts = parts_of(bytes);
        if (!parts.empty() && bytes.startsWith(parts.front().whole)) keep_bytes(element, bytes);
    }
    if (AttachmentsPlan& attached = plan.attachments; !attached.before.isEmpty()) {
        auto* attachments = plan.file->attachments(false);
        if (attached.after == attached.before) {
            keep_bytes(as_element(attachments), attached.before);
        } else if (!attached.after.isEmpty()) {
            attached.isHeld = true;
            // First, as the files can be large.
            attachments->clear();
            attachments->addAttachedFile(attached_stand_in(attached.after));
        }
        for (const EbmlElement& part : attached.older) clear_part(plan.file, part);
    }
}

/** After a save, which \a isSaved or failed: write \a bytes over the stand-in in \a element. */
inline bool write_over(TagLib::File* file, const TagLib::Matroska::Element* element,
                       const ByteVector& bytes, bool isSaved) {
    const ByteVector& data = element->data();
    const bool hasPlace = isSaved && data.size() == bytes.size() &&
                          read_at(file, element->offset(), data.size()) == data;
    if (hasPlace) {
        file->seek(element->offset());
        file->writeBlock(bytes);
    }
    return hasPlace;
}

/** After a save with \a plan: settle_matroska() for the attachments. */
inline bool settle_attachments(MatroskaPlan& plan, bool isSaved) {
    AttachmentsPlan& attached = plan.attachments;
    if (!attached.isHeld) return isSaved;
    auto* attachments = plan.file->attachments(false);
    const bool isWritten =
        write_over(plan.file, as_element(attachments), attached.after, isSaved);
    attachments->clear();
    for (const AttachedFile& file : attached.files) attachments->addAttachedFile(file);
    return isWritten;
}

}  // namespace matroska_detail

/** Before the save: keep TagLib from writing anew what it did not read whole. */
inline void hold_matroska(MatroskaPlan& plan) {
    using namespace matroska_detail;
    if (plan.file == nullptr) return;
    hold_other_parts(plan);
    for (const EbmlElement& part : plan.older) clear_part(plan.file, part);
    auto* tag = plan.file->tag(false);
    if (tag == nullptr) return;
    if (!plan.before.isEmpty() && plan.after == plan.before) {
        keep_bytes(as_element(tag), plan.before);
        return;
    }
    plan.held = tag->simpleTagsList();
    tag->clearSimpleTags();
    if (!plan.after.isEmpty()) {
        tag->addSimpleTag(stand_in(plan.after));
    }
}

/** After the save, which \a isSaved or failed: what stand-ins have the place of. */
inline bool settle_matroska(MatroskaPlan& plan, bool isSaved) {
    using namespace matroska_detail;
    bool isWritten = isSaved;
    if (plan.held) {
        // TagLib drops a tag that has no fields.
        auto* tag = plan.file->tag(true);
        if (!plan.after.isEmpty()) {
            isWritten = write_over(plan.file, as_element(tag), plan.after, isSaved);
        }
        tag->clearSimpleTags();
        tag->addSimpleTags(*plan.held);
    }
    return settle_attachments(plan, isSaved) && isWritten;
}

/** Whether TagLib reads what \a plan is for from \a saved, the file after the save. */
inline bool holds_matroska(TagLib::File* saved, const MatroskaPlan& plan) {
    using namespace matroska_detail;
    const auto* file = dynamic_cast<TagLib::Matroska::File*>(saved);
    if (file == nullptr) return true;
    if (count_attachments(*file) < plan.attachedFiles) return false;
    const TagLib::String header = header_title(*file);
    if (plan.headerTitle && header != *plan.headerTitle) return false;
    // TagLib can then come to others: those of one track, or in a file with an index.
    if (!plan.before.isEmpty() && plan.after.isEmpty()) return true;
    const auto* tag = file->tag(false);
    const SimpleTagsList read = tag != nullptr ? tag->simpleTagsList() : SimpleTagsList();
    if (same_values(read, with_header_title(plan.fields, header))) return true;
    // TagLib does not read every value as it was set: it ends a text at a zero.
    return !plan.after.isEmpty() &&
           same_values(read,
                       with_header_title(read_tags(parts_of(plan.after).front().body), header));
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
        (plan.attachedFiles > 0 && as_element(attachments)->size() == 0);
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

    std::vector<EbmlElement> older = plan.older;
    older.insert(older.end(), plan.attachments.older.begin(), plan.attachments.older.end());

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
            std::any_of(older.begin(), older.end(),
                        [&](const EbmlElement& each) { return each.start == part.start; });
        if (!isReplaced) after += count;
    }
    if (now > most_in(plan.file->length())) return true;

    offset_t length = plan.file->length();
    for (const auto* each : written) length -= each->size();
    for (const ByteVector& part : {plan.after, plan.attachments.after}) {
        length += part.size();
        TagLib::ByteVectorStream stream(part);
        id3v2_layout::BytesFile bytes(&stream);
        EbmlHeads inside(&bytes);
        if (const auto whole = ebml_element(inside, 0); whole && whole->end) {
            after += count_ebml(inside, *whole);
        }
    }
    // The places of new tags and attachments, which the file may not have stated.
    after += 6;
    if (attachments != nullptr && plan.attachments.before.isEmpty()) {
        after += 6ULL * attachments->attachedFileList().size();
        for (const auto& file : attachments->attachedFileList()) length += file.data().size();
    }
    return after > most_in(length);
}

}  // namespace taglib_wasm

#endif  // TAGLIB_MATROSKA_TAGS_H
